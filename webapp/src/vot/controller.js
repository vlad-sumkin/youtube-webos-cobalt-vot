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

/** Shows or updates an in-place VOT OSD notification in .ytaf-notification-container. */
export function showVotToast(message, time = 4000, variant = 'cyan') {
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

function getCurrentVideoId() {
  const sources = [window.location.href, window.location.hash, window.location.search];
  for (let i = 0; i < sources.length; i += 1) {
    const s = sources[i];
    if (!s) continue;
    const m = String(s).match(/[?&#]v=([^&#]+)/) || String(s).match(/\/shorts\/([a-zA-Z0-9_-]{11})/);
    if (m && m[1]) return decodeURIComponent(m[1]).replace(/^v=/, '');
  }
  try {
    const playerEl = document.getElementById('ytlr-player__player-container-player') || document.querySelector('.html5-video-player');
    const data = playerEl && typeof playerEl.getVideoData === 'function' ? playerEl.getVideoData() : null;
    if (data && data.video_id) return data.video_id;
  } catch (_) {}
  const initId = window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.videoDetails && window.ytInitialPlayerResponse.videoDetails.videoId;
  return initId || '';
}

function getCurrentTitle() {
  const title = window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.videoDetails && window.ytInitialPlayerResponse.videoDetails.title;
  return title || document.title || '';
}

function isPlayerPage() {
  const b = document.body;
  return Boolean(b && (b.classList.contains('WEB_PAGE_TYPE_WATCH') || b.classList.contains('WEB_PAGE_TYPE_SHORTS')));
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
    const playerEl = document.getElementById('ytlr-player__player-container-player') || document.querySelector('.html5-video-player');
    const pr = (playerEl && typeof playerEl.getPlayerResponse === 'function' ? playerEl.getPlayerResponse() : null) || window.ytInitialPlayerResponse;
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

class VotController {
  constructor() {
    this.active = false;
    this.gen = 0;
    this.pollTimer = null;
    this.player = null;
    this.lastVideoId = '';
    this.pollStartedAt = 0;
    this.uploadedKeys = new Set();
    this.failedAudioUploadKeys = new Set();
    this.audioReqCount = 0;

    installAudioUrlSniffer();
    setInterval(() => this.checkVideoChange(), 1000);
    document.addEventListener('ytaf-config-changed', (evt) => this.onConfigChanged(evt && evt.detail), true);
  }

  onConfigChanged(detail) {
    if (!detail || !detail.key) return;
    if (detail.key === 'votAudioVolume' || detail.key === 'votVideoVolume') {
      if (this.player) this.player.setVolumes(configRead('votVideoVolume'), configRead('votAudioVolume'));
    } else if (detail.key === 'enableVot' && !detail.value && this.active) {
      this.stop(true);
    } else if ((detail.key === 'votTargetLang' || detail.key === 'votLiveVoices') && this.active) {
      clearBridgeCache();
      this.start();
    }
  }

  checkVideoChange() {
    const onWatch = isPlayerPage();
    const vid = onWatch ? getCurrentVideoId() : '';
    if (vid === this.lastVideoId) return;
    this.lastVideoId = vid;
    if (this.active) this.stop(false);
    if (vid && configRead('enableVot') && configRead('votAutoTranslate')) {
      this.start();
    }
  }

  toggle() {
    if (!configRead('enableVot')) {
      showVotToast(t('statusDisabled'), 4000, 'yellow');
      return;
    }
    if (this.active) this.stop(true);
    else this.start();
  }

  start() {
    if (!configRead('enableVot')) return;
    this.stop(false);
    const video = document.querySelector('video');
    const videoId = getCurrentVideoId();
    if (!video || !videoId) {
      showVotToast(t('statusNoVideo'), 4000, 'yellow');
      return;
    }
    this.active = true;
    const gen = ++this.gen;
    this.pollStartedAt = Date.now();
    this.uploadedKeys.clear();
    this.failedAudioUploadKeys.clear();
    this.audioReqCount = 0;
    const wantedLive = Boolean(configRead('votLiveVoices'));
    const token = wantedLive ? getValidOAuthToken() : '';
    const msg = !wantedLive ? t('statusRequestStd') : (token ? t('statusRequestLive') : t('statusRequestNoAuth'));
    showVotToast(msg, 0, 'cyan');
    this.poll(video, videoId, gen, true);
  }

  stop(notify) {
    const wasActive = this.active;
    this.active = false;
    this.gen += 1;
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
    if (this.player) { this.player.destroy(); this.player = null; }
    if (notify && wasActive) showVotToast(t('statusOff'), 3000, 'yellow');
  }

  async poll(video, videoId, gen, firstRequest) {
    if (!this.active || this.gen !== gen) return;
    const lang = configRead('votTargetLang') || 'ru';
    const liveVoices = Boolean(configRead('votLiveVoices'));
    const oauthToken = liveVoices ? getValidOAuthToken() : '';
    try {
      const res = await requestTranslation({
        videoId, lang, liveVoices, oauthToken,
        duration: Number(video.duration) > 0 ? Number(video.duration) : 310,
        videoTitle: getCurrentTitle(), firstRequest
      });
      if (!this.active || this.gen !== gen) return;
      if (res.status === 'finished' && res.url) {
        return this.beginPlayback(video, gen, res, lang);
      }
      if (res.status === 'audio_requested') {
        if (Date.now() - this.pollStartedAt >= MAX_WAIT_MS) {
          this.stop(false);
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
          if (!this.active || this.gen !== gen) return;
          if (up && up.uploaded) this.pollStartedAt = Date.now();
          else this.failedAudioUploadKeys.add(key);
          this.pollTimer = setTimeout(() => this.poll(video, videoId, gen, false), 3500);
          return;
        }
        if (this.failedAudioUploadKeys.has(key)) {
          this.audioReqCount += 1;
          if (this.audioReqCount >= 3) {
            this.stop(false);
            showVotToast(t('statusAudioUploadFailed'), 5500, 'red');
            return;
          }
        }
        const waitAudioMsg = res.remainingTime > 0 ? t('statusWaiting').replace('{sec}', String(res.remainingTime)) : t('statusWaitingUnknown');
        showVotToast(waitAudioMsg, 0, 'cyan');
        this.pollTimer = setTimeout(() => this.poll(video, videoId, gen, false), 4000);
        return;
      }
      if (res.status === 'waiting') {
        if (Date.now() - this.pollStartedAt >= MAX_WAIT_MS) {
          this.stop(false);
          showVotToast(res.message || t('statusWaitingUnknown'), 5000, 'red');
          return;
        }
        const waitMsg = res.remainingTime > 0 ? t('statusWaiting').replace('{sec}', String(res.remainingTime)) : t('statusWaitingUnknown');
        showVotToast(waitMsg, 0, 'cyan');
        this.pollTimer = setTimeout(() => this.poll(video, videoId, gen, false), POLL_DELAY_MS);
        return;
      }
      this.stop(false);
      showVotToast(`VOT: ${res.message || 'Ошибка перевода'}`, 5500, 'red');
    } catch (err) {
      if (!this.active || this.gen !== gen) return;
      this.stop(false);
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
      onReady: () => { if (this.active && this.gen === gen) showVotToast(readyText, 4500, readyVariant); },
      onBuffering: (busy) => { if (this.active && this.gen === gen) showVotToast(busy ? t('statusBuffering') : readyText, busy ? 0 : 3000, busy ? 'cyan' : readyVariant); },
      onError: (reason) => { if (this.active && this.gen === gen) { this.stop(false); showVotToast(`VOT: ${reason}`, 5500, 'red'); } }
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
