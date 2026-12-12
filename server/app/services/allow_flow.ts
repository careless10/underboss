import { randomUUID } from 'node:crypto'
import logger from '@adonisjs/core/services/logger'
import coordinator from '#services/coordinator'
import { addAutoAllow, explainDenial, listDenials, rulePlain, type Denial } from '#services/denials'
import { allowedLine, generic, type Plain } from '#services/plain_words'
import { userName } from '#services/user_name'

/**
 * "Allow from now on" for an action auto mode blocked: add the rule to his autoMode.allow, then
 * have the coordinator tell that session to try again. From the Permissions screen (`app`, after he
 * read it) or by voice (`voice`, after the bridge heard his own yes, see #blocked in liveg.ts).
 * Hard rules can never be allowed.
 *
 * Chat shows one plain line («سمحت لجلسة مقناص تدوّر على …»; Menawer, 2026-12-13: the raw command "looks far too
 * complicated"), with the command behind Details. The coordinator gets everything: the session's exact name and id
 * ("the Projects session" was a folder several share), when it was refused, and the whole command (it used to be cut
 * at 300 characters).
 */
export async function allowDenial(
  id: string,
  rule: string | undefined,
  via: 'app' | 'voice'
): Promise<{ ok: true; denial: Denial; rule: string; told: Promise<void> } | { ok: false; error: string }> {
  const d = (await listDenials()).find((x) => x.id === id)
  if (!d) return { ok: false, error: 'That blocked action is no longer in the list.' }
  if (d.rule.kind === 'hard') return { ok: false, error: 'This kind of action can never be allowed (a hard rule).' }
  const text = rule ?? d.draft
  try {
    addAutoAllow(text, d.id)
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
  // The rule counts at once; the line may still need a few seconds to be written, so his tap doesn't wait for it.
  return { ok: true, denial: d, rule: text, told: tell(d, text, via) }
}

const LINE_WAIT_MS = 10_000

async function tell(d: Denial, rule: string, via: 'app' | 'voice') {
  const plain = await plainSoon(d, LINE_WAIT_MS).catch(() => null)
  if (plain) rulePlain(rule, plain)
  const shown = allowedLine(d.session, plain ?? generic({ tool: d.tool, text: d.full }))
  try {
    coordinator.submit(randomUUID(), messageFor(d, rule, via, shown), 'text', shown, {
      allowed: { session: d.session, refusedAt: d.at, tool: d.tool, request: d.full, rule, ...(plain?.risk ? { risk: plain.risk } : {}) },
    })
  } catch (error) {
    logger.warn({ error: String(error), session: d.session }, 'allow: the coordinator was not told')
  }
}

/** "Sat 5 Dec 18:10 (8 days ago)", in this computer's time. */
export function refusedWhen(at: number, now = Date.now()) {
  const t = new Date(at)
  const day = t.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '')
  const time = t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  const min = Math.max(0, Math.round((now - at) / 60_000))
  const ago = min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`
  return `${day} ${time} (${ago})`
}

/** What the coordinator gets: everything it needs to tell the right session, and what Chat already shows. */
export function messageFor(d: Denial, rule: string, via: 'app' | 'voice', shown: string) {
  const name = userName()
  return [
    `[from the Underboss app] ${name} allowed this from now on${via === 'voice' ? ' by voice' : ''}; an auto-mode allow rule was added to ${name}'s settings.`,
    `Session: "${d.session}" (exact name; session id ${d.sessionId}${d.cwd ? `, folder ${d.cwd}` : ''})`,
    `Refused: ${refusedWhen(d.at)}`,
    `Tell that session it may try again${d.old ? ', only if it still needs it: this was a while ago' : ''}. Give it the exact request (${d.tool}):`,
    '<request>',
    d.full,
    '</request>',
    `The rule: "${rule}"`,
    `Chat shows ${name} only this line: "${shown}". If you answer, one plain sentence that names the session, without the command.`,
  ].join('\n')
}

/** For the voice: what a refused request would do, in plain words if they're ready within a few seconds. */
export async function plainSoon(d: Denial, ms = 8000): Promise<Plain | null> {
  let late: NodeJS.Timeout | undefined
  return d.plain ?? Promise.race([explainDenial(d), new Promise<null>((r) => (late = setTimeout(() => r(null), ms)))]).finally(() => clearTimeout(late))
}
