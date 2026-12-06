// src/query.js
import { pipeline, env } from '@xenova/transformers';

env.useBrowserCache = true;
env.allowLocalModels = false;
if (env.backends?.onnx?.wasm) {
  env.backends.onnx.wasm.numThreads = 1;
  env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('transformers/');
}

const DB_NAME    = 'ImageEmbeddingDB';
const DB_VERSION = 2;
const STORE_NAME = 'embeddings';
const HANDLES_STORE = 'handles';

let dbPromise = null;
export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'fileName' });
      if (!db.objectStoreNames.contains(HANDLES_STORE)) db.createObjectStore(HANDLES_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => { dbPromise = null; reject(req.error); };
    req.onblocked = () => reject(new Error('IndexedDB upgrade blocked.'));
  });
  return dbPromise;
}

let imageEmbedder = null;
export async function getEmbedder() {
  if (imageEmbedder) return imageEmbedder;
  const tryLoad = opts => pipeline('image-feature-extraction', 'Xenova/clip-vit-base-patch32', opts);
  try {
    console.log('[Embedder] Trying WebGPU…');
    imageEmbedder = await tryLoad({ quantized: true, device: 'webgpu' });
    console.log('[Embedder] Using WebGPU.');
  } catch (err) {
    console.warn('[Embedder] WebGPU unavailable, using WASM:', err.message);
    imageEmbedder = await tryLoad({ quantized: true });
  }
  return imageEmbedder;
}

async function preprocess(blob, size = 224) {
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(size, size);
  canvas.getContext('2d').drawImage(bmp, 0, 0, size, size);
  bmp.close();
  return canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
}

export async function computeEmbedding(blob) {
  const embedder = await getEmbedder();
  const resized = await preprocess(blob);
  const url = URL.createObjectURL(resized);
  try {
    const output = await embedder(url);
    return new Float32Array(output.data);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Guard: any non-array/empty input returns 0 instead of throwing
function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || b.length === 0 || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export async function findSimilarImages(queryVector, topK = 5, threshold = 0.75) {
  const stored = await loadAllEmbeddings();
  const results = [];
  let skippedInvalid = 0;
  for (const item of stored) {
    // Filter out polluted records (missing or wrong-type vector)
    if (!item.vector || typeof item.vector.length !== 'number' || item.vector.length === 0) {
      skippedInvalid++;
      continue;
    }
    const score = cosineSimilarity(queryVector, item.vector);
    if (score >= threshold) results.push({ fileName: item.fileName, score });
  }
  if (skippedInvalid > 0) {
    console.warn(`[Search] Skipped ${skippedInvalid} invalid records (run build again to repair).`);
  }
  return results.sort((a, b) => b.score - a.score).slice(0, topK);
}

export async function saveEmbedding(record) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
  });
}

export async function getRecord(fileName) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(fileName);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

export async function loadAllEmbeddings() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

export async function getAllIndexedNames() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).getAllKeys();
    req.onsuccess = () => resolve(new Set(req.result)); // Set for O(1) lookups
    req.onerror   = () => reject(req.error);
  });
}

export async function clearEmbeddings() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).clear();
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
  });
}

export async function deleteEmbeddings(fileNames) {
  if (!fileNames || fileNames.length === 0) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const name of fileNames) {
      store.delete(name);
    }
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
  });
}