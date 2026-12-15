'use strict';

// Fetches MP3 byte ranges and decodes them to WAV PCM via GStreamer on TV.
const http = require('http');
const https = require('https');
const urlUtil = require('url');
const { spawn } = require('child_process');

const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const DEFAULT_CHUNK_BYTES = 327680; // ~20s of 128 kbps MP3
const HTTP_TIMEOUT_MS = 20000;

/** Parses Content-Range and Content-Length headers for a ranged HTTP response. */
function parseRangeHeaders(headers, fallbackStart, byteLen) {
  const cr = headers && (headers['content-range'] || headers['Content-Range']);
  if (cr) {
    const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(cr));
    if (m) {
      return {
        startByte: Number(m[1]),
        endByte: Number(m[2]),
        totalBytes: m[3] === '*' ? 0 : Number(m[3])
      };
    }
  }
  const cl = Number((headers && (headers['content-length'] || headers['Content-Length'])) || byteLen || 0);
  return {
    startByte: fallbackStart,
    endByte: fallbackStart + Math.max(0, (byteLen || cl) - 1),
    totalBytes: cl
  };
}

/** Builds a 44-byte RIFF/WAVE PCM header for a known PCM byte count. */
function buildWavHeader(pcmLen, sampleRate, channels, bitsPerSample) {
  const sr = sampleRate || SAMPLE_RATE;
  const ch = channels || CHANNELS;
  const bps = bitsPerSample || BITS_PER_SAMPLE;
  const blockAlign = ch * (bps / 8);
  const byteRate = sr * blockAlign;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcmLen, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(byteRate, 28);
  h.writeUInt16LE(blockAlign, 32);
  h.writeUInt16LE(bps, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcmLen, 40);
  return h;
}

/** Opens an HTTP(S) GET request with redirect support. */
function openGet(targetUrl, headers, maxRedirects) {
  const left = typeof maxRedirects === 'number' ? maxRedirects : 5;
  return new Promise((resolve, reject) => {
    const parsed = urlUtil.parse(targetUrl);
    const mod = parsed.protocol === 'http:' ? http : https;
    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.path || '/',
        method: 'GET',
        headers: headers || {},
        timeout: HTTP_TIMEOUT_MS
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
          res.resume();
          const nextUrl = urlUtil.resolve(targetUrl, res.headers.location);
          return openGet(nextUrl, headers, left - 1).then(resolve, reject);
        }
        resolve(res);
      }
    );
    req.on('timeout', () => { req.abort(); reject(new Error('Audio upstream timeout')); });
    req.on('error', reject);
    req.end();
  });
}

/** Probes total MP3 size in bytes using a 1-byte Range request. */
function probeTotalBytes(mp3Url) {
  return openGet(mp3Url, { Range: 'bytes=0-0' }).then((res) => {
    const info = parseRangeHeaders(res.headers, 0, 1);
    res.resume();
    return info.totalBytes || 0;
  });
}

/** Decodes an MP3 readable stream to raw S16LE mono PCM via GStreamer. */
function decodeMp3StreamToPcm(stream, sampleRate) {
  const sr = sampleRate || SAMPLE_RATE;
  return new Promise((resolve, reject) => {
    const args = [
      '-q', 'fdsrc',
      '!', 'mpegaudioparse',
      '!', 'avdec_mp3',
      '!', 'audioconvert',
      '!', 'audioresample',
      '!', 'audio/x-raw,format=S16LE,channels=' + CHANNELS + ',rate=' + sr,
      '!', 'fdsink'
    ];
    const gst = spawn('gst-launch-1.0', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    gst.stdout.on('data', (c) => out.push(c));
    gst.stderr.on('data', (c) => err.push(c));
    gst.stdin.on('error', () => {});
    stream.on('error', (e) => {
      try { gst.kill('SIGKILL'); } catch (ignored) {}
      reject(e);
    });
    stream.pipe(gst.stdin);
    gst.on('error', reject);
    gst.on('close', (code) => {
      const pcm = Buffer.concat(out);
      if (code !== 0 && pcm.length === 0) {
        return reject(new Error('GStreamer exit ' + code + ': ' + Buffer.concat(err).toString('utf8')));
      }
      resolve(pcm);
    });
  });
}

/** Fetches an MP3 byte chunk and wraps the decoded PCM in a valid WAV buffer. */
async function fetchWavChunk(opts) {
  const start = Math.max(0, Math.floor(Number(opts.startByte) || 0));
  const size = Math.max(32768, Math.min(2097152, Math.floor(Number(opts.chunkBytes) || DEFAULT_CHUNK_BYTES)));
  const rawRate = Number(opts.sampleRate);
  const sampleRate = Number.isFinite(rawRate) && rawRate > 0
    ? Math.max(16000, Math.min(48000, Math.floor(rawRate)))
    : SAMPLE_RATE;
  const end = start + size - 1;
  const res = await openGet(opts.url, { Range: 'bytes=' + start + '-' + end });
  if (res.statusCode === 416) {
    const info416 = parseRangeHeaders(res.headers, start, 0);
    res.resume();
    return {
      eof: true,
      wavBuffer: buildWavHeader(0, sampleRate),
      durationSec: 0,
      sampleRate,
      startByte: start,
      endByte: start,
      totalBytes: info416.totalBytes
    };
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    res.resume();
    throw new Error('MP3 HTTP ' + res.statusCode);
  }
  const pcm = await decodeMp3StreamToPcm(res, sampleRate);
  const info = parseRangeHeaders(res.headers, start, Math.ceil(pcm.length / 4));
  const durationSec = pcm.length / (sampleRate * CHANNELS * (BITS_PER_SAMPLE / 8));
  const wavBuffer = Buffer.concat([buildWavHeader(pcm.length, sampleRate), pcm]);
  return {
    eof: pcm.length === 0,
    wavBuffer,
    durationSec,
    sampleRate,
    startByte: info.startByte,
    endByte: info.endByte,
    totalBytes: info.totalBytes
  };
}

module.exports = {
  SAMPLE_RATE,
  CHANNELS,
  BITS_PER_SAMPLE,
  DEFAULT_CHUNK_BYTES,
  parseRangeHeaders,
  buildWavHeader,
  probeTotalBytes,
  fetchWavChunk
};
