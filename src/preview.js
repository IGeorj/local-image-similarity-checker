// src/preview.js
import { openDB } from './query.js';

const $ = id => document.getElementById(id);

const REQUIRED_IDS = [
  'content', 'status', 'grantBtnContainer', 'grantBtn',
  'compare', 'imgQuery', 'imgMatch', 'divider',
  'score', 'thumbs',
];
const missing = REQUIRED_IDS.filter(id => !$(id));
if (missing.length > 0) {
  document.body.innerHTML =
    `<pre style="color:#f66;padding:20px">preview.html missing IDs: ${missing.join(', ')}</pre>`;
  throw new Error('preview.html missing IDs: ' + missing.join(', '));
}

const contentEl      = $('content');
const statusEl       = $('status');
const grantContainer = $('grantBtnContainer');
const grantBtn       = $('grantBtn');
const compareEl      = $('compare');
const queryImg       = $('imgQuery');
const matchImg       = $('imgMatch');
const dividerEl      = $('divider');
const dimQuery       = $('dimQuery');
const dimMatch       = $('dimMatch');
const scoreEl        = $('score');
const thumbsEl       = $('thumbs');

const state = { matches: [], queryUrl: null, queryDims: null, activeIndex: 0 };
const blobCache = new Map();
let dirHandle = null;

function getNotifId() {
  return new URLSearchParams(location.search).get('notif');
}

async function getDirectoryHandle() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readonly');
    const req = tx.objectStore('handles').get('imageDir');
    req.onsuccess = () => resolve(req.result);
    req.onerror  = () => reject(req.error);
  });
}

async function getFileCached(relPath) {
  if (blobCache.has(relPath)) return blobCache.get(relPath);
  const parts = relPath.split('/');
  let h = dirHandle;
  for (let i = 0; i < parts.length - 1; i++) h = await h.getDirectoryHandle(parts[i]);
  const fh = await h.getFileHandle(parts[parts.length - 1]);
  const file = await fh.getFile();
  const url = URL.createObjectURL(file);
  const record = { file, url, thumbUrl: null };
  blobCache.set(relPath, record);
  return record;
}

async function makeThumbUrl(relPath) {
  const cached = await getFileCached(relPath);
  if (cached.thumbUrl) return cached.thumbUrl;
  const bmp = await createImageBitmap(cached.file);
  const size = 110;
  const scale = Math.min(1, size / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
  cached.thumbUrl = URL.createObjectURL(blob);
  return cached.thumbUrl;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('Failed to load'));
    img.src = url;
  });
}

async function setActive(index) {
  state.activeIndex = index;
  const match = state.matches[index];
  const cached = await getFileCached(match.fileName);

  await new Promise(resolve => {
    matchImg.onload = resolve;
    matchImg.onerror = resolve;
    matchImg.src = cached.url;
  });

  const qDims = state.queryDims ? `${state.queryDims.width} × ${state.queryDims.height}` : '?';
  const mDims = `${matchImg.naturalWidth} × ${matchImg.naturalHeight}`;

  // New combined HTML layout
  scoreEl.innerHTML = `
    <div class="score-side left">
      <div class="label">Web image</div>
      <div class="value">${qDims}</div>
    </div>
    <div class="score-center">
      <div class="value">Score ${match.score.toFixed(3)}</div>
      <div class="filename" title="${match.fileName}">${match.fileName}</div>
    </div>
    <div class="score-side right">
      <div class="label">Local match</div>
      <div class="value">${mDims} • ${formatBytes(cached.file.size)}</div>
    </div>
  `;

  [...thumbsEl.querySelectorAll('.thumb')].forEach((el, i) => {
    el.classList.toggle('active', i === index);
  });
}

async function init() {
  const notifId = getNotifId();
  if (!notifId) { statusEl.textContent = 'No notification id.'; return; }

  const key = `notif_${notifId}`;
  const data = (await chrome.storage.session.get(key))[key];
  if (!data || !data.matches?.length) {
    statusEl.textContent = 'Notification data expired. Re-run the check.';
    return;
  }
  state.matches = data.matches;
  state.queryUrl = data.queryUrl;

  dirHandle = await getDirectoryHandle();
  if (!dirHandle) {
    statusEl.textContent = 'No folder handle stored. Re-select the folder in options.';
    return;
  }
  let perm = await dirHandle.queryPermission({ mode: 'read' });
  if (perm !== 'granted') {
    grantContainer.style.display = 'block';
    statusEl.textContent = 'File access permission required.';
    grantBtn.onclick = async () => {
      const p = await dirHandle.requestPermission({ mode: 'read' });
      if (p === 'granted') {
        grantContainer.style.display = 'none';
        statusEl.textContent = 'Loading…';
        init().catch(err => { statusEl.className = 'error'; statusEl.textContent = `Error: ${err.message}`; });
      }
    };
    return;
  }

  let queryLoaded = false;
  if (state.queryUrl) {
    try {
      const dims = await loadImage(state.queryUrl);
      queryImg.src = state.queryUrl;
      state.queryDims = dims; // <-- Save dims here
      compareEl.style.aspectRatio = `${dims.width} / ${dims.height}`;
      queryLoaded = true;
    } catch (err) {
      dimQuery.textContent = `(failed: ${err.message})`;
    }
  }

  thumbsEl.innerHTML = '';
  for (let i = 0; i < state.matches.length; i++) {
    const m = state.matches[i];
    const el = document.createElement('div');
    el.className = 'thumb';
    el.innerHTML = `<img alt=""><div class="lbl">${m.score.toFixed(3)}</div>`;
    el.addEventListener('click', () => setActive(i));
    thumbsEl.appendChild(el);
    try { el.querySelector('img').src = await makeThumbUrl(m.fileName); } catch {}
  }

  await setActive(0);

  let dragging = false;
  const updateDivider = (clientX) => {
    const rect = compareEl.getBoundingClientRect();
    const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    dividerEl.style.left = `${pct}%`;
    queryImg.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    matchImg.style.clipPath = `inset(0 0 0 ${pct}%)`;
  };
  compareEl.addEventListener('pointerdown', (e) => {
    dragging = true; compareEl.setPointerCapture(e.pointerId); updateDivider(e.clientX);
  });
  compareEl.addEventListener('pointermove', (e) => {
    if (dragging) updateDivider(e.clientX);
  });
  compareEl.addEventListener('pointerup', (e) => {
    dragging = false; compareEl.releasePointerCapture(e.pointerId);
  });

  if (!queryLoaded) queryImg.style.display = 'none';

  statusEl.style.display = 'none';
  contentEl.style.display = 'flex';
}

window.addEventListener('beforeunload', () => {
  for (const r of blobCache.values()) {
    if (r.url) URL.revokeObjectURL(r.url);
    if (r.thumbUrl) URL.revokeObjectURL(r.thumbUrl);
  }
});

init().catch(err => {
  console.error(err);
  statusEl.className = 'error';
  statusEl.textContent = `Error: ${err.message}`;
});