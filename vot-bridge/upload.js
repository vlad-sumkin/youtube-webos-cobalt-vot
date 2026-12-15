'use strict';

// Node 8 compatible YouTube audio range fetcher & Yandex VOT partial audio uploader.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const urlUtil = require('url');
const proto = require('./protocol');

const CHUNK_SIZE = 5295308; // ~5 MB per Yandex VOT partial audio chunk
const MAX_UPLOAD_BYTES = 60 * 1024 * 1024;
const AUDIO_TIMEOUT_MS = 45000;
const INNERTUBE_TIMEOUT_MS = 12000;
const VISITOR_TTL_MS = 30 * 60 * 1000;
const CPN_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_';

const VISIONOS_CLIENTS = [
  {
    name: 'VISIONOS_1_03',
    ctx: { clientName: 'VISIONOS', clientVersion: '1.03', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1', osName: 'visionOS', osVersion: '26.6.1', hl: 'en', gl: 'US' },
    ua: 'com.google.visionosyoutube/1.03 (RealityDevice17,1; U; CPU visionOS 26_6_1 like Mac OS X; en_US) gzip'
  },
  {
    name: 'VISIONOS_1_02',
    ctx: { clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice14,1', osName: 'visionOS', osVersion: '26.6.1', hl: 'en', gl: 'US' },
    ua: 'com.google.visionosyoutube/1.02 (RealityDevice14,1; U; CPU visionOS 26_6_1 like Mac OS X; en_US) gzip'
  },
  {
    name: 'VISIONOS_1_06',
    ctx: { clientName: 'VISIONOS', clientVersion: '1.06', deviceMake: 'Apple', deviceModel: 'RealityDevice14,1', osName: 'visionOS', osVersion: '27.2', hl: 'en', gl: 'US' },
    ua: 'com.google.visionosyoutube/1.06 (RealityDevice14,1; U; CPU visionOS 27_2 like Mac OS X; en_US) gzip'
  }
];

const inFlight = new Map();
const completedKeys = new Set();
const visitorCache = new Map();
const audioLangCache = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseClen(rawUrl) {
  const m = /[?&]clen=(\d+)/i.exec(String(rawUrl || ''));
  return m ? Number(m[1]) : 0;
}

/** Appends a random 16-char cpn query parameter unless already present. */
function addCpn(rawUrl) {
  const u = String(rawUrl || '');
  if (!u || /[?&]cpn=/i.test(u)) return u;
  const rnd = crypto.randomBytes(16);
  let cpn = '';
  for (let i = 0; i < 16; i += 1) cpn += CPN_CHARS[rnd[i] & 63];
  return u + (u.indexOf('?') !== -1 ? '&' : '?') + 'cpn=' + cpn;
}

function scoreFormat(f) {
  const mime = String(f.mimeType || '').toLowerCase();
  const track = f.audioTrack;
  const trackId = track && track.id ? String(track.id) : '';
  const trackName = track && track.displayName ? String(track.displayName) : '';
  const origRank = !track || /\.4$/i.test(trackId) || /original/i.test(trackName) ? 0 : 1;
  const drcRank = f.isDrc ? 1 : 0;
  const isOpus = mime.indexOf('audio/webm') === 0 || mime.indexOf('opus') !== -1;
  const isMp4 = mime.indexOf('audio/mp4') === 0;
  const containerRank = isOpus ? 0 : (isMp4 ? 1 : 2);
  const br = Number(f.bitrate) > 0 ? Number(f.bitrate) : 999999999;
  const lowBrRank = br >= 40000 ? 0 : 1;
  return [origRank, drcRank, containerRank, lowBrRank, br];
}

function compareScores(a, b) {
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** Picks up to 3 direct original audio candidates (opus >= 40kbps first, then mp4). */
function selectAudioCandidates(adaptiveFormats) {
  if (!Array.isArray(adaptiveFormats)) return [];
  const valid = adaptiveFormats.filter((f) => {
    const mime = String((f && f.mimeType) || '').toLowerCase();
    return f && typeof f.url === 'string' && f.url.indexOf('https://') === 0 && mime.indexOf('audio/') === 0;
  });
  if (valid.length === 0) return [];
  const hasNonDub = valid.some((f) => !(f.audioTrack && f.audioTrack.isAutoDubbed === true));
  const pool = hasNonDub ? valid.filter((f) => !(f.audioTrack && f.audioTrack.isAutoDubbed === true)) : valid;
  const scored = pool.map((f) => ({ f: f, score: scoreFormat(f), mime: String(f.mimeType || '').toLowerCase() }));
  scored.sort((x, y) => compareScores(x.score, y.score));

  const out = [];
  const seen = new Set();
  const pushFormat = (item) => {
    if (!item || seen.has(item.f.url)) return;
    seen.add(item.f.url);
    out.push({
      url: item.f.url,
      itag: Number(item.f.itag) || 0,
      mimeType: String(item.f.mimeType || ''),
      bitrate: Number(item.f.bitrate) || 0,
      contentLength: Number(item.f.contentLength) || 0
    });
  };
  pushFormat(scored.find((x) => x.mime.indexOf('audio/webm') === 0 || x.mime.indexOf('opus') !== -1));
  pushFormat(scored.find((x) => x.mime.indexOf('audio/mp4') === 0));
  for (let i = 0; i < scored.length && out.length < 3; i += 1) pushFormat(scored[i]);
  return out;
}

function encodeWorkerBinaryEnvelope(headers, bodyBuf) {
  const parts = ['{"headers":', JSON.stringify(headers), ',"body":['];
  let chunk = '';
  for (let i = 0; i < bodyBuf.length; i += 1) {
    if (i > 0) chunk += ',';
    chunk += String(bodyBuf[i]);
    if (chunk.length >= 16384) {
      parts.push(chunk);
      chunk = '';
    }
  }
  if (chunk) parts.push(chunk);
  parts.push(']}');
  return parts.join('');
}

function innertubePostJson(reqPath, bodyObj, headers) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const req = https.request({
      hostname: 'www.youtube.com',
      port: 443,
      path: reqPath,
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, headers),
      timeout: INNERTUBE_TIMEOUT_MS
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('Innertube HTTP ' + res.statusCode));
        }
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error('Invalid Innertube JSON')); }
      });
    });
    req.setTimeout(INNERTUBE_TIMEOUT_MS, () => { req.abort(); reject(new Error('Innertube timeout')); });
    req.on('error', reject);
    req.end(payload);
  });
}

