// src/db.js
// IndexedDB storage layer: embeddings plus the persisted directory handle.
//
// Deliberately free of @huggingface/transformers imports so lightweight pages
// (e.g. preview.html) don't have to download the ML bundle just to read a
// record. The CLIP pipeline lives in ./query.js.

const DB_NAME    = 'ImageEmbeddingDB';
const DB_VERSION = 2;
const STORE_NAME = 'embeddings';
const HANDLES_STORE = 'handles';
const HANDLE_KEY = 'imageDir';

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

// Guard: a record is only usable if it carries a non-empty vector.
export function isValidRecord(rec) {
  return !!rec && !!rec.vector && typeof rec.vector.length === 'number' && rec.vector.length > 0;
}

/**
 * Exact size of the stored embeddings (vectors plus file names), in bytes.
 *
 * Uses a cursor so a large library is never materialised in memory — getAll()
 * on 50k records would load ~100 MB of vectors just to measure them.
 *
 * @returns {Promise<{ bytes: number, count: number }>}
 */
export async function estimateIndexBytes() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).openCursor();
    let bytes = 0;
    let count = 0;
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve({ bytes, count });
        return;
      }
      const record = cursor.value;
      const vectorBytes = record?.vector?.byteLength ?? (record?.vector?.length ?? 0) * 4;
      bytes += vectorBytes + (record?.fileName?.length ?? 0) * 2; // UTF-16 keys
      count += 1;
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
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

/**
 * Write several records in ONE transaction. One transaction per image (what the
 * old loop did) costs a few ms each, which adds up to tens of seconds on a
 * 10k-image library.
 */
export async function saveEmbeddings(records) {
  if (!records || records.length === 0) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const record of records) store.put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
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

// --- Persisted directory handle -------------------------------------------
// FileSystemDirectoryHandle is structured-cloneable, so it survives a browser
// restart inside IndexedDB (the read permission may still need re-granting).

export async function getStoredDirectoryHandle() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(HANDLES_STORE, 'readonly').objectStore(HANDLES_STORE).get(HANDLE_KEY);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

export async function setStoredDirectoryHandle(handle) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HANDLES_STORE, 'readwrite');
    tx.objectStore(HANDLES_STORE).put(handle, HANDLE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror    = () => reject(tx.error);
  });
}
