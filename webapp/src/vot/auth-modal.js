import { text as languageText } from '../languages/index.js';
import { createPkceSession, exchangeYandexCode } from './bridge.js';
import { showVotToast } from './controller.js';

let modalRoot = null;
let keyGrid = [];
let keyRects = [];
let focusRow = 0;
let focusCol = 0;
let prevFocusedCell = null;
let lastDownTs = 0;
let codeStr = '';
let upperCase = false;
let pkceSession = null;
let busy = false;
let successCb = null;
let restoreFocusEl = null;
let hiddenUiEl = null;
let savedUiDisplay = '';
let pausedVideoEl = null;
let hoverTimer = null;
let pendingHover = null;

function t(key) {
  return languageText('vot', key);
}

export function isVotAuthModalOpen() {
  return Boolean(modalRoot);
}

/** Finds key cell entry matching viewport pointer coordinates. */
export function hitTestKeyRects(rects, clientX, clientY) {
  if (!Array.isArray(rects) || typeof clientX !== 'number' || typeof clientY !== 'number') return null;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (clientX >= r.x && clientX <= r.x + r.w && clientY >= r.y && clientY <= r.y + r.h) {
      return r;
    }
  }
  return null;
}

function applyKeyVisual(cell, focused) {
  if (!cell || !cell.el) return;
  const st = cell.el.style;
  if (focused) {
    st.backgroundColor = '#2f5741';
    st.borderColor = '#75ed9d';
  } else if (cell.action === 'shift' && upperCase) {
    st.backgroundColor = '#2d4c63';
    st.borderColor = '#7ee3ff';
  } else if (cell.action === 'submit') {
    st.backgroundColor = '#19442d';
    st.borderColor = '#368055';
  } else {
    st.backgroundColor = '#222930';
    st.borderColor = '#323b44';
  }
}

function setFocus(r, c) {
  if (!keyGrid.length) return;
  focusRow = Math.max(0, Math.min(keyGrid.length - 1, r));
  focusCol = Math.max(0, Math.min(keyGrid[focusRow].length - 1, c));
  const nextCell = keyGrid[focusRow][focusCol];
  if (prevFocusedCell === nextCell) return;
  if (prevFocusedCell) applyKeyVisual(prevFocusedCell, false);
  applyKeyVisual(nextCell, true);
  prevFocusedCell = nextCell;
}

function findKeyCell(target) {
  let el = target;
  while (el && el !== modalRoot) {
    if (el.__votCell) return el.__votCell;
    el = el.parentNode;
  }
  return null;
}

function resolveCellFromEvent(evt) {
  const byDom = findKeyCell(evt && evt.target);
  if (byDom) return byDom;
  if (evt && typeof evt.clientX === 'number' && typeof evt.clientY === 'number') {
    return hitTestKeyRects(keyRects, evt.clientX, evt.clientY);
  }
  return null;
}

function onModalMouseMove(evt) {
  if (!modalRoot) return;
  pendingHover = { target: evt.target, clientX: evt.clientX, clientY: evt.clientY };
  if (hoverTimer !== null) return;
  hoverTimer = setTimeout(() => {
    hoverTimer = null;
    if (!modalRoot || !pendingHover) return;
    const snap = pendingHover;
    pendingHover = null;
    const cell = resolveCellFromEvent(snap);
    if (cell) setFocus(cell.r, cell.c);
  }, 80);
}

function onModalPointerDown(evt) {
  if (!modalRoot) return;
  evt.preventDefault();
  evt.stopPropagation();
  const now = Date.now();
  if (evt.type === 'mousedown' && now - lastDownTs < 120) return;
  const cell = resolveCellFromEvent(evt);
  if (!cell) return;
  lastDownTs = now;
  setFocus(cell.r, cell.c);
  handleAction(cell.action);
}

function onModalClick(evt) {
  if (!modalRoot) return;
  evt.preventDefault();
  evt.stopPropagation();
  if (Date.now() - lastDownTs < 450) return;
  const cell = resolveCellFromEvent(evt);
  if (!cell) return;
  setFocus(cell.r, cell.c);
  handleAction(cell.action);
}

function refreshCaseKeys() {
  for (let i = 0; i < keyGrid.length; i += 1) {
    for (let j = 0; j < keyGrid[i].length; j += 1) {
      const cell = keyGrid[i][j];
      if (cell.isLetter) {
        cell.el.textContent = upperCase ? cell.action.toUpperCase() : cell.action.toLowerCase();
      } else if (cell.action === 'shift') {
        applyKeyVisual(cell, cell === prevFocusedCell);
      }
    }
  }
}

