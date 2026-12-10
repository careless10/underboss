import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'
import env from '#start/env'

export const AUTH_COOKIE = 'vb_auth'
/** Set once a sign-in has had Chat's saved history (events_controller.ts); pairing and logout clear it. */
export const CHAT_HISTORY_COOKIE = 'vb_chat'

export function isAuthenticated(ctx: HttpContext) {
  const value = ctx.request.encryptedCookie(AUTH_COOKIE) as { v?: number; exp?: number } | null
  return Boolean(value && value.v === 1 && typeof value.exp === 'number' && value.exp > Date.now())
}

/**
 * Every /api route except pairing sits behind this. On top of the encrypted, HttpOnly,
 * SameSite=Strict cookie, mutating requests must carry our custom header and (when
 * PUBLIC_ORIGIN is set) come from that origin, which blocks cross-site requests.
 */
export default class AuthMiddleware {
  async handle(ctx: HttpContext, next: NextFn) {
    if (!sameOriginWrite(ctx)) {
      return ctx.response.forbidden({ error: 'Cross-origin request refused' })
    }
    if (!isAuthenticated(ctx)) {
      return ctx.response.unauthorized({ error: 'Not signed in' })
    }
    return next()
  }
}

export function sameOriginWrite(ctx: HttpContext) {
  const method = ctx.request.method()
  if (method === 'GET' || method === 'HEAD') return true
  if (ctx.request.header('x-voice-bridge') !== '1') return false
  const origin = ctx.request.header('origin')
  if (!origin) return true // same-origin fetches from Safari may omit it; the header check still applies
  const expected = env.get('PUBLIC_ORIGIN')
  if (expected) return origin === expected
  // No PUBLIC_ORIGIN configured: the Origin must at least match the host we were reached on.
  try {
    return new URL(origin).host === (ctx.request.header('x-forwarded-host') ?? ctx.request.host())
  } catch {
    return false
  }
}
