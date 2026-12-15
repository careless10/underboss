import hub from '#services/event_hub'
import { voiceLately } from '#services/presence'
import { notReadYet, type Reply } from '#services/unheard'

/**
 * The smart queue's knowledge (docs/smart-queue-design.md; Menawer by voice, 15 Dec 2026: "yes, let them build"). The phone
 * knows when it may speak; only the helper understands what a message is about. So every message the helper gets (from the
 * person, or from another session) comes with the list of replies Voice hasn't read yet, each with a short code
 * (tools/reading-note.mjs, a UserPromptSubmit hook). The helper's reply says which of them it settled:
 * `[[settles: 3f9a 77b1]]`: the person's words answered it, or the new reply covers it. The phone then leaves those out
 * (turn.completed.settles), Chat marks them, and "read me what I didn't hear" leaves them out (unheard.ts).
 * A question nobody settled stays; that is the rule that keeps a question he never heard from getting lost.
 */
export const code = (id: string) => id.replace(/-/g, '').slice(0, 4).toLowerCase()

const ago = (ms: number) => (ms < 90_000 ? 'just now' : `${Math.round(ms / 60_000)} min ago`)
const kind = (r: Reply) => (r.state === 'question' || r.state === 'blocked' ? 'asks' : r.state === 'error' ? 'problem' : 'news')

/** The helper's note: '' when Voice is off or nothing waits. */
export function readingNote(now = Date.now(), list = voiceLately(now) ? notReadYet(now) : []): string {
  if (!list.length) return ''
  const lines = list.map((r) => {
    const text = r.text.replace(/\s+/g, ' ').trim()
    return `[${code(r.id)}] ${r.from ?? 'you'}, ${kind(r)}, ${ago(now - r.at)}: «${text.length > 220 ? text.slice(0, 220) + '…' : text}»`
  })
  return [
    '[bridge note: replies Voice has NOT read aloud to the person yet, oldest first. Only if your reply settles one, add a line [[settles: <codes>]]: settled = the person\'s words in this message answer it, or your reply says everything in it again (so hearing it would be a repeat). Never settle a question they have not answered and you do not ask again. Leave anything else out.]',
    ...lines,
  ].join('\n')
}

/** The ids behind the codes of a reply's [[settles: …]]: only replies still not read; unknown codes are ignored. */
export function resolveSettles(codes: string[], now = Date.now(), list = notReadYet(now, { minutes: 60, max: 40 })): string[] {
  const want = new Set(codes.map((c) => c.toLowerCase().replace(/[^0-9a-f]/g, '')).filter((c) => c.length >= 4))
  return list.filter((r) => want.has(code(r.id))).map((r) => r.id)
}

/** Tells the phones and Chat (and unheard.ts through the hub) that these were settled by reply `by`. */
export function publishSettled(ids: string[], by: string) {
  for (const id of ids) hub.publish({ type: 'turn.settled', id, by })
}

/** After a break (the phone asks, POST /api/reading/catch-up): the news it would read one by one, in one or two sentences. */
export function catchUpNote(ids: string[], now = Date.now(), from = notReadYet(now, { minutes: 12 * 60, max: 40 })): string | null {
  const want = new Set(ids)
  const list = from.filter((r) => want.has(r.id) && kind(r) !== 'asks')
  if (list.length < 2) return null
  return [
    `[bridge note] Voice has just started again. These ${list.length} came in while it was off and were not read to the person. Say what they amount to in one or two short sentences, the most important first, naming the sessions (state=answer target=none). Put all of their codes in [[settles: …]]. Questions waiting for the person are read to them separately: leave them out.`,
    ...list.map((r) => `[${code(r.id)}] ${r.from ?? 'you'}, ${ago(now - r.at)}: «${r.text.replace(/\s+/g, ' ').trim().slice(0, 600)}»`),
  ].join('\n')
}
