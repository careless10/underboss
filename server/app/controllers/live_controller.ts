import fs from 'node:fs'
import path from 'node:path'
import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import { handsFreeLogged } from '#services/presence'
import live, { LIVE_VOICES } from '#services/live'
import { issueTicket, LIVEG_VOICES, setDirect } from '#services/liveg'
import { isHidden } from '#services/hidden'
import { projectRoot } from '#services/paths'
import { isSessionName } from '#services/session_name'
import { SpeechError } from '#services/speech'
import { listLines } from '#services/transcript'
import env from '#start/env'
import { appOpened } from '#services/check_in'

export default class LiveController {
  /** POST /api/live/session { sdp, voice? } → { sessionId, sdp } (the SDP answer). */
  async start({ request, response }: HttpContext) {
    // Switched off 2026-10-09: Live G (Gemini) is the live voice. LIVE_OPENAI_ENABLED=true restores it.
    if (!env.get('LIVE_OPENAI_ENABLED')) return response.gone({ error: 'OpenAI Live is switched off. Use Live (Gemini).' })
    const sdp = String(request.input('sdp') ?? '')
    if (!sdp.trim() || sdp.length > 64 * 1024) return response.badRequest({ error: 'An SDP offer is required' })
    try {
      return await live.start(sdp, request.input('voice') ? String(request.input('voice')) : undefined)
    } catch (error) {
      logger.error({ err: error }, 'live start failed')
      const status = error instanceof SpeechError ? error.status : 502
      return response.status(status).send({ error: (error as Error).message })
    }
  }

  /** GET /api/live/transcript: the last few days of calls (what Gemini heard, said, asked Claude), oldest first. */
  async transcript() {
    return { lines: listLines() }
  }

  /** POST /api/direct { session }: talk straight to one session; `null` goes back to the coordinator. */
  async direct({ request, response }: HttpContext) {
    const raw = request.input('session')
    const session = raw == null || raw === '' ? null : String(raw).trim()
    if (session !== null && !isSessionName(session)) return response.badRequest({ error: 'Not a session name' })
    if (isHidden(session)) return response.conflict({ error: `${session} is hidden; show it again under Sessions in the ☰ menu on the Live screen first.` })
    setDirect(session)
    return { session }
  }

  /** POST /api/live/close { why? }: hang up the current live session. */
  async close({ request }: HttpContext) {
    const why = String(request.input('why') ?? 'unspecified').slice(0, 40)
    live.stop(`phone:${why}`)
    return { ok: true }
  }

  /** POST /api/live/log { sessionId?, event, detail? }: phone-side diagnostics for the log. */
  async log({ request, response }: HttpContext) {
    const event = String(request.input('event') ?? '').replace(/[^\w.:-]/g, '').slice(0, 40)
    if (!event) return response.badRequest({ error: 'event required' })
    const raw = request.input('detail')
    let detail: Record<string, unknown> = {}
    if (raw && typeof raw === 'object') {
      const text = JSON.stringify(raw)
      detail = text.length <= 1000 ? raw : { truncated: text.slice(0, 1000) }
    }
    live.clientLog(request.input('sessionId') ? String(request.input('sessionId')) : undefined, event, detail)
    handsFreeLogged(event, detail) // Fake real-time is running (presence.ts)
    // Which app this phone has, for the hourly check-in (services/check_in.ts).
    if (event === 'voicemode.app_start') appOpened(detail.version, request.header('user-agent') ?? '')
    return { ok: true }
  }

  async status() {
    return { live: live.status, voices: LIVE_VOICES, gVoices: LIVEG_VOICES, gDefault: env.get('LIVEG_VOICE') || 'Charon' }
  }

  /** POST /api/liveg/ticket → one-time ticket for the Live G WebSocket (60 s). */
  async ticket() {
    // Playback switches for the native iPhone app (storage/native-audio.json), so its call
    // audio can be tuned from here without shipping a new TestFlight build.
    let native = {}
    try {
      native = JSON.parse(fs.readFileSync(path.join(projectRoot(), 'storage', 'native-audio.json'), 'utf8'))
    } catch {}
    return { ticket: issueTicket(), native }
  }
}
