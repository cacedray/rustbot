import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// In production nginx proxies /api and /ws to the backend (see web/nginx.conf).
// The dev server needs the same so the app can reach the backend on :8080.
const BACKEND = 'http://localhost:8080'

export default defineConfig({
  plugins: [react()],
  server: {
    allowedHosts: ['home.example.net'],
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true, rewrite: (p) => p.replace(/^\/api/, '') },
      '/ws': { target: BACKEND, ws: true, changeOrigin: true, rewrite: (p) => p.replace(/^\/ws/, '') },
    },
  },
})
