import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import en from '../src/languages/en.js';
import ru from '../src/languages/ru.js';

test('ru locale defines full ui, sponsorBlock, and vot sections without English fallback leaks', () => {
  for (const key of Object.keys(en.ui)) {
    assert.equal(typeof ru.ui[key], 'string', `Missing ru.ui.${key}`);
    assert.ok(ru.ui[key].trim().length > 0, `Empty ru.ui.${key}`);
  }
  for (const key of Object.keys(en.sponsorBlock)) {
    assert.equal(typeof ru.sponsorBlock[key], 'string', `Missing ru.sponsorBlock.${key}`);
  }
  for (const key of Object.keys(en.vot)) {
    assert.equal(typeof ru.vot[key], 'string', `Missing ru.vot.${key}`);
    assert.ok(ru.vot[key].trim().length > 0, `Empty ru.vot.${key}`);
    if (key !== 'authBack') {
      assert.notEqual(ru.vot[key], en.vot[key], `Expected translated ru.vot.${key}`);
    }
  }
});

test('config.js provides VOT defaults', () => {
  const source = readFileSync(new URL('../src/config.js', import.meta.url), 'utf8')
    .replace(/export function /g, 'function ');
  const ctx = vm.createContext({
    window: { localStorage: {}, dispatchEvent() {} },
    document: { dispatchEvent() {} },
    CustomEvent: class CustomEvent { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    console: { info() {}, warn() {}, error() {} }
  });
  vm.runInContext(`${source}\nthis.__cfg = configRead;`, ctx);
  assert.equal(ctx.__cfg('enableVot'), true);
  assert.equal(ctx.__cfg('votAutoTranslate'), undefined);
  assert.equal(ctx.__cfg('votTargetLang'), 'ru');
  assert.equal(ctx.__cfg('votLiveVoices'), true);
  assert.equal(ctx.__cfg('votAudioVolume'), 100);
  assert.equal(ctx.__cfg('votVideoVolume'), 15);
  assert.equal(ctx.__cfg('votShortcutKey'), 'red');
  assert.equal(ctx.__cfg('votOAuthToken'), '');
});

test('subtitle-shortcut keeps captions on key 0 by default (red) and moves to key 2 when VOT uses key 0', () => {
  const source = readFileSync(new URL('../src/subtitle-shortcut.js', import.meta.url), 'utf8')
    .replace(/export function /g, 'function ');
  const configState = {};
  const ctx = vm.createContext({
    window: { __ytafConfigState: configState },
    document: { body: { classList: { contains: (c) => c === 'WEB_PAGE_TYPE_WATCH' } } }
  });
  vm.runInContext(source, ctx);

  const evt0 = { type: 'keydown', repeat: false, key: '0', code: 'Digit0', keyCode: 48, which: 48, target: {} };
  const evt2 = { type: 'keydown', repeat: false, key: '2', code: 'Digit2', keyCode: 50, which: 50, target: {} };
  ctx.e0 = evt0; ctx.e2 = evt2;
  assert.equal(vm.runInContext('isSubtitleShortcut(e0)', ctx), true);
  assert.equal(vm.runInContext('isSubtitleShortcut(e2)', ctx), false);

  configState.votShortcutKey = 'red';
  assert.equal(vm.runInContext('isSubtitleShortcut(e0)', ctx), true);
  assert.equal(vm.runInContext('isSubtitleShortcut(e2)', ctx), false);

  configState.votShortcutKey = '0';
  assert.equal(vm.runInContext('isSubtitleShortcut(e0)', ctx), false);
  assert.equal(vm.runInContext('isSubtitleShortcut(e2)', ctx), true);
});

test('bridge PKCE sha256Bytes matches Node crypto SHA-256 vector', () => {
  const src = readFileSync(new URL('../src/vot/bridge.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?;\s*$/gm, '')
    .replace(/export const /g, 'const ')
    .replace(/export async function /g, 'async function ')
    .replace(/export function /g, 'function ');
  const ctx = vm.createContext({});
  vm.runInContext(`${src}\nthis.__sha = sha256Bytes; this.__b64 = base64Url;`, ctx);
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  const got = vm.runInContext(`__b64(__sha(${JSON.stringify(verifier)}))`, ctx);
  assert.equal(got, expected);
});

test('createPkceSession builds pure-DOM QR run-length grid without canvas or image tags', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = { localStorage: {}, dispatchEvent() {} };
  globalThis.document = {
    dispatchEvent() {},
    createElement() { throw new Error('canvas should not be used'); }
  };
  try {
    const { createPkceSession } = await import('../src/vot/bridge.js');
    const session = await createPkceSession();
    assert.ok(session.qrGrid && typeof session.qrGrid === 'object');
    const { size, margin, totalSize, rects } = session.qrGrid;
    assert.equal(margin, 4);
    assert.ok(size >= 37);
    assert.equal(totalSize, size + margin * 2);
    assert.ok(session.qrBits && session.qrBits.size === size);
    assert.equal(session.qrBits.bits.length, size * size);
    assert.match(session.qrBits.bits, /^[01]+$/);
    assert.ok(Array.isArray(rects) && rects.length > 100);
    for (const r of rects) {
      assert.ok(Number.isInteger(r.x) && Number.isInteger(r.y) && Number.isInteger(r.w) && Number.isInteger(r.h));
      assert.ok(r.x >= margin && r.w >= 1 && r.x + r.w <= totalSize - margin);
      assert.ok(r.h >= 1);
      assert.ok(r.y >= margin && r.y + r.h <= totalSize - margin);
    }
    assert.ok(rects.some((r) => r.h > 1));

    const { renderQrGrid, hitTestKeyRects } = await import('../src/vot/auth-modal.js');
    assert.equal(globalThis.document.createDocumentFragment, undefined);
    const makeFakeEl = () => {
      const el = {
        className: '',
        textContent: 'old',
        style: {},
        children: [],
        appendChild(child) { el.children.push(child); return child; }
      };
      return el;
    };
    globalThis.document.createElement = () => makeFakeEl();
    const container = makeFakeEl();
    renderQrGrid(container, session.qrGrid);
    assert.equal(container.textContent, '');
    assert.match(container.style.width, /^\d+px$/);
    assert.equal(container.style.width, container.style.height);
    assert.equal(container.children.length, rects.length);
    assert.equal(container.children[0].className, 'ytaf-vot-qr-run');

    const rectsSample = [
      { r: 0, c: 0, action: '1', x: 100, y: 200, w: 40, h: 30 },
      { r: 0, c: 1, action: '2', x: 146, y: 200, w: 40, h: 30 }
    ];
    assert.equal(hitTestKeyRects(rectsSample, 120, 215).action, '1');
    assert.equal(hitTestKeyRects(rectsSample, 146, 230).action, '2');
    assert.equal(hitTestKeyRects(rectsSample, 143, 215), null);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }
});

test('VotWavPlayer ducks/restores video volume via bridge and avoids duplicate prefetch', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;

  const copiedChannels = [];
  const disconnected = [];
  const started = [];
  let createdRate = 0;

  class Cobalt25AudioContext {
    constructor() {
      this.sampleRate = 48000;
      this.currentTime = 0;
      this.destination = { kind: 'dest' };
    }
    createBuffer(channels, length, sampleRate) {
      assert.equal(channels, 1);
      assert.ok(length > 0);
      createdRate = sampleRate;
      return {
        copyToChannel(arr, ch) {
          assert.equal(ch, 0);
          for (let i = 0; i < arr.length; i += 1) {
            assert.ok(arr[i] >= -1 && arr[i] <= 1, `out of bounds sample: ${arr[i]}`);
          }
          copiedChannels.push(arr);
        }
      };
    }
    createBufferSource() {
      return {
        buffer: null,
        onended: null,
        connect(dest) { assert.equal(dest.kind, 'dest'); },
        disconnect() { disconnected.push(true); },
        start(when) { started.push(when); }
      };
    }
  }

    const samples = 192000; // 4.0s at 48kHz
    const wav = Buffer.alloc(44 + samples * 2);
    wav.write('RIFF', 0);
    wav.writeUInt32LE(36 + samples * 2, 4);
    wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(48000, 24);
    wav.writeUInt32LE(96000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write('data', 36);
    wav.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i += 1) wav.writeInt16LE(i % 2 === 0 ? 32767 : -32768, 44 + i * 2);

    let fetchUrl = '';
    let audioWavFetches = 0;
    const videoVolumes = [];
    globalThis.window = { localStorage: {}, dispatchEvent() {}, AudioContext: Cobalt25AudioContext };
    globalThis.document = { dispatchEvent() {} };
    globalThis.fetch = async (u, opts) => {
      const uStr = String(u);
      if (uStr.includes('/vot/video-volume')) {
        const body = JSON.parse((opts && opts.body) || '{}');
        videoVolumes.push(body.volume);
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true }) };
      }
      audioWavFetches += 1;
      fetchUrl = uStr;
      const startB = audioWavFetches === 1 ? '0' : '5000';
      const endB = audioWavFetches === 1 ? '4999' : '9999';
      const hdrs = new Map([
        ['X-Vot-Start-Byte', startB],
        ['X-Vot-End-Byte', endB],
        ['X-Vot-Total-Bytes', '10000'],
        ['X-Vot-Duration-Sec', '4.0'],
        ['X-Vot-Sample-Rate', '48000']
      ]);
      return { ok: true, status: 200, headers: { get: (k) => hdrs.get(k) || null }, arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) };
    };

    let player = null;
    try {
      const { VotWavPlayer } = await import('../src/vot/player.js');
      const video = { paused: false, currentTime: 0, playbackRate: 1, volume: 1, muted: false, addEventListener() {}, removeEventListener() {} };
      let readyCount = 0;
      let errMsg = '';
      player = new VotWavPlayer({
        video,
        originalVolume: 15,
        translationVolume: 150,
        onReady: () => { readyCount += 1; },
        onError: (e) => { errMsg = e; }
      });
      player.start('https://example.com/a.mp3', 10, 10000);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(errMsg, '');
      assert.equal(readyCount, 1);
      assert.ok(fetchUrl.includes('rate=48000'));
      assert.equal(createdRate, 48000);
      assert.equal(copiedChannels.length, 1);
      assert.equal(copiedChannels[0][0], 0);
      assert.equal(copiedChannels[0][500], 1);
      assert.equal(copiedChannels[0][501], -1);
      assert.deepEqual(started, [0]);
      assert.equal(audioWavFetches, 1);

      player.prefetchNextChunk();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(audioWavFetches, 2);
      player.prefetchNextChunk();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(audioWavFetches, 2);

      // Stuck AudioContext.currentTime must NOT cause spurious restarts when wall-clock matches video
      player.sourceStartedAtMs = Date.now() - 300;
      video.currentTime = 0.3;
      player.checkSync();
      player.checkSync();
      player.checkSync();
      assert.equal(started.length, 1);
      assert.equal(player.driftStrikes, 0);

      // Actual large drift requires 2 consecutive strikes before restarting
      video.currentTime = 3.0;
      player.sourceStartedAtMs = Date.now() - 300;
      player.checkSync();
      assert.equal(player.driftStrikes, 1);
      assert.equal(started.length, 1);
      player.checkSync();
      assert.equal(started.length, 2);
      assert.equal(player.driftStrikes, 0);

      player.setVolumes(10, 50);
      assert.equal(copiedChannels.length, 3);
      assert.ok(Math.abs(copiedChannels[2][500] - 0.5) < 0.01);
      assert.ok(disconnected.length >= 1);

      player.destroy();
      assert.deepEqual(videoVolumes, [15, 10, 100]);
    } finally {
      if (player && !player.destroyed) player.destroy();
      globalThis.window = prevWin;
      globalThis.document = prevDoc;
      globalThis.fetch = prevFetch;
    }
});

