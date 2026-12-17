// src/options.js
import {
  clearEmbeddings, estimateIndexBytes, getAllIndexedNames, deleteEmbeddings,
  getStoredDirectoryHandle, setStoredDirectoryHandle,
} from './db.js';
import { ensureFingerprints, readFileFromDir, MODEL_CACHE_NAME, TRASH_DIR_NAME } from './library.js';
import { findDuplicateGroups, thumbDiffFraction, pairKey } from './hash.js';

let directoryHandle = null;
let localCancelRequested = false;
const statusEl = document.getElementById('status');
const buildBtn = document.getElementById('buildIndex');
const pickBtn  = document.getElementById('pickFolder');
const clearBtn = document.getElementById('clearIndex');
const clearCacheBtn = document.getElementById('clearCache');
const dupBtn = document.getElementById('findDuplicates');
const dupSensitivity = document.getElementById('dupSensitivity');
const dupSortSel = document.getElementById('dupSort');
const deleteModeSel = document.getElementById('deleteMode');
const enableDeleteBtn = document.getElementById('enableDelete');
const dupResultsEl = document.getElementById('dupResults');
const cancelBtn = document.getElementById('cancelBuild');
const folderInfoEl = document.getElementById('folderInfo');
const folderTreeEl = document.getElementById('folderTree');
const IMG_RE = /\.(jpe?g|png|webp|gif|bmp)$/i;
const progressContainer = document.getElementById('progressContainer');
const progressBar = document.getElementById('progressBar');
const progressText = document.getElementById('progressText');

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  return mb.toFixed(2) + ' MB';
}

function showProgress(current, total, label = 'Processing') {
  progressContainer.style.display = 'block';
  const pct = total > 0 ? Math.min(100, Math.max(0, (current / total) * 100)) : 0;
  progressBar.style.width = pct + '%';
  progressText.textContent = `${label} ${pct.toFixed(1)}% (${current} / ${total})`;
}

function hideProgress() {
  progressContainer.style.display = 'none';
}

async function restoreHandle() {
  try {
    const handle = await getStoredDirectoryHandle();
    if (!handle) return;
    const perm = await handle.queryPermission({ mode: 'read' });
    if (perm === 'granted') {
      directoryHandle = handle;
      buildBtn.disabled = false;
      clearBtn.disabled = false;
      dupBtn.disabled = false;
      statusEl.textContent = `Folder ready: ${handle.name}`;
      renderFolderTree();
    } else {
      statusEl.textContent = `Previously selected "${handle.name}" — click "Select Image Folder" to re-grant access.`;
    }
  } catch (err) { console.warn('restoreHandle failed:', err); }
}
restoreHandle();

async function scanTree(handle, indexedSet, path = '') {
  let total = 0, indexed = 0;
  const children = [];

  for await (const entry of handle.values()) {
    const relPath = path ? `${path}/${entry.name}` : entry.name;
    
    if (entry.kind === 'directory') {
      // Don't count the soft-delete folder: it is not part of the library.
      if (entry.name === TRASH_DIR_NAME) continue;
      const child = await scanTree(entry, indexedSet, relPath);
      children.push(child);
      total += child.total;
      indexed += child.indexed;
    } else if (entry.kind === 'file' && IMG_RE.test(entry.name)) {
      total++;
      if (indexedSet.has(relPath)) {
        indexed++;
      }
    }
  }
  
  return { 
    name: handle.name, 
    path, total, indexed, children 
  };
}

async function renderFolderTree() {
  if (!directoryHandle) return;
  folderInfoEl.style.display = 'block';
  folderTreeEl.textContent = 'Scanning folders and checking index status…';
  
  try {
    const indexedSet = await getAllIndexedNames();
    const tree = await scanTree(directoryHandle, indexedSet);
    folderTreeEl.replaceChildren();
    
    // Recursive function to build DOM nodes
    function renderNode(node, isRoot = false) {
      const container = document.createElement('div');
      
      const row = document.createElement('div');
      row.className = 'folder-row';
      
      const hasChildren = node.children && node.children.length > 0;
      
      // Arrow (only show if there are children)
      const arrow = document.createElement('span');
      arrow.className = 'folder-arrow';
      arrow.textContent = hasChildren ? '▶' : '';
      
      // Folder Name
      const nameEl = document.createElement('span');
      nameEl.className = 'folder-name' + (isRoot ? ' root' : '');
      nameEl.textContent = `${node.name}/`;
      nameEl.title = node.path; // Tooltip for full path
      
      // Counts
      const countsEl = document.createElement('span');
      countsEl.className = 'folder-counts';
      const pending = node.total - node.indexed;
      
      if (node.total === 0) {
        countsEl.textContent = '0 images';
        countsEl.style.color = '#666';
      } else if (pending === 0) {
        countsEl.textContent = `${node.total} (all indexed)`;
        countsEl.style.color = '#8fb';
      } else {
        countsEl.textContent = `${node.indexed}/${node.total} (${pending} pending)`;
        countsEl.style.color = '#fa0';
      }
      
      row.append(arrow, nameEl, countsEl);
      container.appendChild(row);
      
      if (hasChildren) {
        const childContainer = document.createElement('div');
        childContainer.className = 'folder-children';
        
        // Expand root by default, collapse the rest
        if (isRoot) {
          childContainer.classList.add('open');
          arrow.classList.add('open');
        }
        
        for (const child of node.children) {
          childContainer.appendChild(renderNode(child, false));
        }
        container.appendChild(childContainer);
        
        // Toggle logic
        row.addEventListener('click', () => {
          const isOpen = childContainer.classList.toggle('open');
          arrow.classList.toggle('open', isOpen);
        });
      }
      
      return container;
    }
    
    // Append the root node
    folderTreeEl.appendChild(renderNode(tree, true));
    
    // Summary at the bottom
    const summary = document.createElement('div');
    summary.style.marginTop = '12px';
    summary.style.paddingTop = '8px';
    summary.style.borderTop = '1px solid #444';
    summary.style.color = '#888';
    
    const totalPending = tree.total - tree.indexed;
    
    // Size split: the index itself vs. the cached CLIP weights. Both live on
    // the extension origin, so navigator.storage.estimate() reports them summed.
    let sizeText = 'Calculating size…';
    let cacheText = '…';
    try {
      const [index, estimate] = await Promise.all([estimateIndexBytes(), navigator.storage.estimate()]);
      sizeText = formatBytes(index.bytes);
      cacheText = formatBytes(Math.max(0, (estimate.usage ?? 0) - index.bytes));
    } catch {
      sizeText = 'Unknown';
      cacheText = 'Unknown';
    }

    const totalsEl = document.createElement('div');
    totalsEl.textContent =
      `Total: ${tree.total} images | ${tree.indexed} indexed | ${totalPending} pending`;

    const storageEl = document.createElement('div');
    storageEl.style.fontWeight = 'bold';
    storageEl.style.marginTop = '4px';
    storageEl.textContent = `Index size: ${sizeText} · Model cache: ${cacheText}`;

    summary.append(totalsEl, storageEl);

    folderTreeEl.appendChild(summary);
    
  } catch (err) {
    folderTreeEl.textContent = `Scan failed: ${err.message}`;
  }
}

