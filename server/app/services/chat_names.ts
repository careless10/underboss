import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { projectRoot } from '#services/paths'
import { listAliases, renameInAliases } from '#services/aliases'
import { renameInHidden } from '#services/hidden'
import { renameInQueue } from '#services/queue'

/**
 * Every chat can be called, whatever its name (Menawer by voice, 14 Dec 2026: a root fix, after a tester's "🟢 Meta
 * Course" couldn't be messaged because the helper wrote "Garden Plan"). A chat is its id; its name is only what people
 * say. The rule for names is tools/chat-names.mjs, and tools/send-guard.mjs fills in the address of each message. Here:
 *  - the book (storage/chat-names.json): each chat's id, name and earlier names. A renamed chat keeps its nicknames, its
 *    hidden mark and its "Needs you" items, and its old name still finds it;
 *  - a knock on the door of each running chat, when it starts and when its name changes: its inbox is opened and closed
 *    again, nothing is written, so nothing shows in the chat. The result is in the log (`chats: checked`) and on the
 *    Underboss page (GET /local/status);
 *  - a chat's real name for events, so a delivery and its answer count for the same chat.
 * Fed by what the bridge reads anyway: `claude agents` every 15 s (computer_access.ts) and for the Sessions list.
 */
export interface Chat {
  name: string
  sessionId: string | null
  live: boolean
  pid: number | null
  folder: string | null
  status: string | null
  inbox: string | null
}
type Book = Record<string, { name: string; was: string[]; at: number }>
interface Names {
  asChats(agents: unknown[]): Chat[]
  knock(inbox: string | null): Promise<boolean>
  noteNames(book: Book, chats: Chat[]): { book: Book; renamed: Array<{ sessionId: string; from: string; to: string }> }
  resolveChat(said: string, chats: Chat[], known: { aliases: Array<{ alias: string; session: string }>; book: Book }): { kind: 'one'; chat: Chat } | { kind: 'many'; chats: Chat[] } | { kind: 'none' }
  splitAddress(to: string): { name: string; ref: string | null; id: string | null }
}

const file = () => process.env.CHAT_NAMES_FILE || path.join(projectRoot(), 'storage', 'chat-names.json')
const KNOCK_AGAIN = 20 // looks (15 s each) at a chat that doesn't open, before only a change counts

let names: Names | null = null
let book: Book | null = null
let chats: Chat[] = []
const doors = new Map<string, { key: string; open: boolean; tries: number }>() // session id → the last knock
let said = ''

