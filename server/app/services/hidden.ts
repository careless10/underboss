import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from '#services/paths'

/**
 * Sessions he hid in the Voice app's Sessions tab, so they can't be picked or called by mistake:
 * no robot on the call screen, not in the speech vocabulary, not a target for talk_to or "Talk to
 * this agent", and the coordinator can't message or wake them (tools/hidden-guard.mjs blocks it).
 * He shows them again from the same tab. One JSON list of session names in storage/ (gitignored),
 * read fresh each time because the coordinator's tools read the same file.
 */
const file = () => process.env.HIDDEN_FILE || path.join(projectRoot(), 'storage', 'hidden-sessions.json')

export function listHidden(): string[] {
  try {
    const list = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export function isHidden(name: string | null | undefined): boolean {
  return Boolean(name) && listHidden().includes(String(name))
}

/** A hidden chat got another name (services/chat_names.ts): it stays hidden. Returns 1 when it was. */
export function renameInHidden(from: string, to: string): number {
  if (!listHidden().includes(from)) return 0
  setHidden(from, false)
  setHidden(to, true)
  return 1
}

/** Hide a session (or show it again); returns the new list. */
export function setHidden(name: string, hidden: boolean): string[] {
  const set = new Set(listHidden())
  if (hidden) set.add(name)
  else set.delete(name)
  const list = [...set].sort()
  fs.mkdirSync(path.dirname(file()), { recursive: true })
  fs.writeFileSync(file(), JSON.stringify(list, null, 1) + '\n', { mode: 0o600 })
  return list
}
