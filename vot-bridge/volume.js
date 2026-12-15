'use strict';

const { execFile } = require('child_process');

const rememberedMediaIds = new Set();
const rememberedInputs = new Map();
let lunaUnavailable = false;

function handleLunaSpawnError(err, resolve) {
  if (err && (err.code === 'EACCES' || err.code === 'ENOENT')) {
    if (!lunaUnavailable) {
      lunaUnavailable = true;
      console.log('[vot-bridge] luna-send unavailable (non-root jail); using player video.volume');
    }
    resolve({ error: 'luna-send unavailable', unavailable: true });
    return true;
  }
  return false;
}

/** Calls a local webOS Luna service method via luna-send and parses JSON output. */
function lunaCall(uri, payload) {
  if (lunaUnavailable) {
    return Promise.resolve({ error: 'luna-send unavailable', unavailable: true });
  }
  return new Promise((resolve) => {
    const args = ['-n', '1', uri, JSON.stringify(payload || {})];
    try {
      execFile('/usr/bin/luna-send', args, { timeout: 3000 }, (err, stdout, stderr) => {
        if (err) {
          if (handleLunaSpawnError(err, resolve)) return;
          return resolve({ error: err.message || String(err), stderr: String(stderr || '').trim() });
        }
        const text = String(stdout || '').trim();
        if (!text) return resolve({ returnValue: true });
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          resolve({ error: 'Invalid JSON: ' + e.message, raw: text });
        }
      });
    } catch (syncErr) {
      if (!handleLunaSpawnError(syncErr, resolve)) {
        resolve({ error: syncErr && syncErr.message ? syncErr.message : String(syncErr) });
      }
    }
  });
}

/** Selects active Starfish YouTube media pipeline IDs, ignoring TV/HDMI pipelines. */
function selectYoutubePipelines(activePipelines) {
  const list = Array.isArray(activePipelines)
    ? activePipelines
    : (activePipelines && Array.isArray(activePipelines.pipelines) ? activePipelines.pipelines : []);
  const byApp = new Set();
  const byMedia = new Set();
  const excludedTypes = { tv: true, vtclient: true, avconnector: true };

  for (let i = 0; i < list.length; i += 1) {
    const p = list[i];
    if (!p || !p.id) continue;
    const appId = p.currentAppId || p.appId || '';
    if (appId === 'youtube.leanback.v4') {
      byApp.add(p.id);
      continue;
    }
    if (excludedTypes[p.type] || String(p.currentAppId || '').indexOf('com.webos.app.hdmi') === 0) {
      continue;
    }
    if (p.type === 'media' || p.type === 'video') {
      byMedia.add(p.id);
    }
  }
  return Array.from(byApp.size > 0 ? byApp : byMedia);
}

/** Selects hardware ADEC/MEDIA audio inputs, never touching WebAudio AMIXER/PCM streams. */
function selectHardwareAudioInputs(statusObj) {
  const list = statusObj && Array.isArray(statusObj.audio) ? statusObj.audio : [];
  const picked = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (!item || !item.source || !item.sink) continue;
    if (/^(AMIXER|PCM|ALSA|PULSE|SYSTEM|TTS|BT|HDMI|ATV|DTV)/i.test(item.source)) continue;
    if (!/^(ADEC|MEDIA)/i.test(item.source)) continue;
    const key = item.source + '|' + item.sink;
    if (!picked.has(key)) picked.set(key, { source: item.source, sink: item.sink });
  }
  return Array.from(picked.values());
}

/** Sets Starfish pipeline and hardware ADEC input volume/mute without touching VOT WebAudio. */
async function setVideoVolume(percent, customLunaCall) {
  const call = typeof customLunaCall === 'function' ? customLunaCall : lunaCall;
  const num = Number(percent);
  const vol = Number.isFinite(num) ? Math.max(0, Math.min(100, Math.round(num))) : 100;
  const muted = vol <= 0;

  const pair = await Promise.all([
    call('luna://com.webos.media/getActivePipelines', {}),
    call('luna://com.webos.service.audiooutput/audio/getStatus', {})
  ]);
  const activePipelines = pair[0];
  const audioStatus = pair[1];

  const mediaIdSet = new Set(selectYoutubePipelines(activePipelines));
  if (vol >= 100) {
    rememberedMediaIds.forEach((id) => mediaIdSet.add(id));
    rememberedMediaIds.clear();
  } else {
    mediaIdSet.forEach((id) => rememberedMediaIds.add(id));
  }
  const mediaIds = Array.from(mediaIdSet);

  const inputMap = new Map();
  const currentInputs = selectHardwareAudioInputs(audioStatus);
  for (let i = 0; i < currentInputs.length; i += 1) {
    const inp = currentInputs[i];
    inputMap.set(inp.source + '|' + inp.sink, inp);
  }
  if (vol >= 100) {
    rememberedInputs.forEach((inp, key) => inputMap.set(key, inp));
    rememberedInputs.clear();
  } else {
    inputMap.forEach((inp, key) => rememberedInputs.set(key, inp));
  }
  const audioInputs = Array.from(inputMap.values());

  const tasks = [];
  for (let i = 0; i < mediaIds.length; i += 1) {
    const mediaId = mediaIds[i];
    tasks.push(call('luna://com.webos.media/setVolume', {
      mediaId: mediaId,
      volume: vol,
      ease: { duration: 50, type: 'Linear' }
    }));
    tasks.push(call('luna://com.webos.media/setAudioMute', {
      mediaId: mediaId,
      isMuteOn: muted
    }));
  }
  for (let i = 0; i < audioInputs.length; i += 1) {
    const inp = audioInputs[i];
    tasks.push(call('luna://com.webos.service.audiooutput/audio/setInputVolume', {
      source: inp.source,
      sink: inp.sink,
      volume: vol
    }));
    tasks.push(call('luna://com.webos.service.audiooutput/audio/mute', {
      source: inp.source,
      sink: inp.sink,
      mute: muted
    }));
  }

  const results = await Promise.all(tasks);
  if (typeof customLunaCall === 'function' || !lunaUnavailable || mediaIds.length > 0 || audioInputs.length > 0) {
    console.log('[vot-bridge] video-volume', JSON.stringify({
      vol: vol,
      muted: muted,
      mediaIds: mediaIds,
      audioInputs: audioInputs,
      results: results
    }));
  }
  return { ok: true, volume: vol, muted: muted, mediaIds: mediaIds, audioInputs: audioInputs, results: results };
}

module.exports = {
  lunaCall,
  selectYoutubePipelines,
  selectHardwareAudioInputs,
  setVideoVolume
};
