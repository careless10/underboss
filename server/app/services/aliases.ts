import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from '#services/paths'

/**
 * Session aliases from the Sessions tab: short spoken names for a session ("secretary" →
 * menawer-secretary, "discord" → menawer-discord). Same file the coordinator's
 * `tools/aliases.mjs` reads and writes, so it is read fresh on every request (storage/ is
 * gitignored).
 */
export interface Alias {
  alias: string
  session: string
  updatedAt: number
  /** The person's main name for it, as they wrote it: shown instead of its own (services/shown_names.ts). */
  shown?: string
}

const file = () => process.env.ALIASES_FILE || path.join(projectRoot(), 'storage', 'aliases.json')
const clean = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

export function listAliases(): Alias[] {
  try {
    const aliases = JSON.parse(fs.readFileSync(file(), 'utf8')) as Alias[]
    return aliases.sort((a, b) => a.alias.localeCompare(b.alias))
  } catch {
    return []
  }
}

function write(aliases: Alias[]) {
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  const tmp = `${file()}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(aliases, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file())
}

/** Create or repoint an alias. An alias names exactly one session. `shown`: it's the main name on the screens from now on. */
export function saveAlias(alias: string, session: string, shown?: string): Alias {
  alias = clean(alias).slice(0, 60)
  session = session.trim().slice(0, 120)
  if (!alias || !session) throw new Error('An alias needs a name and a session')
  if (!shown && clean(session) === alias) throw new Error('That alias is the session\'s own name')
  const saved: Alias = { alias, session, updatedAt: Date.now(), ...(shown ? { shown } : {}) }
  const others = listAliases().filter((a) => a.alias !== alias)
  write([...(shown ? others.map((a) => (a.session === session && a.shown ? { alias: a.alias, session, updatedAt: a.updatedAt } : a)) : others), saved])
  return saved
}

/** A chat got another name (services/chat_names.ts): its aliases go along. Returns how many. */
export function renameInAliases(from: string, to: string): number {
  const list = listAliases()
  const theirs = list.filter((a) => a.session === from)
  // An alias that is now the chat's own name has nothing left to say.
  if (theirs.length) write(list.filter((a) => a.session !== from || a.alias !== clean(to)).map((a) => (a.session === from ? { ...a, session: to } : a)))
  return theirs.length
}

export function deleteAlias(alias: string) {
  write(listAliases().filter((a) => a.alias !== clean(alias)))
}
