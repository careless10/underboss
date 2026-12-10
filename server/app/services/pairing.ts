import { createHash, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from '#services/paths'

/**
 * Sign-in by pairing: `node bin/pair.mjs` on the Mac makes a one-time code (shown as a QR code
 * and as text) and saves only its SHA-256 here, in storage/pairing.json. The phone or browser
 * trades the code for the long-lived sign-in cookie. A code works once, for 10 minutes; only
 * the newest one is valid. There are no usernames or passwords.
 */
type Pairing = { hash: string; expiresAt: number }

const file = () => process.env.PAIRING_FILE ?? path.join(projectRoot(), 'storage', 'pairing.json')

/** Same normalisation as bin/pair.mjs: case, spaces and dashes don't matter when typed. */
export const normalizeCode = (code: string) => code.toLowerCase().replace(/[^a-z0-9]/g, '')
const digest = (code: string) => createHash('sha256').update(normalizeCode(code)).digest()

function load(): Pairing | null {
  try {
    const p = JSON.parse(fs.readFileSync(file(), 'utf8')) as Pairing
    return typeof p.hash === 'string' && typeof p.expiresAt === 'number' ? p : null
  } catch {
    return null
  }
}

export const hasPendingPairing = () => {
  const p = load()
  return Boolean(p && p.expiresAt > Date.now())
}

/** True once per code: a match also deletes it, so a photographed QR is useless afterwards. */
export function redeemPairing(code: string): boolean {
  const p = load()
  if (!p || p.expiresAt <= Date.now() || normalizeCode(code).length < 16) return false
  const expected = Buffer.from(p.hash, 'base64')
  const given = digest(code)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false
  fs.rmSync(file(), { force: true })
  notePaired()
  return true
}

/**
 * When a phone last signed in, for the Voice page's status (`GET /local/status`): sign-ins are
 * stateless cookies, so this count of pairings is the only record. storage/paired.json.
 */
const pairedFile = () => path.join(path.dirname(file()), 'paired.json')
export function pairedInfo(): { count: number; lastAt: number | null } {
  try {
    const p = JSON.parse(fs.readFileSync(pairedFile(), 'utf8'))
    return { count: Number(p.count) || 0, lastAt: Number(p.lastAt) || null }
  } catch {
    return { count: 0, lastAt: null }
  }
}
function notePaired() {
  try {
    fs.writeFileSync(pairedFile(), JSON.stringify({ count: pairedInfo().count + 1, lastAt: Date.now() }))
  } catch {}
}
