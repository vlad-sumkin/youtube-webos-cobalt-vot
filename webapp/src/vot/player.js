import { fetchWavChunk, setBridgeVideoVolume } from './bridge.js';

const CHUNK_BYTES = 245760; // ~15s of 128 kbps MP3
const PREFETCH_AHEAD_SEC = 7;
const DRIFT_THRESHOLD_S = 1.5;

let sharedCtx = null;
let sharedCtxCtor = null;

function getSharedAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedCtx || sharedCtxCtor !== AudioCtx) {
    sharedCtx = new AudioCtx();
    sharedCtxCtor = AudioCtx;
  }
  return sharedCtx;
}

function toGain(percent, fallback, maxRatio) {
  const num = Number(percent);
  return Number.isFinite(num) ? Math.max(0, Math.min(maxRatio, num / 100)) : fallback;
}

/** Extracts mono 16-bit PCM samples and sampleRate from a RIFF/WAVE buffer. */
export function parseWavPcm(arrayBuffer, fallbackRate = 24000) {
  if (!arrayBuffer || arrayBuffer.byteLength < 44) return null;
  const view = new DataView(arrayBuffer);
  if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) return null;
  let sampleRate = view.getUint32(24, true) || fallbackRate;
  let pos = 12;
  while (pos + 8 <= arrayBuffer.byteLength) {
    const id = view.getUint32(pos, false);
    const size = view.getUint32(pos + 4, true);
    if (id === 0x666d7420 && pos + 16 <= arrayBuffer.byteLength) {
      sampleRate = view.getUint32(pos + 12, true) || sampleRate;
    } else if (id === 0x64617461) {
      const dataOff = pos + 8;
      const availBytes = Math.min(size, arrayBuffer.byteLength - dataOff);
      const count = Math.floor(availBytes / 2);
      if (count <= 0) return null;
      const pcm = (dataOff % 2 === 0)
        ? new Int16Array(arrayBuffer, dataOff, count)
        : new Int16Array(arrayBuffer.slice(dataOff, dataOff + count * 2));
      return { pcm, sampleRate, durationSec: count / sampleRate };
    }
    pos += 8 + size + (size & 1);
  }
  return null;
}

/** Resamples/scales Int16 PCM from `startSample` into Float32 strictly within [-1.0, 1.0]. */
export function buildFloat32Slice(pcm, startSample, gainRatio, rate) {
  const avail = pcm.length - startSample;
  if (avail <= 0) return null;
  const r = Number.isFinite(rate) && rate > 0.1 ? rate : 1;
  const fastCopy = Math.abs(r - 1) <= 0.01;
  const outLen = fastCopy ? avail : Math.floor(avail / r);
  if (outLen <= 0) return null;
  const out = new Float32Array(outLen);
  const scale = (Number.isFinite(gainRatio) ? Math.max(0, gainRatio) : 1) / 32768;
  for (let i = 0; i < outLen; i += 1) {
    let raw;
    if (fastCopy) {
      raw = pcm[startSample + i];
    } else {
      const pos = startSample + i * r;
      const i0 = Math.min(pcm.length - 1, Math.floor(pos));
      const i1 = Math.min(pcm.length - 1, i0 + 1);
      const frac = pos - i0;
      raw = pcm[i0] + (pcm[i1] - pcm[i0]) * frac;
    }
    let val = raw * scale;
    if (!Number.isFinite(val)) val = 0;
    else if (val > 1) val = 1;
    else if (val < -1) val = -1;
    out[i] = val;
  }
  const fade = outLen >= 480 ? 240 : Math.floor(outLen / 8);
  if (fade > 1) {
    for (let i = 0; i < fade; i += 1) {
      const k = i / fade;
      out[i] *= k;
      out[outLen - 1 - i] *= k;
    }
  }
  return out;
}

/** Synchronizes decoded WAV PCM voice-over chunks against YouTube's <video>. */
export class VotWavPlayer {
  constructor({ video, originalVolume, translationVolume, onError, onReady, onBuffering }) {
    this.video = video;
    this.originalRatio = toGain(originalVolume, 0.15, 1);
    this.translationRatio = toGain(translationVolume, 1, 2);
    this.onError = onError;
    this.onReady = onReady;
    this.onBuffering = onBuffering;

    this.audioUrl = '';
    this.audioDuration = 0;
    this.totalBytes = 0;
    this.requestRate = 24000;
    this.destroyed = false;
    this.readyNotified = false;
    this.listeners = [];
    this.savedVolume = typeof video.volume === 'number' ? video.volume : 1;
    this.savedMuted = Boolean(video.muted);

    this.ctx = null;
    this.sourceNode = null;
    this.currentChunk = null;
    this.nextChunk = null;
    this.sourceStartedAtMs = 0;
    this.sourceOffsetSec = 0;
    this.sourceRate = 1;
    this.driftStrikes = 0;
    this.syncTimer = null;
    this.loadGen = 0;
    this.chunkInflight = false;
    this.prefetchInflight = false;
    this.lastBridgeVol = null;
  }

