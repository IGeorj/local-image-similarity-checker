// tests/db.test.js
// db.js only touches indexedDB inside its functions, so it can be imported in Node.
import { describe, it, expect } from 'vitest';
import { isValidRecord } from '../src/db.js';

describe('isValidRecord', () => {
  it('accepts records with a non-empty vector', () => {
    expect(isValidRecord({ fileName: 'a.png', vector: new Float32Array([0.1, 0.2]) })).toBe(true);
    expect(isValidRecord({ fileName: 'a.png', vector: [0, 0, 0] })).toBe(true);
  });

  it('rejects missing records or missing vectors', () => {
    expect(isValidRecord(null)).toBe(false);
    expect(isValidRecord(undefined)).toBe(false);
    expect(isValidRecord({})).toBe(false);
    expect(isValidRecord({ fileName: 'a.png' })).toBe(false);
  });

  it('rejects empty vectors', () => {
    expect(isValidRecord({ fileName: 'a.png', vector: [] })).toBe(false);
    expect(isValidRecord({ fileName: 'a.png', vector: new Float32Array(0) })).toBe(false);
  });

  it('rejects vector-likes without a numeric length', () => {
    expect(isValidRecord({ fileName: 'a.png', vector: { length: '512' } })).toBe(false);
  });
});
