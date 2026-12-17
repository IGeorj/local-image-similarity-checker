// src/popup.js
// Toolbar popup: index status, "find similar for a local file", and settings.
import { estimateIndexBytes, getStoredDirectoryHandle } from './db.js';
import { getSettings, setSettings, DEVICE_OPTIONS, MODEL_OPTIONS } from './settings.js';

// chrome.runtime messages carry the image as a data URL, so keep it modest.
const MAX_FILE_BYTES = 16 * 1024 * 1024;

const $ = id => document.getElementById(id);

const els = {
  indexCount: $('indexCount'),
  folderName: $('folderName'),
  engine: $('engine'),
  idleUnload: $('idleUnload'),
  recent: $('recent'),
  indexSize: $('indexSize'),
  modelCache: $('modelCache'),
  openOptions: $('openOptions'),
  drop: $('drop'),
  picker: $('picker'),
  status: $('status'),
  threshold: $('threshold'),
  thresholdValue: $('thresholdValue'),
  topK: $('topK'),
  device: $('device'),
  model: $('model'),
  hideAiTab: $('hideAiTab'),
};

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.className = kind;
}

async function refreshStats() {
  els.indexCount.textContent = '…';
  els.folderName.textContent = '…';
  els.indexSize.textContent = '…';
  els.modelCache.textContent = '…';
  try {
    const [index, estimate] = await Promise.all([
      estimateIndexBytes(),
      navigator.storage.estimate(),
    ]);

    els.indexCount.textContent = index.count.toLocaleString();
    els.indexSize.textContent = formatBytes(index.bytes);

    // usage covers the whole extension origin: IndexedDB + the Cache Storage
    // bucket holding the CLIP weights. Show the model cache separately so an
    // empty index doesn't look like it is still using hundreds of MBMB.
    const total = estimate.usage ?? 0;
    els.modelCache.textContent = formatBytes(Math.max(0, total - index.bytes));

    const handle = await getStoredDirectoryHandle();
    els.folderName.textContent = handle ? handle.name : 'none selected';
  } catch (err) {
    console.error('[Popup] Could not read index stats:', err);
    els.indexCount.textContent = 'error';
    els.folderName.textContent = '—';
    els.indexSize.textContent = '—';
    els.modelCache.textContent = '—';
  }
}

function fillSelect(select, options, current) {
  select.replaceChildren(...options.map(option => {
    const el = document.createElement('option');
    el.value = option.id;
    el.textContent = option.label;
    if (option.id === current) el.selected = true;
    return el;
  }));
}

async function loadForm() {
  const settings = await getSettings();
  els.threshold.value = String(settings.threshold);
  els.thresholdValue.textContent = settings.threshold.toFixed(2);
  els.topK.value = String(settings.topK);
  fillSelect(els.device, DEVICE_OPTIONS, settings.device);
  fillSelect(els.model, MODEL_OPTIONS, settings.model);
  els.hideAiTab.checked = settings.hideAiTab;
  els.idleUnload.value = String(settings.idleUnloadMinutes);
}

async function save(patch) {
  const next = await setSettings(patch);
  els.thresholdValue.textContent = next.threshold.toFixed(2);
  els.threshold.value = String(next.threshold);
  els.topK.value = String(next.topK);
  setStatus('Settings saved.', 'ok');
}

/**
 * Report how the model is being hosted: an offscreen document where the API
 * exists, otherwise a hidden extension tab (which the user must keep open).
 */
async function refreshEngine() {
  try {
    const info = await chrome.runtime.sendMessage({ type: 'ENGINE_INFO' });
    if (!info) throw new Error('no response');

    if (info.mode === 'offscreen') {
      els.engine.textContent = 'offscreen document';
      els.engine.title = 'This browser supports chrome.offscreen.';
    } else {
      els.engine.textContent = `hidden tab${info.ready ? '' : ' (starting)'}`;
      els.engine.title = 'No chrome.offscreen API here, so the model runs in a hidden extension tab.';
    }
  } catch (err) {
    console.warn('[Popup] Could not query the AI engine:', err.message);
    els.engine.textContent = 'unavailable';
  }
}

