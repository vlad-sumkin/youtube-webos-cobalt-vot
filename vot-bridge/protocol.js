'use strict';

// Node 8 compatible Yandex VOT protobuf and HTTPS worker client.
const crypto = require('crypto');
const https = require('https');

const WORKER_HOST = 'vot-worker.vtrans.eu.cc';
const HMAC_KEY = 'bt8xH3VOlb4mqf0nqAibnDOoiPlXsisf';
const COMPONENT_VERSION = '26.8.1.1024';
const VOT_MODULE = 'video-translation';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 YaBrowser/26.8.0.0 Safari/537.36';

const STATUS_FAILED = 0;
const STATUS_FINISHED = 1;
const STATUS_WAITING = 2;
const STATUS_LONG_WAITING = 3;
const STATUS_PART_CONTENT = 5;
const STATUS_AUDIO_REQUESTED = 6;
const STATUS_SESSION_REQUIRED = 7;

const CACHE_TTL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;

let session = { uuid: '', secretKey: '', expiresAt: 0 };
let sessionPromise = null;
const translationCache = new Map();

/** Generates a 32-char lowercase hex UUID. */
function generateUuid() {
  return crypto.randomBytes(16).toString('hex');
}

/** Computes lowercase HMAC-SHA256 hex digest over string or Buffer. */
function hmacHex(data) {
  return crypto.createHmac('sha256', HMAC_KEY).update(data).digest('hex');
}

/** Encodes a protobuf varint into array `out`. */
function writeVarint(out, value) {
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

/** Encodes raw Buffer/byte array field. */
function writeBytes(out, field, buf) {
  writeVarint(out, (field << 3) | 2);
  writeVarint(out, buf.length);
  for (let i = 0; i < buf.length; i += 1) out.push(buf[i]);
}

/** Encodes a protobuf string field. */
function writeString(out, field, str) {
  const buf = Buffer.from(String(str), 'utf8');
  writeVarint(out, (field << 3) | 2);
  writeVarint(out, buf.length);
  for (let i = 0; i < buf.length; i += 1) out.push(buf[i]);
}

/** Encodes a protobuf varint (bool/int32) field. */
function writeInt(out, field, value) {
  writeVarint(out, field << 3);
  writeVarint(out, value);
}

/** Encodes a protobuf little-endian float64 field. */
function writeDouble(out, field, value) {
  writeVarint(out, (field << 3) | 1);
  const b = Buffer.allocUnsafe(8);
  b.writeDoubleLE(Number(value) || 0, 0);
  for (let i = 0; i < 8; i += 1) out.push(b[i]);
}

/** Reads an unsigned 32-bit varint from Buffer `buf` at `pos`. */
function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  let p = pos;
  while (p < buf.length && shift < 64) {
    const b = buf[p++];
    if (shift < 32) result = (result | ((b & 0x7f) << shift)) >>> 0;
    if ((b & 0x80) === 0) return [result, p];
    shift += 7;
  }
  throw new Error('Truncated protobuf varint');
}

/** Encodes a session creation protobuf payload. */
function encodeSessionRequest(uuid, moduleName) {
  const out = [];
  writeString(out, 1, uuid);
  writeString(out, 2, moduleName);
  return Buffer.from(out);
}

/** Encodes a translation request protobuf payload. */
function encodeTranslationRequest(opts) {
  const out = [];
  writeString(out, 3, opts.url);
  writeInt(out, 5, opts.firstRequest ? 1 : 0);
  writeDouble(out, 6, opts.duration);
  writeInt(out, 7, 1);
  writeString(out, 8, opts.language || '');
  writeInt(out, 9, 0);
  writeInt(out, 10, 0);
  writeString(out, 14, opts.responseLanguage || 'ru');
  writeInt(out, 15, 1);
  writeInt(out, 16, 2);
  writeInt(out, 18, opts.useLiveVoices ? 1 : 0);
  if (opts.videoTitle) writeString(out, 19, opts.videoTitle);
  return Buffer.from(out);
}

/** Encodes empty audio fallback request for `/video-translation/audio`. */
function encodeEmptyAudioRequest(translationId, url) {
  const audioInfo = [];
  writeString(audioInfo, 1, 'web_api_get_all_generating_urls_data_from_iframe');
  const out = [];
  writeString(out, 1, translationId);
  writeString(out, 2, url);
  writeBytes(out, 6, audioInfo);
  return Buffer.from(out);
}

