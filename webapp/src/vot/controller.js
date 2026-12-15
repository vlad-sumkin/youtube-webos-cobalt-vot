import { configRead } from '../config.js';
import { text as languageText } from '../languages/index.js';
import { clearBridgeCache, getValidOAuthToken, requestTranslation, uploadAudioForTranslation } from './bridge.js';
import { VotWavPlayer } from './player.js';

const POLL_DELAY_MS = 5000;
const MAX_WAIT_MS = 240000;
const capturedAudioByVideo = new Map();
let lastCapturedAudioUrl = '';

let votToastTimer = null;
let votHideTimer = null;
let activeController = null;

function t(key) {
  return languageText('vot', key);
}

/** Normalizes locale/track language tags (e.g. 'ru-RU.4', 'en_US') to ISO 639-1. */
export function normalizeLangCode(code) {
  const s = String(code || '').trim().toLowerCase();
  if (!s) return '';
  const base = s.split('.')[0].split('-')[0].split('_')[0];
  if (base === 'iw') return 'he';
  if (base === 'in') return 'id';
  if (base === 'jw') return 'jv';
  return base;
}

/** Immediately clears any visible or pending VOT OSD notification. */
export function hideVotToast() {
  if (votToastTimer) { clearTimeout(votToastTimer); votToastTimer = null; }
  if (votHideTimer) { clearTimeout(votHideTimer); votHideTimer = null; }
  if (typeof document === 'undefined') return;
  const wrapper = document.getElementById('ytaf-vot-toast');
  if (wrapper && wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
}

/** Shows or updates an in-place VOT OSD notification in .ytaf-notification-container. */
export function showVotToast(message, time = 4000, variant = 'cyan') {
  if (typeof document === 'undefined') return;
  let container = document.querySelector('.ytaf-notification-container');
  if (!container && document.body) {
    container = document.createElement('div');
    container.classList.add('ytaf-notification-container');
    document.body.appendChild(container);
  }
  if (!container) return;

  if (votToastTimer) { clearTimeout(votToastTimer); votToastTimer = null; }
  if (votHideTimer) { clearTimeout(votHideTimer); votHideTimer = null; }

  let wrapper = document.getElementById('ytaf-vot-toast');
  let inner = wrapper ? wrapper.firstElementChild : null;
  if (!wrapper || !inner) {
    wrapper = document.createElement('div');
    wrapper.id = 'ytaf-vot-toast';
    inner = document.createElement('div');
    wrapper.appendChild(inner);
    container.appendChild(wrapper);
  }

  inner.className = `message message-${variant}`;
  inner.textContent = message;

  if (time > 0) {
    votToastTimer = setTimeout(() => {
      votToastTimer = null;
      inner.classList.add('message-hidden');
      votHideTimer = setTimeout(() => {
        votHideTimer = null;
        if (wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
      }, 350);
    }, time);
  }
}

function getPlayerEl() {
  if (typeof document === 'undefined') return null;
  return document.getElementById('ytlr-player__player-container-player') || document.querySelector('.html5-video-player');
}

function isPlayerPage() {
  const b = typeof document !== 'undefined' ? document.body : null;
  return Boolean(b && b.classList && (b.classList.contains('WEB_PAGE_TYPE_WATCH') || b.classList.contains('WEB_PAGE_TYPE_SHORTS')));
}

function getCurrentVideoId() {
  if (!isPlayerPage()) return '';
  const win = typeof window !== 'undefined' ? window : null;
  const loc = win && win.location ? win.location : null;
  const sources = loc ? [loc.href, loc.hash, loc.search] : [];
  for (let i = 0; i < sources.length; i += 1) {
    const s = sources[i];
    if (!s) continue;
    const m = String(s).match(/[?&#]v=([^&#]+)/) || String(s).match(/\/shorts\/([a-zA-Z0-9_-]{11})/);
    if (m && m[1]) return decodeURIComponent(m[1]).replace(/^v=/, '');
  }
  try {
    const playerEl = getPlayerEl();
    const data = playerEl && typeof playerEl.getVideoData === 'function' ? playerEl.getVideoData() : null;
    if (data && data.video_id) return data.video_id;
  } catch (_) {}
  return '';
}

function getCurrentTitle() {
  const win = typeof window !== 'undefined' ? window : null;
  const title = win && win.ytInitialPlayerResponse && win.ytInitialPlayerResponse.videoDetails && win.ytInitialPlayerResponse.videoDetails.title;
  return title || (typeof document !== 'undefined' && document.title) || '';
}

/** Detects original audio language from active player response / track metadata. */
export function detectClientAudioLang(videoId) {
  try {
    const playerEl = getPlayerEl();
    const pr = playerEl && typeof playerEl.getPlayerResponse === 'function' ? playerEl.getPlayerResponse() : null;
    if (pr && pr.videoDetails && pr.videoDetails.videoId === videoId) {
      const fmts = pr.streamingData && pr.streamingData.adaptiveFormats;
      if (Array.isArray(fmts)) {
        const tracks = [];
        for (let i = 0; i < fmts.length; i += 1) {
          const f = fmts[i];
          if (f && f.audioTrack && f.audioTrack.id) tracks.push(f.audioTrack);
        }
        if (tracks.length > 0) {
          let picked = tracks.find((tr) => /\.4$/i.test(String(tr.id)) || /original|оригинальн/i.test(String(tr.displayName || '')));
          if (!picked) picked = tracks.find((tr) => tr.audioIsDefault === true && tr.isAutoDubbed !== true);
          if (picked && picked.id) return normalizeLangCode(picked.id);
        }
      }
      const caps = pr.captions && pr.captions.playerCaptionsTracklistRenderer && pr.captions.playerCaptionsTracklistRenderer.captionTracks;
      if (Array.isArray(caps)) {
        const asrLangs = new Set();
        for (let i = 0; i < caps.length; i += 1) {
          const c = caps[i];
          if (c && c.kind === 'asr' && c.languageCode) {
            const code = normalizeLangCode(c.languageCode);
            if (code) asrLangs.add(code);
          }
        }
        if (asrLangs.size === 1) return Array.from(asrLangs)[0];
      }
    }
    if (playerEl && typeof playerEl.getAudioTrack === 'function') {
      const tr = playerEl.getAudioTrack();
      if (tr && !tr.isAutoDubbed) {
        const direct = normalizeLangCode(tr.languageCode || (tr.captionTrack && tr.captionTrack.languageCode) || tr.id || '');
        if (direct) return direct;
        const name = String(tr.displayName || tr.name || '');
        if (/русск|russian/i.test(name)) return 'ru';
      }
    }
  } catch (_) {}
  return '';
}

function cleanAudioPlaybackUrl(rawUrl) {
  const u = String(rawUrl || '');
  if (u.indexOf('googlevideo.com/videoplayback') === -1) return '';
  if (!/(mime=audio|mime%3Daudio|itag=(?:251|250|249|140|139)(?:&|$))/i.test(u)) return '';
  return u.replace(/&(range|rn|rbuf|alr|ump|srfvp)=[^&]*/gi, '');
}

function installAudioUrlSniffer() {
  if (typeof window === 'undefined' || window.__ytafVotXhrHooked) return;
  const Xhr = window.XMLHttpRequest;
  if (!Xhr || !Xhr.prototype || typeof Xhr.prototype.open !== 'function') return;
  window.__ytafVotXhrHooked = true;
  const origOpen = Xhr.prototype.open;
  Xhr.prototype.open = function wrappedOpen(method, url) {
    try {
      const cleaned = cleanAudioPlaybackUrl(url);
      if (cleaned) {
        lastCapturedAudioUrl = cleaned;
        const vid = getCurrentVideoId();
        if (vid) {
          capturedAudioByVideo.set(vid, cleaned);
          if (capturedAudioByVideo.size > 10) capturedAudioByVideo.delete(capturedAudioByVideo.keys().next().value);
        }
      }
    } catch (_) {}
    return origOpen.apply(this, arguments);
  };
}

function getCapturedAudioUrl(videoId) {
  if (videoId && capturedAudioByVideo.has(videoId)) return capturedAudioByVideo.get(videoId);
  try {
    const playerEl = getPlayerEl();
    const pr = playerEl && typeof playerEl.getPlayerResponse === 'function' ? playerEl.getPlayerResponse() : null;
    const fmts = pr && pr.streamingData && pr.streamingData.adaptiveFormats;
    if (Array.isArray(fmts)) {
      for (let i = 0; i < fmts.length; i += 1) {
        const f = fmts[i];
        if (f && f.url && String(f.mimeType || '').indexOf('audio/') === 0) return f.url;
      }
    }
  } catch (_) {}
  return lastCapturedAudioUrl || '';
}

export class VotController {
  constructor() {
    this.active = false;
    this.gen = 0;
    this.pollTimer = null;
    this.player = null;
    this.lastVideoId = '';
    this.pollStartedAt = 0;
    this.pausedByVot = false;
    this.pausedVideo = null;
    this.uploadedKeys = new Set();
    this.failedAudioUploadKeys = new Set();
    this.audioReqCount = 0;

    installAudioUrlSniffer();
    this.checkTimer = setInterval(() => this.checkVideoChange(), 300);
    this.onRouteChange = () => this.checkVideoChange();
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('hashchange', this.onRouteChange);
      window.addEventListener('popstate', this.onRouteChange);
    }
    this.observer = null;
    try {
      if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.body) {
        this.observer = new MutationObserver(() => this.checkVideoChange());
        this.observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      }
    } catch (_) {}
    this.onConfigEvt = (evt) => this.onConfigChanged(evt && evt.detail);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('ytaf-config-changed', this.onConfigEvt, true);
    }
  }

  dispose() {
    if (this.checkTimer) { clearInterval(this.checkTimer); this.checkTimer = null; }
    if (this.observer) { try { this.observer.disconnect(); } catch (_) {} this.observer = null; }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('hashchange', this.onRouteChange);
      window.removeEventListener('popstate', this.onRouteChange);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('ytaf-config-changed', this.onConfigEvt, true);
    }
    this.stop(false, false);
  }

  onConfigChanged(detail) {
    if (!detail || !detail.key) return;
    if (detail.key === 'votAudioVolume' || detail.key === 'votVideoVolume') {
      if (this.player) this.player.setVolumes(configRead('votVideoVolume'), configRead('votAudioVolume'));
    } else if (detail.key === 'enableVot' && !detail.value && this.active) {
      this.stop(true, true);
    } else if ((detail.key === 'votTargetLang' || detail.key === 'votLiveVoices') && this.active) {
      clearBridgeCache();
      this.start();
    }
  }

  checkVideoChange() {
    const onWatch = isPlayerPage();
    const vid = onWatch ? getCurrentVideoId() : '';
    if (!onWatch || !vid) {
      this.lastVideoId = '';
      if (this.active) {
        this.stop(false, false);
      } else if (!votToastTimer && typeof document !== 'undefined' && document.getElementById('ytaf-vot-toast')) {
        hideVotToast();
      }
      return;
    }
    if (vid !== this.lastVideoId) {
      this.lastVideoId = vid;
      if (this.active) this.stop(false, false);
    }
  }

  pauseVideoForWait(video) {
    if (video && !video.paused) {
      try { video.pause(); } catch (_) {}
      this.pausedByVot = true;
      this.pausedVideo = video;
    }
  }

  resumeVideoIfPausedByVot() {
    const v = this.pausedVideo;
    const shouldResume = this.pausedByVot;
    this.pausedByVot = false;
    this.pausedVideo = null;
    if (shouldResume && v && isPlayerPage() && v.paused) {
      try {
        const p = v.play();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (_) {}
    }
  }

  toggle() {
    if (!configRead('enableVot')) {
      showVotToast(t('statusDisabled'), 4000, 'yellow');
      return;
    }
    if (!isPlayerPage()) {
      if (this.active) this.stop(false, false);
      showVotToast(t('statusNoVideo'), 3000, 'yellow');
      return;
    }
    if (this.active) this.stop(true, true);
    else this.start();
  }

  start() {
    if (!configRead('enableVot')) return;
    if (!isPlayerPage()) {
      showVotToast(t('statusNoVideo'), 3000, 'yellow');
      return;
    }
    this.stop(false, false);
    const video = typeof document !== 'undefined' ? document.querySelector('video') : null;
    const videoId = getCurrentVideoId();
    if (!video || !videoId) {
      showVotToast(t('statusNoVideo'), 3000, 'yellow');
      return;
    }
    const lang = configRead('votTargetLang') || 'ru';
    const targetBase = normalizeLangCode(lang);
    const clientLang = detectClientAudioLang(videoId);
    if (clientLang && targetBase && clientLang === targetBase) {
      const sameMsg = targetBase === 'ru' ? t('statusAlreadyRussian') : t('statusAlreadyTargetLang');
      showVotToast(sameMsg, 4000, 'yellow');
      return;
    }

    this.lastVideoId = videoId;
    this.active = true;
    const gen = ++this.gen;
    this.pollStartedAt = Date.now();
    this.uploadedKeys.clear();
    this.failedAudioUploadKeys.clear();
    this.audioReqCount = 0;

    this.pauseVideoForWait(video);

    const wantedLive = Boolean(configRead('votLiveVoices'));
    const token = wantedLive ? getValidOAuthToken() : '';
    const msg = !wantedLive ? t('statusRequestStd') : (token ? t('statusRequestLive') : t('statusRequestNoAuth'));
    showVotToast(msg, 0, 'cyan');
    this.poll(video, videoId, gen, true, clientLang);
  }

  stop(notify, resumeIfPaused = false) {
    const wasActive = this.active;
    this.active = false;
    this.gen += 1;
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
    if (this.player) { this.player.destroy(); this.player = null; }
    if (resumeIfPaused) {
      this.resumeVideoIfPausedByVot();
    } else {
      this.pausedByVot = false;
      this.pausedVideo = null;
    }
    if (notify && wasActive) showVotToast(t('statusOff'), 3000, 'yellow');
    else hideVotToast();
  }

  async poll(video, videoId, gen, firstRequest, clientLang = '') {
    const stillValid = () => this.active && this.gen === gen && isPlayerPage() && getCurrentVideoId() === videoId;
    if (!stillValid()) {
      if (this.active && this.gen === gen) this.stop(false, false);
      return;
    }
    const lang = configRead('votTargetLang') || 'ru';
    const targetBase = normalizeLangCode(lang);
    const liveVoices = Boolean(configRead('votLiveVoices'));
    const oauthToken = liveVoices ? getValidOAuthToken() : '';
    const detectedAudioLang = clientLang || detectClientAudioLang(videoId);
    try {
      const res = await requestTranslation({
        videoId, lang, liveVoices, oauthToken, audioLang: detectedAudioLang,
        duration: Number(video.duration) > 0 ? Number(video.duration) : 310,
        videoTitle: getCurrentTitle(), firstRequest
      });
      if (!stillValid()) {
        if (this.active && this.gen === gen) this.stop(false, false);
        return;
      }
      if (res.status === 'same_language') {
        this.stop(false, true);
        const sameMsg = targetBase === 'ru' ? t('statusAlreadyRussian') : t('statusAlreadyTargetLang');
        showVotToast(sameMsg, 4000, 'yellow');
        return;
      }
      if (res.status === 'finished' && res.url) {
        return this.beginPlayback(video, gen, res, lang);
      }
      if (res.status === 'audio_requested') {
        if (this.pausedByVot && video && !video.paused) { try { video.pause(); } catch (_) {} }
        if (Date.now() - this.pollStartedAt >= MAX_WAIT_MS) {
          this.stop(false, true);
          showVotToast(t('statusAudioUploadFailed'), 5500, 'red');
          return;
        }
        const key = `${videoId}#${res.translationId || ''}`;
        if (res.translationId && !this.uploadedKeys.has(key)) {
          this.uploadedKeys.add(key);
          showVotToast(t('statusUploadingAudio'), 0, 'cyan');
          const up = await uploadAudioForTranslation({
            videoId,
            translationId: res.translationId,
            audioUrl: getCapturedAudioUrl(videoId),
            oauthToken,
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : ''
          }).catch(() => ({ ok: false }));
          if (!stillValid()) {
            if (this.active && this.gen === gen) this.stop(false, false);
            return;
          }
          if (up && up.uploaded) this.pollStartedAt = Date.now();
          else this.failedAudioUploadKeys.add(key);
          this.pollTimer = setTimeout(() => this.poll(video, videoId, gen, false, detectedAudioLang), 3500);
          return;
        }
        if (this.failedAudioUploadKeys.has(key)) {
          this.audioReqCount += 1;
          if (this.audioReqCount >= 3) {
            this.stop(false, true);
            showVotToast(t('statusAudioUploadFailed'), 5500, 'red');
            return;
          }
        }
        const waitAudioMsg = res.remainingTime > 0 ? t('statusWaiting').replace('{sec}', String(res.remainingTime)) : t('statusWaitingUnknown');
        showVotToast(waitAudioMsg, 0, 'cyan');
        this.pollTimer = setTimeout(() => this.poll(video, videoId, gen, false, detectedAudioLang), 4000);
        return;
      }
      if (res.status === 'waiting') {
        if (this.pausedByVot && video && !video.paused) { try { video.pause(); } catch (_) {} }
        if (Date.now() - this.pollStartedAt >= MAX_WAIT_MS) {
          this.stop(false, true);
          showVotToast(res.message || t('statusWaitingUnknown'), 5000, 'red');
          return;
        }
        const waitMsg = res.remainingTime > 0 ? t('statusWaiting').replace('{sec}', String(res.remainingTime)) : t('statusWaitingUnknown');
        showVotToast(waitMsg, 0, 'cyan');
        this.pollTimer = setTimeout(() => this.poll(video, videoId, gen, false, detectedAudioLang), POLL_DELAY_MS);
        return;
      }
      this.stop(false, true);
      showVotToast(`VOT: ${res.message || 'Ошибка перевода'}`, 5500, 'red');
    } catch (err) {
      if (!stillValid()) {
        if (this.active && this.gen === gen) this.stop(false, false);
        return;
      }
      this.stop(false, true);
      const em = err && err.message ? err.message : '';
      const text = em.indexOf('Failed to fetch') !== -1 || em.indexOf('Network') !== -1 ? t('statusBridgeError') : `VOT: ${em || 'Ошибка'}`;
      showVotToast(text, 5500, 'red');
    }
  }

  beginPlayback(video, gen, res, lang) {
    showVotToast(t('statusLoadingAudio'), 0, 'cyan');
    const codeUpper = String(lang || 'ru').toUpperCase();
    const readyText = res.fallbackToStandard
      ? t('statusReadyFallback').replace('{lang}', codeUpper)
      : (res.isLivelyVoice ? t('statusReadyLive') : t('statusReadyStd')).replace('{lang}', codeUpper);
    const readyVariant = res.fallbackToStandard ? 'yellow' : 'green';
    const player = new VotWavPlayer({
      video,
      originalVolume: configRead('votVideoVolume'),
      translationVolume: configRead('votAudioVolume'),
      onReady: () => {
        if (this.active && this.gen === gen) {
          this.resumeVideoIfPausedByVot();
          showVotToast(readyText, 4500, readyVariant);
        }
      },
      onBuffering: (busy) => { if (this.active && this.gen === gen) showVotToast(busy ? t('statusBuffering') : readyText, busy ? 0 : 3000, busy ? 'cyan' : readyVariant); },
      onError: (reason) => { if (this.active && this.gen === gen) { this.stop(false, true); showVotToast(`VOT: ${reason}`, 5500, 'red'); } }
    });
    this.player = player;
    player.start(res.url, res.duration, res.totalBytes);
  }
}

export function initVot() {
  if (!activeController) activeController = new VotController();
  return activeController;
}

export function toggleVot() {
  initVot().toggle();
}

export function isVotActive() {
  return Boolean(activeController && activeController.active);
}