async function fetchVisitorId(client, forceRefresh) {
  const cached = !forceRefresh ? visitorCache.get(client.name) : null;
  if (cached && Date.now() - cached.ts < VISITOR_TTL_MS) return cached.id;
  const data = await innertubePostJson(
    '/youtubei/v1/visitor_id?prettyPrint=false',
    { context: { client: client.ctx } },
    { 'User-Agent': client.ua }
  );
  const id = String((data && data.responseContext && data.responseContext.visitorData) || '');
  if (id) visitorCache.set(client.name, { id: id, ts: Date.now() });
  return id;
}

async function fetchInnertubePlayer(videoId, client) {
  let vd = await fetchVisitorId(client, false).catch(() => '');
  for (let pass = 0; pass <= 1; pass += 1) {
    const ctx = Object.assign({}, client.ctx);
    if (vd) ctx.visitorData = vd;
    const hdrs = { 'User-Agent': client.ua };
    if (vd) hdrs['X-Goog-Visitor-Id'] = vd;
    const data = await innertubePostJson('/youtubei/v1/player?prettyPrint=false', {
      videoId: videoId,
      context: { client: ctx },
      contentCheckOk: true,
      racyCheckOk: true
    }, hdrs);
    const st = data && data.playabilityStatus && data.playabilityStatus.status;
    if (st === 'LOGIN_REQUIRED' && pass === 0) {
      vd = await fetchVisitorId(client, true).catch(() => '');
      continue;
    }
    return data;
  }
  return null;
}

