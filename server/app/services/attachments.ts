import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { projectRoot } from '#services/paths'

/**
 * Audio and video files from his iPhone (Chat and Notes, 2026-11-18): references he sends to the
 * coordinator and his sessions, such as a sound track. Media used to flow only from the coordinator
 * to the phone. The phone uploads a file (`POST /api/attachments`); the bridge keeps it under
 * storage/attachments/ with a readable name and hands it on as an absolute path on this Mac, so
 * any session can open it. Kept until deleted by hand. Pictures too since 2026-11-19 (Chat: picked
 * or pasted).
 */
export type MediaKind = 'audio' | 'video' | 'image'
export const MEDIA_FILE_TYPES: Record<string, { mime: string; kind: MediaKind }> = {
  'm4a': { mime: 'audio/mp4', kind: 'audio' },
  'mp3': { mime: 'audio/mpeg', kind: 'audio' },
  'wav': { mime: 'audio/wav', kind: 'audio' },
  'aac': { mime: 'audio/aac', kind: 'audio' },
  'caf': { mime: 'audio/x-caf', kind: 'audio' },
  'aif': { mime: 'audio/aiff', kind: 'audio' },
  'aiff': { mime: 'audio/aiff', kind: 'audio' },
  'flac': { mime: 'audio/flac', kind: 'audio' },
  'ogg': { mime: 'audio/ogg', kind: 'audio' },
  'opus': { mime: 'audio/opus', kind: 'audio' },
  'mov': { mime: 'video/quicktime', kind: 'video' },
  'mp4': { mime: 'video/mp4', kind: 'video' },
  'm4v': { mime: 'video/x-m4v', kind: 'video' },
  '3gp': { mime: 'video/3gpp', kind: 'video' },
  'webm': { mime: 'video/webm', kind: 'video' },
  'jpg': { mime: 'image/jpeg', kind: 'image' },
  'jpeg': { mime: 'image/jpeg', kind: 'image' },
  'png': { mime: 'image/png', kind: 'image' },
  'heic': { mime: 'image/heic', kind: 'image' },
  'heif': { mime: 'image/heif', kind: 'image' },
  'webp': { mime: 'image/webp', kind: 'image' },
  'gif': { mime: 'image/gif', kind: 'image' },
}
/** Cloudflare's tunnel takes at most 100 MB per request; the phone stops at 95 MB. */
export const MAX_ATTACHMENT = '100mb'

export interface Attachment {
  id: string
  /** Absolute path on this Mac. */
  path: string
  /** The file's name as he sent it (made safe). */
  name: string
  kind: MediaKind
  size: number
}

const ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/
export const attachmentsDir = () =>
  process.env.ATTACHMENTS_DIR || path.join(projectRoot(), 'storage', 'attachments') // tests use their own

/** A file name safe on disk and in a shell line: letters (any script), digits, dot, dash, underscore. */
export function safeName(clientName: string, ext: string) {
  const base = path
    .basename(clientName || 'file')
    .replace(/\.[^.]*$/, '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60)
  return `${base || 'file'}.${ext.toLowerCase()}`
}

/** "20261118-201500-a1b2c3": sorts by time, unique enough for one person's uploads. */
export function newAttachmentId(now = new Date()) {
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  return `${stamp}-${randomBytes(3).toString('hex')}`
}

/** The stored file for an id from the phone, or null (bad id, gone, or not audio/video). */
export function findAttachment(id: string, dir = attachmentsDir()): Attachment | null {
  if (!ID.test(id)) return null
  let file: string | undefined
  try {
    file = fs.readdirSync(dir).find((n) => n.startsWith(`${id}-`))
  } catch {
    return null
  }
  const type = file ? MEDIA_FILE_TYPES[file.split('.').pop()!.toLowerCase()] : undefined
  if (!file || !type) return null
  const p = path.join(dir, file)
  return {
    id,
    path: p,
    name: file.slice(id.length + 1),
    kind: type.kind,
    size: fs.statSync(p).size,
  }
}

export function sizeLabel(bytes: number) {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** Added under his message for the coordinator: each file, and where it is on this Mac. */
export function attachedLines(list: Attachment[]) {
  return list
    .map(
      (a) =>
        `[Attached from his phone: ${a.kind} "${a.name}", ${sizeLabel(a.size)}, saved on this computer at ${a.path}]`
    )
    .join('\n')
}