pickBtn.addEventListener('click', async () => {
  statusEl.textContent = 'Opening folder picker…';
  let handle;
  try { handle = await window.showDirectoryPicker({ mode: 'read' }); }
  catch (err) {
    if (err.name === 'AbortError') statusEl.textContent = 'Folder selection cancelled.';
    else { console.error(err); statusEl.textContent = `Picker error: ${err.name} — ${err.message}`; }
    return;
  }
  directoryHandle = handle;
  statusEl.textContent = `Selected: ${handle.name} — preparing…`;
  try {
    await setStoredDirectoryHandle(handle);
    buildBtn.disabled = false;
    clearBtn.disabled = false;
    dupBtn.disabled = false;
    statusEl.textContent = `Selected: ${handle.name} — click "Build / Update Index" to start.`;
  } catch (err) {
    console.error('Persist failed:', err);
    buildBtn.disabled = false;
    statusEl.textContent = `Selected: ${handle.name} (not persisted).`;
  }
  renderFolderTree();
});

// --- Index build -----------------------------------------------------------
// The build itself runs in the AI page (src/indexer.js), so closing this tab no
// longer cancels it. This page only starts it, renders progress and results.

function setBuilding(running) {
  buildBtn.disabled = running || !directoryHandle;
  pickBtn.disabled = running;
  clearBtn.disabled = running || !directoryHandle;
  dupBtn.disabled = running || !directoryHandle;
  cancelBtn.disabled = !running;
}

/** The device that actually ran, derived from the loaded "model|device" key. */
function actualDevice(embedder, fallback) {
  return embedder?.includes('|') ? embedder.split('|')[1] : fallback;
}

function renderBuildProgress(progress) {
  if (progress.phase === 'scanning') {
    statusEl.textContent = `Scanning folder… ${progress.scanned ?? 0} image(s) found`;
    return;
  }
  if (progress.phase === 'pruning') {
    showProgress(progress.done ?? 0, progress.total ?? 0, 'Pruning deleted');
    statusEl.textContent = `Removing ${progress.total ?? 0} record(s) for deleted files…`;
    return;
  }
  if (progress.phase === 'indexing') {
    const done = (progress.processed ?? 0) + (progress.failed ?? 0);
    showProgress(done, progress.total ?? 0, 'Indexing');
    const ms = progress.msPerImage;
    const device = actualDevice(progress.embedder, progress.device);
    statusEl.textContent =
      `Indexed: ${progress.processed ?? 0} | Failed: ${progress.failed ?? 0}` +
      (typeof ms === 'number' ? ` | ${ms.toFixed(0)} ms/img on ${device}` : '') +
      (progress.current ? ` | ${progress.current}` : '');
  }
}

function renderBuildSummary(summary) {
  hideProgress();
  const infer = summary.avgMsPerImage;
  const total = summary.avgTotalMsPerImage;
  const rate = summary.imagesPerSecond;
  const device = actualDevice(summary.embedder, summary.settings?.device);

  let perfText = '';
  if (typeof total === 'number') {
    perfText = ` ${total.toFixed(0)} ms/img end-to-end` +
      (typeof infer === 'number' ? ` (${infer.toFixed(0)} ms inference)` : '') +
      (typeof rate === 'number' ? ` · ${rate.toFixed(1)} images/s` : '') +
      ` · ${device ?? '?'}, batch ${summary.settings?.batchSize ?? '?'}.`;
  }

  let text = summary.cancelled
    ? `Cancelled — indexed ${summary.processed}, skipped ${summary.skipped}, failed ${summary.failed}. Re-run to continue.`
    : `Done. Indexed ${summary.processed}, skipped ${summary.skipped}, failed ${summary.failed}` +
      (summary.pruned ? `, pruned ${summary.pruned}` : '') + '.';

  if (summary.failures?.length) {
    console.warn('[Build] Failures:', summary.failures);
    text += ` First failure: ${summary.failures[0].file} — ${summary.failures[0].message}`;
  }

  statusEl.textContent = text + perfText;
  renderFolderTree();
}

