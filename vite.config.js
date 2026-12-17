// vite.config.js
import { defineConfig } from 'vite';
import { fileURLToPath } from 'url';
import { resolve } from 'path';
import fs from 'fs/promises';
import path from 'path';

// ESM config: __dirname does not exist, derive it from import.meta.url.
const rootDir = fileURLToPath(new URL('.', import.meta.url));

function copyTransformersAssetsPlugin() {
  // The ORT build bundled into @huggingface/transformers is the WebGPU one,
  // which hardcodes these two filenames at build time:
  //   ort-wasm-simd-threaded.jsep.mjs   (loader glue, dynamic import)
  //   ort-wasm-simd-threaded.jsep.wasm  (the runtime itself)
  // We copy the pair into dist/transformers and point env.backends.onnx.wasm
  // .wasmPaths at it (see src/query.js), so nothing is fetched from a CDN.
  const ASSET_RE = /^ort-wasm-simd-threaded\.jsep\.(wasm|mjs)$/;

  return {
    name: 'copy-transformers-assets',
    apply: 'build',
    async closeBundle() {
      const srcDirs = [
        resolve(rootDir, 'node_modules/@huggingface/transformers/dist'),
        resolve(rootDir, 'node_modules/onnxruntime-web/dist'),
      ];
      const destDir = resolve(rootDir, 'dist/transformers');
      await fs.mkdir(destDir, { recursive: true });

      const copied = new Set();
      for (const srcDir of srcDirs) {
        try {
          const files = await fs.readdir(srcDir);
          for (const file of files) {
            if (!ASSET_RE.test(file) || copied.has(file)) continue;
            await fs.copyFile(path.join(srcDir, file), path.join(destDir, file));
            copied.add(file);
            console.log(`[copy-transformers] copied ${file}`);
          }
        } catch (err) {
          console.error(`[copy-transformers] Failed to read ${srcDir}:`, err.message);
        }
      }

      // Vite also sees ORT's static `new URL('...wasm', import.meta.url)` and
      // emits a hashed copy under dist/assets. It is never used once wasmPaths
      // is set, so drop it instead of shipping ~21 MB twice.
      const assetsDir = resolve(rootDir, 'dist/assets');
      try {
        for (const file of await fs.readdir(assetsDir)) {
          if (/^ort-wasm-.*\.wasm$/.test(file)) {
            await fs.rm(path.join(assetsDir, file));
            console.log(`[copy-transformers] removed duplicate ${file}`);
          }
        }
      } catch {
        // dist/assets may not exist if nothing else was emitted
      }
    },
  };
}

export default defineConfig({
  root: rootDir,
  plugins: [
    // public/ is Vite's publicDir, so manifest.json, icon.png and the HTML
    // pages are copied to dist/ automatically — no static-copy plugin needed.
    copyTransformersAssetsPlugin(),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: {
      input: {
        background: resolve(rootDir, 'src/background.js'),
        offscreen: resolve(rootDir, 'src/offscreen.js'),
        options: resolve(rootDir, 'src/options.js'),
        popup: resolve(rootDir, 'src/popup.js'),
        preview: resolve(rootDir, 'src/preview.js'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
        format: 'es',
      },
    },
  },
  optimizeDeps: {
    include: ['@huggingface/transformers', 'onnxruntime-web'],
  },
});