/** Encodes a partial audio chunk upload protobuf for `/video-translation/audio`. */
function encodePartialAudioRequest(translationId, url, fileId, audioPartsLength, version, chunkId, audioData) {
  const partialBuf = [];
  writeInt(partialBuf, 1, chunkId);
  if (audioData && audioData.length > 0) writeBytes(partialBuf, 2, audioData);

  const partialInfo = [];
  writeBytes(partialInfo, 1, partialBuf);
  writeInt(partialInfo, 2, audioPartsLength);
  writeString(partialInfo, 3, fileId);
  writeInt(partialInfo, 4, version);

  const out = [];
  writeString(out, 1, translationId);
  writeString(out, 2, url);
  writeBytes(out, 4, partialInfo);
  return Buffer.from(out);
}

/** Decodes a protobuf buffer into session or translation fields. */
function decodeProto(buf, isSession) {
  const res = isSession
    ? { secretKey: '', expires: 0 }
    : { url: '', duration: 0, status: 0, remainingTime: -1, translationId: '', language: '', message: '', isLivelyVoice: false };
  let p = 0;
  while (p < buf.length) {
    const tr = readVarint(buf, p);
    p = tr[1];
    const fn = tr[0] >>> 3;
    const wt = tr[0] & 7;
    if (wt === 2) {
      const lr = readVarint(buf, p);
      p = lr[1];
      const str = buf.toString('utf8', p, p + lr[0]);
      p += lr[0];
      if (isSession && fn === 1) res.secretKey = str;
      else if (!isSession && fn === 1) res.url = str;
      else if (!isSession && fn === 7) res.translationId = str;
      else if (!isSession && fn === 8) res.language = str;
      else if (!isSession && fn === 9) res.message = str;
    } else if (wt === 1) {
      if (!isSession && fn === 2 && p + 8 <= buf.length) res.duration = buf.readDoubleLE(p);
      p += 8;
    } else if (wt === 0) {
      const vr = readVarint(buf, p);
      p = vr[1];
      if (isSession && fn === 2) res.expires = vr[0];
      else if (!isSession && fn === 4) res.status = vr[0];
      else if (!isSession && fn === 5) res.remainingTime = vr[0];
      else if (!isSession && fn === 10) res.isLivelyVoice = vr[0] === 1;
    } else if (wt === 5) {
      p += 4;
    } else {
      throw new Error('Bad protobuf wireType: ' + wt);
    }
  }
  return res;
}

/** Sends a worker HTTP request (POST/PUT) with pre-serialized JSON payload string. */
function requestWorker(method, reqPath, payloadStr, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: WORKER_HOST,
        port: 443,
        path: reqPath,
        method: method || 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payloadStr) },
        timeout: timeoutMs || REQUEST_TIMEOUT_MS
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error('VOT HTTP ' + res.statusCode));
          }
          resolve(raw);
        });
      }
    );
    req.on('timeout', () => { req.abort(); reject(new Error('VOT request timed out')); });
    req.on('error', reject);
    req.end(payloadStr);
  });
}

/** Sends a worker POST request wrapping protobuf bytes in JSON. */
function postWorker(reqPath, bodyBuf, headers) {
  const payload = JSON.stringify({ headers, body: Array.from(bodyBuf) });
  return requestWorker('POST', reqPath, payload, REQUEST_TIMEOUT_MS);
}

module.exports = {
  STATUS_FAILED,
  STATUS_FINISHED,
  STATUS_WAITING,
  STATUS_LONG_WAITING,
  STATUS_PART_CONTENT,
  STATUS_AUDIO_REQUESTED,
  STATUS_SESSION_REQUIRED,
  CACHE_TTL_MS,
  VOT_MODULE,
  COMPONENT_VERSION,
  USER_AGENT,
  hmacHex,
  encodeSessionRequest,
  encodeTranslationRequest,
  encodeEmptyAudioRequest,
  encodePartialAudioRequest,
  decodeProto,
  generateUuid,
  requestWorker,
  postWorker,
  translationCache,
  getSessionState: () => session,
  setSessionState: (next) => { session = next; },
  getSessionPromise: () => sessionPromise,
  setSessionPromise: (p) => { sessionPromise = p; },
  resetSession: () => { session = { uuid: '', secretKey: '', expiresAt: 0 }; },
  clearCache: () => { translationCache.clear(); }
};
