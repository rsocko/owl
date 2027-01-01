/// <reference types="vitest/config" />
import { cpSync, createReadStream, existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Character maps, fonts, decoders and colour profiles that PDF.js fetches at runtime.
function pdfjsAssets(): Plugin {
  const source = path.resolve(import.meta.dirname, 'node_modules/pdfjs-dist')
  const folders = ['cmaps', 'standard_fonts', 'wasm', 'iccs']
  let outDir = ''
  return {
    name: 'pdfjs-assets',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    configureServer(server) {
      server.middlewares.use('/assets/pdfjs', (request, response, next) => {
        const file = path.join(source, decodeURIComponent((request.url ?? '').split('?')[0]))
        const allowed = folders.some((folder) => file.startsWith(path.join(source, folder, path.sep)))
        if (!allowed || !existsSync(file) || !statSync(file).isFile()) return next()
        if (file.endsWith('.wasm')) response.setHeader('Content-Type', 'application/wasm')
        if (file.endsWith('.js')) response.setHeader('Content-Type', 'text/javascript')
        createReadStream(file).pipe(response)
      })
    },
    writeBundle() {
      for (const folder of folders) {
        cpSync(path.join(source, folder), path.join(outDir, 'assets/pdfjs', folder), { recursive: true })
      }
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), pdfjsAssets()],
  base: '/',
  build: {
    // Emit straight into the FastAPI static dir so it can be served without
    // any extra build step wiring on the backend.
    outDir: '../src/doc_intelligence_hub/api/static',
    emptyOutDir: true,
    assetsDir: 'assets',
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8001',
      '/health': 'http://localhost:8001',
    },
  },
  test: {
    environment: 'jsdom',
    maxWorkers: 4,
    environmentOptions: {
      jsdom: {
        url: 'http://localhost:3000',
      },
    },
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
  },
})
