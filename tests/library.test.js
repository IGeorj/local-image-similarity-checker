// tests/library.test.js
import { describe, it, expect } from 'vitest';
import { isTrashedPath, TRASH_DIR_NAME } from '../src/library.js';

describe('isTrashedPath', () => {
  it('recognises the trash folder and its contents', () => {
    expect(isTrashedPath(TRASH_DIR_NAME)).toBe(true);
    expect(isTrashedPath(`${TRASH_DIR_NAME}/a.jpg`)).toBe(true);
    expect(isTrashedPath(`${TRASH_DIR_NAME}/2026-12-07__sub__a.jpg`)).toBe(true);
  });

  it('does not match normal paths or similarly named folders', () => {
    expect(isTrashedPath('a.jpg')).toBe(false);
    expect(isTrashedPath('sub/a.jpg')).toBe(false);
    expect(isTrashedPath(`my-${TRASH_DIR_NAME}/a.jpg`)).toBe(false);
    expect(isTrashedPath(`${TRASH_DIR_NAME}-backup/a.jpg`)).toBe(false);
  });
});
