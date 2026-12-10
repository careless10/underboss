import logger from '@adonisjs/core/services/logger'
import hub from '#services/event_hub'

/**
 * Was a reply actually read aloud to him? (Menawer, 2026-12-02: "every sentence it reads should
 * have a status, spoken or not, so we know what I actually heard"; shown in Chat like WhatsApp's
 * ticks: a mic mark under the message.) Per turn id (the Chat message `<id>:done`):
 *  - 'read': it played to the end;
 *  - 'cut': it started and he talked over it (or it was stopped) before the end.
 * Reported by the phone after Fake real-time and Tap read a reply (POST /api/turns/:id/spoken),
 * and by the Live call itself in Real-time (liveg.ts). His rule: a reply he cuts off a second time
 * counts as heard ('read', `twice`), so nothing is ever repeated to him more than twice.
 * Published as `turn.spoken`, kept in the replay window, so every screen shows it.
 */
export type SpokenStatus = 'read' | 'cut'
export type SpokenVia = 'fake-real-time' | 'tap' | 'real-time'

const MAX = 500
const known = new Map<string, { status: SpokenStatus; cuts: number }>()

export function markSpoken(id: string, status: SpokenStatus, via: SpokenVia) {
  const before = known.get(id)
  if (before?.status === 'read') return before.status // read once is read: a later cut doesn't undo it
  const cuts = (before?.cuts ?? 0) + (status === 'cut' ? 1 : 0)
  const twice = status === 'cut' && cuts >= 2
  const final: SpokenStatus = twice ? 'read' : status
  known.delete(id)
  known.set(id, { status: final, cuts })
  if (known.size > MAX) known.delete(known.keys().next().value!)
  hub.publish({ type: 'turn.spoken', id, status: final, via, ...(twice ? { twice: true } : {}) })
  logger.info({ turn: id.slice(0, 8), status: final, via, cuts }, 'reply spoken status')
  return final
}

export function spokenStatus(id: string): SpokenStatus | null {
  return known.get(id)?.status ?? null
}
