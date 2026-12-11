import { randomUUID } from 'node:crypto'
import coordinator from '#services/coordinator'
import { addAutoAllow, listDenials, type Denial } from '#services/denials'
import { personalize } from '#services/user_name'

/**
 * "Allow from now on" for an action auto mode blocked: add the rule to his autoMode.allow, then
 * have the coordinator tell that session to try again. From the Permissions screen (`app`, after he
 * read and maybe edited the rule) or by voice (`voice`, after the voice read it back and the bridge
 * heard his own yes, see confirm_allow in liveg.ts). Hard rules can never be allowed.
 */
export async function allowDenial(
  id: string,
  rule: string | undefined,
  via: 'app' | 'voice'
): Promise<{ ok: true; denial: Denial; rule: string } | { ok: false; error: string }> {
  const d = (await listDenials()).find((x) => x.id === id)
  if (!d) return { ok: false, error: 'That blocked action is no longer in the list.' }
  if (d.rule.kind === 'hard') return { ok: false, error: 'This kind of action can never be allowed (a hard rule).' }
  const text = rule ?? d.draft
  try {
    addAutoAllow(text, d.id)
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
  try {
    coordinator.submit(
      randomUUID(),
      personalize(`[from the Underboss app] Menawer allowed this from now on${via === 'voice' ? ' by voice, after hearing it read back' : ''} (an auto-mode allow rule was added to his settings): `) +
        `"${text}". Tell the ${d.session} session it may try again: ${d.tool} ${d.action}`,
      'text'
    )
  } catch {}
  return { ok: true, denial: d, rule: text }
}