async function fetchInnertubeAudioCandidates(videoId, client) {
  const data = await fetchInnertubePlayer(videoId, client);
  const formats = (data && data.streamingData && data.streamingData.adaptiveFormats) || [];
  return selectAudioCandidates(formats);
}

/** Normalizes locale/track codes such as 'ru-RU.4' or 'en_US' to ISO 639-1 lowercase. */
function normalizeLangCode(code) {
  const s = String(code || '').trim().toLowerCase();
  if (!s) return '';
  const base = s.split('.')[0].split('-')[0].split('_')[0];
  if (base === 'iw') return 'he';
  if (base === 'in') return 'id';
  if (base === 'jw') return 'jv';
  return base;
}

/** Extracts original audio track language from a YouTube player JSON response. */
function detectAudioLangFromPlayer(playerJson) {
  if (!playerJson || typeof playerJson !== 'object') return '';
  const af = (playerJson.streamingData && playerJson.streamingData.adaptiveFormats) || [];
  const tracks = [];
  for (let i = 0; i < af.length; i += 1) {
    const f = af[i];
    if (f && f.audioTrack && f.audioTrack.id) tracks.push(f.audioTrack);
  }
  if (tracks.length > 0) {
    let picked = tracks.find((t) => /\.4$/i.test(String(t.id)) || /original|оригинальн/i.test(String(t.displayName || '')));
    if (!picked) picked = tracks.find((t) => t.audioIsDefault === true && t.isAutoDubbed !== true);
    if (picked && picked.id) return normalizeLangCode(picked.id);
  }
  const captions = (playerJson.captions && playerJson.captions.playerCaptionsTracklistRenderer && playerJson.captions.playerCaptionsTracklistRenderer.captionTracks) || [];
  const asrLangs = new Set();
  for (let i = 0; i < captions.length; i += 1) {
    const c = captions[i];
    if (c && c.kind === 'asr' && c.languageCode) {
      const code = normalizeLangCode(c.languageCode);
      if (code) asrLangs.add(code);
    }
  }
  if (asrLangs.size === 1) return Array.from(asrLangs)[0];
  return '';
}

/** Detects and caches original audio language for a YouTube video ID. */
async function detectVideoAudioLanguage(videoId) {
  const id = String(videoId || '').trim();
  if (!id) return '';
  const cached = audioLangCache.get(id);
  if (cached && Date.now() - cached.ts < VISITOR_TTL_MS) return cached.lang;
  for (let i = 0; i < VISIONOS_CLIENTS.length; i += 1) {
    try {
      const data = await fetchInnertubePlayer(id, VISIONOS_CLIENTS[i]);
      if (data && data.streamingData) {
        const lang = detectAudioLangFromPlayer(data);
        audioLangCache.set(id, { lang: lang, ts: Date.now() });
        if (audioLangCache.size > 60) audioLangCache.delete(audioLangCache.keys().next().value);
        return lang;
      }
    } catch (_) {}
  }
  return '';
}

function downloadRange(targetUrl, start, end, userAgent, hops) {
  const left = typeof hops === 'number' ? hops : 5;
  return new Promise((resolve, reject) => {
    const u = urlUtil.parse(targetUrl);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.path,
      method: 'GET',
      headers: {
        'User-Agent': userAgent || proto.USER_AGENT,
        Range: 'bytes=' + start + '-' + end
      },
      timeout: AUDIO_TIMEOUT_MS
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
        res.resume();
        const nextUrl = urlUtil.resolve(targetUrl, res.headers.location);
        return downloadRange(nextUrl, start, end, userAgent, left - 1).then(resolve, reject);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('Audio download HTTP ' + res.statusCode));
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, buffer: buffer });
      });
    });
    req.setTimeout(AUDIO_TIMEOUT_MS, () => { req.abort(); reject(new Error('Audio download timeout')); });
    req.on('error', reject);
    req.end();
  });
}

async function resolveAudioSize(audioUrl, userAgent) {
  const byClen = parseClen(audioUrl);
  if (byClen > 0) return byClen;
  const probe = await downloadRange(audioUrl, 0, 0, userAgent);
  const cr = String((probe.headers && probe.headers['content-range']) || '');
  const m = /\/(\d+)/.exec(cr);
  if (m) return Number(m[1]);
  const cl = Number((probe.headers && probe.headers['content-length']) || 0);
  return cl > 0 ? cl : 0;
}