  getDuration() {
    if (this.audioDuration > 0) return this.audioDuration;
    return this.video && Number.isFinite(this.video.duration) && this.video.duration > 0 ? this.video.duration : 0;
  }

  start(audioUrl, audioDuration, totalBytes) {
    this.stopMedia();
    this.audioUrl = audioUrl;
    this.audioDuration = audioDuration > 0 ? audioDuration : 0;
    this.totalBytes = totalBytes > 0 ? totalBytes : 0;
    this.readyNotified = false;
    this.applyDucking();
    this.bindVideoEvents();

    this.ctx = getSharedAudioContext();
    if (!this.ctx) {
      if (this.onError) this.onError('AudioContext недоступен');
      return;
    }
    const ctxRate = Number(this.ctx.sampleRate) || 24000;
    this.requestRate = Math.max(16000, Math.min(48000, Math.round(ctxRate)));
    this.syncTimer = setInterval(() => this.checkSync(), 1200);
    this.loadChunkAtTime(this.video.currentTime || 0);
  }

  setVolumes(originalVolume, translationVolume) {
    this.originalRatio = toGain(originalVolume, 0.15, 1);
    this.translationRatio = toGain(translationVolume, 1, 2);
    this.applyDucking();
    if (this.sourceNode && this.currentChunk && this.video && !this.video.paused) this.startSource('volume');
  }

  destroy() {
    this.destroyed = true;
    this.stopMedia();
    this.unbindVideoEvents();
    this.restoreOriginalVolume();
  }

  applyDucking(force = false) {
    if (!this.video || this.destroyed) return;
    try {
      this.video.muted = this.originalRatio <= 0 ? true : this.savedMuted;
      this.video.volume = this.originalRatio;
    } catch (_) {}
    const volPct = Math.round(this.originalRatio * 100);
    if (force || this.lastBridgeVol !== volPct) {
      this.lastBridgeVol = volPct;
      setBridgeVideoVolume(volPct);
    }
  }

  restoreOriginalVolume() {
    if (this.video) {
      try {
        this.video.volume = this.savedVolume;
        this.video.muted = this.savedMuted;
      } catch (_) {}
    }
    const restorePct = this.savedMuted ? 0 : Math.round((Number.isFinite(this.savedVolume) ? this.savedVolume : 1) * 100);
    setBridgeVideoVolume(restorePct);
    this.lastBridgeVol = null;
  }

  bindVideoEvents() {
    this.unbindVideoEvents();
    const v = this.video;
    const on = (type, fn) => { v.addEventListener(type, fn); this.listeners.push([v, type, fn]); };
    ['play', 'playing'].forEach((ev) => on(ev, () => { this.applyDucking(true); if (!this.sourceNode) this.startSource('play'); }));
    ['pause', 'waiting', 'ended', 'seeking'].forEach((ev) => on(ev, () => this.stopSourceNode()));
    on('seeked', () => { this.applyDucking(true); if (this.currentChunk && !v.paused) this.startSource('seek'); });
    on('ratechange', () => { if (this.sourceNode && this.currentChunk && !v.paused) this.startSource('rate'); });
  }

  unbindVideoEvents() {
    while (this.listeners.length > 0) {
      const [t, ev, fn] = this.listeners.pop();
      t.removeEventListener(ev, fn);
    }
  }

  stopMedia() {
    this.loadGen += 1;
    this.chunkInflight = false;
    this.prefetchInflight = false;
    if (this.onBuffering) this.onBuffering(false);
    if (this.syncTimer) { clearInterval(this.syncTimer); this.syncTimer = null; }
    this.stopSourceNode();
    this.currentChunk = null;
    this.nextChunk = null;
  }

  fetchChunk(startByte, startSec, onDecoded, onFailed) {
    const gen = this.loadGen;
    fetchWavChunk({ url: this.audioUrl, startByte, chunkBytes: CHUNK_BYTES, sampleRate: this.requestRate })
      .then((res) => {
        if (this.loadGen !== gen || this.destroyed) return;
        if (res.totalBytes > 0) this.totalBytes = res.totalBytes;
        const parsed = parseWavPcm(res.arrayBuffer, res.sampleRate || this.requestRate);
        if (!parsed) return onFailed ? onFailed(new Error('EOF')) : undefined;
        onDecoded({ startByte: res.startByte, endByte: res.endByte, startSec, pcm: parsed.pcm, sampleRate: parsed.sampleRate, durationSec: parsed.durationSec });
      })
      .catch((err) => {
        if (this.loadGen !== gen || this.destroyed) return;
        if (onFailed) onFailed(err);
        else if (this.onError) this.onError(err ? err.message : 'Ошибка загрузки звука');
      });
  }

