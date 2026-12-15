import type { HttpContext } from '@adonisjs/core/http'
import { answerAsk, listAsks, type AskAnswer } from '#services/permissions'

export default class PermissionsController {
  /** GET /api/permissions → prompts waiting for his answer, oldest first. */
  async index() {
    return { asks: listAsks({ shownOnly: true }) }
  }

  /** POST /api/permissions/:id { decision: allow | deny | always, answers? } */
  async answer({ params, request, response }: HttpContext) {
    const decision = String(request.input('decision') ?? '')
    if (!['allow', 'deny', 'always'].includes(decision)) return response.badRequest({ error: 'decision must be allow, deny or always' })
    const raw = request.input('answers')
    let answers: Record<string, string> | undefined
    if (raw && typeof raw === 'object') answers = Object.fromEntries(Object.entries(raw).map(([q, a]) => [String(q), String(a)]))
    const ok = answerAsk(String(params.id), { decision: decision as AskAnswer['decision'], answers })
    if (!ok) return response.gone({ error: 'That prompt was already answered or is no longer waiting.' })
    return { ok: true }
  }
}
