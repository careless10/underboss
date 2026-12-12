import { PassThrough } from 'node:stream'
import app from '@adonisjs/core/services/app'
import type { HttpContext } from '@adonisjs/core/http'
import coordinator from '#services/coordinator'
import hub, { type HubEvent } from '#services/event_hub'
import { chatHistory } from '#services/chat_history'
import { phoneWords } from '#services/profile'
import { CHAT_HISTORY_COOKIE } from '#middleware/auth_middleware'

/**
 * GET /api/events: Server-Sent Events.
 * Event ids are "<epoch>-<seq>". On reconnect the browser sends Last-Event-ID and gets
 * every event it missed. If the bridge restarted meanwhile (epoch changed), the client
 * is told to reset instead.
 *
 * Chat's saved history (the last messages, kept on disk) comes first, numbered 0 so the app files
 * it as replayed, when the device has no place in the stream yet (a new device), after a bridge
 * restart (whatever the restart dropped), and once to each sign-in (a reinstall keeps its old place
 * in the iPhone keychain but loses its cookies). The app files each message under its turn id, so
 * one it already has is not shown twice.
 */
export default class EventsController {
  async stream({ request, response }: HttpContext) {
    const lastId = String(request.header('last-event-id') ?? request.input('last') ?? '')
    const [epoch, seqStr] = lastId.split('-')
    const sameEpoch = epoch === hub.epoch
    const since = sameEpoch ? Number(seqStr) || 0 : hub.lastSeq
    const hadHistory = request.cookie(CHAT_HISTORY_COOKIE) === '1'
    const history = !lastId || !sameEpoch || !hadHistory ? chatHistory() : []

    const out = new PassThrough()
    const send = (event: HubEvent) => {
      out.write(`id: ${hub.epoch}-${event.seq}\nevent: hub\ndata: ${JSON.stringify(event)}\n\n`)
    }

    response.header('Content-Type', 'text/event-stream; charset=utf-8')
    response.header('Cache-Control', 'no-cache, no-transform')
    response.header('Connection', 'keep-alive')
    response.header('X-Accel-Buffering', 'no')
    if (!hadHistory) {
      response.cookie(CHAT_HISTORY_COOKIE, '1', { httpOnly: true, sameSite: 'strict', secure: app.inProduction, maxAge: '365d', path: '/' })
    }

    out.write(`retry: 3000\n`)
    out.write(
      `event: hello\ndata: ${JSON.stringify({
        epoch: hub.epoch,
        // Where this stream starts, so a client that sees no events still knows its place.
        position: `${hub.epoch}-${since}`,
        reset: Boolean(lastId) && !sameEpoch,
        coordinator: coordinator.status,
        history: history.length,
        // What the phone says by itself (its hello, "say that again") in this person's language; not on his own bridge.
        ...(phoneWords() ? { says: phoneWords() } : {}),
      })}\n\n`
    )
    // The history's id is this stream's starting place, so a client that saves every event's id keeps its place.
    for (const event of history) out.write(`id: ${hub.epoch}-${since}\nevent: hub\ndata: ${JSON.stringify(event)}\n\n`)
    for (const event of hub.since(since)) send(event)

    hub.on('event', send)
    const ping = setInterval(() => out.write(`: ping ${Date.now()}\n\n`), 15_000)
    const cleanup = () => {
      clearInterval(ping)
      hub.off('event', send)
      out.end()
    }
    request.request.on('close', cleanup)

    request.request.socket.setTimeout(0)
    request.request.socket.setNoDelay(true)
    return response.stream(out)
  }
}
