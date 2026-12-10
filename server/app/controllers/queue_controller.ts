import type { HttpContext } from '@adonisjs/core/http'
import { clearQueue, counts, listQueue, markAllRead, markRead, removeItem } from '#services/queue'
import { presenceMode } from '#services/presence'

/** The Smart Queue for the app's bell and notification list (docs/smart-queue-plan.md). */
export default class QueueController {
  /** GET /api/queue → the list (newest first), unread counts and where he is now. */
  async index() {
    return { items: listQueue(), counts: counts(), mode: presenceMode() }
  }

  /** POST /api/queue/:id/read */
  async read({ params, response }: HttpContext) {
    if (!markRead(String(params.id))) return response.notFound({ error: 'Unknown item' })
    return { ok: true }
  }

  /** POST /api/queue/read-all */
  async readAll() {
    markAllRead()
    return { ok: true }
  }

  /** DELETE /api/queue/:id → off the list in the Voice app only. */
  /** DELETE /api/queue → empty the whole list (the app's "Clear all"). */
  async clear() {
    return { ok: true, removed: clearQueue() }
  }

  async destroy({ params, response }: HttpContext) {
    if (!removeItem(String(params.id))) return response.notFound({ error: 'Unknown item' })
    return { ok: true }
  }
}