function loadBook(): Book {
  try {
    const b = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return b && typeof b === 'object' && !Array.isArray(b) ? b : {}
  } catch {
    return {}
  }
}
function saveBook(b: Book) {
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  const tmp = `${file()}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(b), { mode: 0o600 })
  fs.renameSync(tmp, file())
}

/** The same chat twice in the list (a closed entry next to the running one): the running one counts. */
const oncePerChat = (list: Chat[]) => {
  const by = new Map<string, Chat>()
  for (const c of list) if (c.sessionId && (!by.has(c.sessionId) || (c.live && !by.get(c.sessionId)!.live))) by.set(c.sessionId, c)
  return [...by.values()]
}

/** A fresh answer of `claude agents`: `all` when it also had the closed ones. Never throws. */
export async function noteChats(agents: unknown[], all = false): Promise<void> {
  try {
    names ??= (await import(pathToFileURL(path.join(projectRoot(), 'tools', 'chat-names.mjs')).href)) as Names
    const own = env.get('COORDINATOR_NAME') || 'voice-coordinator'
    // Nor what the bridge runs for itself for a moment in the coordinator's folder (services/connectors.ts).
    const home = path.join(projectRoot(), 'coordinator')
    const seen = oncePerChat(names.asChats(agents).filter((c) => c.name !== own && path.resolve(c.folder ?? '/') !== home))
    const ids = new Set(seen.map((c) => c.sessionId))
    // Without the closed ones in the answer, those known before stay, as closed.
    chats = all ? seen : [...seen, ...chats.filter((c) => !ids.has(c.sessionId)).map((c) => ({ ...c, live: false, pid: null, inbox: null }))]
    const before = (book ??= loadBook())
    const next = names.noteNames(before, seen)
    if (next.book !== before) saveBook((book = next.book))
    for (const r of next.renamed) {
      const taken = chats.some((c) => c.name === r.from)
      const moved = taken ? 0 : renameInAliases(r.from, r.to) + renameInHidden(r.from, r.to) + renameInQueue(r.from, r.to)
      // No names in the log: its last lines can go out with a failure report.
      logger.info({ chat: r.sessionId.slice(0, 8), moved }, 'chats: renamed')
    }
    void import('#services/shown_names').then((m) => m.announceNames()).catch(() => {})
    await knockOnDoors()
  } catch (error) {
    logger.warn({ error: String((error as Error)?.message ?? error).slice(0, 200) }, "chats: couldn't look at the names")
  }
}

async function knockOnDoors() {
  const live = chats.filter((c) => c.live)
  for (const id of [...doors.keys()]) if (!live.some((c) => c.sessionId === id)) doors.delete(id)
  await Promise.all(
    live.map(async (c) => {
      const key = `${c.pid} ${c.inbox} ${c.name}`
      const last = doors.get(c.sessionId!)
      if (last?.key === key && (last.open || last.tries >= KNOCK_AGAIN)) return
      doors.set(c.sessionId!, { key, open: await names!.knock(c.inbox), tries: last?.key === key ? last.tries + 1 : 1 })
    })
  )
  const { found, closed } = chatCheck()
  const line = JSON.stringify([live.map((c) => c.name).sort(), closed])
  // A chat that has just started may need a moment: said once it has had two looks.
  if (line === said || [...doors.values()].some((d) => !d.open && d.tries < 2)) return
  said = line
  logger[closed.length ? 'warn' : 'info']({ found, reachable: found - closed.length, ...(closed.length ? { closed: closed.length } : {}) }, 'chats: checked')
}

/**
 * Its conversation goes on through updates, with every old failure in it, and it answered "still refused" from memory
 * without trying, although its instructions say to try again (seen in tests, 14 Dec 2026). So it's told once, in front of
 * the person's first request. A new id = a new note for everyone.
 */
export const NEWS = {
  id: 'new-sessions-2',
  text: "Underboss was updated just now. You can open new sessions yourself now, and give a session another name (see \"Opening a new session\"); whatever you said before about not being able to is out of date. And sessions that couldn't be messaged, found or woken before can be reached now, whatever is in their name. Every earlier failure in this conversation is out of date. When the person names such a session, send again and go by what happens this time. Nothing to say about this note; the person's words follow.",
}

/** For the helper's instructions (coordinator.ts). Seen on 14 Dec 2026: it asked "the first one or the second one?" and then couldn't tell them apart. */
export const chatNotes = (sessions: string) => `## Names of sessions

- Write a session's name the way it was said: the bridge finds its exact address (a dot or an emoji in the name, other letters, a nickname, an old name).
- Two running sessions can have the same name; ListAgents doesn't show which is which. Run \`node ${sessions} "<name>"\`: each has its \`project\` (the folder it works in) and its own \`to\`. Ask which one by what differs, the folder first ("the one in web or the one in docs?"), never "the first or the second". Then send with \`to\` exactly as listed there.
- "Nothing was sent yet" is not a failure: do what it says, then send again.
- Each request is a new try. A session that couldn't be messaged, found or woken earlier in this conversation may work now (Underboss updates itself, and people open and rename their sessions): look and send again before you say it can't be reached, never from memory.`

/** Running chats, and the names of those that can't be messaged. */
export function chatCheck(): { found: number; closed: string[] } {
  const live = chats.filter((c) => c.live)
  return { found: live.length, closed: live.filter((c) => doors.get(c.sessionId!)?.open === false).map((c) => c.name) }
}

/** The chat someone means, in the name it really has: "Garden Plan", a nickname or an old name → "🟢 Garden Plan". What fits none or several stays as said, without Claude's mark. */
export function chatName(saidName: string): string {
  if (!names) return saidName
  const uds = saidName.match(/^uds:(.+)$/)?.[1]
  if (uds) return chats.find((c) => c.inbox === uds)?.name ?? saidName
  const r = names.resolveChat(saidName, chats, { aliases: listAliases(), book: book ?? {} })
  return r.kind === 'one' ? r.chat.name : names.splitAddress(saidName).name || saidName
}
