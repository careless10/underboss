import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HttpContext } from '@adonisjs/core/http'
import { autoModeRules, explainMissing, explainRules, listDenials, permissionRules, removeAutoAllow } from '#services/denials'
import { allowDenial } from '#services/allow_flow'

/** The folders his sessions run in (from Claude Code's session registry), for per-project rules. */
function sessionCwds(): string[] {
  const dir = path.join(os.homedir(), '.claude', 'sessions')
  const out: string[] = []
  try {
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
        if (s.cwd) out.push(String(s.cwd))
      } catch {}
    }
  } catch {}
  return out
}

export default class DenialsController {
  /** GET /api/denials → what auto mode blocked in the last day, newest first. */
  async index() {
    const denials = await listDenials()
    explainMissing(denials)
    return { denials }
  }

  /**
   * POST /api/denials/:id/allow { rule } → add his confirmed rule to autoMode.allow, then ask the
   * coordinator to tell that session to try again.
   */
  async allow({ params, request, response }: HttpContext) {
    const r = await allowDenial(String(params.id), request.input('rule') ? String(request.input('rule')) : undefined, 'app')
    if (!r.ok) return /no longer/.test(r.error) ? response.notFound({ error: r.error }) : response.badRequest({ error: r.error })
    return { ok: true, retryAsked: true }
  }

  /** GET /api/rules → his auto-mode allow rules, permission rules per scope, and the deny categories. */
  async rules() {
    const auto = await autoModeRules()
    const rules = await permissionRules(sessionCwds())
    explainRules(rules.autoAllowed)
    return { ...rules, softDeny: auto.soft, hardDeny: auto.hard }
  }

  /** POST /api/rules/automode/remove { rule } → remove one of his auto-mode allow rules. */
  async removeAuto({ request, response }: HttpContext) {
    const ok = removeAutoAllow(String(request.input('rule') ?? ''))
    return ok ? { ok: true } : response.notFound({ error: 'No such rule.' })
  }
}
