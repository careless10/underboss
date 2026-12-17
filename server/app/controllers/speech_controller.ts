import { Readable } from 'node:stream'
import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import coordinator from '#services/coordinator'
import env from '#start/env'
import { synthesize, speechConfig, SpeechError } from '#services/speech'
import { geminiSpeech, geminiStyledSpeech, geminiTtsEnabled, sayNamesRight, speakable, styleOf } from '#services/gemini_tts'
import { getStream, readStream, startStream } from '#services/tts_stream'
import { LIVEG_VOICES } from '#services/liveg'
import { listSessions, switchMode, SWITCHABLE_MODES, type SwitchableMode } from '#services/sessions'
import { listAliases } from '#services/aliases'
import { listHidden, setHidden } from '#services/hidden'
import { sessionParam } from '#services/session_name'
import { startCompact } from '#services/compact_flow'
import { directSession, setDirect } from '#services/liveg'
import hub from '#services/event_hub'

export default class SpeechController {
  /** POST /api/tts { text, voice?, speed? } → audio/mpeg, streamed as it's generated. */
  async tts(ctx: HttpContext) {
    const text = String(ctx.request.input('text') ?? '').trim()
    return this.#speak(ctx, text)
  }

  /**
   * POST /api/tts/stream { text, voice?, dialect? } → { url } for the answer streamed as one Gemini
   * request (services/tts_stream.ts), answered once there's sound; any error → the phone falls back
   * to POST /api/tts (the whole file, then OpenAI).
   */
  async ttsStream({ request, response }: HttpContext) {
    const text = String(request.input('text') ?? '').trim()
    if (!text) return response.badRequest({ error: 'Nothing to say' })
    if (!geminiTtsEnabled()) return response.status(503).send({ error: 'Streamed speech needs Gemini (TAP_TTS)' })
    const voice = request.input('voice') ? String(request.input('voice')) : undefined
    const name = voice && (LIVEG_VOICES as readonly string[]).includes(voice) ? voice : env.get('LIVEG_VOICE') || 'Charon'
    const style = styleOf(text, request.input('dialect'))
    try {
      const { id } = await startStream(text, name, style)
      response.header('Cache-Control', 'no-store')
      return { url: `/api/tts/stream/${id}` }
    } catch (error) {
      logger.warn({ err: (error as Error).message, chars: text.length }, 'tts stream failed')
      return response.status(502).send({ error: (error as Error).message.slice(0, 200) })
    }
  }

  /** GET /api/tts/stream/:id → the answer's MP3, live while it's still being made (outside the auth group: the player can't send the cookie). */
  async ttsStreamPlay({ params, request, response }: HttpContext) {
    const s = getStream(String(params.id))
    if (!s) return response.notFound({ error: 'Unknown or expired speech' })
    const ac = new AbortController()
    request.request.on('close', () => ac.abort())
    response.header('Content-Type', 'audio/mpeg')
    response.header('Cache-Control', 'no-store')
    response.header('X-Accel-Buffering', 'no')
    return response.stream(Readable.from(readStream(s, ac.signal)))
  }

  /**
   * GET /api/speak/:seq?voice=&speed= → speech for a reply already on the event stream.
   * Lets the phone stream audio straight into an <audio> element without putting the
   * text in a URL.
   */
  async speak(ctx: HttpContext) {
    const event = hub.get(Number(ctx.params.seq))
    if (!event || event.type !== 'turn.completed') return ctx.response.notFound({ error: 'Unknown reply' })
    return this.#speak(ctx, event.text)
  }

  async #speak({ request, response }: HttpContext, text: string) {
    if (!text) return response.badRequest({ error: 'Nothing to say' })
    const voice = request.input('voice') ? String(request.input('voice')) : undefined
    const speed = request.input('speed') ? Number(request.input('speed')) : undefined

    // The phone app (build 61+) asks for WAV: that's Gemini's voice, the Live call's own (TAP_TTS,
    // default gemini). Older builds save the answer as .mp3, so they keep getting OpenAI's MP3.
    // If Gemini fails, OpenAI's MP3 is sent instead, and the phone goes by the Content-Type.
    // One line per request, to see how long answers are made (2026-11-27, Menawer: long answers read
    // with long gaps and cut off; the whole rest of an answer was one 15 s Gemini request).
    const t0 = Date.now()
    const piece = request.input('piece') !== undefined ? String(request.input('piece')).slice(0, 12) : undefined
    let fellBack: string | undefined
    if (request.input('format') === 'wav' && geminiTtsEnabled()) {
      const name = voice && (LIVEG_VOICES as readonly string[]).includes(voice) ? voice : env.get('LIVEG_VOICE') || 'Charon'
      const style = styleOf(text, request.input('dialect'))
      let engine = style ? 'gemini-styled' : 'gemini'
      try {
        // Arabic answers get his dialect as the unspoken style (Kuwaiti unless the app says otherwise);
        // if that path fails, plain Gemini speech, then OpenAI below.
        const wav = style
          ? await geminiStyledSpeech(speakable(text), name, style).catch((error) => {
              logger.warn({ err: (error as Error).message }, 'gemini styled tts failed, trying plain')
              engine = 'gemini (styled failed)'
              return geminiSpeech(text, name)
            })
          : await geminiSpeech(text, name)
        logger.info({ chars: text.length, piece, engine, ms: Date.now() - t0, audioS: Math.round(((wav.length - 44) / 48_000) * 10) / 10 }, 'tts: made')
        response.header('Content-Type', 'audio/wav')
        response.header('Cache-Control', 'no-store')
        return response.send(wav)
      } catch (error) {
        logger.warn({ err: (error as Error).message }, 'gemini tts failed, using openai')
        fellBack = String((error as Error).message).slice(0, 120)
      }
    }

