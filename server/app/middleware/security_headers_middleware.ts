import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'

/** Conservative headers for a single-user app that only talks to its own origin. */
export default class SecurityHeadersMiddleware {
  async handle({ response }: HttpContext, next: NextFn) {
    response.header('X-Content-Type-Options', 'nosniff')
    response.header('Referrer-Policy', 'no-referrer')
    response.header('X-Frame-Options', 'DENY')
    response.header('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()')
    // 'wasm-unsafe-eval' lets the phone app's web build (/app/) compile Skia's drawing engine
    // (canvaskit.wasm). It allows WebAssembly only, not JavaScript eval.
    response.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; media-src 'self' blob: data:; img-src 'self' data: blob:; " +
        "style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'"
    )
    return next()
  }
}
