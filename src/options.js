// src/options.js
import { 
  computeEmbedding, saveEmbedding, openDB, getRecord, 
  getAllIndexedNames, clearEmbeddings, deleteEmbeddings 
} from './query.js';

let directoryHandle = null;
const statusEl = document.getElementById('status');
const buildBtn = document.getElementById('buildIndex');
const pickBtn  = document.getElementById('pickFolder');
const clearBtn = document.getElementById('clearIndex');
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
    const db = await openDB();
    const handle = await new Promise((resolve, reject) => {
      const req = db.transaction('handles', 'readonly').objectStore('handles').get('imageDir');
      req.onsuccess = () => resolve(req.result);
      req.onerror  = () => reject(req.error);
    });
    if (!handle) return;
    const perm = await handle.queryPermission({ mode: 'read' });
    if (perm === 'granted') {
      directoryHandle = handle;
      buildBtn.disabled = false;
      clearBtn.disabled = false;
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
    folderTreeEl.innerHTML = '';
    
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
    
    // Fetch the storage estimate
    let sizeText = 'Calculating size...';
    try {
      const estimate = await navigator.storage.estimate();
      sizeText = formatBytes(estimate.usage);
    } catch (e) {
      sizeText = 'Unknown';
    }

    summary.innerHTML = 
    `Total: ${tree.total} images | ${tree.indexed} indexed | ${totalPending} pending<br>` +
    `<span style="font-weight:bold; margin-top:4px; display:inline-block;">Index storage used: ${sizeText}</span>`;
      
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
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('handles', 'readwrite');
      tx.objectStore('handles').put(handle, 'imageDir');
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
    buildBtn.disabled = false;
    clearBtn.disabled = false;
    statusEl.textContent = `Selected: ${handle.name} — click "Build / Update Index" to start.`;
  } catch (err) {
    console.error('Persist failed:', err);
    buildBtn.disabled = false;
    statusEl.textContent = `Selected: ${handle.name} (not persisted).`;
  }
  renderFolderTree();
});

async function* walkImages(handle, prefix = '') {
  for await (const entry of handle.values()) {
    const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.kind === 'directory') yield* walkImages(entry, relPath);
    else if (entry.kind === 'file' && IMG_RE.test(entry.name)) yield { entry, relPath };
  }
}

function isValidRecord(rec) {
  return rec && rec.vector && typeof rec.vector.length === 'number' && rec.vector.length > 0;
}

buildBtn.addEventListener('click', async () => {
  if (!directoryHandle) { statusEl.textContent = 'No folder selected.'; return; }
  buildBtn.disabled = true;
  pickBtn.disabled = true;
  clearBtn.disabled = true;
  statusEl.textContent = 'Walking folder tree…';

  const diskFiles = new Set();
  const queue = [];
  let skipped = 0, repaired = 0;

  // 1. Walk the disk to find what *should* be there
  for await (const { entry, relPath } of walkImages(directoryHandle)) {
    diskFiles.add(relPath);
    const existing = await getRecord(relPath);
    if (isValidRecord(existing)) { skipped++; continue; }
    if (existing) repaired++;
    queue.push({ entry, relPath });
  }

  // 2. Prune deleted files from the index
  statusEl.textContent = 'Checking for deleted files…';
  try {
    const indexedNames = await getAllIndexedNames();
    const orphans = [];
    for (const name of indexedNames) {
      if (!diskFiles.has(name)) orphans.push(name);
    }
    
if (orphans.length > 0) {
      statusEl.textContent = `Pruning ${orphans.length} deleted files from index…`;
      showProgress(0, orphans.length, 'Pruning deleted'); // <-- Add this
      
      // Optional: If you want to see the progress of pruning, you'd 
      // need to modify deleteEmbeddings to process in chunks. 
      // For now, it's so fast that it will just flash to 100%.
      await deleteEmbeddings(orphans);
      
      showProgress(orphans.length, orphans.length, 'Pruning deleted'); // <-- Add this
      console.log(`[Build] Pruned ${orphans.length} orphans:`, orphans);
    }
  } catch (err) {
    console.warn('Failed to prune orphans:', err);
  }

  // 3. Proceed with the build queue
  statusEl.textContent =
    `Queue ready: ${queue.length} to process (${repaired} repairing), ` +
    `${skipped} already OK. Starting…`;

  let processed = 0, failed = 0, invalid = 0, firstError = null;
    
  showProgress(0, queue.length, 'Indexing');

  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    try {
      const file = await item.entry.getFile();
      const vector = await computeEmbedding(file);
      await saveEmbedding({ fileName: item.relPath, vector });
      processed++;
      showProgress(processed + failed + invalid, queue.length, 'Indexing');

      if (processed % 10 === 0 || i === queue.length - 1) {
        statusEl.textContent =
          `Indexed: ${processed} | Skipped: ${skipped} | Failed: ${failed} | Last: ${item.relPath}`;
      }
    } catch (err) {
      failed++;
      if (!firstError) {
        firstError = err;
        console.error(`Failed on ${item.relPath}:`, err);
        statusEl.textContent = `⚠ ${err.name}: ${err.message}`;
      }
      if (failed >= 40) { statusEl.textContent = `Aborting after ${failed} failures.`; break; }
    }
    // Yield every few items so the UI stays responsive
    if (i % 3 === 0) await new Promise(r => setTimeout(r, 0));
  }

  hideProgress();
  statusEl.textContent = firstError
    ? `Done with errors. Indexed ${processed}, skipped ${skipped}, failed ${failed}. First: ${firstError.message}`
    : `Done. Indexed ${processed}, skipped ${skipped}, failed ${failed}.`;
  buildBtn.disabled = false;
  pickBtn.disabled = false;
  renderFolderTree(); 
});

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
    statusEl.textContent = 'Index cleared. Click "Build / Update Index" to rebuild.';
    // Refresh folder tree so all counts become "pending"
    await renderFolderTree();
  } catch (err) {
    console.error('Clear failed:', err);
    statusEl.textContent = `Clear failed: ${err.name} — ${err.message}`;
  } finally {
    clearBtn.disabled = false;
    buildBtn.disabled = false;
    pickBtn.disabled = false;
  }
});