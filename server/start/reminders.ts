/**
 * Reminders whose time has come and that no phone alarm covers (services/reminders.ts): the
 * bridge delivers them itself, every 15 s. On a call, the voice says it; otherwise the phone
 * rings like a call; if that can't ring, a notification. One that was missed by over 15 minutes
 * (the bridge was down) is only a notification. He set these himself, so they go out even with
 * notifications or call-backs switched off.
 */
import { deliverDue, spokenWhen } from '#services/reminders'
import { tellCall } from '#services/liveg'
import { notify, ring } from '#services/push'

const LATE_MS = 15 * 60_000

setInterval(() => {
  deliverDue(async (r, lateMs) => {
    if (lateMs > LATE_MS) {
      await notify({ title: 'Missed reminder', body: `${spokenWhen(r.at, r.at)}: ${r.text}`.slice(0, 240), tag: `reminder-${r.id}`, url: '/?from=push' }, { always: true })
      return 'notification'
    }
    if (tellCall(`It's time for the reminder he set: "${r.text}". Tell him now, in a few words.`, 'reminder')) return 'call'
    if ((await ring(`Reminder: ${r.text}`, 'reminder', { always: true })) > 0) return 'ring'
    await notify({ title: 'Reminder', body: r.text, tag: `reminder-${r.id}`, url: '/?from=push' }, { always: true })
    return 'notification'
  }).catch(() => {})
}, 15_000).unref()
