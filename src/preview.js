// src/preview.js
import { getStoredDirectoryHandle } from './db.js';

const $ = id => document.getElementById(id);

const REQUIRED_IDS = [
  'content', 'status', 'grantBtnContainer', 'grantBtn',
  'compare', 'imgQuery', 'imgMatch', 'divider',
  'score', 'thumbs',
];
const missing = REQUIRED_IDS.filter(id => !$(id));
if (missing.length > 0) {
  const pre = document.createElement('pre');
  pre.style.color = '#f66';
  pre.style.padding = '20px';
  pre.textContent = `preview.html missing IDs: ${missing.join(', ')}`;
  document.body.replaceChildren(pre);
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
const scoreEl        = $('score');
const thumbsEl       = $('thumbs');

const state = {
  matches: [], stats: null, queryUrl: null, queryFile: null, queryDims: null,
  querySource: 'web', queryLabel: null, mode: null, activeIndex: 0,
};
const blobCache = new Map();
let dirHandle = null;

function getNotifId() {
  return new URLSearchParams(location.search).get('notif');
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

let scoreBar = null;

// Built once, then updated via textContent. Never uses innerHTML so a filename
// containing markup cannot inject anything into the extension page.
function buildScoreBar() {
  if (scoreBar) return scoreBar;

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const queryLabel = el('div', 'label', 'Web image');
  const queryDims = el('div', 'value', '?');
  const score     = el('div', 'value', '?');
  const fileName  = el('div', 'filename');
  const note      = el('div', 'note');
  const matchLabel = el('div', 'label', 'Local match');
  const matchDims = el('div', 'value', '?');

  const left = el('div', 'score-side left');
  left.append(queryLabel, queryDims);

  const center = el('div', 'score-center');
  center.append(score, fileName, note);

  const right = el('div', 'score-side right');
  right.append(matchLabel, matchDims);

  scoreEl.replaceChildren(left, center, right);
  scoreBar = { queryLabel, queryDims, score, fileName, note, matchLabel, matchDims };
  return scoreBar;
}

/**
 * Explain the score using the library distribution, so the threshold can be
 * judged against real numbers instead of being a magic constant.
 */
function describeStats(stats) {
  if (!stats || !stats.count) return '';
  const parts = [
    `${stats.count.toLocaleString()} images scanned`,
    `p50 ${stats.p50.toFixed(3)}`,
    `p99 ${stats.p99.toFixed(3)}`,
    `max ${stats.max.toFixed(3)}`,
  ];
  if (typeof stats.threshold === 'number') parts.push(`threshold ${stats.threshold.toFixed(2)}`);
  return parts.join(' · ');
}

let sliderReady = false;

function setupSlider() {
  if (sliderReady) return;
  sliderReady = true;

  let dragging = false;

  const updateDivider = (clientX) => {
    const rect = compareEl.getBoundingClientRect();
    if (rect.width === 0) return;
    const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    dividerEl.style.left = `${pct}%`;
    queryImg.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    matchImg.style.clipPath = `inset(0 0 0 ${pct}%)`;
  };

  const stop = (e) => {
    dragging = false;
    if (e.pointerId !== undefined && compareEl.hasPointerCapture?.(e.pointerId)) {
      compareEl.releasePointerCapture(e.pointerId);
    }
  };

  compareEl.addEventListener('pointerdown', (e) => {
    dragging = true;
    compareEl.setPointerCapture(e.pointerId);
    updateDivider(e.clientX);
  });
  compareEl.addEventListener('pointermove', (e) => {
    if (dragging) updateDivider(e.clientX);
  });
  compareEl.addEventListener('pointerup', stop);
  // Without this a cancelled gesture (e.g. a system swipe) leaves dragging=true.
  compareEl.addEventListener('pointercancel', stop);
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

  const bar = buildScoreBar();
  const isDup = state.mode === 'duplicates';
  bar.queryLabel.textContent =
    state.queryLabel ?? (state.querySource === 'file' ? 'Your image' : 'Web image');
  bar.matchLabel.textContent = isDup ? 'Compare with' : 'Local match';
  bar.queryDims.textContent = qDims;
  bar.score.textContent = isDup
    ? `${(match.score * 100).toFixed(1)}% of pixels match`
    : `Score ${match.score.toFixed(3)}` +
      (typeof state.stats?.margin === 'number' ? ` · +${state.stats.margin.toFixed(3)} vs next` : '');
  bar.fileName.textContent = match.fileName;
  bar.fileName.title = match.fileName;
  bar.note.textContent = describeStats(state.stats);
  bar.matchDims.textContent = `${mDims} • ${formatBytes(cached.file.size)}`;

  [...thumbsEl.querySelectorAll('.thumb')].forEach((el, i) => {
    el.classList.toggle('active', i === index);
  });
}

async function init() {
  // init() runs a second time after the user grants folder access, so only
  // read the payload from session storage on the first pass.
  if (state.matches.length === 0) {
    const notifId = getNotifId();
    if (!notifId) { statusEl.textContent = 'No notification id.'; return; }

    const key = `notif_${notifId}`;
    const data = (await chrome.storage.session.get(key))[key];
    if (!data || !data.matches?.length) {
      statusEl.textContent = 'Notification data expired. Re-run the check.';
      return;
    }
    state.matches = data.matches;
    state.stats = data.stats ?? null;
    state.querySource = data.querySource ?? 'web';
    state.queryLabel = data.queryLabel ?? null;
    state.mode = data.mode ?? null;
    // Duplicate reviews load both sides from the folder, at full resolution.
    state.queryFile = data.queryFile ?? null;
    // A dropped file arrives as a downscaled data URL; a web image keeps its URL.
    state.queryUrl = data.queryUrl ?? data.queryPreview?.url ?? null;
    // Prefer the original dimensions over the (downscaled) preview's.
    if (data.queryPreview) {
      state.queryDims = { width: data.queryPreview.width, height: data.queryPreview.height };
    }
  }

  dirHandle = await getStoredDirectoryHandle();
  if (!dirHandle) {
    statusEl.textContent = 'No folder handle stored. Re-select the folder in options.';
    return;
  }
  const perm = await dirHandle.queryPermission({ mode: 'read' });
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
  try {
    if (state.queryFile && dirHandle) {
      // Load file A from the folder as well: identical source, identical
      // resolution — no downscaled-vs-original comparison illusion.
      const cached = await getFileCached(state.queryFile);
      const dims = await loadImage(cached.url);
      queryImg.src = cached.url;
      state.queryDims = state.queryDims ?? dims;
      compareEl.style.aspectRatio = `${state.queryDims.width} / ${state.queryDims.height}`;
      queryLoaded = true;
    } else if (state.queryUrl) {
      const dims = await loadImage(state.queryUrl);
      queryImg.src = state.queryUrl;
      // Downscaled previews keep the original dimensions for the readout.
      if (!state.queryDims) state.queryDims = dims;
      compareEl.style.aspectRatio = `${state.queryDims.width} / ${state.queryDims.height}`;
      queryLoaded = true;
    }
  } catch (err) {
    console.warn('[Preview] Could not load the query image:', err);
  }

  thumbsEl.replaceChildren();
  state.matches.forEach((m, i) => {
    const thumb = document.createElement('div');
    thumb.className = 'thumb';

    const img = document.createElement('img');
    img.alt = `Match ${i + 1}`;

    const label = document.createElement('div');
    label.className = 'lbl';
    label.textContent = m.score.toFixed(3);

    thumb.append(img, label);
    thumb.addEventListener('click', () => setActive(i));
    thumbsEl.appendChild(thumb);
  });

  // Generate all thumbnails concurrently instead of awaiting them one by one.
  await Promise.all(state.matches.map((m, i) =>
    makeThumbUrl(m.fileName)
      .then(url => { thumbsEl.children[i].querySelector('img').src = url; })
      .catch(err => console.warn('[Preview] Thumbnail failed:', m.fileName, err.message))
  ));

  await setActive(0);
  setupSlider();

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