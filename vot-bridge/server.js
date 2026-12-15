'use strict';

// Local HTTP bridge on TV (127.0.0.1:18770) for Yandex VOT, OAuth, and WAV PCM audio.
const http = require('http');
const https = require('https');
const urlUtil = require('url');
const qs = require('querystring');
const { execFile } = require('child_process');
const proto = require('./protocol');
const audio = require('./audio');
const volumeCtrl = require('./volume');
const qrUtil = require('./qr');
const uploader = require('./upload');

const PORT = Number(process.env.VOT_BRIDGE_PORT || 18770);
const DEFAULT_DURATION = 310;

/** Maps numeric Yandex VOT status codes to symbolic names. */
function statusName(code) {
  if (code === proto.STATUS_FINISHED) return 'finished';
  if (code === proto.STATUS_WAITING || code === proto.STATUS_LONG_WAITING || code === proto.STATUS_PART_CONTENT) return 'waiting';
  if (code === proto.STATUS_AUDIO_REQUESTED) return 'audio_requested';
  if (code === proto.STATUS_SESSION_REQUIRED) return 'session_required';
  return 'failed';
}

/** Ensures a valid cached Yandex VOT session secret key. */
function ensureSession() {
  const s = proto.getSessionState();
  const nowSec = Math.floor(Date.now() / 1000);
  if (s.secretKey && nowSec < s.expiresAt) return Promise.resolve(s);
  const inflight = proto.getSessionPromise();
  if (inflight) return inflight;

  const uuid = proto.generateUuid();
  const body = proto.encodeSessionRequest(uuid, proto.VOT_MODULE);
  const hdrs = {
    'Content-Type': 'application/x-protobuf',
    Accept: 'application/x-protobuf',
    'User-Agent': proto.USER_AGENT,
    'Vtrans-Signature': proto.hmacHex(body)
  };
  const p = proto.postWorker('/session/create', body, hdrs).then(
    (buf) => {
      proto.setSessionPromise(null);
      const dec = proto.decodeProto(buf, true);
      if (!dec.secretKey) throw new Error('Empty VOT session secretKey');
      const exp = dec.expires > 0 ? dec.expires : 3600;
      const next = { uuid, secretKey: dec.secretKey, expiresAt: Math.floor(Date.now() / 1000) + Math.max(1, exp - 60) };
      proto.setSessionState(next);
      return next;
    },
    (err) => { proto.setSessionPromise(null); throw err; }
  );
  proto.setSessionPromise(p);
  return p;
}

/** Sends one signed `/video-translation/translate` call through the worker. */
async function callTranslate(opts) {
  const s = await ensureSession();
  const reqPath = '/video-translation/translate';
  const body = proto.encodeTranslationRequest({
    url: 'https://youtu.be/' + opts.videoId,
    firstRequest: opts.firstRequest !== false,
    duration: opts.duration > 0 ? opts.duration : DEFAULT_DURATION,
    language: !opts.sourceLang || opts.sourceLang === 'auto' ? '' : opts.sourceLang,
    responseLanguage: opts.lang || 'ru',
    videoTitle: opts.videoTitle || '',
    useLiveVoices: Boolean(opts.liveVoices)
  });
  const tokenData = s.uuid + ':' + reqPath + ':' + proto.COMPONENT_VERSION;
  const hdrs = {
    Accept: 'application/x-protobuf',
    'Accept-Language': 'en',
    'Content-Type': 'application/x-protobuf',
    'User-Agent': proto.USER_AGENT,
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    'Vtrans-Signature': proto.hmacHex(body),
    'Sec-Vtrans-Token': proto.hmacHex(tokenData) + ':' + tokenData,
    'Sec-Vtrans-Sk': s.secretKey
  };
  if (opts.liveVoices && opts.oauthToken) hdrs.Authorization = 'OAuth ' + opts.oauthToken;
  const resBuf = await proto.postWorker(reqPath, body, hdrs);
  return proto.decodeProto(resBuf, false);
}

