// tests/hash.test.js
import { describe, it, expect } from 'vitest';
import {
  dHashFromGray, hammingDistance, findDuplicateGroups, thumbFromGray, thumbDistance,
  thumbDiffFraction, pairKey, HASH_WIDTH, HASH_HEIGHT,
} from '../src/hash.js';

function gradient(step) {
  const gray = new Float32Array(HASH_WIDTH * HASH_HEIGHT);
  for (let y = 0; y < HASH_HEIGHT; y++) {
    for (let x = 0; x < HASH_WIDTH; x++) gray[y * HASH_WIDTH + x] = x * step;
  }
  return gray;
}

describe('dHashFromGray', () => {
  it('sets every bit when each pixel is brighter than its right neighbour', () => {
    expect(dHashFromGray(gradient(-10))).toBe('ffffffffffffffff');
  });

  it('clears every bit when each pixel is darker than its right neighbour', () => {
    expect(dHashFromGray(gradient(10))).toBe('0000000000000000');
  });

  it('is a fixed width hex string', () => {
    expect(dHashFromGray(gradient(3))).toHaveLength(16);
  });

  it('rejects too few pixels', () => {
    expect(() => dHashFromGray(new Float32Array(4))).toThrow(/Not enough pixels/);
  });
});

describe('hammingDistance', () => {
  it('is 0 for identical hashes', () => {
    expect(hammingDistance('0123456789abcdef', '0123456789abcdef')).toBe(0);
  });

  it('counts single-bit differences', () => {
    expect(hammingDistance('0000000000000000', '0000000000000001')).toBe(1);
    expect(hammingDistance('0000000000000000', '8000000000000000')).toBe(1);
  });

  it('counts full disagreement', () => {
    expect(hammingDistance('0000000000000000', 'ffffffffffffffff')).toBe(64);
  });

  it('is Infinity for incomparable input', () => {
    expect(hammingDistance(undefined, 'ffffffffffffffff')).toBe(Infinity);
    expect(hammingDistance('abc', 'abcdef')).toBe(Infinity);
  });
});

describe('findDuplicateGroups', () => {
  const item = (fileName, hash, size = 100) => ({ fileName, hash, size });

  it('groups identical hashes and ignores unique ones', () => {
    const groups = findDuplicateGroups([
      item('a.jpg', '0000000000000000', 500),
      item('a-copy.jpg', '0000000000000000', 500),
      item('other.jpg', 'ffffffffffffffff', 900),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].files.map(f => f.fileName).sort()).toEqual(['a-copy.jpg', 'a.jpg']);
    expect(groups[0].totalBytes).toBe(1000);
  });

  it('groups near-duplicates within the tolerance', () => {
    // differs in one bit
    const groups = findDuplicateGroups([
      item('a.jpg', '0000000000000000'),
      item('b.jpg', '0000000000000001'),
    ]);
    expect(groups).toHaveLength(1);
  });

  it('does not group hashes beyond the tolerance', () => {
    // differs in 7 bits, tolerance 6
    const groups = findDuplicateGroups([
      item('a.jpg', '0000000000000000'),
      item('b.jpg', '000000000000007f'),
    ]);
    expect(groups).toHaveLength(0);
  });

  it('finds pairs whose difference is spread across every chunk (pigeonhole)', () => {
    // bits 0,10,20,30,40,50 -> one differing bit in each of the first 6 chunks
    const flipped = (1n << 0n) | (1n << 10n) | (1n << 20n) | (1n << 30n) | (1n << 40n) | (1n << 50n);
    const a = '0000000000000000';
    const b = flipped.toString(16).padStart(16, '0');
    expect(hammingDistance(a, b)).toBe(6);

    const groups = findDuplicateGroups([item('a.jpg', a), item('b.jpg', b)], { maxDistance: 6 });
    expect(groups).toHaveLength(1);
  });

  it('closes groups transitively', () => {
    const groups = findDuplicateGroups([
      item('a.jpg', '0000000000000000'),
      item('b.jpg', '0000000000000003'),
      item('c.jpg', '000000000000000f'),
    ], { maxDistance: 6 });
    expect(groups).toHaveLength(1);
    expect(groups[0].files).toHaveLength(3);
  });

  it('ignores items without a usable hash', () => {
    expect(findDuplicateGroups([
      { fileName: 'no-hash.jpg' },
      { fileName: 'bad.jpg', hash: 'nope' },
      item('a.jpg', '0000000000000000'),
    ])).toEqual([]);
  });

  it('sorts the largest groups first', () => {
    const groups = findDuplicateGroups([
      item('one-a.jpg', '0000000000000000', 10),
      item('one-b.jpg', '0000000000000000', 10),
      item('two-a.jpg', 'ffffffffffffffff', 50),
      item('two-b.jpg', 'ffffffffffffffff', 50),
      item('two-c.jpg', 'ffffffffffffffff', 50),
    ]);
    expect(groups[0].files).toHaveLength(3);
    expect(groups[1].files).toHaveLength(2);
  });
});

