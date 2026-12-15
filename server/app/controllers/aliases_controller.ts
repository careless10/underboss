import type { HttpContext } from '@adonisjs/core/http'
import { deleteAlias, listAliases, saveAlias } from '#services/aliases'
import { announceNames } from '#services/shown_names'

export default class AliasesController {
  /** GET /api/aliases → alphabetical. */
  async index() {
    return { aliases: listAliases() }
  }

  /** POST /api/aliases { alias, session } */
  async save({ request, response }: HttpContext) {
    try {
      return { alias: saveAlias(String(request.input('alias') ?? ''), String(request.input('session') ?? '')) }
    } catch (error) {
      return response.badRequest({ error: (error as Error).message })
    }
  }

  /** POST /api/aliases/delete { alias } */
  async destroy({ request }: HttpContext) {
    deleteAlias(String(request.input('alias') ?? ''))
    announceNames()
    return { ok: true }
  }
}
