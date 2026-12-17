// src/offscreen.js
import { computeEmbedding, searchLibrary, resetEmbedder, getEmbedderKey } from './query.js';
import { getStoredDirectoryHandle } from './db.js';
import { getSettings, applySettingsPatch } from './settings.js';
import { runIndexBuild } from './indexer.js';

const SEARCH_TYPES = new Set(['SEARCH_IMAGE', 'SEARCH_DATA_URL']);

// Bumped whenever the AI page's message protocol changes. It is logged on load
// so a tab still running an older version is obvious in its console.
const ENGINE_BUILD = 'ai-host-1';
console.log(`[Offscreen] AI engine page loaded (${ENGINE_BUILD}).`);

// Explain on the page why it is hosted in a tab (the background records the
// reason when it decides the offscreen document is unusable).
(async () => {
  try {
    const { aiModeReason } = await chrome.storage.session.get('aiModeReason');
    const note = document.getElementById('hostNote');
    if (note && aiModeReason) {
      note.textContent =
        `Hosted in a tab because: ${aiModeReason}. ` +
        'Keep it open (it can stay in the background) while indexing or searching.';
    }
  } catch {
    // Cosmetic only.
  }
})();

/** Progress/results go to whoever is listening (the options tab, usually). */
function broadcast(message) {
  chrome.runtime.sendMessage(message).catch(() => {
    // Nobody listening (e.g. the options tab is closed) — the build carries on.
  });
}

let buildState = null;
let pendingModelReload = false;

async function startBuild(sendResponse) {
  if (buildState) {
    sendResponse({ started: false, error: 'An index build is already running.' });
    return;
  }

  const state = { cancelled: false };
  buildState = state;
  // Acknowledge immediately: the build itself can run for many minutes and we
  // do not want to hold the message channel open for it.
  sendResponse({ started: true });

  try {
    const summary = await runIndexBuild({
      isCancelled: () => state.cancelled,
      onProgress: progress => broadcast({ type: 'BUILD_PROGRESS', ...progress }),
    });
    broadcast({ type: 'BUILD_DONE', summary });
    console.log('[Offscreen] Index build finished:', summary);
  } catch (err) {
    console.error('[Offscreen] Index build failed:', err);
    broadcast({ type: 'BUILD_ERROR', error: err.message });
  } finally {
    buildState = null;
    if (pendingModelReload) {
      applyModelReload('settings changed during the build');
    }
  }
}

let modelPromise = null;

function getModelPromise(settings) {
  if (!modelPromise) {
    modelPromise = (async () => {
      console.log('[Offscreen] Loading CLIP model…');
      const blank = document.createElement('canvas');
      blank.width = 1; blank.height = 1;
      const blob = await new Promise((res) => blank.toBlob(res, 'image/png'));
      await computeEmbedding(blob, settings); // forces model download + init
      console.log('[Offscreen] CLIP model ready.');
    })().catch(err => {
      // Allow a later search to retry (e.g. after a transient network failure).
      modelPromise = null;
      throw err;
    });
  }
  return modelPromise;
}

// Start loading immediately, using whatever the user configured.
getSettings()
  .then(settings => getModelPromise(settings))
  .catch(err => console.warn('[Offscreen] Warm-up failed:', err.message));

/** Drop the loaded model and warm it up again with the current settings. */
function applyModelReload(reason) {
  pendingModelReload = false;
  if (!resetEmbedder(reason)) return;
  modelPromise = null;
  getSettings()
    .then(settings => getModelPromise(settings))
    .catch(err => console.warn('[Offscreen] Re-warm failed:', err.message));
}

// NOTE: offscreen documents only have chrome.runtime — chrome.storage is
// undefined there, so settings arrive over a message from the service worker
// (SETTINGS_CHANGED) instead of a storage listener.
async function handleSettingsChanged(next) {
  const previous = await getSettings();
  const applied = applySettingsPatch(next ?? {});
  if (applied.device === previous.device && applied.model === previous.model) return false;

  if (buildState) {
    // Never swap the model out from under a running build.
    pendingModelReload = true;
    console.log('[Offscreen] Device/model changed; applying after the current build.');
    return false;
  }
  applyModelReload(`settings -> ${applied.device}/${applied.model}`);
  return true;
}

/** Resolve a relative path ("holiday/2024/beach.jpg") inside the library folder. */
async function getFileFromDir(dirHandle, relPath) {
  const parts = relPath.split('/');
  let handle = dirHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    handle = await handle.getDirectoryHandle(parts[i]);
  }
  const fileHandle = await handle.getFileHandle(parts[parts.length - 1]);
  return fileHandle.getFile();
}