describe('thumbFromGray / thumbDistance', () => {
  it('average-pools a grayscale image', () => {
    // 2×2 source pooled to 1×1 = mean of the four pixels
    expect(Array.from(thumbFromGray([0, 100, 200, 255], 2, 2, 1))).toEqual([139]);
  });

  it('preserves a constant image', () => {
    const gray = new Float32Array(64 * 64).fill(120);
    expect(Array.from(thumbFromGray(gray, 64, 64))).toEqual(new Array(32 * 32).fill(120));
  });

  it('is 0 for identical thumbnails and 255 for black vs white', () => {
    const black = new Uint8Array(256);
    const white = new Uint8Array(256).fill(255);
    expect(thumbDistance(black, black)).toBe(0);
    expect(thumbDistance(black, white)).toBe(255);
    expect(thumbDistance(black, new Uint8Array(255))).toBe(Infinity);
    expect(thumbDistance(undefined, black)).toBe(Infinity);
  });
});

describe('findDuplicateGroups with thumbnails', () => {
  const flat = (value) => new Uint8Array(256).fill(value);
  const item = (fileName, hash, thumb, size = 100) => ({ fileName, hash, thumb, size });

  it('separates a re-saved copy from a same-pose variant', () => {
    // Re-encoded copy: 1 bit off, thumbnails nearly identical.
    const rescanned = [
      item('a.jpg', '0000000000000000', flat(100)),
      item('a-copy.jpg', '0000000000000001', flat(102)),
    ];
    // Same pose, different render: also very close by hash, but pixels differ.
    const variants = [
      item('pose-a.jpg', '0000000000000000', flat(100)),
      item('pose-b.jpg', '0000000000000011', flat(140)),
    ];

    expect(findDuplicateGroups(rescanned, { maxDistance: 2, maxDiffFraction: 0.01 })).toHaveLength(1);
    expect(findDuplicateGroups(variants, { maxDistance: 2, maxDiffFraction: 0.01 })).toHaveLength(0);
  });

  it('reports the worst pixel distance for a group', () => {
    const groups = findDuplicateGroups([
      item('a.jpg', '0000000000000000', flat(100)),
      item('b.jpg', '0000000000000000', flat(104)),
      item('c.jpg', '0000000000000000', flat(106)),
    ], { maxDistance: 0, maxDiffFraction: 0.01 });

    expect(groups).toHaveLength(1);
    expect(groups[0].maxThumbDistance).toBeCloseTo(6);
    expect(groups[0].maxDiffFraction).toBe(0); // all cells stay inside the tolerance
  });

  it('counts localized differences that a mean would hide', () => {
    const base = new Uint8Array(32 * 32).fill(100);
    const spotted = new Uint8Array(32 * 32).fill(100);
    for (let i = 0; i < 10; i++) spotted[i] = 200; // e.g. text added in one corner

    expect(thumbDiffFraction(base, spotted)).toBeCloseTo(10 / 1024, 6);
    // The mean difference is small, which is exactly why the fraction is used.
    expect(thumbDistance(base, spotted)).toBeLessThan(1.1);
  });

  it('falls back to hash-only matching when thumbnails are missing', () => {
    const groups = findDuplicateGroups([
      item('a.jpg', '0000000000000000'),
      item('b.jpg', '0000000000000000'),
    ], { maxDistance: 2, maxDiffFraction: 0.01 });

    expect(groups).toHaveLength(1);
    expect(groups[0].maxThumbDistance).toBeNull();
  });

  it('groups everything again when the pixel check is disabled', () => {
    const variants = [
      item('pose-a.jpg', '0000000000000000', flat(100)),
      item('pose-b.jpg', '0000000000000011', flat(140)),
    ];
    expect(findDuplicateGroups(variants, { maxDistance: 4 })).toHaveLength(1);
  });
});

describe('pair dismissal', () => {
  const flat = (value) => new Uint8Array(32 * 32).fill(value);
  const item = (fileName, hash, thumb, size = 100) => ({ fileName, hash, thumb, size });
  const options = { maxDistance: 2, maxDiffFraction: 0.01 };

  it('never merges a pair the user dismissed', () => {
    const items = [
      item('a.jpg', '0000000000000000', flat(100)),
      item('b.jpg', '0000000000000001', flat(101)),
    ];
    expect(findDuplicateGroups(items, options)).toHaveLength(1);

    const dismissedPairs = new Set([pairKey('a.jpg', 'b.jpg')]);
    expect(findDuplicateGroups(items, { ...options, dismissedPairs })).toHaveLength(0);
  });

  it('keeps a file grouped while another pair still matches', () => {
    // 3 identical files; only a↔b is dismissed, so c still links all of them.
    const items = [
      item('a.jpg', '0000000000000000', flat(100)),
      item('b.jpg', '0000000000000000', flat(100)),
      item('c.jpg', '0000000000000000', flat(100)),
    ];
    const dismissedPairs = new Set([pairKey('a.jpg', 'b.jpg')]);
    const groups = findDuplicateGroups(items, { ...options, dismissedPairs });

    expect(groups).toHaveLength(1);
    expect(groups[0].files).toHaveLength(3);
  });

  it('drops a file once every pair involving it is dismissed', () => {
    const items = [
      item('a.jpg', '0000000000000000', flat(100)),
      item('b.jpg', '0000000000000000', flat(100)),
      item('c.jpg', '0000000000000000', flat(100)),
    ];
    const dismissedPairs = new Set([
      pairKey('a.jpg', 'b.jpg'),
      pairKey('a.jpg', 'c.jpg'),
    ]);
    const groups = findDuplicateGroups(items, { ...options, dismissedPairs });

    expect(groups).toHaveLength(1);
    expect(groups[0].files.map(f => f.fileName).sort()).toEqual(['b.jpg', 'c.jpg']);
  });
});

