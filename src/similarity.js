// src/similarity.js
// Pure vector-matching helpers. Nothing in this module touches the DOM,
// IndexedDB or chrome.* APIs, so it can be unit-tested in plain Node.

/**
 * Cosine similarity between two equal-length numeric vectors.
 * Returns 0 for malformed input (missing, empty or mismatched lengths) and for
 * zero-length vectors, so callers never have to guard.
 */
export function cosineSimilarity(a, b) {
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

/**
 * Split a batched inference output into one Float32Array per input image.
 *
 * The model returns a flat buffer of `count * dim` values; this is where the
 * batching contract in computeEmbeddings() is enforced, so it is unit-tested.
 *
 * @param {ArrayLike<number>} data flat output buffer
 * @param {number} count number of images in the batch
 * @returns {Float32Array[]}
 */
export function splitEmbeddingBatch(data, count) {
  if (!data || count <= 0) return [];
  const dim = Math.floor(data.length / count);
  if (dim === 0) return [];
  return Array.from(
    { length: count },
    (_, i) => new Float32Array(data.slice(i * dim, (i + 1) * dim)),
  );
}

/**
 * Score every stored record against the query vector, best first.
 *
 * Unlike rankEmbeddings() this keeps the whole distribution, which is what
 * threshold calibration needs.
 *
 * @param {ArrayLike<number>} queryVector
 * @param {Array<{ fileName: string, vector: ArrayLike<number> }>} records
 * @returns {Array<{ fileName: string, score: number }>}
 */
export function scoreRecords(queryVector, records) {
  const scored = [];
  for (const item of records ?? []) {
    if (!item?.vector || typeof item.vector.length !== 'number' || item.vector.length === 0) continue;
    scored.push({ fileName: item.fileName, score: cosineSimilarity(queryVector, item.vector) });
  }
  return scored.sort((a, b) => b.score - a.score);
}

/**
 * Keep the best `topK` entries that clear `threshold`.
 *
 * @param {Array<{ fileName: string, score: number }>} ranked output of scoreRecords()
 * @param {number} [topK=5]
 * @param {number} [threshold=0.75]
 */
export function selectMatches(ranked, topK = 5, threshold = 0.75) {
  return (ranked ?? []).filter(item => item.score >= threshold).slice(0, topK);
}

/**
 * Describe a score distribution so a threshold can be picked from data instead
 * of guessed. Percentiles use nearest-rank on a sorted copy.
 *
 * @param {Iterable<number>} scores
 * @returns {{ count: number, min: number, max: number, mean: number, p50: number, p90: number, p99: number }}
 */
export function describeScores(scores) {
  const values = Array.from(scores ?? []).filter(Number.isFinite).sort((a, b) => a - b);
  const count = values.length;
  if (count === 0) {
    return { count: 0, min: 0, max: 0, mean: 0, p50: 0, p90: 0, p99: 0 };
  }
  const at = p => values[Math.min(count - 1, Math.floor(p * (count - 1)))];
  const mean = values.reduce((sum, v) => sum + v, 0) / count;
  return {
    count,
    min: values[0],
    max: values[count - 1],
    mean,
    p50: at(0.5),
    p90: at(0.9),
    p99: at(0.99),
  };
}

/**
 * Score stored embedding records against a query vector.
 *
 * @param {ArrayLike<number>} queryVector
 * @param {Array<{ fileName: string, vector: ArrayLike<number> }>} records
 * @param {number} [topK=5]      maximum number of results
 * @param {number} [threshold=0.75] minimum cosine score to keep
 * @returns {Array<{ fileName: string, score: number }>} best-first, at most topK
 */
export function rankEmbeddings(queryVector, records, topK = 5, threshold = 0.75) {
  return selectMatches(scoreRecords(queryVector, records), topK, threshold);
}

