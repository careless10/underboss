// The port the bridge listens on: PORT in server/.env (the same file the server reads), else 3333.
// The helpers (ring, phone browser, hooks, setup page) use it so a bridge on another port still works.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function bridgePort() {
  try {
    const m = fs.readFileSync(path.join(root, 'server', '.env'), 'utf8').match(/^PORT=(\d+)\s*$/m)
    if (m) return m[1]
  } catch {}
  return '3333'
}

export const bridgeUrl = (p = '') => `http://127.0.0.1:${bridgePort()}${p}`