buildBtn.addEventListener('click', async () => {
  if (!directoryHandle) { statusEl.textContent = 'No folder selected.'; return; }
  statusEl.textContent = 'Starting the index build…';
  localCancelRequested = false;
  setBuilding(true);
  try {
    const ack = await chrome.runtime.sendMessage({ type: 'BUILD_START' });
    if (!ack?.started) throw new Error(ack?.error ?? 'The AI page did not accept the build.');
  } catch (err) {
    // The AI page is unreachable in this browser right now. Rather than leave
    // the feature dead, run the same build here (lazily loaded, so the options
    // page still ships without the model).
    console.warn('[Options] AI page could not start the build:', err.message);
    await runLocalBuild(err.message);
  }
});

cancelBtn.addEventListener('click', async () => {
  cancelBtn.disabled = true;
  localCancelRequested = true;
  statusEl.textContent = 'Cancelling after the current image…';
  await chrome.runtime.sendMessage({ type: 'BUILD_CANCEL' }).catch(() => {});
});

/** Fallback: run the build in this tab when the AI page cannot be reached. */
async function runLocalBuild(reason) {
  statusEl.textContent =
    `AI page unavailable (${reason}) — running the build in this tab. Keep this tab open.`;
  try {
    const { runIndexBuild } = await import('./indexer.js');
    const summary = await runIndexBuild({
      isCancelled: () => localCancelRequested,
      onProgress: renderBuildProgress,
    });
    renderBuildSummary(summary);
  } catch (err) {
    console.error('[Options] Local build failed:', err);
    statusEl.textContent = `Build failed: ${err.message}`;
  } finally {
    setBuilding(false);
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || typeof message !== 'object') return;

  if (message.type === 'BUILD_PROGRESS') {
    renderBuildProgress(message);
    return;
  }
  if (message.type === 'BUILD_ERROR') {
    hideProgress();
    setBuilding(false);
    statusEl.textContent = `Build failed: ${message.error}`;
    return;
  }
  if (message.type === 'BUILD_DONE') {
    setBuilding(false);
    renderBuildSummary(message.summary ?? {});
  }
});

// A build may already be running from an earlier visit to this page.
(async () => {
  try {
    const status = await chrome.runtime.sendMessage({ type: 'BUILD_STATUS' });
    if (status?.running) {
      setBuilding(true);
      statusEl.textContent = 'An index build is already running (started earlier)…';
    }
  } catch {
    // AI page not running; nothing to restore.
  }
})();

clearBtn.addEventListener('click', async () => {
  const confirmed = confirm(
    'This will permanently remove all ' +
    'image embeddings from the index.\n\n' +
    'Your image files on disk are NOT touched, and your selected folder ' +
    'is remembered — you can rebuild the index at any time.\n\n' +
    'Continue?'
  );
  if (!confirmed) return;

  clearBtn.disabled = true;
  buildBtn.disabled = true;
  pickBtn.disabled = true;
  statusEl.textContent = 'Clearing index…';

  try {
    await clearEmbeddings();
    // IndexedDB frees the pages lazily; the reported usage can stay high for a
    // while. The embeddings themselves are gone immediately.
    statusEl.textContent = 'Index cleared. Click "Build / Update Index" to rebuild.';
    // Refresh folder tree so all counts become "pending"
    await renderFolderTree();
  } catch (err) {
    console.error('Clear failed:', err);
    statusEl.textContent = `Clear failed: ${err.name} — ${err.message}`;
  } finally {
    clearBtn.disabled = false;
    buildBtn.disabled = false;
    dupBtn.disabled = !directoryHandle;
    pickBtn.disabled = false;
  }
});

// The ~150 MB CLIP download lives in Cache Storage, not in the index, so
// "Clear Index" does not reclaim it. This button does.
clearCacheBtn.addEventListener('click', async () => {
  const confirmed = confirm(
    'Delete the cached CLIP model weights?\n\n' +
    'This frees roughly 150 MB, but the model will be downloaded again on the ' +
    'next search or index build. Your embedding index is NOT affected.\n\n' +
    'Continue?'
  );
  if (!confirmed) return;

  statusEl.textContent = 'Clearing model cache…';
  try {
    const existed = await caches.has(MODEL_CACHE_NAME);
    if (existed) await caches.delete(MODEL_CACHE_NAME);
    statusEl.textContent = existed
      ? 'Model cache cleared — it will be re-downloaded on the next run.'
      : 'No model cache found.';
  } catch (err) {
    console.error('Clear cache failed:', err);
    statusEl.textContent = `Clear cache failed: ${err.name} — ${err.message}`;
  }
  await renderFolderTree();
});



// --- Duplicate finder ------------------------------------------------------
// dHash generates candidates; a 32×32 thumbnail decides. Reviewing happens in
// an in-page viewer (no tab switching), where a group can be resolved by
// deleting a copy or kept as-is ("dismissed").

const DUP_MODES = {
  exact: { maxDistance: 2, maxDiffFraction: 0.01 },
  near: { maxDistance: 4, maxDiffFraction: 0.04 },
  loose: { maxDistance: 6, maxDiffFraction: 0.15 },
};

const DISMISSED_KEY = 'dismissedDuplicatePairs';
// Pairs the user marked "keep both" (pairKey() strings). Groups are recomputed
// with these excluded, so dismissing one pair leaves the rest of a group intact.
let dismissedPairs = new Set();
let lastRecords = [];
let lastMode = null;

// Object URLs for the full-resolution previews, cached per path.
const dupUrlCache = new Map();
let lastGroups = [];
let lastMeta = null;
// "Most identical first" is the useful default: the closest copies are the ones
// you can delete without thinking about which version you keep.
let dupSortMode = 'difference';

