import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { defineConfig } from 'vitest/config'
import { serviceWorkerPlugin } from './pwa/build-sw.ts'
import { apiDevServer } from './server/dev/api-dev-server.ts'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), apiDevServer(), serviceWorkerPlugin()],
  resolve: {
    alias: {
      '@shared': path.resolve(import.meta.dirname, 'shared'),
      '@': path.resolve(import.meta.dirname, 'src'),
    },
  },
  build: {
    // The whole app is one ~210 kB (gzipped) bundle; splitting it would only add requests.
    chunkSizeWarningLimit: 760,
  },
  test: {
    environment: 'node',
    include: ['{api,server,shared,src,pwa}/**/*.test.ts'],
    setupFiles: ['./server/test/setup-env.ts'],
  },
})
