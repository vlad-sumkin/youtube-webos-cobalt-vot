'use strict';

const zlib = require('zlib');

let crcTable = null;

function getCrcTable() {
  if (crcTable) return crcTable;
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  crcTable = tbl;
  return tbl;
}

function crc32(buf, start, len) {
  const tbl = getCrcTable();
  let c = 0xffffffff;
  const end = start + len;
  for (let i = start; i < end; i += 1) {
    c = tbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, dataBuf) {
  const len = dataBuf.length;
  const chunk = Buffer.alloc(12 + len);
  chunk.writeUInt32BE(len, 0);
  chunk.write(type, 4, 4, 'ascii');
  if (len > 0) dataBuf.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk, 4, 4 + len), 8 + len);
  return chunk;
}

/** Encodes a binary QR string ('0'/'1') into a compressed 8-bit RGBA PNG data URL. */
function encodeRgbaPngDataUrl(size, bits, scale, margin) {
  const n = Math.floor(Number(size));
  const bitsStr = String(bits || '');
  if (!Number.isInteger(n) || n < 1 || n > 177 || bitsStr.length !== n * n) {
    throw new Error('Invalid QR matrix');
  }
  const s = Math.max(1, Math.min(12, Math.floor(Number(scale) || 5)));
  const rawMargin = margin === undefined || margin === null ? 4 : Number(margin);
  const m = Math.max(0, Math.min(12, Math.floor(Number.isFinite(rawMargin) ? rawMargin : 4)));
  const dim = (n + m * 2) * s;
  const rowStride = 1 + dim * 4;
  const raw = Buffer.alloc(dim * rowStride);

  for (let py = 0; py < dim; py += 1) {
    const rowOff = py * rowStride;
    raw[rowOff] = 0;
    const mr = Math.floor(py / s) - m;
    const rowValid = mr >= 0 && mr < n;
    for (let px = 0; px < dim; px += 1) {
      const mc = Math.floor(px / s) - m;
      const dark = rowValid && mc >= 0 && mc < n && bitsStr[mr * n + mc] === '1';
      const v = dark ? 0 : 255;
      const off = rowOff + 1 + px * 4;
      raw[off] = v;
      raw[off + 1] = v;
      raw[off + 2] = v;
      raw[off + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const idatData = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const png = Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idatData),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
  return {
    dataUrl: 'data:image/png;base64,' + png.toString('base64'),
    width: dim,
    height: dim,
    bytes: png.length
  };
}

module.exports = { encodeRgbaPngDataUrl };