/** Order groups for review: closest match first, or biggest saving first. */
function sortGroups(groups) {
  const sorted = [...groups];
  if (dupSortMode === 'size') {
    sorted.sort((a, b) => b.totalBytes - a.totalBytes);
    return sorted;
  }
  sorted.sort((a, b) => {
    const diffA = a.maxDiffFraction ?? Infinity;
    const diffB = b.maxDiffFraction ?? Infinity;
    if (diffA !== diffB) return diffA - diffB;
    return b.totalBytes - a.totalBytes;
  });
  return sorted;
}

window.addEventListener('beforeunload', () => {
  for (const promise of dupUrlCache.values()) {
    promise.then(({ url }) => URL.revokeObjectURL(url)).catch(() => {});
  }
});

async function loadFileUrl(relPath) {
  if (dupUrlCache.has(relPath)) return dupUrlCache.get(relPath);
  const promise = (async () => {
    const file = await readFileFromDir(directoryHandle, relPath);
    return { url: URL.createObjectURL(file), size: file.size };
  })();
  dupUrlCache.set(relPath, promise);
  return promise;
}

async function loadDismissed() {
  try {
    const stored = await chrome.storage.local.get(DISMISSED_KEY);
    return new Set(stored?.[DISMISSED_KEY] ?? []);
  } catch {
    return new Set();
  }
}

async function saveDismissed(set) {
  try {
    await chrome.storage.local.set({ [DISMISSED_KEY]: [...set] });
  } catch (err) {
    console.warn('[Duplicates] Could not persist dismissed groups:', err.message);
  }
}

function describeSimilarity(group) {
  const fraction = group.maxDiffFraction;
  if (fraction === null || fraction === undefined) return '';
  const percent = fraction * 100;
  if (percent < 0.2) return 'identical pixels';
  if (percent < 2) return `re-saved (${percent.toFixed(1)}% differs)`;
  return `edited (${percent.toFixed(1)}% differs)`;
}


async function hasWriteAccess() {
  if (!directoryHandle) return false;
  try {
    return (await directoryHandle.queryPermission({ mode: 'readwrite' })) === 'granted';
  } catch {
    return false;
  }
}

/** A file that vanished from disk (deleted outside the extension, moved, …). */
function isMissingError(err) {
  const name = err?.name ?? '';
  const message = err?.message ?? '';
  return name === 'NotFoundError'
    || /not found|could not be found|does not exist|no such file/i.test(message);
}

/** Unlink a file from the library and drop its index record. */
async function removeLibraryFile(relPath) {
  const parts = relPath.split('/');
  try {
    let dir = directoryHandle;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i]);
    }
    await dir.removeEntry(parts[parts.length - 1]);
  } catch (err) {
    // Already gone: still clean up the index instead of failing the action.
    if (!isMissingError(err)) throw err;
    console.warn(`[Duplicates] ${relPath} was already missing from disk.`);
  }
  await deleteEmbeddings([relPath]);
}

/**
 * Soft delete: copy into the library's `_duplicate-trash` folder, then unlink
 * the original. The File System Access API has no access to the OS Recycle Bin,
 * so this is the reversible option.
 */
