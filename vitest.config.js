// vitest.config.js
// Kept separate from vite.config.js so the extension build pipeline
// (rollup inputs, wasm-copy plugin) is not loaded when running unit tests.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
  },
});
