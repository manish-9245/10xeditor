import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Local-first: dev server binds loopback only; no network needed at runtime.
// The optional daemon (127.0.0.1:4317) is probed from the browser with a
// graceful offline/demo fallback — see src/api.ts.
export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5173 },
  preview: { host: '127.0.0.1', port: 4173 },
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 600 },
})
