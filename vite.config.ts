import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';

function inlineWasmPlugin(): Plugin {
  return {
    name: 'inline-wasm-base64',
    enforce: 'pre',
    async resolveId(source, importer) {
      if (!source.endsWith('.wasm?inline')) return null;
      const cleanPath = source.slice(0, -'?inline'.length);
      const resolved = await this.resolve(cleanPath, importer, { skipSelf: true });
      return resolved ? `${resolved.id}?inline-wasm` : null;
    },
    load(id) {
      if (!id.endsWith('?inline-wasm')) return null;
      const filePath = id.slice(0, -'?inline-wasm'.length);
      const base64 = fs.readFileSync(filePath).toString('base64');
      return `export default "data:application/wasm;base64,${base64}";`;
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [inlineWasmPlugin(), react()],
  base: './',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
