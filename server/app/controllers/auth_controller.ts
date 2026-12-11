import type { HttpContext } from '@adonisjs/core/http'
import app from '@adonisjs/core/services/app'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { AUTH_COOKIE, CHAT_HISTORY_COOKIE, isAuthenticated, sameOriginWrite } from '#middleware/auth_middleware'
import { hasPendingPairing, redeemPairing } from '#services/pairing'

// Pairing throttling: 5 failures per IP per 15 minutes, 20 failures overall.
const WINDOW_MS = 15 * 60 * 1000
const failures = new Map<string, { count: number; resetAt: number }>()
let globalFailures = { count: 0, resetAt: Date.now() + WINDOW_MS }

function blocked(ip: string) {
  const now = Date.now()
  if (globalFailures.resetAt < now) globalFailures = { count: 0, resetAt: now + WINDOW_MS }
  const f = failures.get(ip)
  if (f && f.resetAt < now) failures.delete(ip)
  return (failures.get(ip)?.count ?? 0) >= 5 || globalFailures.count >= 20
}

function recordFailure(ip: string) {
  const now = Date.now()
  const f = failures.get(ip) ?? { count: 0, resetAt: now + WINDOW_MS }
  f.count++
  failures.set(ip, f)
  globalFailures.count++
}

export default class AuthController {
  /** Trade a one-time pairing code from `node bin/pair.mjs` for the sign-in cookie. */
  async pair(ctx: HttpContext) {
    const { request, response } = ctx
    if (!sameOriginWrite(ctx)) return response.forbidden({ error: 'Cross-origin request refused' })
    const ip = request.ip()
    if (blocked(ip)) {
      return response.tooManyRequests({ error: 'Too many attempts. Try again in 15 minutes.' })
    }
    const code = String(request.input('code') ?? '')
    if (!hasPendingPairing()) {
      recordFailure(ip)
      return response.unauthorized({ error: 'No sign-in code is waiting on that computer. On your own computer, ask Claude: "Show my Underboss code", then scan or type the one it shows. Still not working? Update the app from underbossai.com/app.' })
    }
    if (!redeemPairing(code)) {
      recordFailure(ip)
      logger.warn({ ip }, 'pairing failed')
      await new Promise((r) => setTimeout(r, 400))
      return response.unauthorized({ error: 'That code is wrong or has expired. Ask Claude on your computer for a new Underboss code.' })
    }
    logger.info({ ip }, 'device paired')
    failures.delete(ip)
    const days = env.get('AUTH_SESSION_DAYS') || 365
    response.encryptedCookie(
      AUTH_COOKIE,
      { v: 1, exp: Date.now() + days * 86_400_000 },
      {
        httpOnly: true,
        sameSite: 'strict',
        secure: app.inProduction,
        maxAge: `${days}d`,
        path: '/',
      }
    )
    response.clearCookie(CHAT_HISTORY_COOKIE) // a new sign-in gets Chat's saved history
    return { ok: true }
  }

  async logout(ctx: HttpContext) {
    if (!sameOriginWrite(ctx)) return ctx.response.forbidden({ error: 'Cross-origin request refused' })
    ctx.response.clearCookie(AUTH_COOKIE)
    ctx.response.clearCookie(CHAT_HISTORY_COOKIE)
    return { ok: true }
  }

  async me(ctx: HttpContext) {
    return { authenticated: isAuthenticated(ctx) }
  }
}
