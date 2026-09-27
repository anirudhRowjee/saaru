import { defineConfig } from 'vite'

// `npm run dev` serves the UI with hot reload and forwards API calls to a
// running `saaru-edit` server; `npm run build` produces dist/, which the
// server embeds.
export default defineConfig({
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3001' } },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 1000 },
})
