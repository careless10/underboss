import logger from '@adonisjs/core/services/logger'
import coordinator from '#services/coordinator'
import { allowDenial } from '#services/allow_flow'
import type { Denial } from '#services/denials'
import { createDirectAsk, finish, listAsks } from '#services/permissions'
import { openedByUs } from '#services/new_session'
import { called } from '#services/shown_names'
import type { Plain } from '#services/plain_words'

/**
 * Auto mode stopped something in a session Underboss opened (services/new_session.ts): the person gets it as a question
 * on the phone, Deny or Allow, so nobody has to go to the computer (Menawer by voice, 15 Dec 2026). Other sessions keep
 * the notification and the line under Permissions: they have someone at the computer, and some are stopped many times a day.
 *
 * Allow = the same as under Permissions: a rule for exactly this request in exactly this session, then it's told to try
 * again. A yes passed on as a message would not count for Claude Code, and shouldn't.
 */
const WAIT_MS = 60 * 60_000

/** Is this one for a card? The kinds auto mode never allows aren't: there is nothing to answer. */
export const forCard = (d: Pick<Denial, 'sessionId' | 'rule'>, ours = openedByUs()) => d.rule.kind !== 'hard' && ours.some((o) => o.sessionId === d.sessionId)

const up = new Map<string, string>() // session + request → its card

export function askAbout(d: Denial, line: string, plain: Plain | null): boolean {
  const key = `${d.sessionId}\n${d.full}`
  const before = up.get(key)
  if (before && listAsks().some((a) => a.id === before)) return true // it tried the same thing again: one card
  const ask = createDirectAsk({
    session: d.session,
    cwd: d.cwd,
    tool: d.tool,
    summary: d.action,
    detail: d.full,
    line,
    plain,
    stopped: true,
    waitMs: WAIT_MS,
    notice: { title: `${called(d.session)} was stopped`, body: [line, plain?.risk].filter(Boolean).join('\n') },
    onAnswer: (a) => {
      up.delete(key)
      if (a.decision === 'deny') return said(d, line)
      void allowDenial(d.id, undefined, 'app').then((r) => r.ok || logger.warn({ error: r.error, session: d.session }, 'stopped: could not be allowed'))
    },
  })
  up.set(key, ask.id)
  for (const [k, id] of up) if (!listAsks().some((a) => a.id === id)) up.delete(k)
  logger.info({ session: d.session, ask: ask.id }, 'stopped: asked on the phone')
  return true
}

/** The session hears the no, so it neither waits for a yes nor looks for a way around. */
function said(d: Denial, line: string) {
  coordinator.note(
    `[bridge note] On the phone, the person just said NO to something auto mode had stopped in the session "${d.session}": ${JSON.stringify(line)}. Send that session one message: the person refused this; it must not do it another way; it goes on with the rest, or asks them what to do instead. Then reply with only the header line (state=ack): they know what they tapped.`
  )
}
/** The session is gone: its question too. */
export function dropCards(sessionId: string) {
  for (const [k, id] of up) if (k.startsWith(sessionId)) (finish(id, 'cancelled'), up.delete(k))
}
