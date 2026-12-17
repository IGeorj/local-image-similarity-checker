// src/library.js
// Filesystem + perceptual-hashing helpers for the local image library.
//
// Deliberately free of @huggingface/transformers, so pages that only need the
// folder tree or the duplicate finder (options.html) stay light. The embedding
// build lives in ./indexer.js.
import {
  loadAllEmbeddings, saveEmbedding, deleteEmbeddings, isValidRecord, getStoredDirectoryHandle,
} from './db.js';
import { computeFingerprint, THUMB_SIZE } from './hash.js';

export const IMAGE_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;

/**
 * Soft-deleted files are moved here (inside the library) instead of being
 * unlinked — the File System Access API has no access to the OS Recycle Bin, so
 * this is the closest reversible option.
 */
export const TRASH_DIR_NAME = '_duplicate-trash';

/** True for paths inside the soft-delete folder: never indexed or counted. */
export function isTrashedPath(relPath) {
  return relPath === TRASH_DIR_NAME || relPath.startsWith(`${TRASH_DIR_NAME}/`);
}

// Transformers.js caches downloaded model weights in this Cache Storage bucket.
// They are not part of the embedding index, but they do count towards
// navigator.storage.estimate().usage for the extension origin.
export const MODEL_CACHE_NAME = 'transformers-cache';

/** Depth-first walk over a FileSystemDirectoryHandle, yielding image files. */
export async function* walkImages(handle, prefix = '') {
  for await (const entry of handle.values()) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === 'directory') {
      // Never index the soft-delete folder we create ourselves.
      if (entry.name === TRASH_DIR_NAME) continue;
      yield* walkImages(entry, relPath);
    } else if (entry.kind === 'file' && IMAGE_RE.test(entry.name)) {
      yield { entry, relPath };
    }
  }
}

/** Resolve "holiday/2024/beach.jpg" inside the library folder. */
export async function readFileFromDir(dirHandle, relPath) {
  const parts = relPath.split('/');
  let handle = dirHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    handle = await handle.getDirectoryHandle(parts[i]);
  }
  const fileHandle = await handle.getFileHandle(parts[parts.length - 1]);
  return fileHandle.getFile();
}

/** Stored directory handle, or a clear error when it is missing/forbidden. */
export async function requireDirectory() {
  const handle = await getStoredDirectoryHandle();
  if (!handle) {
    throw new Error('No folder selected. Pick an image folder in the index builder first.');
  }
  const permission = await handle.queryPermission({ mode: 'read' });
  if (permission !== 'granted') {
    throw new Error('Folder read permission was revoked. Re-select the folder in the index builder.');
  }
  return handle;
}

/**
 * Give every indexed record a perceptual fingerprint (dHash + 16×16 thumbnail).
 * Records created before the duplicate finder existed have none; this reads the
 * files but never embeds them.
 *
 * @param {{ onProgress?: (p: object) => void, isCancelled?: () => boolean }} [options]
 */
export async function ensureFingerprints({ onProgress = () => {}, isCancelled = () => false } = {}) {
  const handle = await requireDirectory();
  const records = await loadAllEmbeddings();
  const missing = records.filter(record =>
    record?.fileName && isValidRecord(record) &&
    // Records fingerprinted at an older thumbnail size must be upgraded.
    (!record.hash || !record.thumb || record.thumb.length !== THUMB_SIZE * THUMB_SIZE));

  let hashed = 0;
  let failed = 0;
  let removed = 0;
  onProgress({ phase: 'hashing', done: 0, total: missing.length });

  for (let i = 0; i < missing.length; i++) {
    if (isCancelled()) break;
    const record = missing[i];
    try {
      const file = await readFileFromDir(handle, record.fileName);
      const { hash, thumb } = await computeFingerprint(file);
      await saveEmbedding({ ...record, hash, thumb });
      hashed += 1;
    } catch (err) {
      const gone = err?.name === 'NotFoundError' || /not found|does not exist/i.test(err?.message ?? '');
      if (gone) {
        // Deleted or moved outside the extension: drop the record so it stops
        // showing up in duplicate groups and searches.
        removed += 1;
        await deleteEmbeddings([record.fileName]).catch(() => {});
        continue;
      }
      failed += 1;
      console.warn(`[Library] Could not fingerprint ${record.fileName}:`, err.message);
    }
    if (i % 25 === 0) onProgress({ phase: 'hashing', done: i + 1, total: missing.length });
  }

  return { total: missing.length, hashed, failed, removed, records: await loadAllEmbeddings() };
}
