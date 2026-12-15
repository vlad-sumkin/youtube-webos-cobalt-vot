import QRCode from 'qrcode';
import { configRead, configWrite } from '../config.js';

export const BRIDGE_URL = 'http://127.0.0.1:18770';
export const YANDEX_CLIENT_ID = '1666fbe22f3749c581002a4f97b2592d';
export const YANDEX_REDIRECT_URI = 'https://oauth.yandex.ru/verification_code';
export const YANDEX_AUTH_URL = 'https://oauth.yandex.ru/authorize';
export const DEFAULT_TOKEN_TTL_MS = 31534180000;

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

/** Pure JS SHA-256 over ASCII/UTF-8 string returning Uint8Array(32). */
export function sha256Bytes(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i += 1) bytes.push(str.charCodeAt(i) & 0xff);
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) bytes.push(0);
  for (let i = 7; i >= 0; i -= 1) {
    bytes.push(i < 4 ? (bitLen >>> (i * 8)) & 0xff : 0);
  }
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Array(64);
  const rotr = (n, x) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3];
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(7, w[i - 15]) ^ rotr(18, w[i - 15]) ^ (w[i - 15] >>> 3);
      const s1 = rotr(17, w[i - 2]) ^ rotr(19, w[i - 2]) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const t1 = (hh + (rotr(6, e) ^ rotr(11, e) ^ rotr(25, e)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(2, a) ^ rotr(13, a) ^ rotr(22, a)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i += 1) {
    out[i * 4] = (h[i] >>> 24) & 0xff;
    out[i * 4 + 1] = (h[i] >>> 16) & 0xff;
    out[i * 4 + 2] = (h[i] >>> 8) & 0xff;
    out[i * 4 + 3] = h[i] & 0xff;
  }
  return out;
}

/** Encodes Uint8Array to URL-safe Base64 without padding. */
export function base64Url(bytes) {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    out += abc[b0 >> 2] + abc[((b0 & 3) << 4) | (b1 >> 4)];
    if (has1) out += abc[((b1 & 15) << 2) | (b2 >> 6)];
    if (has2) out += abc[b2 & 63];
  }
  return out;
}

