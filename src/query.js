// src/query.js
// CLIP embedding pipeline + similarity search (Transformers.js v3).
// Storage lives in ./db.js, pure vector math in ./similarity.js.
import { pipeline, env, RawImage } from '@huggingface/transformers';
import { loadAllEmbeddings, isValidRecord } from './db.js';
import { scoreRecords, selectMatches, describeScores, splitEmbeddingBatch } from './similarity.js';

const DEFAULT_MODEL = 'Xenova/clip-vit-base-patch32';

// v3 swaps env.backends.onnx for onnxruntime-web's own env while importing and,
// if wasmPaths is still empty, points it at a jsdelivr CDN — which MV3's
// "script-src 'self'" CSP blocks (and which would break the "nothing leaves
// your machine" promise). Point ORT at our copy of
// ort-wasm-simd-threaded.jsep.{mjs,wasm} that vite copies into dist/transformers.
const onnxEnv = env.backends?.onnx;
if (onnxEnv?.wasm) {
  onnxEnv.wasm.wasmPaths = chrome.runtime.getURL('transformers/');
  // Extension pages are not cross-origin isolated, so there is no
  // SharedArrayBuffer and ORT must run single-threaded.
  onnxEnv.wasm.numThreads = 1;
}
env.allowLocalModels = false;
env.useBrowserCache = true;

// Model id/device -> (onnx device, weight precision). 'webgpu-q4f16' runs on
// WebGPU with 4-bit weights: ~2.3x smaller download and faster kernels, at a
// small accuracy cost. q8 -> onnx/model_quantized.onnx (the only low-precision
// file the CLIP repos ship); fp16/q4f16 need float activations.
const DEVICE_DTYPE = Object.freeze({
  wasm: 'q8',
  webgpu: 'fp16',
  'webgpu-q4f16': 'q4f16',
});

/** Split a settings device id into the ORT device and weight precision. */
function resolveDevice(deviceId) {
  const dtype = DEVICE_DTYPE[deviceId] ?? DEVICE_DTYPE.wasm;
  const device = deviceId?.startsWith('webgpu') ? 'webgpu' : 'wasm';
  return { device, dtype };
}

let imageEmbedder = null;
let embedderKey = null;

/**
 * Drop the loaded embedder so the next call re-reads the settings. Called when
 * the user switches device/model in the popup.
 * @returns {boolean} whether anything was loaded
 */
export function resetEmbedder(reason = '') {
  if (!imageEmbedder) return false;
  console.log(`[Embedder] Dropping "${embedderKey}"${reason ? ` (${reason})` : ''}.`);
  imageEmbedder = null;
  embedderKey = null;
  return true;
}

/**
 * Load (once) and return the CLIP image encoder.
 *
 * @param {{ device?: 'wasm'|'webgpu', model?: string }} [options]
 */
export async function getEmbedder({ device = 'wasm', model = DEFAULT_MODEL } = {}) {
  const key = `${model}|${device}`;

  if (imageEmbedder && key !== embedderKey) {
    // Settings changed while a model was loaded. Switch rather than quietly
    // reusing the old one — otherwise a WebGPU setting appears to do nothing
    // until the whole browser is restarted.
    console.warn(`[Embedder] Switching from "${embedderKey}" to "${key}".`);
    imageEmbedder = null;
    embedderKey = null;
  }
  if (imageEmbedder) return imageEmbedder;

  const { device: onnxDevice, dtype } = resolveDevice(device);
  console.log(`[Embedder] Loading ${model} (device=${onnxDevice}, dtype=${dtype}, id=${device})…`);
  try {
    imageEmbedder = await pipeline('image-feature-extraction', model, { device: onnxDevice, dtype });
  } catch (err) {
    // v3 throws (rather than silently downloading fp32) when the GPU has no
    // shader-f16 support or when navigator.gpu is missing entirely.
    const hint = onnxDevice === 'webgpu'
      ? ' WebGPU could not be used here (no adapter, or the GPU lacks fp16 support); set Device back to CPU (WASM) in the popup.'
      : '';
    throw new Error(`${err.message}${hint}`);
  }
  embedderKey = key;
  console.log(`[Embedder] Ready (${key}).`);
  return imageEmbedder;
}