function updateCodeView() {
  const box = document.getElementById('ytaf-vot-code-box');
  if (!box) return;
  box.textContent = codeStr ? codeStr : t('authCodePlaceholder');
  box.style.color = codeStr ? '#9af4b4' : '#6c7a86';
  box.style.letterSpacing = codeStr ? '0.25vw' : '0';
  box.style.fontSize = codeStr ? '3.1vh' : '2.1vh';
}

function setStatus(msg, isError) {
  const st = document.getElementById('ytaf-vot-auth-status');
  if (!st) return;
  st.textContent = msg || '';
  st.style.color = isError ? '#ff8282' : '#7ee3ff';
}

async function submitCode() {
  if (busy) return;
  if (!codeStr) {
    setStatus(t('authCodePlaceholder'), true);
    return;
  }
  busy = true;
  setStatus(t('authChecking'), false);
  try {
    const res = await exchangeYandexCode(codeStr, pkceSession ? pkceSession.codeVerifier : '');
    const okMsg = t('authSuccess').replace('{user}', res.user);
    setStatus(okMsg, false);
    showVotToast(`VOT: ${okMsg}`, 4000, 'green');
    if (typeof successCb === 'function') successCb(res);
    setTimeout(() => closeVotAuthModal(), 800);
  } catch (err) {
    setStatus(err && err.message ? err.message : 'Ошибка входа в Яндекс', true);
  } finally {
    busy = false;
  }
}

function handleAction(action, directChar) {
  if (action === 'close') return closeVotAuthModal();
  if (busy) return;
  if (action === 'shift') {
    upperCase = !upperCase;
    return refreshCaseKeys();
  }
  if (action === 'back') {
    codeStr = codeStr.slice(0, -1);
    return updateCodeView();
  }
  if (action === 'clear') {
    codeStr = '';
    setStatus('', false);
    return updateCodeView();
  }
  if (action === 'submit') return submitCode();
  if (action.length === 1 && codeStr.length < 128) {
    const ch = directChar || (/[a-z]/i.test(action) ? (upperCase ? action.toUpperCase() : action.toLowerCase()) : action);
    codeStr += ch;
    updateCodeView();
  }
}

function printableFromEvent(evt) {
  const kc = evt.keyCode || evt.which || 0;
  if (evt.key && /^[a-zA-Z0-9_-]$/.test(evt.key)) return evt.key;
  if (kc >= 48 && kc <= 57) return String(kc - 48);
  if (kc >= 96 && kc <= 105) return String(kc - 96);
  return null;
}

function onModalKey(evt) {
  if (!modalRoot) return;
  evt.preventDefault();
  evt.stopPropagation();
  if (evt.type !== 'keydown' || evt.repeat) return;
  const kc = evt.keyCode || evt.which || 0;
  if (evt.key === 'Escape' || kc === 27 || kc === 461) return closeVotAuthModal();
  if (evt.key === 'Backspace' || kc === 8) return handleAction('back');
  if (evt.key === 'ArrowUp' || kc === 38) return setFocus(focusRow - 1, focusCol);
  if (evt.key === 'ArrowDown' || kc === 40) return setFocus(focusRow + 1, focusCol);
  if (evt.key === 'ArrowLeft' || kc === 37) return setFocus(focusRow, focusCol - 1);
  if (evt.key === 'ArrowRight' || kc === 39) return setFocus(focusRow, focusCol + 1);
  const ch = printableFromEvent(evt);
  if (ch !== null) return handleAction(ch, ch);
  if (evt.key === 'Enter' || evt.key === ' ' || kc === 13 || kc === 32) {
    const item = keyGrid[focusRow] && keyGrid[focusRow][focusCol];
    if (item) handleAction(item.action);
  }
}

export function closeVotAuthModal() {
  if (!modalRoot) return;
  if (hoverTimer !== null) {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  }
  pendingHover = null;
  document.removeEventListener('keydown', onModalKey, true);
  document.removeEventListener('keyup', onModalKey, true);
  document.removeEventListener('mousemove', onModalMouseMove, true);
  document.removeEventListener('pointerdown', onModalPointerDown, true);
  document.removeEventListener('mousedown', onModalPointerDown, true);
  document.removeEventListener('click', onModalClick, true);
  if (modalRoot.parentNode) modalRoot.parentNode.removeChild(modalRoot);
  modalRoot = null;
  keyGrid = [];
  keyRects = [];
  prevFocusedCell = null;
  lastDownTs = 0;
  busy = false;
  if (hiddenUiEl) {
    hiddenUiEl.style.display = savedUiDisplay;
    hiddenUiEl = null;
    savedUiDisplay = '';
  }
  if (pausedVideoEl) {
    try {
      if (pausedVideoEl.isConnected && typeof pausedVideoEl.play === 'function') {
        pausedVideoEl.play();
      }
    } catch (_) {}
    pausedVideoEl = null;
  }
  if (restoreFocusEl && restoreFocusEl.isConnected && typeof restoreFocusEl.focus === 'function') {
    try { restoreFocusEl.focus({ preventScroll: true }); } catch (_) { restoreFocusEl.focus(); }
  }
  restoreFocusEl = null;
}

