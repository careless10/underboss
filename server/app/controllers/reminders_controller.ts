import type { HttpContext } from '@adonisjs/core/http'
import { cancelReminder, cancelledReminderIds, markAlarmScheduled, pendingReminders, remindersEnabled } from '#services/reminders'

/** His reminders (set by voice), for the app's list and for scheduling iPhone alarms. */
export default class RemindersController {
  /** GET /api/reminders → the pending ones, soonest first, and the ids he cancelled (phones remove those alarms). */
  async index() {
    return { enabled: remindersEnabled(), reminders: pendingReminders(), cancelled: cancelledReminderIds() }
  }

  /** DELETE /api/reminders/:id → cancel it (the phone removes its alarm on the next sync). */
  async destroy({ params, response }: HttpContext) {
    if (!cancelReminder(String(params.id))) return response.notFound({ error: 'No such reminder' })
    return { ok: true }
  }

  /** POST /api/reminders/:id/scheduled → the phone scheduled the alarm, so the bridge won't ring for it. */
  async scheduled({ params, response }: HttpContext) {
    if (!markAlarmScheduled(String(params.id))) return response.notFound({ error: 'No such reminder' })
    return { ok: true }
  }
}