    try {
      const result = await synthesize(sayNamesRight(text), { voice, speed }) // OpenAI's voice says the names his way too
      response.header('Content-Type', 'audio/mpeg')
      response.header('Cache-Control', 'no-store')
      if ('cached' in result) return response.send(result.cached)

      const chunks: Buffer[] = []
      const node = Readable.fromWeb(result.stream as any)
      node.on('data', (c: Buffer) => chunks.push(c))
      node.on('end', () => {
        const mp3 = Buffer.concat(chunks)
        result.onDone(mp3)
        logger.info({ chars: text.length, piece, engine: 'openai', ms: Date.now() - t0, kb: Math.round(mp3.length / 1024), fellBack }, 'tts: made')
      })
      return response.stream(node)
    } catch (error) {
      const status = error instanceof SpeechError ? error.status : 502
      logger.error({ err: error, chars: text.length, piece, ms: Date.now() - t0 }, 'tts failed')
      return response.status(status).send({ error: (error as Error).message })
    }
  }

  /** GET /api/status: coordinator health plus the speech settings the UI can show. */
  async status() {
    const cfg = speechConfig()
    return {
      coordinator: coordinator.status,
      speech: {
        sttModel: cfg.sttModel,
        ttsModel: cfg.ttsModel,
        defaultVoice: cfg.ttsVoice,
        defaultSpeed: cfg.ttsSpeed,
        voices: cfg.voices,
      },
    }
  }

  /** POST /api/sessions/:name/mode { mode }: restart an idle session in another permission mode. */
  async mode({ params, request, response }: HttpContext) {
    const name = sessionParam(params.name)
    if (!name) return response.badRequest({ error: 'Not a session name' })
    const mode = String(request.input('mode') ?? '') as SwitchableMode
    logger.info({ name, mode }, 'mode switch requested from the Voice app')
    if (!SWITCHABLE_MODES.includes(mode)) return response.badRequest({ error: `mode must be one of ${SWITCHABLE_MODES.join(', ')}` })
    try {
      const r = await switchMode(name, mode)
      logger.info({ name, mode, ok: r.ok, error: r.ok ? undefined : r.error }, 'mode switch from the Voice app')
      return r.ok ? { ok: true, mode } : response.conflict({ error: r.error })
    } catch (error) {
      return response.internalServerError({ error: `Could not switch: ${(error as Error).message.slice(0, 200)}` })
    }
  }

  /**
   * POST /api/sessions/:name/hidden { hidden }: hide a session from the Voice app (no robot, can't
   * be picked by voice or messaged by the coordinator), or show it again.
   */
  async hide({ params, request, response }: HttpContext) {
    const name = sessionParam(params.name)
    if (!name) return response.badRequest({ error: 'Not a session name' })
    const hidden = request.input('hidden')
    if (typeof hidden !== 'boolean') return response.badRequest({ error: 'hidden must be true or false' })
    setHidden(name, hidden)
    if (hidden && directSession() === name) setDirect(null) // stop talking straight to it
    logger.info({ name, hidden }, 'sessions: hidden from the Voice app')
    return { ok: true, name, hidden }
  }

  /**
   * POST /api/sessions/:name/compact: brace-for-compact, then compact an idle session's context
   * (keeps its mode). Starts it and replies; the rest runs in the background.
   */
  async compact({ params, response }: HttpContext) {
    const name = sessionParam(params.name)
    if (!name) return response.badRequest({ error: 'Not a session name' })
    try {
      const r = await startCompact(name, 'app')
      return r.ok ? { ok: true, queued: r.queued } : response.conflict({ error: r.error })
    } catch (error) {
      return response.internalServerError({ error: `Could not compact: ${(error as Error).message.slice(0, 200)}` })
    }
  }

  /** GET /api/sessions[?all=1]: read-only list for the session picker, with each session's aliases. */
  async sessions({ request, response }: HttpContext) {
    try {
      const all = ['1', 'true'].includes(String(request.input('all') ?? ''))
      const aliases = listAliases()
      const hidden = new Set(listHidden())
      // Hidden sessions: only in the full list (the Sessions tab, to show them again), never on the call screen.
      const sessions = (await listSessions(10_000, all))
        .filter((s) => all || !hidden.has(s.name))
        .map((s) => ({
          ...s,
          aliases: aliases.filter((a) => a.session === s.name).map((a) => a.alias),
          hidden: hidden.has(s.name),
        }))
      // Codex agents next to them (services/codex_agents.ts, 17 Dec 2026): `kind: 'codex'` gives the mascot its logo.
      const { codexAgents } = await import('#services/codex_agents')
      if (codexAgents.on) {
        const agents = await codexAgents.list().catch(() => [])
        for (const a of agents) {
          const name = sessions.some((s) => s.name === a.name) ? `${a.name} (Codex)` : a.name
          if (!all && hidden.has(name)) continue
          sessions.push({ ...(a as any), name, aliases: aliases.filter((x) => x.session === name).map((x) => x.alias), hidden: hidden.has(name) })
        }
      }
      // What each working one is doing now, in a few words (services/doing.ts): the line under its robot.
      const { doingWatch } = await import('#services/doing')
      const doing = doingWatch.now(
        sessions
          .filter((s: any) => s.live && s.activity === 'working')
          .map((s: any) => ({ name: s.name, kind: s.kind === 'codex' ? ('codex' as const) : ('claude' as const), ref: (s.kind === 'codex' ? s.path : s.sessionId) ?? null }))
      )
      return { sessions: sessions.map((s) => (doing[s.name] ? { ...s, doing: doing[s.name] } : s)) }
    } catch (error) {
      return response.serviceUnavailable({ error: `claude agents failed: ${(error as Error).message}` })
    }
  }
}
