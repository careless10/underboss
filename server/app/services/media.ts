import crypto, { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { inSecretFolder, mediaCandidates } from '#services/media_path'
import { projectRoot } from '#services/paths'
import env from '#start/env'

/**
 * Images and videos a session wants Menawer to see. The coordinator names a file with a
 * `[[media: /abs/path]]` line; the bridge checks it and hands the phone an opaque id,
 * never the path. Only these file types, never from a folder that holds keys (media_path.ts).
 * Since 15 Dec 2026 (Menawer: "a root fix" for pictures that kept failing on a tester's Windows computer): any way of
 * writing the path, any folder, and the file is copied into storage when it arrives (up to COPY_MAX), so moving,
 * deleting or locking the original later can't break it; a file changed under the same name comes back as a new
 * picture. A file that still can't be shown returns why (`addMedia`), so the helper is told and can send the right one.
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
/** Copied into storage when it arrives, up to this size; a bigger video stays where it is (and is read from there). */
const COPY_MAX = 150 * 1024 * 1024

/** `file`: where it was found; `copy`: ours (storage/media-files), served first; `key`: path + size + time (dedupe). */
type Stored = MediaListItem & { file: string; mime: string; copy?: string; key?: string }
const items = new Map<string, Stored>()
const byFile = new Map<string, string>()

// The list survives bridge restarts (paths stay on this computer, in gitignored storage/).
const indexFile = () => process.env.MEDIA_INDEX_FILE || path.join(projectRoot(), 'storage', 'media-index.json')
const filesDir = () => process.env.MEDIA_FILES_DIR || path.join(path.dirname(indexFile()), 'media-files')
let loaded = false
function load() {
  if (loaded) return
  loaded = true
  try {
    for (const it of JSON.parse(fs.readFileSync(indexFile(), 'utf8')) as Stored[]) {
      items.set(it.id, it)
      byFile.set(it.key ?? it.file, it.id)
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

/** The file the phone gets: our copy, or the original when it was too big to copy. */
const served = (it: Stored) => it.copy ?? it.file
const forget = (it: Stored) => {
  items.delete(it.id)
  byFile.delete(it.key ?? it.file)
  if (it.copy) {
    try {
      fs.rmSync(it.copy, { force: true })
    } catch {}
  }
}

/** Everything sessions have sent, newest first (files deleted since are left out). */
export function listMedia(): MediaListItem[] {
  load()
  return [...items.values()]
    .filter((it) => fs.existsSync(served(it)))
    .sort((a, b) => b.at - a.at)
    .map(({ id, name, kind, from, at }) => ({ id, name, kind, from, at }))
}

/**
 * Take an item off the Media list (the phone's "Remove from Voice"). The list entry and our copy go; the original file
 * stays where it is. If a session sends the same file again, it comes back as a new item.
 */
export function removeMedia(id: string): boolean {
  load()
  const item = items.get(id)
  if (!item) return false
  forget(item)
  save()
  return true
}

/** Why a file can't be shown, in words the helper can act on (and pass on). */
export const MEDIA_WHY = {
  empty: 'no file was named',
  not_found: 'there is no file at that path on this computer',
  not_media: 'it is not a picture or a video (png, jpg, gif, webp, heic, avif, mp4, m4v, mov, webm)',
  secret_folder: 'it is in a folder that holds keys or sign-ins, which is never shown',
  not_a_file: 'that path is a folder, not a file',
  too_large: 'it is larger than 500 MB',
  unreadable: 'this computer would not let Underboss read it (permissions, or it is still being written)',
} as const
export type MediaWhy = keyof typeof MEDIA_WHY
export type MediaResult = { ok: true; item: MediaItem } | { ok: false; why: MediaWhy; name: string }

/**
 * Take a file a session named (`[[media: …]]`), however its path was written. `cwd`: the folder of the session it came
 * from, for a path written relative to it. Returns the item, or why not (also logged).
 */
export function addMedia(file: string, from: string | null = null, cwd: string | null = null): MediaResult {
  load()
  const name = path.basename(String(file ?? '').trim()) || String(file ?? '')
  const fail = (why: MediaWhy): MediaResult => {
    logger.warn({ file: name, why: why.replace(/_/g, ' ') }, 'media: skipped')
    return { ok: false, why, name }
  }
  const candidates = mediaCandidates(file, { platform: process.platform, home: os.homedir(), cwd })
  if (!candidates.length) return fail(String(file ?? '').trim() ? 'not_found' : 'empty')
  let real: string | null = null
  for (const c of candidates) {
    try {
      real = fs.realpathSync.native(c) // the real spelling on disk (capitals on Windows and the Mac, links resolved)
      break
    } catch {}
  }
  if (!real) return fail('not_found')
  const type = TYPES[path.extname(real).toLowerCase()]
  if (!type) return fail('not_media')
  if (inSecretFolder(real)) return fail('secret_folder')
  let stat: fs.Stats
  try {
    stat = fs.statSync(real)
  } catch {
    return fail('unreadable')
  }
  if (!stat.isFile()) return fail('not_a_file')
  if (stat.size > MAX_BYTES) return fail('too_large')

  // The same file unchanged → the same item (moved to the top). Changed under the same name → a new picture.
  const key = `${real}|${stat.size}|${Math.round(stat.mtimeMs)}`
  const known = byFile.get(key)
  if (known && items.has(known)) {
    const item = items.get(known)!
    if (fs.existsSync(served(item))) {
      item.at = Date.now()
      save()
      return { ok: true, item: { id: item.id, name: item.name, kind: item.kind } }
    }
    forget(item) // our copy went missing: take it again below
  }
  const id = randomBytes(16).toString('hex')
  let copy: string | undefined
  if (stat.size <= COPY_MAX) {
    copy = path.join(filesDir(), `${id}${path.extname(real).toLowerCase()}`)
    try {
      fs.mkdirSync(filesDir(), { recursive: true, mode: 0o700 })
      fs.copyFileSync(real, copy)
      fs.chmodSync(copy, 0o600)
    } catch {
      fs.rmSync(copy, { force: true })
      return fail('unreadable')
    }
  } else {
    try {
      fs.accessSync(real, fs.constants.R_OK)
    } catch {
      return fail('unreadable')
    }
  }
  const item: Stored = { id, name: path.basename(real), kind: type.kind, file: real, mime: type.mime, from, at: Date.now(), copy, key }
  items.set(item.id, item)
  byFile.set(key, item.id)
  while (items.size > MAX_ITEMS) forget(items.get(items.keys().next().value!)!)
  save()
  return { ok: true, item: { id: item.id, name: item.name, kind: item.kind } }
}

/** Register a file for viewing; returns null (and logs why) when it can't be shown. */
export function registerMedia(file: string, from: string | null = null, cwd: string | null = null): MediaItem | null {
  const r = addMedia(file, from, cwd)
  return r.ok ? r.item : null
}

/** The item with the file to send: our copy when there is one. */
export function getMedia(id: string) {
  load()
  const it = items.get(id)
  return it ? { ...it, file: served(it) } : null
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
