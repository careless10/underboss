import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import fs from 'node:fs'

// The bridge's port: PORT in ../server/.env (what the server listens on), else 3333.
const bridgePort = (() => {
  try {
    return fs.readFileSync(new URL('../server/.env', import.meta.url), 'utf8').match(/^PORT=(\d+)\s*$/m)?.[1] ?? '3333'
  } catch {
    return '3333'
  }
})()

// The production build goes straight into the Adonis server's public/ folder.
// `npm run dev` proxies the API to a locally running bridge.
export default defineConfig({
  plugins: [react()],
  // Stamped into the page so logs show which deploy a phone is running.
  define: { __PAGE_BUILD__: JSON.stringify(new Date().toISOString().slice(0, 16)) },
  build: { outDir: '../server/public', emptyOutDir: true, sourcemap: true },
  server: {
    // The bridge only accepts writes from its public address (PUBLIC_ORIGIN), so the local dev page
    // presents that address. Set VOICE_ORIGIN for a bridge that lives somewhere else.
    proxy: {
      '/api': {
        target: process.env.VOICE_BRIDGE_URL || `http://127.0.0.1:${bridgePort}`,
        changeOrigin: false,
        // The call itself is a WebSocket (/api/liveg/ws), checked against the same origin.
        ws: true,
        configure: (proxy) => {
          const origin = process.env.VOICE_ORIGIN || 'https://voice.menawer.com'
          proxy.on('proxyReq', (req) => {
            if (req.getHeader('origin')) req.setHeader('origin', origin)
          })
          proxy.on('proxyReqWs', (req) => req.setHeader('origin', origin))
        },
      },
    },
  },
})
