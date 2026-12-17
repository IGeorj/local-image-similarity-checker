// tests/similarity.test.js
import { describe, it, expect } from 'vitest';
import { cosineSimilarity, rankEmbeddings, splitEmbeddingBatch, scoreRecords, selectMatches, describeScores } from '../src/similarity.js';

describe('cosineSimilarity', () => {
  it('returns 1 for identical vectors', () => {
    expect(cosineSimilarity([0.3, 0.4, 0.5], [0.3, 0.4, 0.5])).toBeCloseTo(1, 10);
  });

  it('is scale invariant', () => {
    expect(cosineSimilarity([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 10);
  });

  it('returns 0 for orthogonal vectors', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
  });

  it('returns -1 for opposite vectors', () => {
    expect(cosineSimilarity([1, 2], [-1, -2])).toBeCloseTo(-1, 10);
  });

  it('returns 0 when lengths differ', () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0])).toBe(0);
  });

  it('returns 0 for empty or missing input', () => {
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity(null, [1])).toBe(0);
    expect(cosineSimilarity([1], undefined)).toBe(0);
  });

  it('returns 0 when either vector has zero magnitude', () => {
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
    expect(cosineSimilarity([1, 2], [0, 0])).toBe(0);
  });

  it('accepts Float32Array, the type CLIP embeddings are stored as', () => {
    const a = new Float32Array([0.6, 0.8]);
    const b = new Float32Array([0.6, 0.8]);
    expect(cosineSimilarity(a, b)).toBeCloseTo(1, 6);
  });
});

describe('splitEmbeddingBatch', () => {
  it('splits a single-image output into one vector', () => {
    const [v] = splitEmbeddingBatch(new Float32Array([1, 2, 3]), 1);
    expect(Array.from(v)).toEqual([1, 2, 3]);
  });

  it('splits a batched output into per-image vectors in input order', () => {
    // 3 images, dim 2 → [a0,a1, b0,b1, c0,c1]
    const out = splitEmbeddingBatch([10, 11, 20, 21, 30, 31], 3);
    expect(out).toHaveLength(3);
    expect(Array.from(out[0])).toEqual([10, 11]);
    expect(Array.from(out[1])).toEqual([20, 21]);
    expect(Array.from(out[2])).toEqual([30, 31]);
    expect(out[0]).toBeInstanceOf(Float32Array);
  });

  it('handles real CLIP dimensions (batch of 4 × 512)', () => {
    const data = new Float32Array(4 * 512).map((_, i) => i);
    const out = splitEmbeddingBatch(data, 4);
    expect(out).toHaveLength(4);
    expect(out[0]).toHaveLength(512);
    expect(out[3][511]).toBe(4 * 512 - 1);
  });

  it('returns an empty list for empty input', () => {
    expect(splitEmbeddingBatch(new Float32Array(0), 2)).toEqual([]);
    expect(splitEmbeddingBatch(null, 1)).toEqual([]);
    expect(splitEmbeddingBatch([1, 2], 0)).toEqual([]);
  });
});

describe('scoreRecords', () => {
  const rec = (fileName, vector) => ({ fileName, vector });

  it('returns every record, best first', () => {
    const ranked = scoreRecords([1, 0], [rec('a.png', [1, 0]), rec('b.png', [0, 1]), rec('c.png', [0.6, 0.8])]);
    expect(ranked.map(r => r.fileName)).toEqual(['a.png', 'c.png', 'b.png']);
    expect(ranked[0].score).toBeCloseTo(1, 10);
    expect(ranked[2].score).toBe(0);
  });

  it('skips malformed records and empty libraries', () => {
    const ranked = scoreRecords([1, 0], [rec('ok.png', [1, 0]), null, rec('empty.png', []), { fileName: 'x.png' }]);
    expect(ranked.map(r => r.fileName)).toEqual(['ok.png']);
    expect(scoreRecords([1, 0], [])).toEqual([]);
    expect(scoreRecords([1, 0], undefined)).toEqual([]);
  });
});

