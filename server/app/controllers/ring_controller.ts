import { PassThrough } from 'node:stream'
import type { HttpContext } from '@adonisjs/core/http'
import { forgetPhone, isPhoneId, openLine, RING_STATES, ringState, type RingState } from '#services/ring_line'

/** An idle connection is closed by Cloudflare's tunnel after about 100 s; RingLine.kt gives up after 75 s of silence. */
const PING_MS = 50_000

export default class RingController {
  /**
   * GET /api/ring/line?phone=<id>: one `data: {json}` per ring or notification, for as long as the phone
   * stays connected. Server-Sent Events, because the tunnel passes those on at once (like /api/events).
   */
  async line({ request, response }: HttpContext) {
    const phone = request.input('phone')
    if (!isPhoneId(phone)) return response.badRequest({ error: 'Which phone?' })
    const out = new PassThrough()
    const send = (line: object) => void out.write(`data: ${JSON.stringify(line)}\n\n`)
    response.header('Content-Type', 'text/event-stream; charset=utf-8')
    response.header('Cache-Control', 'no-cache, no-transform')
    response.header('X-Accel-Buffering', 'no')
    send({ type: 'hello' })
    const close = openLine(phone, send)
    const ping = setInterval(() => send({ type: 'ping' }), PING_MS)
    request.request.on('close', () => {
      clearInterval(ping)
      close()
      out.end()
    })
    request.request.socket.setTimeout(0)
    request.request.socket.setKeepAlive(true, 60_000)
    return response.stream(out)
  }

  /** POST /api/ring/state { phone, id, state }: it arrived, and what he did with it. */
  async state({ request, response }: HttpContext) {
    const { phone, id, state } = request.only(['phone', 'id', 'state'])
    if (!isPhoneId(phone) || typeof id !== 'string' || !RING_STATES.includes(state as RingState)) return response.badRequest({ error: 'phone, id and state' })
    ringState(phone, id, state as RingState)
    return { ok: true }
  }

  /** POST /api/ring/off { phone }: signed out there, or ringing switched off on that phone. */
  async off({ request, response }: HttpContext) {
    const phone = request.input('phone')
    if (!isPhoneId(phone)) return response.badRequest({ error: 'Which phone?' })
    forgetPhone(phone)
    return { ok: true }
  }
}
