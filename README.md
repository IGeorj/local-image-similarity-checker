# Local Image Similarity Checker

A Chrome (Manifest V3) extension that indexes a **local** image folder with [CLIP](https://huggingface.co/Xenova/clip-vit-base-patch32) image embeddings and finds visually similar images from any web image you right-click. Everything runs on-device via [Transformers.js](https://huggingface.co/docs/transformers.js) **v3** (ONNX Runtime 1.22): images are never uploaded, and the model is the only thing downloaded (once, then cached).

## Features

- **Toolbar popup**: index status, search by dropping a local image, recent searches, and all the settings.
- Right-click any image → **"Check my library for similar images"**.
- Notification with the best match (and a score) → opens a slider view that compares the web image against the local match, overlaid.
- **Score calibration**: the preview shows the top-1 margin plus the library score distribution (p50/p99/max and the threshold in use), so a threshold can be chosen from data instead of guessed.
- Index builder with folder tree, per-folder indexed/pending counts, progress bar, a **Cancel** button and pruning of deleted files. The build runs in the AI page, so **closing the options tab no longer cancels it**.
- **Duplicate finder**: 64-bit perceptual hashes (dHash) group near-identical files that CLIP would consider merely "similar" — resized, re-saved or re-compressed copies.
- **Batched** embedding (4 images per forward pass, 8 on WebGPU).
- Settings sync across devices via `chrome.storage.sync`: threshold, max matches, device (`wasm`/`webgpu`) and model.
- Incremental rebuilds: only new or **changed** files (size + `lastModified`) and files embedded with a **different model** are re-embedded.

## Requirements

- Chrome 102 or newer. 116+ is recommended: on those versions the model runs in a `chrome.offscreen` document (invisible). Older builds — or Chromium forks without that API — use a hidden extension tab instead (see below).
- ~147 MB of disk for the quantised CLIP weights (`onnx/model_quantized.onnx`), downloaded on first use and cached by the browser. The WebGPU path uses `model_fp16.onnx` (~289 MB) instead.

### Browsers without `chrome.offscreen`

The model needs a DOM-capable extension context. Chrome normally hosts it in an invisible `chrome.offscreen` document; when that API is missing **or the document never answers** (the API can exist and still be broken in Chromium forks), `src/background.js` falls back to a hidden extension tab:

- the probe waits up to **4 s** for the page's `AI_READY` signal before giving up on the offscreen document, and records why it switched (`chrome.storage.session.aiModeReason` — also shown on the AI page itself);
- the tab is created with `autoDiscardable: false`, so memory-saver can't evict a tab that holds the loaded model. Opt-in: it can live in a *minimized window* instead, keeping the tab strip clean;
- requests use `runtime.sendMessage` (reaches both transports), with `tabs.sendMessage` as a secondary attempt;
- if the tab is closed or discarded it is recreated on the next search — or immediately via **stop AI engine** in the popup, which frees the model's memory on demand;
- the popup's **AI engine** row shows `offscreen document` or `hidden tab`, and `hidden tab (starting)` while it boots.

Practical consequences: keep that **AI Engine** tab open (it can stay in the background), and expect one model load after each browser restart.


## Development

```bash
npm install
npm run build      # -> dist/  (load this folder as an unpacked extension)
npm test           # vitest unit tests
npm run test:watch # vitest in watch mode
```

To run it:

1. `npm run build`
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, choose `dist/`.
3. Open the extension **Options** page, select your image folder, then **Build / Update Index**.
4. Click the toolbar icon for index status, the settings, and *find similar for a local image*.
5. Visit any page with images, right-click one → *Check my library for similar images*.

> `dist/` is a build artifact and is git-ignored — rebuild after pulling changes.

## Architecture

| Module | Responsibility |
| --- | --- |
| `src/background.js` | Service worker: context menu, offscreen-document lifecycle, notifications |
| `src/offscreen.js` | Offscreen document that hosts the ML pipeline and builds notification thumbnails |
| `src/offscreen.js` | **AI page**: hosts the CLIP model, runs searches *and* the index build |
| `src/query.js` | Transformers.js v3 CLIP pipeline (`getEmbedder`, batched `computeEmbeddings`) + `searchLibrary` |
| `src/indexer.js` | The build loop (walk → prune → embed → hash), executed inside the AI page |
| `src/library.js` | Folder walking, file resolution and hash backfill — no ML, so light pages can import it |
| `src/hash.js` | dHash + pigeonhole duplicate grouping (pure, unit-tested) |
| `src/db.js` | IndexedDB storage: embeddings + the persisted `FileSystemDirectoryHandle` |
| `src/similarity.js` | Pure vector math (`cosineSimilarity`, `scoreRecords`, `selectMatches`, `describeScores`, `splitEmbeddingBatch`) — no browser APIs |
| `src/settings.js` | Threshold / topK / device / model in `chrome.storage.sync` (+ `normalizeSettings`) |
| `src/popup.js` | Toolbar popup: index status, local-file search, recent searches, settings |
| `src/options.js` | Folder picker, folder tree, duplicate finder — no model, ~9 kB of JS |
| `src/preview.js` | Comparison page opened from a notification |

Flow: `context menu → background → AI page (embed + search) → notification → preview.html`, or
`popup → background → AI page → preview.html` for a local file. Indexing is
`options → background → AI page (indexer.js) → progress messages back to options`.

`src/db.js` deliberately has no `@huggingface/transformers` import, so lightweight pages (`preview.html`, ~6 kB) don't download the ~850 kB ML bundle.

## Model & runtime assets

- Model: `Xenova/clip-vit-base-patch32`, loaded via `pipeline('image-feature-extraction')`. CLIP's own processor does the resize/center-crop, so images are passed through untouched (no pre-stretching).
- `dtype` is chosen per device: `wasm → q8` (`onnx/model_quantized.onnx`, 147 MB), `webgpu → fp16` (`onnx/model_fp16.onnx`, 289 MB).
- ONNX Runtime's own runtime (`ort-wasm-simd-threaded.jsep.wasm`, 21.6 MB, plus its `.mjs` loader glue) is **shipped inside the extension** under `dist/transformers/`. Transformers.js v3 otherwise points `wasmPaths` at a jsdelivr CDN, which MV3's `script-src 'self'` CSP blocks — `src/query.js` overrides it. `vite.config.js` also deletes the duplicate hashed copy Vite emits for ORT's `new URL(...)` reference.
- ORT runs single-threaded (`numThreads = 1`) because extension pages are not cross-origin isolated, so `SharedArrayBuffer` is unavailable.

### Build performance

A build is dominated by **image decoding**, not by the model — a 12 MP photo costs more to decode than CLIP costs to run on it. The pipeline is tuned around that:

- images are decoded **scaled** (`createImageBitmap(blob, { resizeWidth: 448 })`): Chromium's JPEG decoder can downscale during the decode (IDCT), so a 12 MP photo is never fully decoded just to produce a 224×224 tensor;
- the bitmap becomes a `RawImage` handed straight to the model — no JPEG re-encode, no blob URL, no fetch, no second decode (CLIP's processor still does its own 448 → 224 resize + center crop);
- decoding of batch *N+1* starts before batch *N*'s forward pass returns, so decode overlaps with GPU work;
- records are written **one IndexedDB transaction per batch** instead of one per image;
- perceptual hashes are computed **on demand** (when you run *Find Duplicates*), not during indexing;
- batch size is 16 on WebGPU and 8 on WASM (`PREPROCESS_MAX_EDGE` in `src/query.js` and the batch sizes in `src/indexer.js` are the two knobs if you want to trade quality/responsiveness for speed).

Compare runs with the summary: it reports **end-to-end ms/img** (decode + inference + writes), the **inference-only** share, and **images/s**. If inference is a small part of the total, the bottleneck is decoding/IO, not the model.


| | CPU (WASM, q8) | WebGPU (fp16) |
| --- | --- | --- |
| Works everywhere | ✅ | only where `navigator.gpu` exists **and** the adapter supports `shader-f16` |
| Model download | 147 MB | 289 MB |
| First inference | ~1–2 s (session init) | several seconds (shader compilation + weight upload) |
| Bulk indexing, discrete GPU | baseline | usually **faster** (batch is raised to 8) |
| Bulk indexing, integrated GPU | baseline | often equal or slower than WASM |
| Single right-click search | feels faster (no GPU warm-up) | can feel slower |

Transformers.js **throws** rather than silently downloading fp32 weights when fp16 is unsupported, so a failed WebGPU switch is explicit (`src/query.js` appends a hint telling you to go back to CPU).

**WebGPU 4-bit** (`webgpu-q4f16`) is the third device option: it downloads `model_q4f16.onnx` (126 MB instead of 289 MB) and runs int4 weights with fp16 activations — the fastest choice on a GPU that supports `shader-f16`, at a small accuracy cost. Switching precision does **not** require rebuilding the index (both encoders produce vectors in the same space); it changes the encoder used for new embeddings and queries.

Rather than trust a rule of thumb, measure: the build status line and the console report the average `ms/img` for the device you used, e.g. `Averaged 84 ms/img (wasm, batch 4).` Build a sample folder on one device, clear the index, switch device, reload the extension, and rebuild the same folder to compare.



## Tests

`tests/` contains Node-only unit tests for the pure logic (`cosineSimilarity`, `rankEmbeddings`, `isValidRecord`). They don't touch IndexedDB, the DOM or `chrome.*`.

## Troubleshooting

- **"AI page did not respond"** — inspect the offscreen document: `chrome://extensions` → this extension → *service worker* → Console.
- **Device/model changes** apply on the next search or build: the AI page drops the loaded model and reloads it (it never swaps mid-build). The status line reports the device that *actually* ran, taken from the loaded `model|device` key.
- **The popup rejects a file** — local-file search sends the image through extension messaging as a data URL, so it is capped at 16 MB. Use the right-click menu for bigger images (that path never copies the bytes).
- **No thumbnail on the notification** — the folder read permission was not granted; re-grant it from the Options page (permission prompts need a user gesture, which the offscreen document doesn't have).
- **No matches found** — the index may be empty, or the threshold is too strict. The preview shows p50/p99/max for the library so the threshold can be set from data.
- **Storage is still used after "Clear Index"** — `navigator.storage.estimate()` measures the whole extension origin, and Transformers.js caches the ~147 MB of CLIP weights in the Cache Storage bucket `transformers-cache`. That cache is intentional (otherwise every run re-downloads the model); the popup shows it separately as *Model cache*, and **Clear Model Cache** in the index builder deletes it. IndexedDB also returns freed pages lazily, so the index part of the number can lag behind an actual clear.

## Privacy

Embeddings and the directory handle live in IndexedDB on the extension origin. Source images are read locally through the File System Access API. The only network requests are to the Hugging Face hub for the CLIP model and to the URL of the image you right-clicked.
