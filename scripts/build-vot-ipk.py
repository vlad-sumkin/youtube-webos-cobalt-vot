#!/usr/bin/env python3
"""Build self-contained YouTube webOS Cobalt + Yandex VOT installable IPK."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time


APP_ID = "youtube.leanback.v4"
VERSION = "2.9.2"
IPK_NAME = f"{APP_ID}_{VERSION}_arm.ipk"

BRIDGE_FILES = ("server.js", "protocol.js", "audio.js", "volume.js", "qr.js", "upload.js")
WEBAPP_FILES = ("adblockPreload.js", "adblockMain.js", "adblockMain.css")
ICON_FILES = ("icon.png", "mediumLargeIcon.png", "largeIcon.png", "extraLargeIcon.png")

APPINFO = {
    "id": APP_ID,
    "dialAppName": "YouTube",
    "supportQueryRouting": '{"amazonAlexa":true, "googleAssistant":true}',
    "inAppSearchParams": '{ "contentTarget" : "q=$SEARCH_KEYWORD"}',
    "inAppVoiceIntent": '{"contentTarget":{"intent":"$INTENT","intentParam":"$INTENT_PARAM","languageCode":"$LANG_CODE","voiceEngine":"$VOICE_ENGINE"}}',
    "version": VERSION,
    "vendor": "RF1705+VOT",
    "type": "native",
    "main": "cobalt",
    "title": "YouTube",
    "icon": "icon.png",
    "mediumLargeIcon": "mediumLargeIcon.png",
    "largeIcon": "largeIcon.png",
    "extraLargeIcon": "extraLargeIcon.png",
    "iconColor": "#ffffff",
    "spinnerOnLaunch": False,
    "checkUpdateOnLaunch": False,
    "transparent": True,
    "handlesRelaunch": True,
    "supportGIP": True,
    "nativeLifeCycleInterfaceVersion": 2,
    "requiredMemory": 512,
}


def build_launcher_proxy(repo: Path) -> bytes:
    c_src = repo / "scripts" / "vot_launcher.c"
    if not c_src.is_file():
        raise FileNotFoundError(f"Missing launcher C source: {c_src}")
    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp = Path(tmp_dir)
        stub_so = tmp / "libatomic_real.so.1"
        out_so = tmp / "libatomic.so.1"
        subprocess.run(
            [
                "clang",
                "--target=armv7a-linux-gnueabi",
                "-mfloat-abi=softfp",
                "-nostdlib",
                "-fuse-ld=lld",
                "-shared",
                "-Wl,-soname,libatomic_real.so.1",
                "-x",
                "c",
                "/dev/null",
                "-o",
                str(stub_so),
            ],
            check=True,
        )
        cmd = [
            "clang",
            "--target=armv7a-linux-gnueabi",
            "-mfloat-abi=softfp",
            "-march=armv7-a",
            "-mfpu=vfpv3",
            "-marm",
            "-fPIC",
            "-O2",
            "-ffreestanding",
            "-fno-builtin",
            "-fno-stack-protector",
            "-nostdlib",
            "-fuse-ld=lld",
            "-shared",
            "-Wl,-soname,libvot_launcher.so",
            "-Wl,--disable-new-dtags",
            "-Wl,-rpath,$ORIGIN",
            "-Wl,--no-as-needed",
            f"-L{tmp}",
            "-l:libatomic_real.so.1",
            str(c_src),
            "-o",
            str(out_so),
        ]
        subprocess.run(cmd, check=True)
        env = {"LC_ALL": "C", "PATH": os.environ.get("PATH", "")}
        dyn = subprocess.check_output(["readelf", "-d", str(out_so)], env=env, text=True)
        for marker in ("libatomic_real.so.1", "libvot_launcher.so", "$ORIGIN", "INIT_ARRAY"):
            if marker not in dyn:
                raise RuntimeError(f"Launcher proxy missing dynamic entry {marker!r}:\n{dyn}")
        syms = subprocess.check_output(["readelf", "-sW", str(out_so)], env=env, text=True)
        for line in syms.splitlines():
            if re.search(r"\bUND\s+\S+", line):
                raise RuntimeError(f"Unexpected undefined symbol in launcher proxy: {line}")
        return out_so.read_bytes()


def make_tar_dir(arcname: str, mtime: int) -> tarfile.TarInfo:
    info = tarfile.TarInfo(arcname)
    info.type = tarfile.DIRTYPE
    info.mode = 0o775
    info.uid = 0
    info.gid = 5000
    info.mtime = mtime
    return info


def add_bytes_file(tf: tarfile.TarFile, arcname: str, data: bytes, mode: int, mtime: int) -> int:
    info = tarfile.TarInfo(arcname)
    info.mode = mode
    info.uid = 0
    info.gid = 5000
    info.mtime = mtime
    info.size = len(data)
    tf.addfile(info, io.BytesIO(data))
    return len(data)


def ensure_parent_dirs(tf: tarfile.TarFile, seen_dirs: set[str], rel_dir: str, mtime: int) -> None:
    parts = [p for p in rel_dir.split("/") if p]
    acc = "."
    for part in parts:
        acc = f"{acc}/{part}"
        arc = acc + "/"
        if arc not in seen_dirs:
            seen_dirs.add(arc)
            tf.addfile(make_tar_dir(arc, mtime))


def add_tree(tf: tarfile.TarFile, seen_dirs: set[str], src_dir: Path, dest_rel: str, mtime: int, skip_rel: set[str]) -> int:
    total = 0
    ensure_parent_dirs(tf, seen_dirs, dest_rel, mtime)
    for root, dirs, files in os.walk(src_dir):
        dirs.sort()
        files.sort()
        rel_sub = Path(root).relative_to(src_dir)
        cur_rel = dest_rel if str(rel_sub) == "." else f"{dest_rel}/{rel_sub.as_posix()}"
        if cur_rel in skip_rel:
            dirs[:] = []
            continue
        ensure_parent_dirs(tf, seen_dirs, cur_rel, mtime)
        for name in files:
            fp = Path(root) / name
            rel_file = f"{cur_rel}/{name}"
            if rel_file in skip_rel:
                continue
            arc = f"./{rel_file}"
            if fp.is_symlink():
                info = tarfile.TarInfo(arc)
                info.type = tarfile.SYMTYPE
                info.linkname = os.readlink(fp)
                info.mode = 0o777
                info.uid = 0
                info.gid = 5000
                info.mtime = mtime
                tf.addfile(info)
                continue
            data = fp.read_bytes()
            is_exec = name == "cobalt" or ".so" in name or bool(stat.S_IMODE(fp.stat().st_mode) & 0o111)
            mode = 0o755 if is_exec else 0o644
            total += add_bytes_file(tf, arc, data, mode, mtime)
    return total


def build_control_tar(installed_size: int, mtime: int) -> bytes:
    control_txt = (
        f"Package: {APP_ID}\n"
        f"Version: {VERSION}\n"
        "Section: misc\n"
        "Priority: optional\n"
        "Architecture: arm\n"
        f"Installed-Size: {installed_size}\n"
        "Maintainer: RF1705 + VOT\n"
        "Description: YouTube webOS Cobalt AdFree with Yandex VOT\n"
        "webOS-Package-Format-Version: 2\n"
        "webOS-Packager-Version: 1.0.0\n"
    ).encode("utf-8")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", format=tarfile.USTAR_FORMAT) as tf:
        add_bytes_file(tf, "./control", control_txt, 0o644, mtime)
    return buf.getvalue()


def make_ar_member(name: str, data: bytes, mtime: int) -> bytes:
    header = f"{name:<16}{mtime:<12}{0:<6}{0:<6}{100644:<8}{len(data):<10}`\n".encode("ascii")
    if len(header) != 60:
        raise RuntimeError(f"Bad ar header length {len(header)}")
    return header + data + (b"\n" if len(data) % 2 else b"")


def main() -> None:
    repo = Path(__file__).resolve().parents[1]
    runtime = repo / ".cobalt-2.9.0-runtime"
    webapp_out = repo / "webapp" / "output"
    bridge_dir = repo / "vot-bridge"
    icons_dir = repo / "assets" / "youtube-icons"
    out_dir = repo / "output"
    out_dir.mkdir(parents=True, exist_ok=True)
    ipk_path = out_dir / IPK_NAME
    downloads_path = Path("/home/admin/Downloads") / IPK_NAME

    for required in [runtime / "cobalt", runtime / "lib", runtime / "content"]:
        if not required.exists():
            raise FileNotFoundError(f"Missing runtime asset: {required}")
    for f in WEBAPP_FILES:
        if not (webapp_out / f).is_file():
            raise FileNotFoundError(f"Missing webapp asset: {webapp_out / f}")
    for f in BRIDGE_FILES:
        if not (bridge_dir / f).is_file():
            raise FileNotFoundError(f"Missing vot-bridge asset: {bridge_dir / f}")
    for f in ICON_FILES:
        if not (icons_dir / f).is_file():
            raise FileNotFoundError(f"Missing icon asset: {icons_dir / f}")

    orig_libatomic = runtime / "lib" / "libatomic.so.1"
    if not orig_libatomic.is_file():
        raise FileNotFoundError(f"Missing original libatomic.so.1: {orig_libatomic}")
    proxy_libatomic_bytes = build_launcher_proxy(repo)

    mtime = int(time.time())
    app_rel = f"usr/palm/applications/{APP_ID}"
    data_buf = io.BytesIO()
    seen_dirs: set[str] = set()
    installed_size = 0

    with tarfile.open(fileobj=data_buf, mode="w:gz", format=tarfile.USTAR_FORMAT) as tf:
        seen_dirs.add("./")
        tf.addfile(make_tar_dir("./", mtime))
        ensure_parent_dirs(tf, seen_dirs, app_rel, mtime)

        installed_size += add_bytes_file(
            tf, f"./{app_rel}/appinfo.json", (json.dumps(APPINFO, indent=2) + "\n").encode("utf-8"), 0o644, mtime
        )
        installed_size += add_bytes_file(
            tf, f"./{app_rel}/cobalt", (runtime / "cobalt").read_bytes(), 0o755, mtime
        )
        installed_size += add_tree(
            tf, seen_dirs, runtime / "lib", f"{app_rel}/lib", mtime, {f"{app_rel}/lib/libatomic.so.1"}
        )
        installed_size += add_bytes_file(
            tf, f"./{app_rel}/lib/libatomic.so.1", proxy_libatomic_bytes, 0o755, mtime
        )
        installed_size += add_bytes_file(
            tf, f"./{app_rel}/lib/libatomic_real.so.1", orig_libatomic.read_bytes(), 0o755, mtime
        )
        installed_size += add_tree(
            tf, seen_dirs, runtime / "content", f"{app_rel}/content", mtime, {f"{app_rel}/content/web/adblock"}
        )

        ensure_parent_dirs(tf, seen_dirs, f"{app_rel}/content/web/adblock", mtime)
        for name in WEBAPP_FILES:
            installed_size += add_bytes_file(
                tf, f"./{app_rel}/content/web/adblock/{name}", (webapp_out / name).read_bytes(), 0o644, mtime
            )

        ensure_parent_dirs(tf, seen_dirs, f"{app_rel}/vot-bridge", mtime)
        for name in BRIDGE_FILES:
            installed_size += add_bytes_file(
                tf, f"./{app_rel}/vot-bridge/{name}", (bridge_dir / name).read_bytes(), 0o644, mtime
            )

        for name in ICON_FILES:
            installed_size += add_bytes_file(
                tf, f"./{app_rel}/{name}", (icons_dir / name).read_bytes(), 0o644, mtime
            )

        ensure_parent_dirs(tf, seen_dirs, f"{app_rel}/storage", mtime)
        installed_size += add_bytes_file(
            tf,
            f"./{app_rel}/storage/README.txt",
            b"Cobalt storage (cookies, sign-in) when HOME is not writable.\n",
            0o644,
            mtime,
        )

    data_tar = data_buf.getvalue()
    control_tar = build_control_tar(installed_size, mtime)

    ipk_bytes = bytearray(b"!<arch>\n")
    for member_name, member_bytes in (
        ("debian-binary", b"2.0\n"),
        ("control.tar.gz", control_tar),
        ("data.tar.gz", data_tar),
    ):
        ipk_bytes.extend(make_ar_member(member_name, member_bytes, mtime))

    ipk_path.write_bytes(ipk_bytes)
    subprocess.run(["python3", str(repo / "scripts" / "normalize-ipk-ownership.py"), str(ipk_path)], check=True)
    subprocess.run(["python3", str(repo / "scripts" / "verify-ipk-container.py"), str(ipk_path)], check=True)
    shutil.copy2(ipk_path, downloads_path)
    print(f"Built verified IPK ({ipk_path.stat().st_size} bytes): {ipk_path} -> {downloads_path}")


if __name__ == "__main__":
    main()
