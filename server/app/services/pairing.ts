import { createHash, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from '#services/paths'

/**
 * Sign-in by pairing: `node bin/pair.mjs` on the Mac makes a one-time code (shown as a QR code
 * and as text) and saves only its SHA-256 here, in storage/pairing.json. The phone or browser
 * trades the code for the long-lived sign-in cookie. A code works once; only the newest one is valid.
 * There are no usernames or passwords.
 *
 * Short codes (2026-12-11, Menawer: "20 letters isn't reasonable to type, about 5"): 5 letters, 5 minutes,
 * and the code is deleted after `SHORT_TRIES` wrong tries from anyone, on top of the controller's
 * per-IP and overall limits (auth_controller.ts). 23^5 = 6.4M codes, so 5 tries guess one in ~1.3M.
 * pair.mjs makes them only when this bridge says so (`/healthz` pairing: 'short'); older files
 * without `short` are the 20-letter codes (10 minutes, at least 16 letters).
 */
type Pairing = { hash: string; expiresAt: number; short?: boolean; wrong?: number }

/** What `/healthz` tells bin/pair.mjs: this bridge takes short codes. */
export const PAIRING_KIND = 'short'
export const SHORT_TRIES = 5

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
  if (!p || p.expiresAt <= Date.now()) return false
  const expected = Buffer.from(p.hash, 'base64')
  const given = digest(code)
  const ok = normalizeCode(code).length >= (p.short ? 5 : 16) && expected.length === given.length && timingSafeEqual(expected, given)
  if (!ok) {
    if (p.short) wrongTry(p)
    return false
  }
  fs.rmSync(file(), { force: true })
  notePaired()
  return true
}

/** A wrong try at a short code: counted in the file, and the code is gone after SHORT_TRIES. */
function wrongTry(p: Pairing) {
  const wrong = (p.wrong ?? 0) + 1
  try {
    if (wrong >= SHORT_TRIES) fs.rmSync(file(), { force: true })
    else fs.writeFileSync(file(), JSON.stringify({ ...p, wrong }), { mode: 0o600 })
  } catch {}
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