async function trashLibraryFile(relPath) {
  const file = await readFileFromDir(directoryHandle, relPath);
  const trashDir = await directoryHandle.getDirectoryHandle(TRASH_DIR_NAME, { create: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const flatName = relPath.replace(/\//g, '__');
  const targetName = `${stamp}__${flatName}`;

  const target = await trashDir.getFileHandle(targetName, { create: true });
  const writable = await target.createWritable();
  try {
    await writable.write(file);
  } finally {
    await writable.close();
  }

  await removeLibraryFile(relPath);
  return `${TRASH_DIR_NAME}/${targetName}`;
}

/** Deleting needs read-write permission, which is a separate grant. */
async function ensureWriteAccess() {
  if (!directoryHandle) return false;
  let permission = await directoryHandle.queryPermission({ mode: 'readwrite' });
  if (permission === 'granted') return true;

  try {
    permission = await directoryHandle.requestPermission({ mode: 'readwrite' });
  } catch {
    permission = 'denied';
  }
  if (permission === 'granted') return true;

  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    if (handle.name !== directoryHandle.name) {
      throw new Error(`you picked "${handle.name}" instead of "${directoryHandle.name}"`);
    }
    directoryHandle = handle;
    await setStoredDirectoryHandle(handle);
    return true;
  } catch (err) {
    statusEl.textContent =
      `Write access is needed to delete files (${err.message}). ` +
      'Re-select the folder and allow editing when prompted.';
    return false;
  }
}


/** Confirm + perform a delete/trash for one file, then refresh every view. */
async function deleteDuplicateFile(group, file) {
  if (!file) return false;

  const permanent = deleteModeSel.value === 'permanent';
  const question = permanent
    ? `Permanently delete this file?\n\n${file.fileName}\n\nIt is unlinked from disk — this cannot be undone.`
    : `Move this file to "${TRASH_DIR_NAME}"?\n\n${file.fileName}\n\n` +
      'It is copied there first, then removed from the library. Nothing is destroyed.';
  if (!confirm(question)) return false;

  if (!(await hasWriteAccess())) {
    statusEl.textContent = 'Click "Enable delete" once to grant write access to this folder.';
    return false;
  }

  try {
    let trashedTo = null;
    let alreadyMissing = false;
    try {
      if (permanent) await removeLibraryFile(file.fileName);
      else trashedTo = await trashLibraryFile(file.fileName);
    } catch (err) {
      // Deleted or moved outside the extension: clean the index and carry on.
      if (!isMissingError(err)) throw err;
      alreadyMissing = true;
      await deleteEmbeddings([file.fileName]).catch(() => {});
    }

    dupUrlCache.delete(file.fileName);
    // Also drop it from the in-memory model: otherwise a later regroup() (from
    // "keep both") would resurrect the deleted file into a group.
    lastRecords = lastRecords.filter(record => record.fileName !== file.fileName);
    group.files = group.files.filter(f => f.fileName !== file.fileName);
    group.totalBytes = group.files.reduce((sum, f) => sum + f.size, 0);

    const inViewer = viewer.group === group;
    let advanced = false;

    if (group.files.length < 2) {
      // Group resolved: drop it and jump straight to the next one.
      const removedAt = lastGroups.indexOf(group);
      lastGroups = lastGroups.filter(g => g !== group);
      rerenderDuplicates();
      if (inViewer) {
        advanced = openGroupAt(removedAt < 0 ? 0 : removedAt);
        if (!advanced) closeDupViewer();
      }
    } else {
      rerenderDuplicates();
      // Rebuild the partner list: the deleted file may have been the current B.
      if (inViewer) continueAfterPair(group.files[0].fileName);
    }

    const action = alreadyMissing
      ? `${file.fileName} was already missing — removed from the index.`
      : trashedTo
        ? `Moved to ${trashedTo}.`
        : `Deleted ${file.fileName}.`;

    statusEl.textContent = action + (group.files.length < 2
      ? (advanced ? ' Next group.' : ' All groups resolved.')
      : '');
    return true;
  } catch (err) {
    console.error('[Duplicates] Delete failed:', err);
    statusEl.textContent = `Delete failed: ${err.message}`;
    return false;
  }
}

function rerenderDuplicates() {
  if (!lastMeta) return;
  renderDuplicateGroups(lastGroups, lastMeta);
}

function renderDuplicateGroups(groups, meta) {
  dupResultsEl.replaceChildren();

  const recoverable = groups.reduce(
    (sum, group) => sum + (group.totalBytes - Math.max(...group.files.map(f => f.size))),
    0,
  );

  const note = document.createElement('div');
  note.className = 'muted';
  note.textContent = `${groups.length} group(s) — up to ${formatBytes(recoverable)} recoverable` +
    (meta.missing > 0 ? ` · ${meta.missing} image(s) still lack a fingerprint` : '') +
    (meta.removed > 0 ? ` · ${meta.removed} vanished file(s) dropped from the index` : '') +
    (meta.failed > 0 ? ` · ${meta.failed} could not be read` : '');

  if (meta.dismissed > 0) {
    const reset = document.createElement('button');
    reset.className = 'mini';
    reset.textContent = `reset ${meta.dismissed} dismissed`;
    reset.addEventListener('click', async () => {
      dismissedPairs = new Set();
      await saveDismissed(dismissedPairs);
      dupBtn.click();
    });
    note.append(' · ', reset);
  }
  dupResultsEl.appendChild(note);

  // An explicit way back out: hide the list (and any open comparison) without
  // touching the index — a new scan brings the groups straight back.
  const hideResults = document.createElement('button');
  hideResults.className = 'mini';
  hideResults.style.marginLeft = '8px';
  hideResults.textContent = '✕ hide results';
  hideResults.title = 'Close the duplicate list; scan again to bring it back';
  hideResults.addEventListener('click', () => {
    closeDupViewer();
    lastGroups = [];
    lastMeta = null;
    dupResultsEl.replaceChildren();
    statusEl.textContent = 'Duplicate results hidden — run Find Duplicates again to reopen them.';
  });
  note.appendChild(hideResults);

  for (const group of groups.slice(0, 40)) {
    const card = document.createElement('div');
    card.className = 'dup-group';

    const head = document.createElement('div');
    head.className = 'dup-head';

    const headText = document.createElement('span');
    const similarity = describeSimilarity(group);
    const largest = Math.max(...group.files.map(f => f.size));
    headText.textContent =
      `${group.files.length} files · ${formatBytes(group.totalBytes)}` +
      ` · recover ${formatBytes(Math.max(0, group.totalBytes - largest))}` +
      (similarity ? ` · ${similarity}` : '');
    head.appendChild(headText);
    card.appendChild(head);
    dupResultsEl.appendChild(card);

    // Clicking a row compares file A with that file, in place.
    for (const [index, file] of group.files.entries()) {
      const row = document.createElement('div');
      row.className = 'dup-row';
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      row.title = 'Click to compare this file with the first one';

      const name = document.createElement('span');
      name.className = 'dup-name';
      name.textContent = file.fileName;
      row.appendChild(name);

      const size = document.createElement('span');
      size.className = 'dup-size';
      size.textContent = formatBytes(file.size);
      row.appendChild(size);

      row.addEventListener('click', () => openDupViewer(group, Math.max(1, index)));
      row.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openDupViewer(group, Math.max(1, index));
        }
      });

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'mini danger';
      deleteBtn.textContent = 'delete';
      deleteBtn.title = 'Delete or trash this copy';
      deleteBtn.addEventListener('click', async (event) => {
        event.stopPropagation();
        await deleteDuplicateFile(group, file);
      });
      row.appendChild(deleteBtn);

      card.appendChild(row);
    }

    const actions = document.createElement('div');
    actions.className = 'dup-actions';

    const compareBtn = document.createElement('button');
    compareBtn.className = 'mini';
    compareBtn.textContent = 'compare';
    compareBtn.addEventListener('click', () => openDupViewer(group, 1));
    actions.appendChild(compareBtn);

    const dismissBtn = document.createElement('button');
    dismissBtn.className = 'mini';
    dismissBtn.textContent = 'keep all';
    dismissBtn.title = 'All files in this group are different — hide every pair';
    dismissBtn.addEventListener('click', () => dismissWholeGroup(group));
    actions.appendChild(dismissBtn);

    card.appendChild(actions);
  }

  if (groups.length > 40) {
    const more = document.createElement('div');
    more.className = 'muted';
    more.textContent = `… and ${groups.length - 40} more group(s). Switch to a stricter mode to narrow it down.`;
    dupResultsEl.appendChild(more);
  }
}