async function downloadToTempFile(audioUrl, userAgent, hintedSize, videoId) {
  const size = parseClen(audioUrl) || (Number(hintedSize) > 0 ? Number(hintedSize) : 0) || (await resolveAudioSize(audioUrl, userAgent));
  if (!size || size <= 0 || size > MAX_UPLOAD_BYTES) {
    throw new Error('Unsupported audio size: ' + size);
  }
  const safeId = String(videoId || 'video').replace(/[^a-zA-Z0-9_-]/g, '');
  const tmpPath = path.join(os.tmpdir(), 'vot-upload-' + safeId + '-' + crypto.randomBytes(4).toString('hex') + '.audio');
  const parts = Math.ceil(size / CHUNK_SIZE);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w');
    for (let i = 0; i < parts; i += 1) {
      const start = i * CHUNK_SIZE;
      const end = Math.min(size - 1, start + CHUNK_SIZE - 1);
      const expected = end - start + 1;
      const dl = await downloadRange(audioUrl, start, end, userAgent);
      if (!dl.buffer || dl.buffer.length !== expected) {
        throw new Error('Incomplete audio chunk: ' + (dl.buffer ? dl.buffer.length : 0) + '/' + expected);
      }
      fs.writeSync(fd, dl.buffer, 0, dl.buffer.length);
    }
    fs.closeSync(fd);
    fd = null;
    return { tmpPath: tmpPath, size: size, parts: parts };
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

async function sendAudioPut(ensureSession, bodyBuf) {
  const reqPath = '/video-translation/audio';
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      const s = await ensureSession();
      const td = s.uuid + ':' + reqPath + ':' + proto.COMPONENT_VERSION;
      const hdrs = {
        Accept: 'application/x-protobuf',
        'Accept-Language': 'en',
        'Content-Type': 'application/x-protobuf',
        'User-Agent': proto.USER_AGENT,
        Pragma: 'no-cache',
        'Cache-Control': 'no-cache',
        'Vtrans-Signature': proto.hmacHex(bodyBuf),
        'Sec-Vtrans-Token': proto.hmacHex(td) + ':' + td,
        'Sec-Vtrans-Sk': s.secretKey
      };
      const payload = encodeWorkerBinaryEnvelope(hdrs, bodyBuf);
      await proto.requestWorker('PUT', reqPath, payload, AUDIO_TIMEOUT_MS);
      return true;
    } catch (err) {
      if (attempt === 2) throw err;
      await sleep(1500);
    }
  }
  return false;
}

async function uploadTempFile(tmpPath, size, parts, opts) {
  const videoUrl = 'https://youtu.be/' + opts.videoId;
  const fileId = 'random-web_mse_proxy-' + proto.generateUuid();
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'r');
    for (let i = 0; i < parts; i += 1) {
      const offset = i * CHUNK_SIZE;
      const len = Math.min(CHUNK_SIZE, size - offset);
      const buf = Buffer.allocUnsafe(len);
      let readTotal = 0;
      while (readTotal < len) {
        const n = fs.readSync(fd, buf, readTotal, len - readTotal, offset + readTotal);
        if (n <= 0) throw new Error('Unexpected EOF reading temp audio');
        readTotal += n;
      }
      const amount = i === parts - 1 ? parts : 0;
      const chunkBuf = proto.encodePartialAudioRequest(
        opts.translationId, videoUrl, fileId, amount, 1, i, buf
      );
      await sendAudioPut(opts.ensureSession, chunkBuf);
    }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
  }
}

async function sendFallbackEmpty(ensureSession, videoUrl, translationId) {
  try {
    const failPayload = JSON.stringify({
      headers: { 'Content-Type': 'application/json', 'User-Agent': proto.USER_AGENT },
      body: { video_url: videoUrl }
    });
    await proto.requestWorker('POST', '/video-translation/fail-audio-js', failPayload, 10000);
  } catch (_) {}
  try {
    const bodyBuf = proto.encodeEmptyAudioRequest(translationId, videoUrl);
    await sendAudioPut(ensureSession, bodyBuf);
  } catch (_) {}
}

