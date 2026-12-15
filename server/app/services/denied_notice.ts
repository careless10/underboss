import { plainSoon } from '#services/allow_flow'
import { listDenials } from '#services/denials'
import { generic, plainLanguage, wantsLine } from '#services/plain_words'
import { notify } from '#services/push'
import { called } from '#services/shown_names'
import { askAbout, forCard } from '#services/stopped_card'

/**
 * The notification for something auto mode refused: which session, and what it wanted in plain words (it used to carry
 * the category and the raw command, from bin/notify-blocked.mjs). It waits a few seconds for the words; an informative
 * line is worth more here than speed, since the session has already moved on.
 */
export async function tellDenied(id: string) {
  const d = (await listDenials().catch(() => [])).find((x) => x.id === id)
  if (!d) return
  const plain = await plainSoon(d).catch(() => null)
  const line = wantsLine(plain ?? generic({ tool: d.tool, text: d.full }))
  // A session Underboss opened: a question with Deny and Allow instead.
  if (forCard(d) && askAbout(d, line, plain)) return
  const then =
    d.rule.kind === 'hard' ? '' : plainLanguage().startsWith('ar') ? 'السماح لها من Permissions في Underboss.' : 'You can allow it in Underboss, under Permissions.'
  await notify({ title: `${called(d.session)} was stopped`, body: [line, then].filter(Boolean).join('\n'), tag: 'blocked' }).catch(() => {})
}
