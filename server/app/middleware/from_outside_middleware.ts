import type { HttpContext } from '@adonisjs/core/http'
import type { NextFn } from '@adonisjs/core/types/http'
import { cameFromOutside } from '#services/address_watch'

/** Notes that something got in through the public address (Cloudflare marks those), so the tunnel works (services/address_watch.ts). */
export default class FromOutsideMiddleware {
  handle(ctx: HttpContext, next: NextFn) {
    if (ctx.request.header('cf-ray')) cameFromOutside()
    return next()
  }
}