/** Resolves translation status, handles session expiry, live fallback, and S3 byte size. */
async function handleTranslate(opts) {
  const videoId = String(opts.videoId || '').trim();
  if (!videoId) throw new Error('Missing videoId');
  const lang = String(opts.lang || 'ru').trim() || 'ru';
  const targetLang = uploader.normalizeLangCode(lang);
  const wantLive = Boolean(opts.liveVoices);
  const oauthToken = String(opts.oauthToken || '').trim();
  const effectiveLive = wantLive && Boolean(oauthToken);
  const cacheKey = [videoId, lang, wantLive ? 1 : 0, effectiveLive ? 1 : 0].join('|');

  if (opts.firstRequest !== false) {
    let detectedLang = uploader.normalizeLangCode(opts.audioLang || '');
    if (!detectedLang) {
      detectedLang = await uploader.detectVideoAudioLanguage(videoId).catch(() => '');
    }
    if (detectedLang && targetLang && detectedLang === targetLang) {
      console.log('[vot-bridge] translate', videoId, 'status=same_language', 'src=' + detectedLang, 'target=' + targetLang);
      return {
        status: 'same_language',
        statusCode: -2,
        url: '',
        duration: 0,
        isLivelyVoice: false,
        remainingTime: -1,
        translationId: '',
        language: detectedLang,
        totalBytes: 0,
        message: '',
        fallbackToStandard: false
      };
    }
  }

  const cached = proto.translationCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < proto.CACHE_TTL_MS) return cached.data;

  let res = await callTranslate({ videoId, lang, liveVoices: effectiveLive, oauthToken, duration: opts.duration, videoTitle: opts.videoTitle, firstRequest: opts.firstRequest });
  if (res.status === proto.STATUS_SESSION_REQUIRED) {
    proto.resetSession();
    res = await callTranslate({ videoId, lang, liveVoices: effectiveLive, oauthToken, duration: opts.duration, videoTitle: opts.videoTitle, firstRequest: opts.firstRequest });
  }
  let fallbackToStandard = false;
  if (effectiveLive && (res.status === proto.STATUS_FAILED || res.status === proto.STATUS_SESSION_REQUIRED)) {
    fallbackToStandard = true;
    res = await callTranslate({ videoId, lang, liveVoices: false, oauthToken: '', duration: opts.duration, videoTitle: opts.videoTitle, firstRequest: opts.firstRequest });
  }
  if (res.language && targetLang && uploader.normalizeLangCode(res.language) === targetLang &&
      (res.status !== proto.STATUS_FAILED || /не требуется|совпада/i.test(res.message || ''))) {
    console.log('[vot-bridge] translate', videoId, 'status=same_language(yandex)', 'src=' + res.language, 'target=' + targetLang);
    return {
      status: 'same_language',
      statusCode: -2,
      url: '',
      duration: 0,
      isLivelyVoice: false,
      remainingTime: -1,
      translationId: '',
      language: res.language,
      totalBytes: 0,
      message: '',
      fallbackToStandard: false
    };
  }
  let totalBytes = 0;
  if (res.status === proto.STATUS_FINISHED && res.url) {
    try { totalBytes = await audio.probeTotalBytes(res.url); } catch (e) { totalBytes = 0; }
  }
  const out = {
    status: statusName(res.status),
    statusCode: res.status,
    url: res.url,
    duration: res.duration,
    isLivelyVoice: res.isLivelyVoice,
    remainingTime: res.remainingTime,
    translationId: res.translationId || '',
    language: res.language || '',
    totalBytes,
    message: res.message,
    fallbackToStandard
  };
  if (out.status !== 'finished') {
    console.log('[vot-bridge] translate', videoId, 'status=' + out.status + '(' + out.statusCode + ')', 'tid=' + out.translationId, 'rem=' + out.remainingTime, 'fb=' + fallbackToStandard, out.message || '');
  }
  if (out.status === 'finished' && out.url) {
    proto.translationCache.set(cacheKey, { data: out, ts: Date.now() });
    if (proto.translationCache.size > 30) proto.translationCache.delete(proto.translationCache.keys().next().value);
  }
  return out;
}

/** Sends a JSON response with CORS headers. */
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

/** Reads JSON request body up to 256 KB. */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > 262144) { req.destroy(); return reject(new Error('Body too large')); }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