// Granting write access needs a real user gesture, so it lives on its own
// button rather than inside the delete handler (where a confirm() dialog may
// have consumed the activation).
enableDeleteBtn.addEventListener('click', async () => {
  if (!directoryHandle) { statusEl.textContent = 'Select an image folder first.'; return; }

  enableDeleteBtn.disabled = true;
  const granted = await ensureWriteAccess();
  enableDeleteBtn.disabled = false;
  enableDeleteBtn.textContent = granted ? 'Delete enabled' : 'Enable delete';
  if (granted) {
    statusEl.textContent = `Write access granted for "${directoryHandle.name}" — delete buttons now work.`;
  }
});

dupSortSel.addEventListener('change', () => {
  dupSortMode = dupSortSel.value === 'size' ? 'size' : 'difference';
  lastGroups = sortGroups(lastGroups);
  rerenderDuplicates();
});

dupBtn.addEventListener('click', async () => {
  if (!directoryHandle) { statusEl.textContent = 'No folder selected.'; return; }

  const mode = DUP_MODES[dupSensitivity.value] ?? DUP_MODES.exact;
  dupBtn.disabled = true;
  closeDupViewer();
  dupResultsEl.replaceChildren();

  try {
    statusEl.textContent = 'Fingerprinting images…';
    const { hashed, failed, removed, records } = await ensureFingerprints({
      onProgress: progress => showProgress(progress.done ?? 0, progress.total ?? 0, 'Fingerprinting'),
    });
    hideProgress();

    lastRecords = records.map(record => ({
      fileName: record.fileName,
      hash: record.hash,
      thumb: record.thumb,
      size: record.size,
    }));
    lastMode = mode;
    dismissedPairs = await loadDismissed();

    const allGroups = findDuplicateGroups(lastRecords, mode);
    const groups = findDuplicateGroups(lastRecords, { ...mode, dismissedPairs });
    const missing = records.filter(
      record => !record.hash || !record.thumb || record.thumb.length !== 1024,
    ).length;

    lastGroups = sortGroups(groups);
    lastMeta = { hashed, missing, failed, removed, dismissed: allGroups.length - groups.length };

    renderDuplicateGroups(lastGroups, lastMeta);

    statusEl.textContent = groups.length > 0
      ? `Found ${groups.length} duplicate group(s) across ${records.length} indexed image(s). ` +
        'Click a file row to compare it with the first one.'
      : `No new duplicate groups in this mode${allGroups.length ? ` (${allGroups.length} dismissed)` : ''}.`;
  } catch (err) {
    hideProgress();
    console.error('Duplicate scan failed:', err);
    statusEl.textContent = `Duplicate scan failed: ${err.message}`;
  } finally {
    dupBtn.disabled = false;
  }
});


// --- Pair dismissal + regrouping ------------------------------------------
// "Keep both" settles ONE pair. Groups are recomputed with dismissed pairs
// excluded, so the rest of a multi-file group stays available for review.

function groupContaining(fileName) {
  return lastGroups.find(group => group.files.some(file => file.fileName === fileName)) ?? null;
}

/** Recompute the groups after a dismissal (no re-fingerprinting needed). */
function regroup() {
  if (!lastMode) return;
  lastGroups = sortGroups(findDuplicateGroups(lastRecords, { ...lastMode, dismissedPairs }));
  rerenderDuplicates();
}

/** Forget files that no longer exist on disk (deleted outside the extension). */
async function forgetDuplicateFiles(fileNames) {
  if (!fileNames.length) return;
  for (const name of fileNames) {
    lastRecords = lastRecords.filter(record => record.fileName !== name);
    dupUrlCache.delete(name);
    await deleteEmbeddings([name]).catch(() => {});
  }
  for (const group of lastGroups) {
    group.files = group.files.filter(file => !fileNames.includes(file.fileName));
    group.totalBytes = group.files.reduce((sum, f) => sum + f.size, 0);
  }
  lastGroups = lastGroups.filter(group => group.files.length > 1);
  rerenderDuplicates();
}

async function dismissPair(fileA, fileB) {
  dismissedPairs.add(pairKey(fileA.fileName, fileB.fileName));
  await saveDismissed(dismissedPairs);
  if (lastMeta) lastMeta.dismissed = (lastMeta.dismissed ?? 0) + 1;
  regroup();
}

async function dismissWholeGroup(group) {
  const files = group.files;
  for (let i = 0; i < files.length; i++) {
    for (let j = i + 1; j < files.length; j++) {
      dismissedPairs.add(pairKey(files[i].fileName, files[j].fileName));
    }
  }
  await saveDismissed(dismissedPairs);
  if (lastMeta) lastMeta.dismissed = (lastMeta.dismissed ?? 0) + 1;
  regroup();
}

/** After a pair is settled, stay on the same group if it still has pairs left. */
function continueAfterPair(anchorName) {
  const group = groupContaining(anchorName);
  if (group && group.files.length >= 2) {
    viewer.lastIndex = Math.max(0, lastGroups.indexOf(group));
    if (openDupViewer(group, 1)) return true;
  }
  return openGroupAt(viewer.lastIndex);
}

