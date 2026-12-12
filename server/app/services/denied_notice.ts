import { plainSoon } from '#services/allow_flow'
import { listDenials } from '#services/denials'
import { generic, plainLanguage, wantsLine } from '#services/plain_words'
import { notify } from '#services/push'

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
  const then =
    d.rule.kind === 'hard' ? '' : plainLanguage().startsWith('ar') ? 'السماح لها من Permissions في Underboss.' : 'You can allow it in Underboss, under Permissions.'
  await notify({ title: `${d.session} was stopped`, body: [line, then].filter(Boolean).join('\n'), tag: 'blocked' }).catch(() => {})
}