async function doUpload(opts) {
  const videoUrl = 'https://youtu.be/' + opts.videoId;
  const nativeUrl = String(opts.audioUrl || '');
  console.log('[vot-bridge] upload-audio start', opts.videoId, 'tid=' + opts.translationId, nativeUrl ? 'hasUrl' : 'noUrl');
  let dl = null;
  let sourceName = '';
  let lastErr = '';

  if (nativeUrl.indexOf('https://') === 0) {
    try {
      dl = await downloadToTempFile(nativeUrl, opts.userAgent, 0, opts.videoId);
      sourceName = 'native';
    } catch (err) {
      lastErr = err && err.message ? err.message : String(err);
    }
  }

  for (let cIdx = 0; !dl && cIdx < VISIONOS_CLIENTS.length; cIdx += 1) {
    const client = VISIONOS_CLIENTS[cIdx];
    try {
      const cands = await fetchInnertubeAudioCandidates(opts.videoId, client);
      if (cands.length === 0) lastErr = client.name + ': no audio formats';
      for (let j = 0; !dl && j < cands.length; j += 1) {
        const cand = cands[j];
        try {
          dl = await downloadToTempFile(addCpn(cand.url), client.ua, cand.contentLength, opts.videoId);
          sourceName = client.name + '/itag=' + cand.itag;
        } catch (err) {
          lastErr = err && err.message ? err.message : String(err);
          if (lastErr.indexOf('403') !== -1) visitorCache.delete(client.name);
        }
      }
    } catch (err) {
      lastErr = err && err.message ? err.message : String(err);
    }
  }

  if (!dl) {
    console.log('[vot-bridge] upload-audio err', opts.videoId, lastErr || 'Missing audio URL');
    await sendFallbackEmpty(opts.ensureSession, videoUrl, opts.translationId);
    return { ok: false, uploaded: false, fallbackSent: true, error: lastErr || 'Missing audio URL' };
  }

  try {
    await uploadTempFile(dl.tmpPath, dl.size, dl.parts, opts);
    console.log('[vot-bridge] upload-audio ok', opts.videoId, 'src=' + sourceName, 'parts=' + dl.parts, 'bytes=' + dl.size);
    return { ok: true, uploaded: true, parts: dl.parts, bytes: dl.size, source: sourceName };
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.log('[vot-bridge] upload-audio put-err', opts.videoId, msg);
    return { ok: false, uploaded: false, fallbackSent: false, error: msg };
  }
}

/** Downloads and uploads source audio chunks once per (videoId, translationId). */
async function uploadAudio(opts) {
  const videoId = String((opts && opts.videoId) || '').trim();
  const translationId = String((opts && opts.translationId) || '').trim();
  if (!videoId || !translationId) {
    return { ok: false, uploaded: false, fallbackSent: false, error: 'Missing videoId or translationId' };
  }
  const key = videoId + '#' + translationId;
  if (completedKeys.has(key)) return { ok: true, uploaded: true, deduplicated: true };
  if (inFlight.has(key)) return inFlight.get(key);

  const p = doUpload(Object.assign({}, opts, { videoId: videoId, translationId: translationId })).then(
    (res) => {
      inFlight.delete(key);
      if (res.uploaded) {
        completedKeys.add(key);
        if (completedKeys.size > 30) completedKeys.delete(completedKeys.values().next().value);
      }
      return res;
    },
    (err) => {
      inFlight.delete(key);
      return { ok: false, uploaded: false, fallbackSent: false, error: err && err.message ? err.message : String(err) };
    }
  );
  inFlight.set(key, p);
  return p;
}

module.exports = {
  uploadAudio,
  parseClen,
  selectAudioCandidates,
  addCpn,
  normalizeLangCode,
  detectAudioLangFromPlayer,
  detectVideoAudioLanguage
};
