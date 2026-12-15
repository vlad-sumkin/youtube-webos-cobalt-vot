// Zero-libc ARM EABI ELF constructor to launch bundled vot-bridge alongside cobalt.
// Compiled into lib/libatomic.so.1 with DT_NEEDED libatomic_real.so.1 so
// /proc/self/exe stays .../cobalt (matching webOS LS2 role exeName).

enum {
  SYS_exit = 1,
  SYS_fork = 2,
  SYS_open = 5,
  SYS_close = 6,
  SYS_execve = 11,
  SYS_getpid = 20,
  SYS_access = 33,
  SYS_dup2 = 63,
  SYS_setsid = 66,
  SYS_readlink = 85,
  SYS_wait4 = 114
};

static inline long sc0(long nr) {
  register long r7 __asm__("r7") = nr;
  register long r0 __asm__("r0");
  __asm__ volatile("svc #0" : "=r"(r0) : "r"(r7) : "memory", "cc");
  return r0;
}

static inline long sc1(long nr, long a0) {
  register long r7 __asm__("r7") = nr;
  register long r0 __asm__("r0") = a0;
  __asm__ volatile("svc #0" : "+r"(r0) : "r"(r7) : "memory", "cc");
  return r0;
}

static inline long sc2(long nr, long a0, long a1) {
  register long r7 __asm__("r7") = nr;
  register long r0 __asm__("r0") = a0;
  register long r1 __asm__("r1") = a1;
  __asm__ volatile("svc #0" : "+r"(r0) : "r"(r7), "r"(r1) : "memory", "cc");
  return r0;
}

static inline long sc3(long nr, long a0, long a1, long a2) {
  register long r7 __asm__("r7") = nr;
  register long r0 __asm__("r0") = a0;
  register long r1 __asm__("r1") = a1;
  register long r2 __asm__("r2") = a2;
  __asm__ volatile("svc #0" : "+r"(r0) : "r"(r7), "r"(r1), "r"(r2) : "memory", "cc");
  return r0;
}

static inline long sc4(long nr, long a0, long a1, long a2, long a3) {
  register long r7 __asm__("r7") = nr;
  register long r0 __asm__("r0") = a0;
  register long r1 __asm__("r1") = a1;
  register long r2 __asm__("r2") = a2;
  register long r3 __asm__("r3") = a3;
  __asm__ volatile("svc #0" : "+r"(r0) : "r"(r7), "r"(r1), "r"(r2), "r"(r3) : "memory", "cc");
  return r0;
}

static int str_eq(const char *a, const char *b) {
  while (*a && *b) {
    if (*a != *b) return 0;
    a++;
    b++;
  }
  return *a == '\0' && *b == '\0';
}

__attribute__((constructor)) static void vot_launch_bridge(void) {
  char exe[512];
  long n = sc3(SYS_readlink, (long)"/proc/self/exe", (long)exe, sizeof(exe) - 1);
  if (n <= 7 || n >= (long)sizeof(exe) - 1) return;
  exe[n] = '\0';

  int slash = -1;
  for (int i = 0; i < (int)n; i++) {
    if (exe[i] == '/') slash = i;
  }
  if (slash <= 0 || !str_eq(exe + slash + 1, "cobalt")) return;

  const char suffix[] = "/vot-bridge/server.js";
  char script_path[544];
  if (slash + (int)sizeof(suffix) > (int)sizeof(script_path)) return;
  for (int i = 0; i < slash; i++) script_path[i] = exe[i];
  for (int i = 0; i < (int)sizeof(suffix); i++) script_path[slash + i] = suffix[i];

  const char node_bin[] = "/usr/bin/node";
  if (sc2(SYS_access, (long)node_bin, 1) != 0) return;
  if (sc2(SYS_access, (long)script_path, 4) != 0) return;

  long cobalt_pid = sc0(SYS_getpid);
  if (cobalt_pid <= 1) return;

  const char env_prefix[] = "VOT_PARENT_PID=";
  char pid_env[40];
  int pos = 0;
  for (int i = 0; env_prefix[i]; i++) pid_env[pos++] = env_prefix[i];
  char digits[16];
  int dlen = 0;
  unsigned long v = (unsigned long)cobalt_pid;
  while (v > 0 && dlen < 16) {
    digits[dlen++] = (char)('0' + (v % 10));
    v /= 10;
  }
  while (dlen > 0) pid_env[pos++] = digits[--dlen];
  pid_env[pos] = '\0';

  long pid1 = sc0(SYS_fork);
  if (pid1 < 0) return;
  if (pid1 > 0) {
    int st = 0;
    while (sc4(SYS_wait4, pid1, (long)&st, 0, 0) == -4) {}
    return;
  }

  sc0(SYS_setsid);
  long pid2 = sc0(SYS_fork);
  if (pid2 != 0) sc1(SYS_exit, 0);

  long null_fd = sc3(SYS_open, (long)"/dev/null", 0, 0);
  if (null_fd >= 0) {
    sc2(SYS_dup2, null_fd, 0);
    if (null_fd > 2) sc1(SYS_close, null_fd);
  }
  long log_fd = sc3(SYS_open, (long)"/tmp/vot-bridge-app.log", 0x241, 0644);
  if (log_fd >= 0) {
    sc2(SYS_dup2, log_fd, 1);
    sc2(SYS_dup2, log_fd, 2);
    if (log_fd > 2) sc1(SYS_close, log_fd);
  }

  const char *argv[3];
  argv[0] = node_bin;
  argv[1] = script_path;
  argv[2] = 0;

  const char *envp[6];
  envp[0] = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  envp[1] = "HOME=/tmp";
  envp[2] = "TMPDIR=/tmp";
  envp[3] = "XDG_CACHE_HOME=/tmp";
  envp[4] = pid_env;
  envp[5] = 0;

  sc3(SYS_execve, (long)node_bin, (long)argv, (long)envp);
  sc1(SYS_exit, 127);
}
