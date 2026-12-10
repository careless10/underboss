import crypto, { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { projectRoot } from '#services/paths'
import env from '#start/env'

/**
 * Images and videos a session wants Menawer to see. The coordinator names a file with a
 * `[[media: /abs/path]]` line; the bridge checks it and hands the phone an opaque id,
 * never the path. Only these file types, only under the home or temp folders, read-only.
 */

export interface MediaItem {
  id: string
  name: string
  kind: 'image' | 'video'
}

export interface MediaListItem extends MediaItem {
  from: string | null
  at: number
}

const TYPES: Record<string, { kind: MediaItem['kind']; mime: string }> = {
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.heic': { kind: 'image', mime: 'image/heic' },
  '.avif': { kind: 'image', mime: 'image/avif' },
  '.mp4': { kind: 'video', mime: 'video/mp4' },
  '.m4v': { kind: 'video', mime: 'video/x-m4v' },
  '.mov': { kind: 'video', mime: 'video/quicktime' },
  '.webm': { kind: 'video', mime: 'video/webm' },
}

const MAX_BYTES = 500 * 1024 * 1024
const MAX_ITEMS = 200
const BLOCKED = /\/(\.ssh|\.gnupg|\.aws|Library\/Keychains)\//

function roots() {
  const list = [os.homedir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders', os.tmpdir()]
  return list.map((r) => {
    try {
      return fs.realpathSync(r)
    } catch {
      return r
    }
  })
}

type Stored = MediaListItem & { file: string; mime: string }
const items = new Map<string, Stored>()
const byFile = new Map<string, string>()

// The list survives bridge restarts (paths stay on this Mac, in gitignored storage/).
const indexFile = () => process.env.MEDIA_INDEX_FILE || path.join(projectRoot(), 'storage', 'media-index.json')
let loaded = false
function load() {
  if (loaded) return
  loaded = true
  try {
    for (const it of JSON.parse(fs.readFileSync(indexFile(), 'utf8')) as Stored[]) {
      items.set(it.id, it)
      byFile.set(it.file, it.id)
    }
  } catch {}
}
function save() {
  try {
    fs.mkdirSync(path.dirname(indexFile()), { recursive: true })
    fs.writeFileSync(indexFile(), JSON.stringify([...items.values()]), { mode: 0o600 })
  } catch (error) {
    logger.warn({ err: error }, 'media: could not save the index')
  }
}

/** Everything sessions have sent, newest first (files deleted since are left out). */
export function listMedia(): MediaListItem[] {
  load()
  return [...items.values()]
    .filter((it) => fs.existsSync(it.file))
    .sort((a, b) => b.at - a.at)
    .map(({ id, name, kind, from, at }) => ({ id, name, kind, from, at }))
}

/**
 * Take an item off the Media list (the phone's "Remove from Voice"). Only the list entry goes:
 * the file itself stays where it is on this Mac. If a session sends the same file again, it
 * comes back as a new item.
 */
export function removeMedia(id: string): boolean {
  load()
  const item = items.get(id)
  if (!item) return false
  items.delete(id)
  byFile.delete(item.file)
  save()
  return true
}

/** Register a file for viewing; returns null (and logs why) when it isn't allowed. */
export function registerMedia(file: string, from: string | null = null): MediaItem | null {
  load()
  const fail = (why: string) => (logger.warn({ file: path.basename(file), why }, 'media: skipped'), null)
  if (!path.isAbsolute(file)) return fail('not an absolute path')
  let real: string
  try {
    real = fs.realpathSync(file)
  } catch {
    return fail('not found')
  }
  const type = TYPES[path.extname(real).toLowerCase()]
  if (!type) return fail('not an image or video')
  if (BLOCKED.test(real) || !roots().some((r) => real.startsWith(r + path.sep))) return fail('outside allowed folders')
  const stat = fs.statSync(real)
  if (!stat.isFile()) return fail('not a file')
  if (stat.size > MAX_BYTES) return fail('too large')

  const known = byFile.get(real)
  if (known && items.has(known)) {
    const item = items.get(known)!
    item.at = Date.now() // sent again: move it to the top
    save()
    return { id: item.id, name: item.name, kind: item.kind }
  }
  const item: Stored = { id: randomBytes(16).toString('hex'), name: path.basename(real), kind: type.kind, file: real, mime: type.mime, from, at: Date.now() }
  items.set(item.id, item)
  byFile.set(real, item.id)
  while (items.size > MAX_ITEMS) {
    const oldest = items.keys().next().value!
    byFile.delete(items.get(oldest)!.file)
    items.delete(oldest)
  }
  save()
  return { id: item.id, name: item.name, kind: item.kind }
}

export function getMedia(id: string) {
  load()
  return items.get(id) ?? null
}

// Signed links for players that don't send the app's sign-in cookie (iOS video players, the
// share sheet): /api/media/<id>?t=<expiry>.<signature>, good for that one file for 12 hours.
const TOKEN_HOURS = 12
const sign = (id: string, exp: number) =>
  crypto.createHmac('sha256', env.get('APP_KEY')).update(`media:${id}:${exp}`).digest('base64url').slice(0, 32)

export function signedMediaPath(id: string) {
  const exp = Math.floor(Date.now() / 1000) + TOKEN_HOURS * 3600
  return `/api/media/${id}?t=${exp}.${sign(id, exp)}`
}

export function validMediaToken(id: string, token: string) {
  const [expRaw, sig] = token.split('.')
  const exp = Number(expRaw)
  if (!exp || !sig || exp * 1000 < Date.now()) return false
  const want = Buffer.from(sign(id, exp))
  const got = Buffer.from(sig)
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}
