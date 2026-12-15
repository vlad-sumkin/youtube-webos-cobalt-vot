'use strict';

const assert = require('assert');
const zlib = require('zlib');
const proto = require('./protocol');
const audio = require('./audio');
const serverMod = require('./server');
const volume = require('./volume');
const qr = require('./qr');
const uploader = require('./upload');

let passed = 0;
const queue = [];
function test(name, fn) {
  queue.push({ name, fn });
}

test('session protobuf encodes uuid and module cleanly', () => {
  const buf = proto.encodeSessionRequest('0123456789abcdef0123456789abcdef', 'video-translation');
  assert(Buffer.isBuffer(buf));
  assert(buf.length > 40);
});

test('translation protobuf roundtrips core fields safely', () => {
  const buf = proto.encodeTranslationRequest({
    url: 'https://youtu.be/kqtD5dpn9C8',
    firstRequest: true,
    duration: 3606,
    language: '',
    responseLanguage: 'ru',
    videoTitle: 'Python Tutorial',
    useLiveVoices: true
  });
  assert(Buffer.isBuffer(buf));
  assert(buf.indexOf(Buffer.from('https://youtu.be/kqtD5dpn9C8', 'utf8')) !== -1);
});

test('decodeProto parses session response', () => {
  const secret = Buffer.from('my-secret-key', 'utf8');
  const buf = Buffer.concat([
    Buffer.from([0x0a, secret.length]),
    secret,
    Buffer.from([0x10, 0x90, 0x1c]) // expires = 3600
  ]);
  const dec = proto.decodeProto(buf, true);
  assert.strictEqual(dec.secretKey, 'my-secret-key');
  assert.strictEqual(dec.expires, 3600);
});

test('decodeProto parses translation response fields', () => {
  const urlBuf = Buffer.from('https://example.com/a.mp3', 'utf8');
  const dur = Buffer.alloc(8);
  dur.writeDoubleLE(123.5, 0);
  const buf = Buffer.concat([
    Buffer.from([0x0a, urlBuf.length]),
    urlBuf,
    Buffer.from([0x11]),
    dur,
    Buffer.from([0x20, 0x01]), // status = 1
    Buffer.from([0x50, 0x01]) // isLivelyVoice = 1
  ]);
  const dec = proto.decodeProto(buf, false);
  assert.strictEqual(dec.url, 'https://example.com/a.mp3');
  assert.strictEqual(dec.duration, 123.5);
  assert.strictEqual(dec.status, 1);
  assert.strictEqual(dec.isLivelyVoice, true);
});

