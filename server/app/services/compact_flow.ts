import logger from '@adonisjs/core/services/logger'
import hub from '#services/event_hub'
import { notify } from '#services/push'
import { compactSession } from '#services/sessions'
import { tellCall } from '#services/liveg'

/**
 * Compact a session's context, from the robot card (`app`) or by voice (`voice`: he says "compact
 * fannan orchestrator", the coordinator picks the session and runs tools/compact.mjs). Same steps
 * either way (sessions.ts: /brace-for-compact, then /compact, in the same session). The robot shows
 * each step; the end is said on the call when one is open, otherwise sent as a notification.
 */
export async function startCompact(name: string, by: 'app' | 'voice') {
  const pretty = name.replace(/-/g, ' ')
  logger.info({ name, by }, 'compact requested from the Voice app')
  const r = await compactSession(name, {
    onStep: (step, detail) => {
      logger.info({ name, step, detail, by }, 'compact from the Voice app')
      hub.publish({ type: 'session.compact', name, step, ...(detail ? { detail } : {}) })
      if (step !== 'done' && step !== 'failed') return
      const spoken = step === 'done' ? `${pretty} is compacted: it saved a resume file, then its context was summarised.` : `Couldn't compact ${pretty}: ${detail ?? 'unknown error'}`
      if (by === 'voice' && tellCall(spoken, name)) return
      if (step === 'done') notify({ title: `${pretty} is compacted`, body: 'Its context was summarised after saving a resume file.', tag: `compact-${name}` }).catch(() => {})
      else notify({ title: `Couldn't compact ${pretty}`, body: (detail ?? '').slice(0, 300), tag: `compact-${name}` }).catch(() => {})
    },
  })
  if (!r.ok) logger.info({ name, error: r.error, by }, 'compact from the Voice app refused')
  return r
}
