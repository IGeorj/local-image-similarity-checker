// vite.config.js
import { defineConfig } from 'vite';
import { resolve } from 'path';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import fs from 'fs/promises';
import path from 'path';

function copyTransformersAssetsPlugin() {
  return {
    name: 'copy-transformers-assets',
    apply: 'build',
    async closeBundle() {
      // Transformers.js ships its own version-matched WASM files here.
      const srcDir = path.resolve('node_modules/@xenova/transformers/dist');
      const destDir = path.resolve('dist/transformers');
      await fs.mkdir(destDir, { recursive: true });

      try {
        const files = await fs.readdir(srcDir);
        for (const file of files) {
          if (file.endsWith('.wasm') || file.endsWith('.mjs')) {
            await fs.copyFile(
              path.join(srcDir, file),
              path.join(destDir, file)
            );
            console.log(`[copy-transformers] copied ${file}`);
          }
        }
      } catch (err) {
        console.error('[copy-transformers] Failed to list srcDir:', err.message);
      }
    },
  };
}

export default defineConfig({
  root: __dirname,
  plugins: [
    viteStaticCopy({
      targets: [
        { src: 'public/manifest.json', dest: '.' },
        { src: 'public/icon.png', dest: '.' },
      ],
    }),
    copyTransformersAssetsPlugin(),
  ],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    modulePreload: false,
    rollupOptions: {
      input: {
        background: resolve(__dirname, 'src/background.js'),
        offscreen: resolve(__dirname, 'src/offscreen.js'),
        options: resolve(__dirname, 'src/options.js'),
        preview: resolve(__dirname, 'src/preview.js'),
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
    include: ['@xenova/transformers', 'onnxruntime-web'],
  },
});