// --- In-page comparison viewer --------------------------------------------
// A on the left, B on the right, drag to wipe. Advancing to the next group only
// happens once every pair in the current one has been settled.
const viewer = {
  el: document.getElementById('dupViewer'),
  compare: document.getElementById('dupCompare'),
  imgA: document.getElementById('dupImgA'),
  imgB: document.getElementById('dupImgB'),
  divider: document.getElementById('dupDivider'),
  title: document.getElementById('dupTitle'),
  pos: document.getElementById('dupPos'),
  nameA: document.getElementById('dupNameA'),
  nameB: document.getElementById('dupNameB'),
  metaA: document.getElementById('dupMetaA'),
  metaB: document.getElementById('dupMetaB'),
  match: document.getElementById('dupMatch'),
  group: null,
  lastIndex: 0,
  others: [],
  oIndex: 0,
  sizeA: null,
  sizeB: null,
  diffText: '',
};

function splitAt(percent) {
  const pct = Math.max(0, Math.min(100, percent));
  viewer.imgA.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
  viewer.imgB.style.clipPath = `inset(0 0 0 ${pct}%)`;
  viewer.divider.style.left = `${pct}%`;
}


let viewerDragging = false;

function viewerSplitFromEvent(event) {
  const rect = viewer.compare.getBoundingClientRect();
  if (!rect.width) return;
  splitAt(((event.clientX - rect.left) / rect.width) * 100);
}

viewer.compare.addEventListener('pointerdown', (event) => {
  viewerDragging = true;
  viewer.compare.setPointerCapture(event.pointerId);
  viewerSplitFromEvent(event);
});
viewer.compare.addEventListener('pointermove', (event) => {
  if (viewerDragging) viewerSplitFromEvent(event);
});
const stopViewerDrag = (event) => {
  viewerDragging = false;
  if (viewer.compare.hasPointerCapture?.(event.pointerId)) {
    viewer.compare.releasePointerCapture(event.pointerId);
  }
};
viewer.compare.addEventListener('pointerup', stopViewerDrag);
viewer.compare.addEventListener('pointercancel', stopViewerDrag);

function closeDupViewer() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  viewer.el.hidden = true;
  viewer.group = null;
  viewer.others = [];
  viewer.oIndex = 0;
  viewer.sizeA = null;
  viewer.sizeB = null;
  viewer.diffText = '';
  viewer.imgA.removeAttribute('src');
  viewer.imgB.removeAttribute('src');
}

function updateViewerMeta() {
  const dimsA = viewer.imgA.naturalWidth
    ? `${viewer.imgA.naturalWidth} × ${viewer.imgA.naturalHeight}` : '…';
  const dimsB = viewer.imgB.naturalWidth
    ? `${viewer.imgB.naturalWidth} × ${viewer.imgB.naturalHeight}` : '…';

  viewer.metaA.textContent = dimsA + (viewer.sizeA != null ? ` · ${formatBytes(viewer.sizeA)}` : '');
  viewer.metaB.textContent = dimsB + (viewer.sizeB != null ? ` · ${formatBytes(viewer.sizeB)}` : '');

  if (viewer.imgA.naturalWidth) {
    viewer.compare.style.aspectRatio = `${viewer.imgA.naturalWidth} / ${viewer.imgA.naturalHeight}`;
  }

  const hints = [viewer.diffText];
  const sameResolution = viewer.imgA.naturalWidth === viewer.imgB.naturalWidth
    && viewer.imgA.naturalHeight === viewer.imgB.naturalHeight
    && viewer.imgA.naturalWidth > 0;
  if (sameResolution) hints.push('same resolution');

  if (viewer.sizeA != null && viewer.sizeB != null && viewer.sizeA !== viewer.sizeB) {
    const delta = viewer.sizeB - viewer.sizeA;
    hints.push(delta > 0
      ? `B is ${formatBytes(delta)} larger — probably the better copy`
      : `A is ${formatBytes(-delta)} larger — probably the better copy`);
  }

  viewer.match.textContent = hints.filter(Boolean).join(' · ');
}
viewer.imgA.addEventListener('load', updateViewerMeta);
viewer.imgB.addEventListener('load', updateViewerMeta);


async function renderDupViewer() {
  const group = viewer.group;
  if (!group || group.files.length < 2 || !viewer.others.length) {
    closeDupViewer();
    return;
  }

  const a = group.files[0];
  const b = viewer.others[Math.max(0, Math.min(viewer.others.length - 1, viewer.oIndex))];
  viewer.oIndex = Math.max(0, Math.min(viewer.others.length - 1, viewer.oIndex));

  const similarity = describeSimilarity(group);
  viewer.title.textContent =
    `${group.files.length} files · ${formatBytes(group.totalBytes)}` +
    (similarity ? ` · ${similarity}` : '');
  viewer.pos.textContent =
    `group ${viewer.lastIndex + 1}/${lastGroups.length} · pair ` +
    `${viewer.oIndex + 1}/${viewer.others.length}`;

  viewer.nameA.textContent = a.fileName;
  viewer.nameA.title = a.fileName;
  viewer.nameB.textContent = b.fileName;
  viewer.nameB.title = b.fileName;

  const diff = thumbDiffFraction(a.thumb, b.thumb);
  viewer.diffText = Number.isFinite(diff)
    ? `${(diff * 100).toFixed(2)}% of pixels differ`
    : 'no fingerprint';
  viewer.sizeA = a.size ?? null;
  viewer.sizeB = b.size ?? null;
  updateViewerMeta();

  try {
    const [urlA, urlB] = await Promise.all([loadFileUrl(a.fileName), loadFileUrl(b.fileName)]);
    viewer.sizeA = urlA.size;
    viewer.sizeB = urlB.size;
    viewer.imgA.src = urlA.url;
    viewer.imgB.src = urlB.url;
    splitAt(50);
    updateViewerMeta();
  } catch (err) {
    // A file can vanish while a group is on screen (deleted outside the
    // extension, or by an earlier action). Drop the dead entries instead of
    // showing an unloadable comparison.
    const missing = [];
    for (const candidate of [a, b]) {
      try {
        await readFileFromDir(directoryHandle, candidate.fileName);
      } catch (probe) {
        if (isMissingError(probe)) missing.push(candidate.fileName);
      }
    }

    if (missing.length) {
      console.warn('[Duplicates] Dropping vanished file(s):', missing);
      await forgetDuplicateFiles(missing);
      statusEl.textContent =
        `${missing.length} vanished file(s) dropped from the index and the groups.`;
      if (!openDupViewer(viewer.group, 1)) {
        closeDupViewer();
        openGroupAt(viewer.lastIndex);
      }
      return;
    }

    console.error('[Duplicates] Could not load the comparison:', err);
    viewer.match.textContent = `Could not load: ${err.message}`;
  }
}

