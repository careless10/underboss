// Chats made in the Claude app (its Code tab) that aren't running. Quitting the app stops them, and then neither
// ListAgents nor `claude agents --all` knows them any more; only their own files in ~/.claude/projects do.
// Used by revive.mjs, sessions.mjs and last-reply.mjs, on other people's computers. Reads only.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { nameKey } from './chat-names.mjs'

const HEAD = 64 * 1024
const TAIL = 256 * 1024
const WHOLE = 200 * 1024 * 1024
const NEWEST = 600
const DAYS = 90
const FROM_APP = '"entrypoint":"claude-desktop"'

/** "My puzzle game 2", "my-puzzle game2", "🟢 My puzzle game 2": the same name (the rule: chat-names.mjs). */
export const sameName = nameKey

const records = (text) =>
  text.split('\n').flatMap((line) => {
    try {
      const r = JSON.parse(line)
      return r && typeof r === 'object' ? [r] : []
    } catch {
      return []
    }
  })

/** How Claude Code turns a folder into the name of its place in ~/.claude/projects. */
const placeOf = (folder) => folder.replace(/[^a-zA-Z0-9]/g, '-')

/** The newest record in the whole file that `pick` takes something from; `mark`: text its line holds. */
function newest(bytes, mark, pick) {
  for (let at = bytes.length, n = 0; n < 200 && at > 0 && (at = bytes.lastIndexOf(mark, at - 1)) >= 0; n++) {
    const end = bytes.indexOf(10, at)
    const [record] = records(bytes.toString('utf8', bytes.lastIndexOf(10, at) + 1, end < 0 ? bytes.length : end))
    if (record && pick(record)) return pick(record)
  }
  return null
}
const title = (r) => (r.type === 'custom-title' && r.customTitle ? String(r.customTitle) : null)
const mode = (r) => (typeof r.permissionMode === 'string' ? r.permissionMode : null)

/**
 * One chat's file: its newest name, its folder and the permission mode it was last in. null = not a chat of the app.
 * `known`: a chat Underboss woke before, so it is one (one begun in a terminal has the app's mark only in the middle).
 */
export function readChat(file, known = false) {
  const size = fs.statSync(file).size
  const fd = fs.openSync(file, 'r')
  const part = (from, length) => {
    const buf = Buffer.alloc(Math.max(0, Math.min(length, size - from)))
    fs.readSync(fd, buf, 0, buf.length, from)
    return buf.toString('utf8')
  }
  let head, tail
  try {
    head = part(0, HEAD)
    tail = size > HEAD ? part(Math.max(0, size - TAIL), TAIL) : head
  } finally {
    fs.closeSync(fd)
  }
  if (!known && !head.includes(FROM_APP) && !tail.includes(FROM_APP)) return null
  const place = path.basename(path.dirname(file))
  const chat = { name: null, sessionId: path.basename(file, '.jsonl'), folder: null, mode: null }
  let folder = null
  for (const r of [...records(head), ...(tail === head ? [] : records(tail))]) {
    chat.name = title(r) ?? chat.name
    chat.mode = mode(r) ?? chat.mode
    if (typeof r.cwd === 'string') {
      folder = r.cwd
      if (placeOf(r.cwd) === place) chat.folder = r.cwd // where it was started: Claude looks for it from there
    }
  }
  chat.folder ??= folder
  // A long chat: its name may be written once near the start, its mode long before the end.
  const inTail = records(tail)
  if (tail !== head && size <= WHOLE && !(inTail.some(title) && inTail.some(mode))) {
    const bytes = fs.readFileSync(file)
    chat.name = newest(bytes, '"custom-title"', title) ?? chat.name
    chat.mode = newest(bytes, '"permissionMode":', mode) ?? chat.mode
  }
  return chat.name ? chat : null
}

/** The app's chats that aren't running, newest first. `running`: ids of the sessions that are; `known`, see readChat. */
export function closedChats({ running = [], projects = path.join(os.homedir(), '.claude', 'projects'), ignore = [], known = [] } = {}) {
  const skip = new Set([...running, ...ignore])
  const oldest = Date.now() - DAYS * 86_400_000
  const files = []
  for (const place of list(projects))
    for (const f of list(path.join(projects, place))) {
      if (!f.endsWith('.jsonl') || skip.has(f.slice(0, -6))) continue
      const file = path.join(projects, place, f)
      try {
        const at = fs.statSync(file).mtimeMs
        if (at > oldest) files.push({ file, at })
      } catch {}
    }
  files.sort((a, b) => b.at - a.at)
  return files.slice(0, NEWEST).flatMap(({ file, at }) => {
    try {
      const chat = readChat(file, known.includes(path.basename(file, '.jsonl')))
      return chat ? [{ ...chat, file, lastUsed: at }] : []
    } catch {
      return []
    }
  })
}

function list(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

// Chats Underboss woke and still runs (storage/woken-chats.json). While it does, the Claude app can't open them
// ("This session is running in the background"), so the bridge hands them back once they're quiet
// (server/app/services/woken_chats.ts). `copies`: by-products of a wake that went wrong, never offered as the chat. `known`: chats it woke at some time.
export const wokenFile = process.env.WOKEN_FILE || path.join(import.meta.dirname, '..', 'storage', 'woken-chats.json')
export function readWoken(file = wokenFile) {
  try {
    const w = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { woken: w.woken ?? {}, copies: w.copies ?? [], known: w.known ?? [] }
  } catch {
    return { woken: {}, copies: [], known: [] }
  }
}
export function changeWoken(change, file = wokenFile) {
  const w = readWoken(file)
  change(w)
  w.copies = w.copies.slice(-50)
  w.known = [...new Set([...w.known, ...Object.keys(w.woken)])].slice(-200)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(w), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}