test('VotController enforces watch-page guard, Russian skip, auto-pause while waiting, and toast cleanup on close', async () => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;

  const makeEl = (tag) => {
    const classes = new Set();
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      children: [],
      parentNode: null,
      style: {},
      classList: {
        add(c) { classes.add(c); el.className = Array.from(classes).join(' '); },
        remove(c) { classes.delete(c); el.className = Array.from(classes).join(' '); },
        contains(c) { return classes.has(c) || el.className.split(/\s+/).includes(c); }
      },
      appendChild(ch) { ch.parentNode = el; el.children.push(ch); return ch; },
      removeChild(ch) { el.children = el.children.filter((x) => x !== ch); ch.parentNode = null; },
      get firstElementChild() { return el.children[0] || null; }
    };
    return el;
  };

  const body = makeEl('body');
  const notifContainer = makeEl('div');
  notifContainer.classList.add('ytaf-notification-container');
  body.appendChild(notifContainer);

  let currentVideo = null;
  let currentPlayerEl = null;
  const findById = (root, id) => {
    if (!root) return null;
    if (root.id === id) return root;
    for (const c of root.children || []) {
      const hit = findById(c, id);
      if (hit) return hit;
    }
    return null;
  };

  const winLoc = { href: 'https://www.youtube.com/tv', hash: '', search: '' };
  globalThis.window = {
    location: winLoc,
    localStorage: {},
    __ytafConfigState: { enableVot: true, votTargetLang: 'ru', votLiveVoices: false, votAudioVolume: 100, votVideoVolume: 15, votShortcutKey: 'red' },
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
    AudioContext: class DummyAudioCtx {
      constructor() { this.sampleRate = 48000; this.destination = {}; }
      createBuffer() { return { copyToChannel() {} }; }
      createBufferSource() { return { connect() {}, disconnect() {}, start() {} }; }
    }
  };
  globalThis.document = {
    body,
    title: 'Test',
    createElement: makeEl,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
    getElementById(id) {
      if (id === 'ytlr-player__player-container-player') return currentPlayerEl;
      return findById(body, id);
    },
    querySelector(sel) {
      if (sel === '.ytaf-notification-container') return notifContainer;
      if (sel === 'video') return currentVideo;
      if (sel === '.html5-video-player') return currentPlayerEl;
      return null;
    }
  };

  let fetchCalls = [];
  let nextTranslateRes = () => ({ status: 'waiting', remainingTime: 5, translationId: 't1' });
  const wav = Buffer.alloc(44 + 4800 * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 9600, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(9600, 40);

  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    fetchCalls.push({ url: u, body: opts && opts.body ? JSON.parse(opts.body) : null });
    if (u.includes('/vot/translate')) {
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => nextTranslateRes() };
    }
    if (u.includes('/vot/audio-wav')) {
      const hdrs = new Map([['X-Vot-Start-Byte', '0'], ['X-Vot-End-Byte', '99'], ['X-Vot-Total-Bytes', '100'], ['X-Vot-Duration-Sec', '0.1'], ['X-Vot-Sample-Rate', '48000']]);
      return { ok: true, status: 200, headers: { get: (k) => hdrs.get(k) || null }, arrayBuffer: async () => wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) };
    }
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ ok: true }) };
  };

  let ctrl = null;
  try {
    const { VotController } = await import('../src/vot/controller.js');
    ctrl = new VotController();

    // 1) Outside watch page -> statusNoVideo toast & zero bridge calls
    ctrl.toggle();
    assert.equal(fetchCalls.length, 0);
    const tFeed = findById(body, 'ytaf-vot-toast');
    assert.ok(tFeed && tFeed.firstElementChild.textContent === ru.vot.statusNoVideo);

    // 2) Russian video detected client-side -> statusAlreadyRussian toast & no pause / no bridge call
    let pauseCount = 0;
    let playCount = 0;
    currentVideo = {
      paused: false, duration: 120, currentTime: 0, playbackRate: 1, volume: 1, muted: false,
      pause() { this.paused = true; pauseCount += 1; },
      play() { this.paused = false; playCount += 1; },
      addEventListener() {}, removeEventListener() {}
    };
    body.classList.add('WEB_PAGE_TYPE_WATCH');
    winLoc.href = 'https://www.youtube.com/tv#/watch?v=ruVid123456';
    winLoc.hash = '#/watch?v=ruVid123456';
    currentPlayerEl = {
      getVideoData: () => ({ video_id: 'ruVid123456' }),
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'ruVid123456' },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ kind: 'asr', languageCode: 'ru' }] } }
      })
    };
    ctrl.toggle();
    assert.equal(fetchCalls.length, 0);
    assert.equal(pauseCount, 0);
    assert.equal(findById(body, 'ytaf-vot-toast').firstElementChild.textContent, ru.vot.statusAlreadyRussian);

    // 3) English video waiting -> auto-pauses video, then bridge same_language skips & resumes
    winLoc.href = 'https://www.youtube.com/tv#/watch?v=enVid123456';
    winLoc.hash = '#/watch?v=enVid123456';
    currentPlayerEl = { getVideoData: () => ({ video_id: 'enVid123456' }), getPlayerResponse: () => null };
    nextTranslateRes = () => ({ status: 'same_language', statusCode: -2, language: 'ru' });
    ctrl.toggle();
    assert.equal(currentVideo.paused, true);
    assert.equal(pauseCount, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(currentVideo.paused, false);
    assert.equal(playCount, 1);
    assert.equal(ctrl.active, false);
    assert.equal(findById(body, 'ytaf-vot-toast').firstElementChild.textContent, ru.vot.statusAlreadyRussian);

    // 4) Waiting translation pauses video, resumes when audio is ready
    fetchCalls = [];
    winLoc.href = 'https://www.youtube.com/tv#/watch?v=jpVid123456';
    winLoc.hash = '#/watch?v=jpVid123456';
    currentPlayerEl = { getVideoData: () => ({ video_id: 'jpVid123456' }), getPlayerResponse: () => null };
    nextTranslateRes = () => ({ status: 'finished', url: 'https://example.com/v.mp3', duration: 10, totalBytes: 100 });
    ctrl.toggle();
    assert.equal(currentVideo.paused, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(currentVideo.paused, false);
    assert.equal(ctrl.active, true);

    // 5) Closing video immediately cancels VOT and removes sticky waiting toast
    ctrl.stop(false, false);
    nextTranslateRes = () => ({ status: 'waiting', remainingTime: 25, translationId: 't99' });
    ctrl.toggle();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ctrl.active, true);
    assert.ok(findById(body, 'ytaf-vot-toast'));
    body.classList.remove('WEB_PAGE_TYPE_WATCH');
    winLoc.href = 'https://www.youtube.com/tv';
    winLoc.hash = '';
    ctrl.checkVideoChange();
    assert.equal(ctrl.active, false);
    assert.equal(findById(body, 'ytaf-vot-toast'), null);
  } finally {
    if (ctrl) ctrl.dispose();
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
  }
});