  loadChunkAtTime(timeSec) {
    const dur = this.getDuration();
    let startByte = 0;
    if (this.totalBytes > 0 && dur > 0 && timeSec > 0) {
      startByte = Math.floor(Math.max(0, Math.min(0.98, timeSec / dur)) * this.totalBytes);
    }
    const startSec = this.totalBytes > 0 && dur > 0 ? (startByte / this.totalBytes) * dur : 0;
    this.chunkInflight = true;
    this.nextChunk = null;
    if (this.readyNotified && this.onBuffering) this.onBuffering(true);
    this.fetchChunk(startByte, startSec, (chunk) => {
      this.chunkInflight = false;
      this.currentChunk = chunk;
      const nowTime = this.video ? this.video.currentTime || 0 : 0;
      const needJump = this.totalBytes > CHUNK_BYTES && startByte === 0 && nowTime >= chunk.durationSec - 0.2;
      if (!needJump) {
        if (this.onBuffering) this.onBuffering(false);
        if (!this.readyNotified && !this.destroyed) { this.readyNotified = true; if (this.onReady) this.onReady(); }
      }
      if (this.video && !this.video.paused && !this.sourceNode) this.startSource();
    }, (err) => {
      this.chunkInflight = false;
      if (this.onBuffering) this.onBuffering(false);
      if (err && err.message !== 'EOF' && this.onError) this.onError(err.message);
    });
  }

  prefetchNextChunk() {
    if (!this.currentChunk || this.nextChunk || this.prefetchInflight || this.chunkInflight) return;
    const nextStart = this.currentChunk.endByte + 1;
    if (this.totalBytes > 0 && nextStart >= this.totalBytes) return;
    this.prefetchInflight = true;
    this.fetchChunk(nextStart, this.currentChunk.startSec + this.currentChunk.durationSec, (chunk) => {
      this.prefetchInflight = false;
      this.nextChunk = chunk;
    }, () => { this.prefetchInflight = false; });
  }

  stopSourceNode() {
    if (!this.sourceNode) return;
    try { this.sourceNode.onended = null; } catch (_) {}
    try { if (typeof this.sourceNode.stop === 'function') this.sourceNode.stop(0); } catch (_) {}
    try { this.sourceNode.disconnect(); } catch (_) {}
    this.sourceNode = null;
  }

  checkSync() {
    if (!this.ctx || !this.video || this.video.paused || this.destroyed || !this.currentChunk) return;
    const vTime = this.video.currentTime || 0;
    if (this.currentChunk.startSec + this.currentChunk.durationSec - vTime <= PREFETCH_AHEAD_SEC) this.prefetchNextChunk();
    if (!this.sourceNode) return;
    const elapsedSec = Math.max(0, (Date.now() - this.sourceStartedAtMs) / 1000);
    const aTime = this.currentChunk.startSec + this.sourceOffsetSec + elapsedSec * this.sourceRate;
    if (Math.abs(aTime - vTime) > DRIFT_THRESHOLD_S) {
      this.driftStrikes += 1;
      if (this.driftStrikes >= 2) this.startSource('drift');
    } else {
      this.driftStrikes = 0;
    }
  }

  startSource(reason = 'auto') {
    if (!this.ctx || !this.currentChunk || !this.video || this.video.paused) return;
    if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') this.ctx.resume();
    const nowTime = this.video.currentTime || 0;
    let offset = nowTime - this.currentChunk.startSec;
    if (offset >= this.currentChunk.durationSec - 0.05 && this.nextChunk && nowTime >= this.nextChunk.startSec - 0.5 && nowTime < this.nextChunk.startSec + this.nextChunk.durationSec) {
      this.currentChunk = this.nextChunk;
      this.nextChunk = null;
      offset = nowTime - this.currentChunk.startSec;
    }
    const atTrackEof = this.totalBytes > 0 && nowTime >= this.currentChunk.startSec && this.currentChunk.endByte + 1 >= this.totalBytes;
    const minPlayableEnd = Math.max(0.01, this.currentChunk.durationSec - 0.02);
    if (offset < -0.7 || offset >= minPlayableEnd) {
      if (!atTrackEof && !this.chunkInflight) this.loadChunkAtTime(nowTime);
      return;
    }
    this.stopSourceNode();
    this.driftStrikes = 0;
    const startOffset = Math.max(0, offset);
    const rate = this.video.playbackRate || 1;
    const startSample = Math.min(this.currentChunk.pcm.length - 1, Math.floor(startOffset * this.currentChunk.sampleRate));
    const samples = buildFloat32Slice(this.currentChunk.pcm, startSample, this.translationRatio, rate);
    if (!samples) return;
    try { console.info('[VOT] startSource', reason, 'vTime=' + nowTime.toFixed(2), 'offset=' + startOffset.toFixed(2), 'ctxTime=' + this.ctx.currentTime); } catch (_) {}
    const buf = this.ctx.createBuffer(1, samples.length, this.currentChunk.sampleRate);
    buf.copyToChannel(samples, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.ctx.destination);
    src.onended = () => {
      if (this.sourceNode !== src || this.destroyed) return;
      this.sourceNode = null;
      if (this.video.paused) return;
      if (this.nextChunk) { this.currentChunk = this.nextChunk; this.nextChunk = null; this.startSource('ended'); }
      else if (!this.chunkInflight) this.loadChunkAtTime(this.video.currentTime || 0);
    };
    this.sourceStartedAtMs = Date.now();
    this.sourceOffsetSec = startOffset;
    this.sourceRate = rate;
    src.start(0);
    this.sourceNode = src;
  }
}
