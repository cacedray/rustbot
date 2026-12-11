import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// In production nginx proxies /api and /ws to the backend (see web/nginx.conf).
// The dev server needs the same so the app can reach the backend on :8080.
const BACKEND = 'http://localhost:8080'

// The camera page's websocket (docs/camera.md 4.2). In production nginx sends
// /camws to node-bot's /camera/stream; here it goes to CAMERA_DEV_WS, by default
// node-bot's offline dev server.
//
// Running the camera page with no backend and no game server:
//   1. node node-bot/camera/dev/devServer.js --session <recorded session.json> --port 2299
//      (accepts the ticket "dev", replays a recorded scene, flies a simulated
//      "practice" drone, serves the map file at /dev/map and an asset cache at /dev/a/)
//   2. in web/: VITE_CAMERA_ASSET_BASE=http://localhost:2299/dev/a/ npm run dev
//   3. open /servers/<any id>/camera with a stubbed session and
//      POST /api/bots/camera/ticket answering {"ticket":"dev"} (Playwright route,
//      see the reference_web_visual_check memory for the fake-session recipe).
// A real node-bot works too: CAMERA_DEV_WS=http://localhost:2266.
const CAMERA_WS = process.env.CAMERA_DEV_WS || 'http://localhost:2299'

export default defineConfig({
  plugins: [react()],
  server: {
    allowedHosts: ['home.example.net'],
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true, rewrite: (p) => p.replace(/^\/api/, '') },
      '/ws': { target: BACKEND, ws: true, changeOrigin: true, rewrite: (p) => p.replace(/^\/ws/, '') },
      '/camws': {
        target: CAMERA_WS,
        ws: true,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/camws/, '/camera/stream'),
      },
    },
  },
})