function timeAgo(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.round(minutes / 60)}h ago`;
}

/**
 * The background keeps the last hour of `notif_*` payloads in session storage,
 * so the popup can offer a jump back into a recent comparison.
 */
async function refreshRecent() {
  els.recent.replaceChildren();

  let entries = [];
  try {
    const all = await chrome.storage.session.get(null);
    entries = Object.entries(all)
      .filter(([key, value]) => key.startsWith('notif_') && value?.matches?.length)
      .sort((a, b) => (b[1].time ?? 0) - (a[1].time ?? 0))
      .slice(0, 5);
  } catch (err) {
    console.warn('[Popup] Could not read recent searches:', err.message);
  }

  if (entries.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'muted';
    empty.textContent = 'Nothing yet — right-click an image, or drop one above.';
    els.recent.appendChild(empty);
    return;
  }

  for (const [key, value] of entries) {
    const notifId = key.slice('notif_'.length);
    const best = value.matches[0];

    const row = document.createElement('div');
    row.className = 'recent-item';
    row.title = best.fileName;

    const name = document.createElement('span');
    name.className = 'recent-name';
    name.textContent = best.fileName;

    const meta = document.createElement('span');
    meta.className = 'recent-meta';
    meta.textContent = `${best.score.toFixed(3)} · ${timeAgo(value.time)}`;

    row.append(name, meta);
    row.addEventListener('click', () => {
      chrome.tabs.create({
        url: chrome.runtime.getURL(`preview.html?notif=${encodeURIComponent(notifId)}`),
      });
      window.close();
    });
    els.recent.appendChild(row);
  }
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
}

async function searchFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    setStatus('That file is not an image.', 'error');
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    setStatus(`Image is too large (max ${formatBytes(MAX_FILE_BYTES)}).`, 'error');
    return;
  }

  setStatus('Embedding and searching — the first run downloads the model…');
  try {
    const dataUrl = await fileToDataUrl(file);
    // The background worker runs the search, so closing the popup doesn't
    // cancel it; it opens preview.html when there is a result.
    const response = await chrome.runtime.sendMessage({
      type: 'SEARCH_DATA_URL',
      dataUrl,
      openPreview: true,
    });

    if (response?.error) throw new Error(response.error);
    if (response?.notFound) {
      setStatus('No match above the current threshold.', 'error');
      return;
    }

    const best = response.matches[0];
    const margin = response.stats?.margin;
    setStatus(
      `Best: ${best.fileName} — ${best.score.toFixed(3)}` +
      (typeof margin === 'number' ? ` (+${margin.toFixed(3)} vs next)` : ''),
      'ok',
    );
  } catch (err) {
    console.error('[Popup] Search failed:', err);
    setStatus(`Search failed: ${err.message}`, 'error');
  }
}

els.openOptions.addEventListener('click', () => chrome.runtime.openOptionsPage());
// The popup is rebuilt on every open, but it can also stay open while a search
// finishes in the background — re-read the stats when the window regains focus.
window.addEventListener('focus', () => {
  refreshStats();
  refreshEngine();
  refreshRecent();
});

els.idleUnload.addEventListener('change', () => save({ idleUnloadMinutes: Number(els.idleUnload.value) }));

els.threshold.addEventListener('input', () => {
  els.thresholdValue.textContent = Number(els.threshold.value).toFixed(2);
});
els.threshold.addEventListener('change', () => save({ threshold: Number(els.threshold.value) }));
els.topK.addEventListener('change', () => save({ topK: Number(els.topK.value) }));
els.device.addEventListener('change', () => save({ device: els.device.value }));
els.model.addEventListener('change', () => save({ model: els.model.value }));
els.hideAiTab.addEventListener('change', async () => {
  await save({ hideAiTab: els.hideAiTab.checked });
  setStatus(
    els.hideAiTab.checked
      ? 'Saved — the AI page will open in a minimized window next time (close the AI Engine tab now).'
      : 'Saved — the AI page will be a pinned tab next time (close the AI Engine window now).',
    'ok',
  );
});

els.drop.addEventListener('click', () => els.picker.click());
els.drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    els.picker.click();
  }
});
els.drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.drop.classList.add('dragover');
});
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('dragover'));
els.drop.addEventListener('drop', (e) => {
  e.preventDefault();
  els.drop.classList.remove('dragover');
  searchFile(e.dataTransfer?.files?.[0]);
});
els.picker.addEventListener('change', () => {
  searchFile(els.picker.files?.[0]);
  els.picker.value = ''; // allow re-picking the same file
});

refreshStats();
refreshEngine();
refreshRecent();
loadForm();