/** Performs an HTTPS JSON/form request for Yandex OAuth endpoints. */
function httpsRequest(hostname, reqPath, method, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname, port: 443, path: reqPath, method, headers, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.abort(); reject(new Error('OAuth timeout')); });
    req.on('error', reject);
    if (bodyStr) req.end(bodyStr); else req.end();
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'X-Vot-Start-Byte, X-Vot-End-Byte, X-Vot-Total-Bytes, X-Vot-Duration-Sec, X-Vot-Sample-Rate');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const parsed = urlUtil.parse(req.url, true);
  try {
    if (req.method === 'GET' && parsed.pathname === '/health') {
      return sendJson(res, 200, { ok: true, version: '1.0.0' });
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/cache/clear') {
      proto.clearCache();
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/translate') {
      const data = await readJson(req);
      return sendJson(res, 200, await handleTranslate(data));
    }
    if (req.method === 'GET' && parsed.pathname === '/vot/audio-wav') {
      const mp3Url = String(parsed.query.url || '');
      if (!mp3Url || mp3Url.indexOf('https://') !== 0) return sendJson(res, 400, { error: 'Invalid url' });
      const chunk = await audio.fetchWavChunk({ url: mp3Url, startByte: parsed.query.startByte, chunkBytes: parsed.query.chunkBytes, sampleRate: parsed.query.rate });
      res.writeHead(200, {
        'Content-Type': 'audio/wav',
        'Content-Length': chunk.wavBuffer.length,
        'Cache-Control': 'no-store',
        'X-Vot-Start-Byte': String(chunk.startByte),
        'X-Vot-End-Byte': String(chunk.endByte),
        'X-Vot-Total-Bytes': String(chunk.totalBytes),
        'X-Vot-Duration-Sec': chunk.durationSec.toFixed(4),
        'X-Vot-Sample-Rate': String(chunk.sampleRate || audio.SAMPLE_RATE)
      });
      return res.end(chunk.wavBuffer);
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/oauth/token') {
      const d = await readJson(req);
      const form = qs.stringify({ grant_type: 'authorization_code', code: d.code || '', client_id: d.clientId || '', redirect_uri: d.redirectUri || '', code_verifier: d.codeVerifier || '' });
      const r = await httpsRequest('oauth.yandex.ru', '/token', 'POST', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(form) }, form);
      res.writeHead(r.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(r.text);
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/oauth/info') {
      const d = await readJson(req);
      const r = await httpsRequest('login.yandex.ru', '/info?format=json', 'GET', { Authorization: 'OAuth ' + (d.token || '') });
      res.writeHead(r.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(r.text);
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/toast') {
      const d = await readJson(req);
      try {
        execFile('/usr/bin/luna-send', ['-n', '1', 'luna://com.webos.notification/createToast', JSON.stringify({ message: String(d.message || '') })], () => {});
      } catch (_) {}
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/video-volume') {
      const d = await readJson(req);
      return sendJson(res, 200, await volumeCtrl.setVideoVolume(d.volume));
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/qr-png') {
      const d = await readJson(req);
      return sendJson(res, 200, qrUtil.encodeRgbaPngDataUrl(d.size, d.bits, d.scale, d.margin));
    }
    if (req.method === 'POST' && parsed.pathname === '/vot/upload-audio') {
      req.setTimeout(180000);
      res.setTimeout(180000);
      const d = await readJson(req);
      return sendJson(res, 200, await uploader.uploadAudio({
        videoId: d.videoId,
        translationId: d.translationId,
        audioUrl: d.audioUrl,
        oauthToken: d.oauthToken,
        userAgent: d.userAgent,
        ensureSession: ensureSession
      }));
    }
    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { error: err && err.message ? err.message : 'Internal error' });
  }
});

if (require.main === module) {
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.log('[vot-bridge] port already in use, reusing existing bridge');
      process.exit(0);
    }
    console.error('[vot-bridge] server error:', err);
    process.exit(1);
  });
  server.listen(PORT, '127.0.0.1', () => console.log('[vot-bridge] listening on 127.0.0.1:' + PORT));
  const parentPid = Number(process.env.VOT_PARENT_PID || 0);
  if (parentPid > 1) {
    const watcher = setInterval(() => {
      try {
        process.kill(parentPid, 0);
      } catch (_) {
        clearInterval(watcher);
        server.close(() => process.exit(0));
        const safety = setTimeout(() => process.exit(0), 1000);
        if (typeof safety.unref === 'function') safety.unref();
      }
    }, 5000);
    if (typeof watcher.unref === 'function') watcher.unref();
  }
}

module.exports = { server, handleTranslate, statusName };