test('buildWavHeader emits valid 44-byte RIFF PCM header', () => {
  const h = audio.buildWavHeader(48000, 24000, 1, 16);
  assert.strictEqual(h.length, 44);
  assert.strictEqual(h.toString('ascii', 0, 4), 'RIFF');
  assert.strictEqual(h.readUInt32LE(4), 48036);
  assert.strictEqual(h.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.strictEqual(h.readUInt16LE(20), 1);
  assert.strictEqual(h.readUInt16LE(22), 1);
  assert.strictEqual(h.readUInt32LE(24), 24000);
  assert.strictEqual(h.readUInt32LE(28), 48000);
  assert.strictEqual(h.readUInt32LE(40), 48000);
});

test('parseRangeHeaders handles Content-Range and fallback', () => {
  const r = audio.parseRangeHeaders({ 'content-range': 'bytes 100-199/5000' }, 0, 100);
  assert.deepStrictEqual(r, { startByte: 100, endByte: 199, totalBytes: 5000 });
  const r2 = audio.parseRangeHeaders({ 'content-length': '2500' }, 0, 2500);
  assert.deepStrictEqual(r2, { startByte: 0, endByte: 2499, totalBytes: 2500 });
});

test('statusName maps Yandex status codes', () => {
  assert.strictEqual(serverMod.statusName(1), 'finished');
  assert.strictEqual(serverMod.statusName(2), 'waiting');
  assert.strictEqual(serverMod.statusName(3), 'waiting');
  assert.strictEqual(serverMod.statusName(7), 'session_required');
  assert.strictEqual(serverMod.statusName(0), 'failed');
});

test('selectYoutubePipelines picks youtube/media pipelines and excludes tv/hdmi', () => {
  const sample = [
    { id: '_tv1', type: 'tv', currentAppId: 'com.webos.app.hdmi3' },
    { id: '_vt1', type: 'vtclient' },
    { id: '_av1', type: 'avconnector', currentAppId: 'com.webos.app.hdmi3' },
    { id: '_yt1', type: 'media', currentAppId: 'youtube.leanback.v4' },
    { id: '_other', type: 'media', currentAppId: 'com.example.other' }
  ];
  assert.deepStrictEqual(volume.selectYoutubePipelines(sample), ['_yt1']);
  const fallback = [
    { id: '_tv1', type: 'tv', currentAppId: 'com.webos.app.hdmi3' },
    { id: '_m1', type: 'media' },
    { id: '_v1', type: 'video' }
  ];
  assert.deepStrictEqual(volume.selectYoutubePipelines({ pipelines: fallback }), ['_m1', '_v1']);
});

test('selectHardwareAudioInputs matches ADEC/MEDIA and skips AMIXER/PCM/HDMI', () => {
  const status = {
    audio: [
      { source: 'ADEC0', sink: 'MAIN' },
      { source: 'AMIXER0', sink: 'MAIN' },
      { source: 'PCM0', sink: 'OPTICAL' },
      { source: 'HDMI0', sink: 'MAIN' },
      { source: 'ADEC0', sink: 'MAIN' }
    ]
  };
  assert.deepStrictEqual(volume.selectHardwareAudioInputs(status), [{ source: 'ADEC0', sink: 'MAIN' }]);
});

test('setVideoVolume sends ease Linear setVolume, setAudioMute, setInputVolume, and restores 100%', async () => {
  const calls = [];
  const mockLuna = async (uri, payload) => {
    calls.push({ uri, payload });
    if (uri === 'luna://com.webos.media/getActivePipelines') {
      return [{ id: '_ytPipe1', type: 'media', currentAppId: 'youtube.leanback.v4' }];
    }
    if (uri === 'luna://com.webos.service.audiooutput/audio/getStatus') {
      return { audio: [{ source: 'ADEC0', sink: 'MAIN' }, { source: 'AMIXER0', sink: 'MAIN' }], returnValue: true };
    }
    return { returnValue: true };
  };

  const duckRes = await volume.setVideoVolume(0, mockLuna);
  assert.strictEqual(duckRes.volume, 0);
  assert.strictEqual(duckRes.muted, true);
  assert.deepStrictEqual(duckRes.mediaIds, ['_ytPipe1']);
  assert.deepStrictEqual(duckRes.audioInputs, [{ source: 'ADEC0', sink: 'MAIN' }]);
  assert(calls.some((c) => c.uri === 'luna://com.webos.media/setVolume' && c.payload.mediaId === '_ytPipe1' && c.payload.volume === 0 && c.payload.ease.duration === 50 && c.payload.ease.type === 'Linear'));
  assert(calls.some((c) => c.uri === 'luna://com.webos.media/setAudioMute' && c.payload.mediaId === '_ytPipe1' && c.payload.isMuteOn === true));
  assert(calls.some((c) => c.uri === 'luna://com.webos.service.audiooutput/audio/setInputVolume' && c.payload.source === 'ADEC0' && c.payload.sink === 'MAIN' && c.payload.volume === 0));
  assert(calls.some((c) => c.uri === 'luna://com.webos.service.audiooutput/audio/mute' && c.payload.source === 'ADEC0' && c.payload.mute === true));

  calls.length = 0;
  const restoreLuna = async (uri) => {
    calls.push({ uri });
    if (uri === 'luna://com.webos.media/getActivePipelines') return [];
    if (uri === 'luna://com.webos.service.audiooutput/audio/getStatus') return { audio: [] };
    return { returnValue: true };
  };
  const res100 = await volume.setVideoVolume(100, restoreLuna);
  assert.strictEqual(res100.volume, 100);
  assert.strictEqual(res100.muted, false);
  assert.deepStrictEqual(res100.mediaIds, ['_ytPipe1']);
  assert.deepStrictEqual(res100.audioInputs, [{ source: 'ADEC0', sink: 'MAIN' }]);
});

test('qr.encodeRgbaPngDataUrl emits compressed 8-bit RGBA PNG matching pixel pattern', () => {
  const res = qr.encodeRgbaPngDataUrl(3, '101010101', 2, 1);
  assert.strictEqual(res.width, 10);
  assert.strictEqual(res.height, 10);
  assert(res.dataUrl.indexOf('data:image/png;base64,') === 0);
  const png = Buffer.from(res.dataUrl.slice('data:image/png;base64,'.length), 'base64');
  assert.deepStrictEqual(png.slice(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  assert.strictEqual(png.toString('ascii', 12, 16), 'IHDR');
  assert.strictEqual(png.readUInt32BE(16), 10);
  assert.strictEqual(png.readUInt32BE(20), 10);
  assert.strictEqual(png[24], 8);
  assert.strictEqual(png[25], 6);

  let pos = 8;
  const idat = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString('ascii', pos + 4, pos + 8);
    if (type === 'IDAT') idat.push(png.slice(pos + 8, pos + 8 + len));
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  assert.strictEqual(raw.length, 10 * (1 + 10 * 4));
  const row2 = 2 * (1 + 10 * 4);
  assert.deepStrictEqual(Array.from(raw.slice(row2 + 1 + 2 * 4, row2 + 1 + 3 * 4)), [0, 0, 0, 255]);
  assert.deepStrictEqual(Array.from(raw.slice(row2 + 1 + 4 * 4, row2 + 1 + 5 * 4)), [255, 255, 255, 255]);
});

test('audio upload protobuf helpers and parseClen encode valid structures', () => {
  const empty = proto.encodeEmptyAudioRequest('tid123', 'https://youtu.be/abc12345678');
  assert(Buffer.isBuffer(empty));
  assert(empty.indexOf(Buffer.from('tid123', 'utf8')) !== -1);
  assert(empty.indexOf(Buffer.from('web_api_get_all_generating_urls_data_from_iframe', 'utf8')) !== -1);

  const partial = proto.encodePartialAudioRequest(
    'tid123',
    'https://youtu.be/abc12345678',
    'random-web_mse_proxy-1',
    2,
    1,
    0,
    Buffer.from([0x11, 0x22, 0x33])
  );
  assert(Buffer.isBuffer(partial));
  assert(partial.indexOf(Buffer.from('random-web_mse_proxy-1', 'utf8')) !== -1);
  assert(partial.indexOf(Buffer.from([0x11, 0x22, 0x33])) !== -1);

  assert.strictEqual(uploader.parseClen('https://rr1.googlevideo.com/videoplayback?itag=251&clen=4194304&dur=100'), 4194304);
  assert.strictEqual(uploader.parseClen('https://rr1.googlevideo.com/videoplayback?itag=251'), 0);
});

test('selectAudioCandidates picks non-dubbed non-DRC opus 249 then mp4 139 and single-track audio', () => {
  const mixed = [
    { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 49865, contentLength: '1036747', url: 'https://rr1.googlevideo.com/videoplayback?itag=139&dub=1', audioTrack: { id: 'en-US.10', displayName: 'English', isAutoDubbed: true } },
    { itag: 249, mimeType: 'audio/webm; codecs="opus"', bitrate: 52612, contentLength: '1086957', url: 'https://rr1.googlevideo.com/videoplayback?itag=249&drc=1', isDrc: true, audioTrack: { id: 'ja.4', displayName: 'Japanese original' } },
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130586, contentLength: '2747607', url: 'https://rr1.googlevideo.com/videoplayback?itag=140', audioTrack: { id: 'ja.4', displayName: 'Japanese original' } },
    { itag: 249, mimeType: 'audio/webm; codecs="opus"', bitrate: 52275, contentLength: '1081968', url: 'https://rr1.googlevideo.com/videoplayback?itag=249&orig=1', audioTrack: { id: 'ja.4', displayName: 'Japanese original' } },
    { itag: 139, mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 49967, contentLength: '1036668', url: 'https://rr1.googlevideo.com/videoplayback?itag=139&orig=1', audioTrack: { id: 'ja.4', displayName: 'Japanese original' } }
  ];
  const picked = uploader.selectAudioCandidates(mixed);
  assert.strictEqual(picked[0].itag, 249);
  assert.strictEqual(picked[0].url, 'https://rr1.googlevideo.com/videoplayback?itag=249&orig=1');
  assert.strictEqual(picked[1].itag, 139);

  const single = [
    { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, contentLength: '2000', url: 'https://rr1.googlevideo.com/videoplayback?itag=140' },
    { itag: 249, mimeType: 'audio/webm; codecs="opus"', bitrate: 52000, contentLength: '1000', url: 'https://rr1.googlevideo.com/videoplayback?itag=249' }
  ];
  const singlePicked = uploader.selectAudioCandidates(single);
  assert.strictEqual(singlePicked[0].itag, 249);
  assert.strictEqual(singlePicked[1].itag, 140);
});

test('addCpn appends 16-char cpn cleanly without duplicating', () => {
  const u1 = uploader.addCpn('https://rr1.googlevideo.com/videoplayback?itag=249');
  assert(/[?&]cpn=[a-zA-Z0-9_-]{16}$/.test(u1));
  const u2 = uploader.addCpn('https://rr1.googlevideo.com/videoplayback');
  assert(/^https:\/\/rr1\.googlevideo\.com\/videoplayback\?cpn=[a-zA-Z0-9_-]{16}$/.test(u2));
  const existing = 'https://rr1.googlevideo.com/videoplayback?cpn=alreadyHere12345&itag=249';
  assert.strictEqual(uploader.addCpn(existing), existing);
});

test('normalizeLangCode and detectAudioLangFromPlayer detect original vs dubbed audio cleanly', () => {
  assert.strictEqual(uploader.normalizeLangCode('ru-RU.4'), 'ru');
  assert.strictEqual(uploader.normalizeLangCode('en_US'), 'en');
  assert.strictEqual(uploader.normalizeLangCode('ja.4'), 'ja');
  assert.strictEqual(uploader.normalizeLangCode(''), '');

  // Russian single-track video (ASR captions only)
  assert.strictEqual(uploader.detectAudioLangFromPlayer({
    streamingData: { adaptiveFormats: [{ mimeType: 'audio/mp4', url: 'https://x' }] },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ kind: 'asr', languageCode: 'ru' }] } }
  }), 'ru');

  // Japanese original video with English auto-dub marked default
  assert.strictEqual(uploader.detectAudioLangFromPlayer({
    streamingData: {
      adaptiveFormats: [
        { mimeType: 'audio/mp4', url: 'https://x', audioTrack: { id: 'en-US.10', displayName: 'English', audioIsDefault: true, isAutoDubbed: true } },
        { mimeType: 'audio/webm', url: 'https://y', audioTrack: { id: 'ja.4', displayName: 'Japanese original', audioIsDefault: false } }
      ]
    },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ kind: 'asr', languageCode: 'ja' }, { kind: 'asr', languageCode: 'en-US' }] } }
  }), 'ja');

  // English original video with Russian dub available
  assert.strictEqual(uploader.detectAudioLangFromPlayer({
    streamingData: {
      adaptiveFormats: [
        { mimeType: 'audio/mp4', url: 'https://x', audioTrack: { id: 'ru.3', displayName: 'Russian', audioIsDefault: false } },
        { mimeType: 'audio/mp4', url: 'https://y', audioTrack: { id: 'en-US.4', displayName: 'English (US) original', audioIsDefault: true } }
      ]
    }
  }), 'en');
});

(async function runAll() {
  for (let i = 0; i < queue.length; i += 1) {
    const t = queue[i];
    await t.fn();
    passed += 1;
    console.log('ok -', t.name);
  }
  console.log('Passed', passed, 'vot-bridge tests');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
