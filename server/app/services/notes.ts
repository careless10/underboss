import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from '#services/paths'

/**
 * Named notes from the Notes tab: small pieces of data Menawer refers to by name in a
 * conversation. Same file the coordinator's `tools/notes.mjs` reads and writes, so it is
 * read fresh on every request (storage/ is gitignored).
 */
export interface Note {
  name: string
  value: string
  /** A picture attached to the note, stored in storage/note-images/<file>. */
  image?: string
  /** An audio or video file attached to the note (2026-11-18), stored in storage/note-files/<file>. */
  file?: string
  /** That file's name as he sent it, for the app to show. */
  fileName?: string
  updatedAt: number
}

export const IMAGE_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  heic: 'image/heic',
  heif: 'image/heif',
  webp: 'image/webp',
  gif: 'image/gif',
}

export const imageDir = () => path.join(path.dirname(file()), 'note-images')

/** Absolute path of a note's picture, or null if the name isn't a stored picture. */
export function imagePath(name: string) {
  if (!/^[0-9a-f]{32}\.[a-z]{3,4}$/.test(name)) return null
  const p = path.join(imageDir(), name)
  return fs.existsSync(p) ? p : null
}

export const fileDir = () => path.join(path.dirname(file()), 'note-files')

/** Absolute path of a note's audio/video file, or null if the name isn't a stored one. */
export function noteFilePath(name: string) {
  if (!/^\d{8}-\d{6}-[0-9a-f]{6}-[^/\\]+$/.test(name) || name.includes('..')) return null
  const p = path.join(fileDir(), name)
  return fs.existsSync(p) ? p : null
}

const file = () => process.env.NOTES_FILE || path.join(projectRoot(), 'storage', 'notes.json')
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

export function listNotes(): Note[] {
  try {
    const notes = JSON.parse(fs.readFileSync(file(), 'utf8')) as Note[]
    return notes.sort((a, b) => b.updatedAt - a.updatedAt)
  } catch {
    return []
  }
}

function write(notes: Note[]) {
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  const tmp = `${file()}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(notes, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file())
}

/**
 * Create or replace a note; `previous` renames an existing one. `image` is a stored picture
 * file name, `attached` a stored audio/video file (in note-files/) and its shown name; for both,
 * undefined keeps what the note has and null removes it.
 */
export function saveNote(
  name: string,
  value: string,
  previous?: string,
  image?: string | null,
  attached?: { file: string; fileName: string } | null
): Note {
  name = name.trim().slice(0, 80)
  value = value.trim().slice(0, 20_000)
  const notes = listNotes()
  const old = notes.find((n) => same(n.name, previous ?? name))
  const pic = image === undefined ? old?.image : image ?? undefined
  const att = attached === undefined ? (old?.file ? { file: old.file, fileName: old.fileName ?? old.file } : undefined) : attached ?? undefined
  if (!name || (!value && !pic && !att)) throw new Error('A note needs a name, and some text, a picture or a file')
  if (old?.image && old.image !== pic) removeImage(old.image)
  if (old?.file && old.file !== att?.file) removeFile(old.file)
  const kept = notes.filter((n) => !same(n.name, name) && !(previous && same(n.name, previous)))
  const note: Note = { name, value, ...(pic ? { image: pic } : {}), ...(att ? { file: att.file, fileName: att.fileName } : {}), updatedAt: Date.now() }
  write([...kept, note])
  return note
}

export function deleteNote(name: string) {
  const notes = listNotes()
  for (const n of notes) {
    if (!same(n.name, name)) continue
    if (n.image) removeImage(n.image)
    if (n.file) removeFile(n.file)
  }
  write(notes.filter((n) => !same(n.name, name)))
}

function removeFile(name: string) {
  const p = noteFilePath(name)
  if (p) fs.rmSync(p, { force: true })
}

function removeImage(name: string) {
  const p = imagePath(name)
  if (p) fs.rmSync(p, { force: true })
}
