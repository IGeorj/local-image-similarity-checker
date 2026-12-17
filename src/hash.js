// src/hash.js
// Perceptual hashing for duplicate detection.
//
// CLIP answers "does this look like the same *subject*"; a dHash answers "is
// this the same *picture*" (re-saved, resized, re-compressed). 64 bits per
// image, so it is essentially free to store and compare.
//
// The pure helpers are exported separately from the DOM-dependent one so they
// can be unit-tested in Node.

export const HASH_WIDTH = 9;
export const HASH_HEIGHT = 8;
const HASH_HEX_LENGTH = 16; // 64 bits

// Fingerprints are derived from one 64×64 grayscale decode: the 9×8 dHash comes
// from average-pooling it, and the 16×16 thumbnail from a second pooling pass.
const SAMPLE_SIZE = 64;
// 32×32 (1 KB/record) instead of 16×16: at 16×16 a small difference like added
// text or a moved arm averages away, which is why non-duplicates slipped through.
export const THUMB_SIZE = 32;

/**
 * Build a 64-bit difference hash from row-major grayscale pixels.
 *
 * For every pixel we ask "is this brighter than the one to its right?", which
 * is what makes it robust to brightness/contrast changes but sensitive to the
 * actual structure of the image.
 *
 * @param {ArrayLike<number>} gray width*height luma values
 * @returns {string} 16-char lowercase hex
 */
export function dHashFromGray(gray, width = HASH_WIDTH, height = HASH_HEIGHT) {
  if (!gray || gray.length < width * height) {
    throw new Error('Not enough pixels for a dHash');
  }
  let bits = 0n;
  let bit = 0n;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width - 1; x++, bit++) {
      if (gray[y * width + x] > gray[y * width + x + 1]) bits |= 1n << bit;
    }
  }
  return bits.toString(16).padStart(HASH_HEX_LENGTH, '0');
}

/**
 * Hamming distance between two hex hashes, or Infinity when they are not
 * comparable (missing / different widths), so mismatches never group.
 *
 * @returns {number} 0…64
 */
export function hammingDistance(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return Number.POSITIVE_INFINITY;
  }
  let v = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let count = 0;
  while (v) {
    count += Number(v & 1n);
    v >>= 1n;
  }
  return count;
}

function popcount64(v) {
  let count = 0;
  while (v) {
    count += Number(v & 1n);
    v >>= 1n;
  }
  return count;
}

/**
 * Stable key for an unordered pair of files (used for "keep both" dismissals).
 * Newline is safe: file paths cannot contain it.
 */
export function pairKey(a, b) {
  return a < b ? `${a}\n${b}` : `${b}\n${a}`;
}

/**
 * Group items whose fingerprints match.
 *
 * Two stages:
 *  1. dHash buckets (pigeonhole) generate candidate pairs cheaply;
 *  2. an optional 16×16 thumbnail check rejects pairs that merely *look* alike.
 *     This is what separates "the same picture, re-saved" (distance ≈ 0–4) from
 *     "same pose, different render" (usually > 12), which dHash alone cannot do.
 *
 * Groups are transitively closed (a≈b, b≈c groups a with c) — the usual
 * behaviour for duplicate finders.
 *
 * @param {Array<{ fileName: string, hash?: string, thumb?: Uint8Array, size?: number }>} items
 * @param {{ maxDistance?: number, maxDiffFraction?: number, pixelTolerance?: number,
 *           dismissedPairs?: Set<string> }} [options]
 *        maxDiffFraction: share of thumbnail cells allowed to differ (0…1).
 *        Omit/Infinity to disable the pixel check.
 *        dismissedPairs: pairKey()s the user marked "keep both"; those pairs are
 *        never merged, so a group splits when only some of its pairs remain.
 * @returns {Array<{
 *   files: Array<{ fileName: string, hash: string, size: number, thumb?: Uint8Array }>,
 *   totalBytes: number,
 *   maxDiffFraction: number|null,
 *   maxThumbDistance: number|null,
 * }>} largest group first; single files are omitted
 */