/** Renders QR run-length rectangles as pure positioned DIVs for Cobalt compatibility. */
export function renderQrGrid(container, qrGrid, maxBoxPx = 260) {
  container.textContent = '';
  const cellPx = Math.max(3, Math.floor(maxBoxPx / qrGrid.totalSize));
  const dimPx = qrGrid.totalSize * cellPx;
  container.style.width = `${dimPx}px`;
  container.style.height = `${dimPx}px`;
  for (let i = 0; i < qrGrid.rects.length; i += 1) {
    const r = qrGrid.rects[i];
    const el = document.createElement('div');
    el.className = 'ytaf-vot-qr-run';
    el.style.left = `${r.x * cellPx}px`;
    el.style.top = `${r.y * cellPx}px`;
    el.style.width = `${r.w * cellPx}px`;
    el.style.height = `${r.h * cellPx}px`;
    container.appendChild(el);
  }
  return dimPx;
}

export async function openVotAuthModal(onSuccess) {
  closeVotAuthModal();
  restoreFocusEl = document.activeElement;
  if (restoreFocusEl && typeof restoreFocusEl.blur === 'function') {
    try { restoreFocusEl.blur(); } catch (_) {}
  }
  hiddenUiEl = document.querySelector('.ytaf-ui-container');
  if (hiddenUiEl) {
    savedUiDisplay = hiddenUiEl.style.display || '';
    hiddenUiEl.style.display = 'none';
  }
  const vid = document.querySelector('video');
  if (vid && !vid.paused && typeof vid.pause === 'function') {
    try {
      vid.pause();
      pausedVideoEl = vid;
    } catch (_) {}
  }
  prevFocusedCell = null;
  lastDownTs = 0;
  keyRects = [];
  successCb = onSuccess || null;
  codeStr = '';
  upperCase = false;
  busy = false;

  const vw = Math.max(640, Math.round(window.innerWidth || 1280));
  const vh = Math.max(360, Math.round(window.innerHeight || 720));
  const cardW = Math.round(vw * 0.80);
  const cardH = Math.round(vh * 0.80);
  const cardLeft = Math.round((vw - cardW) / 2);
  const cardTop = Math.round((vh - cardH) / 2);
  const padX = Math.round(cardW * 0.028);
  const padY = Math.round(cardH * 0.036);
  const innerW = cardW - padX * 2;
  const titleH = Math.round(vh * 0.056);
  const bodyTop = padY + titleH + Math.round(vh * 0.024);
  const colGap = Math.round(cardW * 0.028);
  const leftW = Math.round(innerW * 0.30);
  const rightLeft = padX + leftW + colGap;
  const rightW = innerW - leftW - colGap;
  const qrBoxSize = Math.min(leftW, Math.round(vh * 0.36));
  const qrBoxLeft = padX + Math.round((leftW - qrBoxSize) / 2);
  const qrInnerMax = Math.max(120, qrBoxSize - Math.max(12, Math.round(vh * 0.02)));

  const root = document.createElement('div');
  root.className = 'ytaf-vot-auth-overlay';
  const card = document.createElement('div');
  card.className = 'ytaf-vot-auth-card';
  card.style.left = `${cardLeft}px`;
  card.style.top = `${cardTop}px`;
  card.style.width = `${cardW}px`;
  card.style.height = `${cardH}px`;

  const title = document.createElement('div');
  title.className = 'ytaf-vot-auth-title';
  title.textContent = t('authTitle');
  title.style.left = `${padX}px`;
  title.style.top = `${padY}px`;
  title.style.width = `${innerW}px`;
  title.style.height = `${titleH}px`;
  title.style.lineHeight = `${titleH}px`;
  card.appendChild(title);

  const qrBox = document.createElement('div');
  qrBox.className = 'ytaf-vot-qr-box';
  qrBox.style.left = `${qrBoxLeft}px`;
  qrBox.style.top = `${bodyTop}px`;
  qrBox.style.width = `${qrBoxSize}px`;
  qrBox.style.height = `${qrBoxSize}px`;
  const qrGridEl = document.createElement('div');
  qrGridEl.className = 'ytaf-vot-qr-grid';
  qrBox.appendChild(qrGridEl);
  card.appendChild(qrBox);

  const hint = document.createElement('div');
  hint.className = 'ytaf-vot-auth-hint';
  hint.textContent = t('authHint');
  hint.style.left = `${padX}px`;
  hint.style.top = `${bodyTop + qrBoxSize + Math.round(vh * 0.018)}px`;
  hint.style.width = `${leftW}px`;
  card.appendChild(hint);

  const lblH = Math.round(vh * 0.030);
  const lbl = document.createElement('div');
  lbl.className = 'ytaf-vot-code-label';
  lbl.textContent = t('authCodeLabel');
  lbl.style.left = `${rightLeft}px`;
  lbl.style.top = `${bodyTop}px`;
  lbl.style.width = `${rightW}px`;
  lbl.style.height = `${lblH}px`;
  card.appendChild(lbl);

  const codeTop = bodyTop + lblH + Math.round(vh * 0.008);
  const codeH = Math.round(vh * 0.068);
  const box = document.createElement('div');
  box.id = 'ytaf-vot-code-box';
  box.className = 'ytaf-vot-code-box';
  box.style.left = `${rightLeft}px`;
  box.style.top = `${codeTop}px`;
  box.style.width = `${rightW}px`;
  box.style.height = `${codeH}px`;
  box.style.lineHeight = `${codeH - 4}px`;
  card.appendChild(box);

  const charRow = (chars) => chars.split('').map((ch) => [ch, ch, /^[a-z]$/.test(ch)]);
  const rowsDef = [
    charRow('1234567890'),
    charRow('qwertyuiop'),
    [...charRow('asdfghjkl'), ['back', t('authBack'), false]],
    [['shift', '⇧', false], ...charRow('zxcvbnm-_')],
    [['clear', t('authClear'), false], ['submit', t('authSubmit'), false], ['close', t('authClose'), false]]
  ];
  const keysTop = codeTop + codeH + Math.round(vh * 0.018);
  const keyGapX = Math.max(4, Math.round(vw * 0.005));
  const keyGapY = Math.max(4, Math.round(vh * 0.010));
  const keyH = Math.round(vh * 0.062);

  keyGrid = rowsDef.map((row, rIdx) => {
    const len = row.length;
    const baseW = Math.floor((rightW - keyGapX * (len - 1)) / len);
    const keyY = keysTop + rIdx * (keyH + keyGapY);
    return row.map(([act, text, isLetter], cIdx) => {
      const keyX = rightLeft + cIdx * (baseW + keyGapX);
      const keyW = cIdx === len - 1 ? (rightLeft + rightW - keyX) : baseW;
      const btn = document.createElement('div');
      btn.className = 'ytaf-vot-key' + (act === 'submit' ? ' ytaf-vot-key-primary' : '');
      btn.textContent = text;
      btn.style.left = `${keyX}px`;
      btn.style.top = `${keyY}px`;
      btn.style.width = `${keyW}px`;
      btn.style.height = `${keyH}px`;
      btn.style.lineHeight = `${keyH - 4}px`;
      const cellMeta = { r: rIdx, c: cIdx, action: act };
      btn.__votCell = cellMeta;
      keyRects.push({
        r: rIdx,
        c: cIdx,
        action: act,
        x: cardLeft + 2 + keyX,
        y: cardTop + 2 + keyY,
        w: keyW,
        h: keyH
      });
      card.appendChild(btn);
      return { action: act, isLetter, el: btn };
    });
  });

  const status = document.createElement('div');
  status.id = 'ytaf-vot-auth-status';
  status.className = 'ytaf-vot-auth-status';
  status.style.left = `${rightLeft}px`;
  status.style.top = `${keysTop + rowsDef.length * (keyH + keyGapY) + Math.round(vh * 0.012)}px`;
  status.style.width = `${rightW}px`;
  card.appendChild(status);

  root.appendChild(card);
  document.body.appendChild(root);
  modalRoot = root;
  updateCodeView();
  document.addEventListener('keydown', onModalKey, true);
  document.addEventListener('keyup', onModalKey, true);
  document.addEventListener('mousemove', onModalMouseMove, true);
  document.addEventListener('pointerdown', onModalPointerDown, true);
  document.addEventListener('mousedown', onModalPointerDown, true);
  document.addEventListener('click', onModalClick, true);
  setFocus(0, 0);

  try {
    pkceSession = await createPkceSession();
    if (modalRoot !== root) return;
    const dimPx = renderQrGrid(qrGridEl, pkceSession.qrGrid, qrInnerMax);
    const off = Math.max(0, Math.floor((qrBoxSize - dimPx) / 2));
    qrGridEl.style.left = `${off}px`;
    qrGridEl.style.top = `${off}px`;
  } catch (err) {
    setStatus(err && err.message ? err.message : 'Ошибка генерации QR', true);
  }
}
