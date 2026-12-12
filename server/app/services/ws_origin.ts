import type { IncomingMessage } from 'node:http'

/**
 * May this WebSocket be opened from where it says it comes from? Browsers always send Origin, so another website is
 * refused here. Without one it's an app (Android's Pro calls sent none until version 5, and were all refused with 403);
 * what lets an app in is the one-time ticket from its signed-in POST. Same rule as sameOriginWrite (auth_middleware.ts).
 */
export function wsOriginOk(req: Pick<IncomingMessage, 'headers'>, expected?: string): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  if (expected) return origin === expected
  try {
    return new URL(origin).host === (req.headers['x-forwarded-host'] ?? req.headers.host)
  } catch {
    return false
  }
}
