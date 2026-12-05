import { defineConfig } from 'vite'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  publicDir: false,
  build: {
    outDir: 'lib/panel',
    emptyOutDir: true,
    target: 'es2022',
    lib: {
      entry: fileURLToPath(new URL('./ui/panel/index.ts', import.meta.url)),
      name: '__PRTS_PANEL__',
      formats: ['iife'],
      fileName: () => 'panel.js',
      cssFileName: 'panel',
    },
    sourcemap: false,
  },
})
