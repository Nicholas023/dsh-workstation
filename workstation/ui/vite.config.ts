import { defineConfig } from 'vite'

// The workbench UI is a standalone application. In development Vite proxies the
// workbench API to a running harness; the production build is copied into the
// bundle and served by the Host plugin under `/workstation/ui/`.
export default defineConfig({
  base: '/workstation/ui/',
  server: {
    port: 5173,
    strictPort: false,
    proxy: {
      '/workstation/api': 'http://127.0.0.1:18081',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
