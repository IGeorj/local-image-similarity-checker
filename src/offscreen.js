// src/offscreen.js
import { computeEmbedding, findSimilarImages } from './query.js';

let modelPromise = null;

function getModelPromise() {
  if (!modelPromise) {
    modelPromise = (async () => {
      console.log('[Offscreen] Loading CLIP model…');
      const blank = document.createElement('canvas');
      blank.width = 1; blank.height = 1;
      const blob = await new Promise((res) => blank.toBlob(res, 'image/png'));
      await computeEmbedding(blob); // forces model download + init
      console.log('[Offscreen] CLIP model ready.');
    })();
  }
  return modelPromise;
}

// Start loading immediately
getModelPromise();

async function getDirectoryHandle() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readonly');
    const req = tx.objectStore('handles').get('imageDir');
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

async function fileToThumbDataUrl(fileName, maxSize = 160) {
  const dirHandle = await getDirectoryHandle();
  if (!dirHandle) return null;

  // Confirm/renew read permission. In Chrome an extension page that already
  // holds permission will return 'granted' immediately.
  let perm = await dirHandle.queryPermission({ mode: 'read' });
  if (perm !== 'granted') {
    perm = await dirHandle.requestPermission({ mode: 'read' });
    if (perm !== 'granted') return null;
  }

  const fh = await dirHandle.getFileHandle(fileName);
  const file = await fh.getFile();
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen' || message.type !== 'SEARCH_IMAGE') return;
  (async () => {
    try {
      await getModelPromise();
      const resp = await fetch(message.imageUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();

      const queryVector = await computeEmbedding(blob);
      const matches = await findSimilarImages(queryVector, 5, 0.75);

      // Generate thumbnail only for the top match, only if a match exists.
      let topThumb = null;
      if (matches.length > 0) {
        try {
          topThumb = await fileToThumbDataUrl(matches[0].fileName);
        } catch (err) {
          console.warn('[Offscreen] Could not build thumbnail:', err);
        }
      }

      sendResponse({
        matches: matches.map(m => ({ fileName: m.fileName, score: m.score })),
        topThumb,
      });
    } catch (err) {
      console.error('[Offscreen] Search failed:', err);
      sendResponse({ error: err.message });
    }
  })();
  return true;
});