/** Calls the local VOT bridge HTTP API with JSON request/response. */
async function postJson(path, body) {
  const res = await fetch(`${BRIDGE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.error_description || `HTTP ${res.status}`);
  return data;
}

export function requestTranslation(opts) {
  return postJson('/vot/translate', opts);
}

export function uploadAudioForTranslation(opts) {
  return postJson('/vot/upload-audio', opts);
}

export function clearBridgeCache() {
  return postJson('/vot/cache/clear', {}).catch(() => {});
}

export function sendNativeToast(message) {
  return postJson('/vot/toast', { message }).catch(() => {});
}

/** Adjusts Starfish media pipeline and ADEC input volume without affecting WebAudio TTS. */
export function setBridgeVideoVolume(volumePercent) {
  const vol = Math.max(0, Math.min(100, Math.round(Number(volumePercent))));
  return postJson('/vot/video-volume', { volume: Number.isFinite(vol) ? vol : 100 }).catch(() => {});
}

/** Merges contiguous horizontal and vertical dark QR modules into compact grid rectangles. */
export function buildQrRunRects(modules, margin = 4) {
  const n = modules.size;
  const rects = [];
  let prevRow = Object.create(null);
  for (let r = 0; r < n; r += 1) {
    const curRow = Object.create(null);
    const y = r + margin;
    let runStart = -1;
    for (let c = 0; c <= n; c += 1) {
      const dark = c < n && Boolean(modules.get(r, c));
      if (dark && runStart === -1) {
        runStart = c;
      } else if (!dark && runStart !== -1) {
        const x = runStart + margin;
        const w = c - runStart;
        const key = `${x}:${w}`;
        const prev = prevRow[key];
        if (prev && prev.y + prev.h === y) {
          prev.h += 1;
          curRow[key] = prev;
        } else {
          const rect = { x, y, w, h: 1 };
          rects.push(rect);
          curRow[key] = rect;
        }
        runStart = -1;
      }
    }
    prevRow = curRow;
  }
  return { size: n, margin, totalSize: n + margin * 2, rects };
}

/** Converts QR module matrix into a flat '0'/'1' bit-string for fast RGBA PNG encoding. */
export function buildQrBitString(modules) {
  const n = modules.size;
  let bits = '';
  for (let r = 0; r < n; r += 1) {
    for (let c = 0; c < n; c += 1) {
      bits += modules.get(r, c) ? '1' : '0';
    }
  }
  return { size: n, bits };
}

/** Requests a Cobalt-compatible compressed 8-bit RGBA PNG data URL from the bridge. */
export async function fetchQrPngDataUrl(qrBits, scale = 5, margin = 4) {
  const res = await postJson('/vot/qr-png', { size: qrBits.size, bits: qrBits.bits, scale, margin });
  return res && res.dataUrl ? res.dataUrl : '';
}

/** Fetches a decoded WAV PCM audio chunk from the local bridge. */
export async function fetchWavChunk({ url, startByte = 0, chunkBytes = 327680, sampleRate = 24000 }) {
  const rate = Math.max(16000, Math.min(48000, Math.floor(Number(sampleRate) || 24000)));
  const q = `url=${encodeURIComponent(url)}&startByte=${Math.max(0, Math.floor(startByte))}&chunkBytes=${chunkBytes}&rate=${rate}`;
  const res = await fetch(`${BRIDGE_URL}/vot/audio-wav?${q}`);
  if (!res.ok) throw new Error(`Audio HTTP ${res.status}`);
  const arrayBuffer = await res.arrayBuffer();
  return {
    arrayBuffer,
    startByte: Number(res.headers.get('X-Vot-Start-Byte') || startByte),
    endByte: Number(res.headers.get('X-Vot-End-Byte') || startByte),
    totalBytes: Number(res.headers.get('X-Vot-Total-Bytes') || 0),
    durationSec: Number(res.headers.get('X-Vot-Duration-Sec') || 0),
    sampleRate: Number(res.headers.get('X-Vot-Sample-Rate') || rate)
  };
}

/** Creates a PKCE OAuth URL and pure-DOM QR run-length grid without canvas or images. */
export async function createPkceSession() {
  const rand = new Uint8Array(32);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(rand);
  else for (let i = 0; i < 32; i += 1) rand[i] = Math.floor(Math.random() * 256);
  const codeVerifier = base64Url(rand);
  const codeChallenge = base64Url(sha256Bytes(codeVerifier));
  const query = [
    `client_id=${encodeURIComponent(YANDEX_CLIENT_ID)}`,
    'response_type=code',
    `redirect_uri=${encodeURIComponent(YANDEX_REDIRECT_URI)}`,
    'force_confirm=1',
    `code_challenge=${encodeURIComponent(codeChallenge)}`,
    'code_challenge_method=S256'
  ].join('&');
  const authUrl = `${YANDEX_AUTH_URL}?${query}`;
  const qr = QRCode.create(authUrl, { errorCorrectionLevel: 'L' });
  const qrGrid = buildQrRunRects(qr.modules, 4);
  const qrBits = buildQrBitString(qr.modules);
  return { authUrl, qrGrid, qrBits, codeVerifier };
}

/** Exchanges 7-digit Yandex verification code or raw OAuth token and stores credentials. */
export async function exchangeYandexCode(rawCode, codeVerifier) {
  const code = String(rawCode || '').trim();
  if (!code) throw new Error('Введите код из Яндекса');
  let token = code;
  let expiresIn = 0;
  if (code.indexOf('y0_') !== 0 && code.length <= 20) {
    const tok = await postJson('/vot/oauth/token', {
      code, codeVerifier: codeVerifier || '', clientId: YANDEX_CLIENT_ID, redirectUri: YANDEX_REDIRECT_URI
    });
    if (!tok.access_token) throw new Error(tok.error_description || tok.error || 'Неверный код');
    token = tok.access_token;
    expiresIn = Number(tok.expires_in) || 0;
  }
  const info = await postJson('/vot/oauth/info', { token });
  if (info.status === 'error') throw new Error(info.message || 'Ошибка профиля Яндекса');
  const user = info.display_name || info.real_name || info.login || info.default_email || 'Yandex';
  const ttl = expiresIn > 0 ? expiresIn * 1000 : DEFAULT_TOKEN_TTL_MS;
  configWrite('votOAuthToken', token);
  configWrite('votOAuthExpiresAt', Date.now() + ttl);
  configWrite('votOAuthUser', user);
  await clearBridgeCache();
  return { user, token };
}

export function getValidOAuthToken() {
  const token = configRead('votOAuthToken');
  if (!token) return '';
  const exp = Number(configRead('votOAuthExpiresAt')) || 0;
  if (exp > 0 && Date.now() > exp) return '';
  return token;
}

export function signOutYandex() {
  configWrite('votOAuthToken', '');
  configWrite('votOAuthExpiresAt', 0);
  configWrite('votOAuthUser', '');
  clearBridgeCache();
}