async function fileToThumbDataUrl(fileName, maxSize = 160) {
  const dirHandle = await getStoredDirectoryHandle();
  if (!dirHandle) return null;

  // An offscreen document has no user gesture, so requestPermission() can never
  // prompt here — only build a thumbnail when access is already granted.
  const perm = await dirHandle.queryPermission({ mode: 'read' });
  if (perm !== 'granted') {
    console.warn('[Offscreen] Folder read permission not granted; skipping thumbnail.');
    return null;
  }

  // getFileHandle() takes a single name, so walk the relative path ourselves.
  const file = await getFileFromDir(dirHandle, fileName);
  const bmp = await createImageBitmap(file);

  const scale = Math.min(1, maxSize / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();

  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.7 });
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

/** Read the bytes to embed, from a remote image URL or an inline data URL. */
async function readQueryBlob(message) {
  const source = message.type === 'SEARCH_DATA_URL' ? message.dataUrl : message.imageUrl;
  if (!source) throw new Error('No image source provided.');
  const resp = await fetch(source);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.blob();
}

const PREVIEW_MAX_EDGE = 1024;

/**
 * Build a small JPEG of the query image for the comparison page.
 *
 * The original bytes are never stored: a 16 MB photo would exceed the 10 MB
 * chrome.storage.session quota. A 1024px JPEG is ~100-200 kB and keeps the
 * aspect ratio, so the slider stays aligned.
 *
 * @returns {Promise<{ url: string, width: number, height: number }>} width/height
 *          describe the *original* image, for the dimensions readout.
 */
async function makeQueryPreview(blob, maxSize = PREVIEW_MAX_EDGE) {
  const bmp = await createImageBitmap(blob);
  const { width, height } = bmp;
  const scale = Math.min(1, maxSize / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));

  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();

  const preview = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the preview'));
    reader.readAsDataURL(preview);
  });

  return { url, width, height };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target !== 'offscreen') return;

  if (message.type === 'BUILD_START') {
    console.log('[Offscreen] BUILD_START received.');
    startBuild(sendResponse);
    return true;
  }

  if (message.type === 'PING') {
    // Cheap liveness probe used by the service worker's self-heal logic.
    sendResponse({ pong: true, building: Boolean(buildState) });
    return;
  }

  if (message.type === 'SETTINGS_CHANGED') {
    handleSettingsChanged(message.settings)
      .then(reloaded => sendResponse({ reloaded }))
      .catch(err => sendResponse({ reloaded: false, error: err.message }));
    return true;
  }

  if (message.type === 'BUILD_CANCEL') {
    const wasRunning = Boolean(buildState);
    if (buildState) buildState.cancelled = true;
    sendResponse({ cancelled: wasRunning });
    return;
  }

  if (message.type === 'BUILD_STATUS') {
    sendResponse({ running: Boolean(buildState) });
    return;
  }

  if (!SEARCH_TYPES.has(message.type)) return;
  (async () => {
    try {
      const settings = await getSettings();
      await getModelPromise(settings);

      const blob = await readQueryBlob(message);
      const queryVector = await computeEmbedding(blob, settings);
      const { matches, stats } = await searchLibrary(queryVector, settings);

      // Generate thumbnail only for the top match, only if a match exists.
      let topThumb = null;
      if (matches.length > 0) {
        try {
          topThumb = await fileToThumbDataUrl(matches[0].fileName);
        } catch (err) {
          console.warn('[Offscreen] Could not build thumbnail:', err);
        }
      }

      // A remote URL can be stored as-is; a dropped file cannot, so keep a
      // downscaled copy for the comparison view.
      let queryPreview = null;
      if (message.type === 'SEARCH_DATA_URL') {
        try {
          queryPreview = await makeQueryPreview(blob);
        } catch (err) {
          console.warn('[Offscreen] Could not build a query preview:', err);
        }
      }

      sendResponse({
        matches: matches.map(m => ({ fileName: m.fileName, score: m.score })),
        stats,
        topThumb,
        queryPreview,
        settings: { ...settings },
      });
    } catch (err) {
      console.error('[Offscreen] Search failed:', err);
      sendResponse({ error: err.message });
    }
  })();
  return true;
});

// Tell the service worker this context is live, so it can stop guessing with
// timers before sending the first search.
chrome.runtime.sendMessage({ type: 'AI_READY', engine: ENGINE_BUILD }).catch(() => {
  // The worker may still be starting up; its retry loop covers this.
});