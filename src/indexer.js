// src/indexer.js
// Builds/updates the embedding index.
//
// Runs inside the AI page (src/offscreen.js) so an indexing run is not tied to
// the lifetime of the options tab, and so only one copy of the CLIP model is
// ever loaded in the browser.
import { getSettings } from './settings.js';
import {
  loadAllEmbeddings, saveEmbedding, saveEmbeddings, deleteEmbeddings,
  isValidRecord, estimateIndexBytes,
} from './db.js';
import { computeEmbedding, prepareImages, embedPrepared, getEmbedderKey } from './query.js';
import { walkImages, requireDirectory } from './library.js';

const FAILURE_LIMIT = 40;
const KEPT_FAILURES = 20;

/**
 * Build or update the embedding index.
 *
 * @param {{ onProgress?: (p: object) => void, isCancelled?: () => boolean }} [options]
 * @returns {Promise<object>} summary for the UI
 */
export async function runIndexBuild({ onProgress = () => {}, isCancelled = () => false } = {}) {
  const settings = await getSettings();
  const handle = await requireDirectory();
  // Bigger batches amortise the per-dispatch cost; the GPU can take much more
  // than single-threaded WASM.
  const batchSize = settings.device?.startsWith('webgpu') ? 16 : 8;

  // --- 1. Walk the disk and compare with what is already indexed ------------
  const indexed = new Map();
  for (const record of await loadAllEmbeddings()) {
    if (record?.fileName) indexed.set(record.fileName, record);
  }

  const diskFiles = new Set();
  const queue = [];       // needs (re-)embedding
  let skipped = 0;
  let repaired = 0;
  let scanned = 0;

  onProgress({ phase: 'scanning', scanned: 0, indexed: indexed.size });

  for await (const { entry, relPath } of walkImages(handle)) {
    if (isCancelled()) {
      // Never prune from a partial walk: it would delete records for files we
      // simply never reached.
      return {
        cancelled: true, phase: 'scanning', scanned, processed: 0, skipped,
        failed: 0, repaired, pruned: 0, failures: [], settings,
      };
    }

    diskFiles.add(relPath);
    scanned += 1;
    if (scanned % 50 === 0) onProgress({ phase: 'scanning', scanned, indexed: indexed.size });

    const existing = indexed.get(relPath);
    // Carry any perceptual hash forward: hashes are now computed on demand by
    // the duplicate finder, so a re-embed must not throw the old one away.
    const hash = existing?.hash;

    if (!isValidRecord(existing) || existing.model !== settings.model) {
      if (existing) repaired += 1;
      queue.push({ entry, relPath, hash });
      continue;
    }

    // Records written before mtime tracking have no size/mtime yet.
    if (typeof existing.size !== 'number' || typeof existing.mtime !== 'number') {
      repaired += 1;
      queue.push({ entry, relPath, hash });
      continue;
    }

    const file = await entry.getFile();
    if (existing.size === file.size && existing.mtime === file.lastModified) {
      skipped += 1;
      continue;
    }

    repaired += 1;
    queue.push({ entry, relPath, file, hash });
  }

  // --- 2. Prune records for files that are gone -----------------------------
  let pruned = 0;
  const orphans = [...indexed.keys()].filter(name => !diskFiles.has(name));
  if (orphans.length > 0 && !isCancelled()) {
    onProgress({ phase: 'pruning', done: 0, total: orphans.length });
    await deleteEmbeddings(orphans);
    pruned = orphans.length;
    onProgress({ phase: 'pruning', done: orphans.length, total: orphans.length });
  }

  // --- 3. Embed the queue ----------------------------------------------------
  const total = queue.length;
  let processed = 0;
  let failed = 0;
  let embedMs = 0;
  let embedCount = 0;
  let cancelled = false;
  let loadedKey = null;
  const failures = [];

  const recordFailure = (file, err) => {
    failed += 1;
    if (failures.length < KEPT_FAILURES) failures.push({ file, message: err.message });
  };

  /** Read + decode one batch, so decoding can overlap with the GPU. */
  const startBatch = (items) => {
    const filesPromise = Promise.all(items.map(async item => {
      item.file = item.file ?? await item.entry.getFile();
      return item.file;
    }));
    return {
      items,
      filesPromise,
      imagesPromise: filesPromise.then(files => prepareImages(files)),
    };
  };

  const saveBatchRecords = async (records) => {
    try {
      await saveEmbeddings(records);
      processed += records.length;
      return;
    } catch (err) {
      console.warn('[Indexer] Batch write failed, falling back to single writes:', err.message);
    }
    for (const record of records) {
      try {
        await saveEmbedding(record);
        processed += 1;
      } catch (err) {
        recordFailure(record.fileName, err);
      }
    }
  };

  onProgress({ phase: 'indexing', processed: 0, failed: 0, total });

  const indexingStarted = performance.now();
  let cursor = 0;
  let current = queue.length > 0 ? startBatch(queue.slice(0, batchSize)) : null;

  while (current) {
    const nextIndex = cursor + current.items.length;
    // Kick off the NEXT batch's decode before awaiting this batch's inference,
    // so image decoding overlaps with the forward pass.
    const next = nextIndex < queue.length
      ? startBatch(queue.slice(nextIndex, nextIndex + batchSize))
      : null;

    let files = null;
    let images = null;
    try {
      files = await current.filesPromise;
      images = await current.imagesPromise;
    } catch (err) {
      console.warn('[Indexer] Could not prepare a batch, retrying per file:', err.message);
      images = null;
    }

    if (images) {
      const started = performance.now();
      let vectors = null;
      try {
        vectors = await embedPrepared(images, settings);
        embedMs += performance.now() - started;
        embedCount += images.length;
        loadedKey ??= getEmbedderKey();
      } catch (err) {
        console.warn(`[Indexer] Batch of ${images.length} failed, retrying per file:`, err.message);
      }

      if (vectors) {
        await saveBatchRecords(current.items.map((item, j) => ({
          fileName: item.relPath,
          vector: vectors[j],
          // Keep any hash a previous build computed; hashes are now on-demand.
          hash: item.hash,
          model: settings.model,
          size: files[j].size,
          mtime: files[j].lastModified,
        })));
      } else {
        // Fall back to one image at a time so a single bad file cannot take its
        // neighbours down with it.
        for (const item of current.items) {
          if (isCancelled()) break;
          try {
            const file = item.file ?? await item.entry.getFile();
            const started = performance.now();
            const vector = await computeEmbedding(file, settings);
            embedMs += performance.now() - started;
            embedCount += 1;
            loadedKey ??= getEmbedderKey();
            await saveEmbedding({
              fileName: item.relPath,
              vector,
              hash: item.hash,
              model: settings.model,
              size: file.size,
              mtime: file.lastModified,
            });
            processed += 1;
          } catch (err) {
            recordFailure(item.relPath, err);
            if (failed >= FAILURE_LIMIT) break;
          }
        }
      }
    } else {
      for (const item of current.items) {
        if (isCancelled()) break;
        try {
          const file = item.file ?? await item.entry.getFile();
          const vector = await computeEmbedding(file, settings);
          await saveEmbedding({
            fileName: item.relPath,
            vector,
            hash: item.hash,
            model: settings.model,
            size: file.size,
            mtime: file.lastModified,
          });
          processed += 1;
        } catch (err) {
          recordFailure(item.relPath, err);
          if (failed >= FAILURE_LIMIT) break;
        }
      }
    }

    cursor = nextIndex;
    if (failed >= FAILURE_LIMIT) {
      console.warn(`[Indexer] Aborting after ${failed} failures.`);
      cancelled = true;
    }
    if (isCancelled()) cancelled = true;
    if (cancelled) break;

    onProgress({
      phase: 'indexing',
      processed,
      failed,
      total,
      current: current.items[current.items.length - 1].relPath,
      msPerImage: embedCount > 0 ? embedMs / embedCount : null,
      device: settings.device,
      embedder: loadedKey,
      batchSize,
    });

    // Yield so the AI page stays responsive.
    await new Promise(resolve => setTimeout(resolve, 0));
    current = next;
  }

  const { bytes: indexBytes } = await estimateIndexBytes().catch(() => ({ bytes: 0 }));
  const indexingMs = performance.now() - indexingStarted;

  console.log(
    `[Indexer] ${processed} image(s) in ${(indexingMs / 1000).toFixed(1)}s` +
    (processed > 0 ? ` — ${(indexingMs / processed).toFixed(0)} ms/img end-to-end, ` +
      `${(processed / (indexingMs / 1000)).toFixed(1)} images/s` : '') +
    (embedCount > 0 ? `; inference ${(embedMs / embedCount).toFixed(0)} ms/img` : '') +
    ` (${loadedKey ?? settings.device}, batch ${batchSize}).`,
  );

  return {
    cancelled,
    phase: 'done',
    scanned,
    skipped,
    repaired,
    pruned,
    processed,
    failed,
    total,
    failures,
    embedCount,
    // Inference only (forward pass). Total wall-clock is reported separately so
    // the two can never be confused again.
    avgMsPerImage: embedCount > 0 ? embedMs / embedCount : null,
    indexingMs,
    avgTotalMsPerImage: processed > 0 ? indexingMs / processed : null,
    imagesPerSecond: indexingMs > 0 && processed > 0 ? processed / (indexingMs / 1000) : null,
    indexBytes,
    embedder: loadedKey ?? getEmbedderKey(),
    settings: { device: settings.device, model: settings.model, batchSize },
  };
}