export function getEmbedderKey() {
  return embedderKey;
}

/**
 * Longest edge we decode to before handing an image to CLIP.
 *
 * CLIP only ever sees 224×224, but decoding at 448 costs far less than decoding
 * a 12 MP photo and resizing afterwards — Chromium's JPEG decoder can scale
 * during decode (IDCT), which is the single biggest saving in the whole build.
 */
const PREPROCESS_MAX_EDGE = 448;

/**
 * Decode + downscale one image into a RawImage the CLIP processor understands.
 *
 * Passing a RawImage instead of a URL/blob avoids an encode → blob URL → fetch →
 * decode round trip: the processor just resizes 448 → 224.
 *
 * @param {Blob} blob
 * @returns {Promise<RawImage>}
 */
export async function prepareImage(blob, maxEdge = PREPROCESS_MAX_EDGE) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, { resizeWidth: maxEdge, resizeQuality: 'medium' });
  } catch {
    // Older decoders ignore the resize hints; fall back to a full decode.
    bitmap = await createImageBitmap(blob);
  }

  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  return RawImage.fromCanvas(canvas);
}

/** Prepare a batch of blobs for embedding (parallel decodes). */
export async function prepareImages(blobs) {
  return Promise.all(blobs.map(blob => prepareImage(blob)));
}

/**
 * Run already-prepared images through the model.
 *
 * @param {RawImage[]} images
 * @param {{ device?: 'wasm'|'webgpu', model?: string }} [options]
 * @returns {Promise<Float32Array[]>} one vector per image, in input order
 */
export async function embedPrepared(images, { device = 'wasm', model = DEFAULT_MODEL } = {}) {
  if (!images || images.length === 0) return [];
  const embedder = await getEmbedder({ device, model });
  const output = await embedder(images);
  return splitEmbeddingBatch(output.data, images.length);
}

/**
 * Embed one or more images: decode → downscale → forward pass.
 *
 * @param {Blob[]} blobs
 * @param {{ device?: 'wasm'|'webgpu', model?: string }} [options]
 * @returns {Promise<Float32Array[]>}
 */
export async function computeEmbeddings(blobs, options = {}) {
  if (!blobs || blobs.length === 0) return [];
  const images = await prepareImages(blobs);
  return embedPrepared(images, options);
}

export async function computeEmbedding(blob, options = {}) {
  const [vector] = await computeEmbeddings([blob], options);
  return vector;
}

/**
 * Run a search and collect the calibration data that explains the score.
 *
 * `stats` describes the whole library distribution (so a threshold can be
 * chosen from data), plus the top-1 margin — how much better the best hit is
 * than the runner-up.
 *
 * @param {ArrayLike<number>} queryVector
 * @param {{ topK?: number, threshold?: number }} [options]
 */
export async function searchLibrary(queryVector, { topK = 5, threshold = 0.75 } = {}) {
  const stored = await loadAllEmbeddings();
  const skippedInvalid = stored.filter(rec => !isValidRecord(rec)).length;
  if (skippedInvalid > 0) {
    console.warn(`[Search] Skipped ${skippedInvalid} invalid records (run build again to repair).`);
  }

  const ranked = scoreRecords(queryVector, stored);
  const matches = selectMatches(ranked, topK, threshold);
  const stats = {
    ...describeScores(ranked.map(entry => entry.score)),
    threshold,
    topK,
    margin: ranked.length > 1 ? ranked[0].score - ranked[1].score : null,
  };

  return { matches, stats };
}

export async function findSimilarImages(queryVector, topK = 5, threshold = 0.75) {
  const { matches } = await searchLibrary(queryVector, { topK, threshold });
  return matches;
}