export function findDuplicateGroups(items, {
  maxDistance = 6,
  maxDiffFraction = Infinity,
  pixelTolerance = 8,
  dismissedPairs = null,
} = {}) {
  const entries = [];
  for (const item of items ?? []) {
    if (!item?.fileName || typeof item.hash !== 'string' || item.hash.length === 0) continue;
    let bits;
    try {
      bits = BigInt(`0x${item.hash}`);
    } catch {
      continue; // unparseable hash — skip rather than throw
    }
    entries.push({
      fileName: item.fileName,
      hash: item.hash,
      size: item.size ?? 0,
      thumb: item.thumb,
      bits,
    });
  }
  if (entries.length < 2) return [];

  const tolerance = Math.max(0, Math.floor(maxDistance));
  const diffLimit = Number.isFinite(maxDiffFraction) ? maxDiffFraction : Infinity;
  const chunkCount = tolerance + 1;
  const chunkBits = Math.ceil(64 / chunkCount);
  const mask = (1n << BigInt(chunkBits)) - 1n;

  const parent = entries.map((_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const isMatch = (a, b) => {
    if (dismissedPairs?.has(pairKey(entries[a].fileName, entries[b].fileName))) return false;
    if (popcount64(entries[a].bits ^ entries[b].bits) > tolerance) return false;
    if (diffLimit === Infinity) return true;
    const fraction = thumbDiffFraction(entries[a].thumb, entries[b].thumb, pixelTolerance);
    // Missing thumbnails fall back to the (looser) hash-only decision.
    return fraction === Infinity || fraction <= diffLimit;
  };

  const buckets = new Map();
  for (let i = 0; i < entries.length; i++) {
    for (let k = 0; k < chunkCount; k++) {
      const chunk = (entries[i].bits >> BigInt(k * chunkBits)) & mask;
      const key = `${k}:${chunk.toString(16)}`;
      const bucket = buckets.get(key);
      if (!bucket) {
        buckets.set(key, [i]);
        continue;
      }
      for (const j of bucket) {
        if (isMatch(i, j)) union(i, j);
      }
      bucket.push(i);
    }
  }

  const groups = new Map();
  for (let i = 0; i < entries.length; i++) {
    const root = find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(entries[i]);
  }

  return [...groups.values()]
    .filter(files => files.length > 1)
    .map(files => {
      // Worst disagreement vs. the first file of the group, for the UI.
      let worstFraction = 0;
      let worstDistance = 0;
      let comparable = false;
      for (let i = 1; i < files.length; i++) {
        const fraction = thumbDiffFraction(files[0].thumb, files[i].thumb, pixelTolerance);
        if (fraction === Infinity) continue;
        comparable = true;
        if (fraction > worstFraction) worstFraction = fraction;
        const distance = thumbDistance(files[0].thumb, files[i].thumb);
        if (distance > worstDistance) worstDistance = distance;
      }
      return {
        files: files.map(({ fileName, hash, size, thumb }) => ({ fileName, hash, size, thumb })),
        totalBytes: files.reduce((sum, f) => sum + f.size, 0),
        maxDiffFraction: comparable ? worstFraction : null,
        maxThumbDistance: comparable ? worstDistance : null,
      };
    })
    .sort((a, b) => b.totalBytes - a.totalBytes);
}

/**
 * Average-pool a grayscale image down to size×size bytes (0-255).
 *
 * @param {ArrayLike<number>} gray row-major luma
 * @param {number} width
 * @param {number} height
 * @param {number} [size=THUMB_SIZE]
 * @returns {Uint8Array}
 */
export function thumbFromGray(gray, width, height, size = THUMB_SIZE) {
  const out = new Uint8Array(size * size);
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor((y * height) / size);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / size));
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor((x * width) / size);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / size));
      let sum = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          sum += gray[sy * width + sx];
          count += 1;
        }
      }
      out[y * size + x] = Math.round(sum / count);
    }
  }
  return out;
}

/**
 * Fraction of cells whose brightness differs by more than `tolerance` (0…1).
 *
 * More discriminative than a mean: a localized edit (added text, moved arm)
 * touches a small number of cells very strongly and gets averaged away by the
 * mean, but shows up here.
 *
 * @returns {number} 0…1, or Infinity when the pair is not comparable
 */
export function thumbDiffFraction(a, b, tolerance = 8) {
  if (!a || !b || a.length !== b.length || a.length === 0) return Number.POSITIVE_INFINITY;
  let differing = 0;
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i] - b[i]) > tolerance) differing += 1;
  }
  return differing / a.length;
}

/**
 * Mean absolute difference between two thumbnails (0 = identical, 255 = maximally
 * different). Used for the "(Δx.x)" readout, not for the decision.
 *
 * @returns {number} 0…255, or Infinity when the pair is not comparable
 */
export function thumbDistance(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/**
 * Compute both fingerprints in a single decode.
 *
 * @param {Blob} blob
 * @returns {Promise<{ hash: string, thumb: Uint8Array }>}
 */
export async function computeFingerprint(blob) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, {
      resizeWidth: SAMPLE_SIZE,
      resizeHeight: SAMPLE_SIZE,
      resizeQuality: 'low',
    });
  } catch {
    bitmap = await createImageBitmap(blob);
  }

  const canvas = new OffscreenCanvas(SAMPLE_SIZE, SAMPLE_SIZE);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  bitmap.close();

  const { data } = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  const gray = new Float32Array(SAMPLE_SIZE * SAMPLE_SIZE);
  for (let i = 0; i < gray.length; i++) {
    const o = i * 4;
    gray[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  }

  return {
    hash: dHashFromGray(
      poolToGray(gray, SAMPLE_SIZE, SAMPLE_SIZE, HASH_WIDTH, HASH_HEIGHT),
      HASH_WIDTH,
      HASH_HEIGHT,
    ),
    thumb: thumbFromGray(gray, SAMPLE_SIZE, SAMPLE_SIZE, THUMB_SIZE),
  };
}

/** Pool a grayscale image to an exact width×height grid (used for the dHash). */
function poolToGray(gray, width, height, outWidth, outHeight) {
  const out = new Float32Array(outWidth * outHeight);
  for (let y = 0; y < outHeight; y++) {
    const y0 = Math.floor((y * height) / outHeight);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / outHeight));
    for (let x = 0; x < outWidth; x++) {
      const x0 = Math.floor((x * width) / outWidth);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / outWidth));
      let sum = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          sum += gray[sy * width + sx];
          count += 1;
        }
      }
      out[y * outWidth + x] = sum / count;
    }
  }
  return out;
}