/**
 * @param {object} group
 * @param {number} [fileIndex] which file of the group to compare against A
 * @returns {boolean} false when the group has no pairs left to review
 */
function openDupViewer(group, fileIndex = 1) {
  if (!group || group.files.length < 2) return false;

  const a = group.files[0];
  const partners = group.files
    .slice(1)
    .filter(file => !dismissedPairs.has(pairKey(a.fileName, file.fileName)));
  if (!partners.length) return false;

  const target = group.files[fileIndex] ?? partners[0];
  const preferred = partners.findIndex(file => file.fileName === target.fileName);

  viewer.group = group;
  viewer.lastIndex = Math.max(0, lastGroups.indexOf(group));
  viewer.others = partners;
  viewer.oIndex = preferred >= 0 ? preferred : 0;
  viewer.el.hidden = false;
  renderDupViewer();
  return true;
}

/** Open the group at `index` in the list (auto-advance / skipping). */
function openGroupAt(index) {
  for (let i = 0; i < lastGroups.length; i++) {
    const groupIndex = (Math.max(0, index) + i) % lastGroups.length;
    if (openDupViewer(lastGroups[groupIndex], 1)) return true;
  }
  closeDupViewer();
  return false;
}

function stepGroup(delta) {
  if (!lastGroups.length) return;
  openGroupAt(viewer.lastIndex + delta);
}

function stepDupViewer(delta) {
  if (!viewer.group || !viewer.others.length) return;
  const count = viewer.others.length;
  viewer.oIndex = ((viewer.oIndex + delta) % count + count) % count;
  renderDupViewer();
}


document.getElementById('dupPrev').addEventListener('click', () => stepDupViewer(-1));
document.getElementById('dupNext').addEventListener('click', () => stepDupViewer(1));
document.getElementById('dupPrevGroup').addEventListener('click', () => stepGroup(-1));
document.getElementById('dupNextGroup').addEventListener('click', () => stepGroup(1));
document.getElementById('dupClose').addEventListener('click', () => closeDupViewer());
document.getElementById('dupCloseBottom').addEventListener('click', () => closeDupViewer());

// Click the dimmed backdrop (anything outside the panel) to close as well —
// the panel covers the page, so a stray click should get you back to the list.
viewer.el.addEventListener('pointerdown', (event) => {
  if (event.target === viewer.el) closeDupViewer();
});

// The comparison fills the viewport already; fullscreen removes the browser
// chrome as well, which helps when inspecting fine detail.
const dupFullscreenBtn = document.getElementById('dupFullscreen');
function syncFullscreenLabel() {
  dupFullscreenBtn.textContent = document.fullscreenElement
    ? '⛶ exit fullscreen (f)'
    : '⛶ fullscreen (f)';
}
async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await viewer.el.requestFullscreen();
  } catch (err) {
    statusEl.textContent = `Fullscreen unavailable: ${err.message}`;
  }
  syncFullscreenLabel();
}
dupFullscreenBtn.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', syncFullscreenLabel);

document.getElementById('dupDelA').addEventListener('click', async () => {
  const group = viewer.group;
  if (!group) return;
  const deleted = await deleteDuplicateFile(group, group.files[0]);
  // A is gone: keep reviewing this group with the new first file, if any.
  if (deleted && !viewer.el.hidden) continueAfterPair(group.files[0].fileName);
});

document.getElementById('dupDelB').addEventListener('click', async () => {
  const group = viewer.group;
  const file = viewer.others[viewer.oIndex];
  if (!group || !file) return;
  const anchor = group.files[0].fileName;
  if (await deleteDuplicateFile(group, file)) {
    if (!viewer.el.hidden && group.files.length >= 2) continueAfterPair(anchor);
  }
});

document.getElementById('dupKeep').addEventListener('click', async () => {
  const group = viewer.group;
  const a = group?.files[0];
  const b = viewer.others[viewer.oIndex];
  if (!a || !b) return;

  await dismissPair(a, b);
  // Stay on this group while it still has undismissed pairs.
  continueAfterPair(a.fileName);
});

document.addEventListener('keydown', (event) => {
  if (viewer.el.hidden) return;
  if (event.key === 'Escape') { closeDupViewer(); return; }
  if (event.key === 'f' || event.key === 'F') { event.preventDefault(); toggleFullscreen(); return; }
  if (event.key === 'ArrowRight') { event.preventDefault(); stepDupViewer(1); return; }
  if (event.key === 'ArrowLeft') { event.preventDefault(); stepDupViewer(-1); return; }
  if (event.key === ']') { event.preventDefault(); stepGroup(1); return; }
  if (event.key === '[') { event.preventDefault(); stepGroup(-1); }
});

