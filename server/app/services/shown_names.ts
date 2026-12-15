import { listAliases } from '#services/aliases'
import hub from '#services/event_hub'
import { openedByUs } from '#services/new_session'

/**
 * What a session is called on every screen and in every notification (Menawer by voice, 15 Dec 2026: a nickname isn't
 * enough, "the screen still shows the old name on top"). Two cases:
 *  - renamed for real (new_session.ts): its old name points to the new one, so older messages in Chat show the new name;
 *  - not ours to rename: the person's name for it is the main one, and `was` is its own, shown small underneath.
 * Everything keeps working with the session's own name; only what is shown goes through here.
 */
export interface Shown {
  name: string
  was?: string
}
export function shownNames(): Record<string, Shown> {
  const out: Record<string, Shown> = {}
  const ours = openedByUs()
  for (const o of ours) for (const old of o.was ?? []) if (!ours.some((x) => x.name === old)) out[old] = { name: o.name }
  for (const a of listAliases()) if (a.shown) out[a.session] = { name: a.shown, was: a.session }
  return out
}
/** Its name for the person. */
export const called = (session: string) => shownNames()[session]?.name ?? session

let last = '{}'
/** Tells the apps when a name changed (also one the helper changed in the file). */
export function announceNames() {
  const names = shownNames()
  const now = JSON.stringify(names)
  if (now === last) return
  last = now
  hub.publish({ type: 'names', names }, { replay: false })
}

/** "Talk to this session" goes along with the new name, the phones hear it, and the lists look again at once. */
export async function afterRename(r: object) {
  const { directSession, setDirect } = await import('#services/liveg')
  const { oldName, name } = r as { oldName?: string; name?: string }
  if (oldName && name && directSession() === oldName) setDirect(name)
  // The lists first: the phones ask for them as soon as they hear of the new name.
  const { listSessions } = await import('#services/sessions')
  await Promise.all([listSessions(0), listSessions(0, true)]).catch(() => {})
  announceNames()
}