describe('selectMatches', () => {
  it('filters by threshold, then applies topK', () => {
    const ranked = [
      { fileName: 'a.png', score: 0.9 },
      { fileName: 'b.png', score: 0.8 },
      { fileName: 'c.png', score: 0.5 },
    ];
    expect(selectMatches(ranked, 1, 0.75).map(r => r.fileName)).toEqual(['a.png']);
    expect(selectMatches(ranked, 5, 0.75).map(r => r.fileName)).toEqual(['a.png', 'b.png']);
    expect(selectMatches(ranked, 5, 0)).toHaveLength(3);
  });

  it('tolerates missing input', () => {
    expect(selectMatches(undefined)).toEqual([]);
  });
});

describe('describeScores', () => {
  it('reports count, min, max and mean', () => {
    const stats = describeScores([0.1, 0.2, 0.3, 0.4, 0.5]);
    expect(stats.count).toBe(5);
    expect(stats.min).toBeCloseTo(0.1);
    expect(stats.max).toBeCloseTo(0.5);
    expect(stats.mean).toBeCloseTo(0.3);
  });

  it('uses nearest-rank percentiles', () => {
    const scores = Array.from({ length: 100 }, (_, i) => i / 100); // 0.00 … 0.99
    const stats = describeScores(scores);
    // sorted index = floor(p * (n - 1))
    expect(stats.p50).toBeCloseTo(scores[49]);
    expect(stats.p90).toBeCloseTo(scores[89]);
    expect(stats.p99).toBeCloseTo(scores[98]);
  });

  it('handles empty and non-finite input', () => {
    expect(describeScores([])).toEqual({ count: 0, min: 0, max: 0, mean: 0, p50: 0, p90: 0, p99: 0 });
    expect(describeScores(undefined).count).toBe(0);
    expect(describeScores([0.5, NaN, undefined, Infinity, 0.7]).count).toBe(2);
  });
});

describe('rankEmbeddings', () => {
  const rec = (fileName, vector) => ({ fileName, vector });

  it('sorts best-first and applies topK', () => {
    const query = [1, 0, 0];
    const records = [
      rec('low.png', [0.6, 0.8, 0]),      // 0.600
      rec('high.png', [1, 0, 0]),         // 1.000
      rec('mid.png', [0.9, 0.435, 0]),    // ~0.900
    ];

    const out = rankEmbeddings(query, records, 2, 0);

    expect(out.map(r => r.fileName)).toEqual(['high.png', 'mid.png']);
    expect(out[0].score).toBeCloseTo(1, 10);
  });

  it('drops results below the threshold', () => {
    const out = rankEmbeddings([1, 0], [rec('same.png', [1, 0]), rec('other.png', [0, 1])], 5, 0.75);

    expect(out).toHaveLength(1);
    expect(out[0].fileName).toBe('same.png');
  });

  it('skips malformed records instead of throwing', () => {
    const out = rankEmbeddings(
      [1, 0],
      [rec('ok.png', [1, 0]), null, rec('empty.png', []), { fileName: 'no-vector.png' }, rec('mismatch.png', [1, 0, 0])],
      5,
      0.5,
    );

    expect(out.map(r => r.fileName)).toEqual(['ok.png']);
  });

  it('scores a wrong-dimension vector as 0 instead of throwing', () => {
    const out = rankEmbeddings([1, 0], [rec('mismatch.png', [1, 0, 0])], 5, 0);
    expect(out).toEqual([{ fileName: 'mismatch.png', score: 0 }]);
  });

  it('tolerates a missing or empty index', () => {
    expect(rankEmbeddings([1, 0], undefined)).toEqual([]);
    expect(rankEmbeddings([1, 0], [])).toEqual([]);
  });

  it('never returns more than the available matches', () => {
    const out = rankEmbeddings([1, 0], [rec('only.png', [1, 0])], 5, 0);
    expect(out).toHaveLength(1);
  });
});
