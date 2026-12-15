import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import coordinator from '#services/coordinator'
import hub, { type HubEvent } from '#services/event_hub'
import { openaiKey, SpeechError } from '#services/speech'
import { loadVocabulary } from '#services/vocabulary'
import { projectRoot } from '#services/paths'
import { personalize } from '#services/user_name'

/**
 * "Live mode": a full-duplex GPT-Live voice session (gpt-live-1) whose real work is
 * delegated to the existing Claude coordinator.
 *
 *   phone ──WebRTC audio──▶ OpenAI gpt-live-1 ◀──sideband WebSocket── this bridge
 *                                                       │ delegation → coordinator.submit()
 *                                                       ◀ coordinator answer → commentary
 *
 * Protocol per developers.openai.com (checked 2026-10-06): the browser's SDP offer is
 * exchanged by the server with POST /v1/live/sessions (no ephemeral keys for Live), the
 * server attaches wss://…/live/sessions/{id}/attach, `session.delegation.created` carries
 * no task text (we build it from transcript deltas), and results go back with
 * `session.commentary.append` (≤500 tokens each). The phone may only mute/unmute/close.
 */

const API = 'https://api.openai.com/v1'
const MAX_APPEND_CHARS = 1500

export const LIVE_VOICES = [
  'marin', 'cedar', 'alloy', 'ash', 'ballad', 'beacon', 'bossa', 'brise', 'cinder', 'coral', 'delta',
  'echo', 'flitz', 'gleam', 'harema', 'juni', 'meridian', 'nira', 'noeul', 'nuri', 'quartz', 'ripple',
  'sage', 'shimmer', 'shitan', 'sillage', 'stone', 'tempo', 'verse', 'vesper', 'willow',
] as const

function liveInstructions() {
  const base = fs.readFileSync(path.join(projectRoot(), 'coordinator', 'LIVE_VOICE.md'), 'utf8')
  const { terms } = loadVocabulary()
  return personalize(`${base}\nOther words he uses: `) + `${terms.join(', ')}.`
}

class LiveSession {
  readonly id: string
  #ws: WebSocket | null = null
  #userText = '' // user speech not yet handed to the coordinator
  #assistantText = '' // what the voice said since the last hand-off (context)
  #delegations = new Map<string, string>() // coordinator turn id → delegation id
  #pending = new Set<string>()
  #lastActivity = Date.now()
  #lastAssistant = 0
  #startedAt = Date.now()
  #closeSource = ''
  #timer: NodeJS.Timeout | undefined
  #closing = false
  #closed = false
  #onHub = (e: HubEvent) => this.#hubEvent(e)

  constructor(id: string) {
    this.id = id
  }

  attach(): Promise<void> {
    return this.#connect().then(() => {
      hub.on('event', this.#onHub)
      this.#timer = setInterval(() => this.#watchdog(), 15_000)
    })
  }

  /** One WebSocket to the session; on an unexpected drop it tries to re-attach (the Mac's
   * line can blip while the call itself is still alive at OpenAI). */
  #connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`wss://api.openai.com/v1/live/sessions/${encodeURIComponent(this.id)}/attach`, {
        headers: { Authorization: `Bearer ${openaiKey()}` },
      })
      this.#ws = ws
      const timeout = setTimeout(() => reject(new Error('Sideband attach timed out')), 8000)
      ws.once('open', () => {
        clearTimeout(timeout)
        resolve()
      })
      ws.once('error', (err) => {
        clearTimeout(timeout)
        reject(err)
      })
      ws.on('error', (err) => this.#log('warn', 'sideband error', { error: String(err?.message ?? err) }))
      ws.on('message', (data) => {
        try {
          this.#event(JSON.parse(String(data)))
        } catch (error) {
          logger.error({ err: error }, 'live: bad sideband event')
        }
      })
      ws.on('close', (code, reason) => {
        if (this.#ws !== ws) return
        const expected = this.#closed || this.#closing
        this.#log(expected ? 'info' : 'warn', 'sideband closed', { code, reason: String(reason ?? ''), expected })
        if (expected) return this.#finish('sideband_closed')
        this.#reattach()
      })
    })
  }

  async #reattach() {
    for (const wait of [1000, 2000, 4000, 8000, 15000]) {
      if (this.#closed || this.#closing) return
      await new Promise((r) => setTimeout(r, wait))
      try {
        await this.#connect()
        this.#log('info', 'sideband re-attached', { afterMs: wait })
        live.flushTo(this)
        return
      } catch (error) {
        this.#log('warn', 'sideband re-attach failed', { error: String((error as Error)?.message ?? error) })
      }
    }
    this.#finish('sideband_lost')
  }

  get status() {
    return {
      id: this.id,
      seconds: Math.round((Date.now() - this.#startedAt) / 1000),
      pending: this.#pending.size,
    }
  }

  /** `source` says who asked: phone (and why), watchdog, replaced, server. */
  close(reason = 'close_requested', source = 'server') {
    if (this.#closing || this.#closed) return
    this.#closing = true
    this.#closeSource = source
    this.#log('info', 'closing session', { reason, source, ...this.#timing() })
    this.#send({ type: 'session.close' })
    // Wait for session.closed (final usage); force it if it never comes.
    setTimeout(() => this.#finish(reason), 10_000)
  }

  get usable() {
    return !this.#closed && !this.#closing && this.#ws?.readyState === WebSocket.OPEN
  }

  #send(obj: Record<string, unknown>) {
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(obj))
  }

  // Spoken results not yet confirmed injected (commentary.appended). Anything still here
  // when the call ends is handed to the manager and replayed on the reconnected call.
  #unacked = new Map<string, string>()

  /** Speak something. If this call can't take it now, it waits for the next one. */
  speak(delegationId: string | null, content: string) {
    if (!this.usable) return live.queue(content)
    for (let i = 0; i < content.length; i += MAX_APPEND_CHARS) {
      const chunk = content.slice(i, i + MAX_APPEND_CHARS)
      const eventId = `commentary_${randomUUID()}`
      this.#unacked.set(eventId, chunk)
      this.#send({ type: 'session.commentary.append', event_id: eventId, delegation_id: delegationId, content: chunk })
    }
  }

  think(content: string, delegationId: string | null = null) {
    if (!this.usable) return
    for (let i = 0; i < content.length; i += MAX_APPEND_CHARS) {
      this.#send({
        type: 'session.thinking.append',
        event_id: `thinking_${randomUUID()}`,
        delegation_id: delegationId,
        content: content.slice(i, i + MAX_APPEND_CHARS),
      })
    }
  }

  #append(kind: 'commentary' | 'thinking', delegationId: string | null, content: string) {
    if (kind === 'commentary') this.speak(delegationId, content)
    else this.think(content, delegationId)
  }

  #event(e: any) {
    switch (e.type) {
      case 'session.started':
        logger.info({ id: this.id, expires: e.session?.expires_at }, 'live: session started')
        hub.publish({ type: 'live', status: 'started', sessionId: this.id })
        coordinator.callOpened(`live:${this.id}`)
        return
      case 'session.input_transcript.delta':
        this.#userText += e.delta ?? ''
        this.#lastActivity = Date.now()
        live.note('user', e.delta ?? '')
        return
      case 'session.output_transcript.delta':
        this.#lastAssistant = Date.now()
        this.#assistantText = (this.#assistantText + (e.delta ?? '')).slice(-600)
        live.note('assistant', e.delta ?? '')
        return
      case 'session.commentary.appended':
        this.#unacked.delete(e.client_event_id)
        return
      case 'session.delegation.created':
        if (e.delegation?.target === 'client') this.#delegate(e.delegation.id)
        return
      case 'session.usage.updated':
        return
      case 'session.closed':
        logger.info({ id: this.id, reason: e.reason, usage: e.usage, source: this.#closeSource || 'openai', ...this.#timing() }, 'live: session closed')
        return this.#finish(e.reason ?? 'closed')
      case 'error': {
        logger.warn({ id: this.id, error: e.error }, 'live: error event')
        // A spoken result the session couldn't take (e.g. it was closing): keep it for the next call.
        const lost = this.#unacked.get(e.error?.client_event_id)
        if (lost) {
          this.#unacked.delete(e.error.client_event_id)
          live.queue(lost)
        }
        return
      }
      case 'info':
        this.#log('info', 'openai info', { info: JSON.stringify(e).slice(0, 300) })
        return
    }
  }

  /**
   * The delegation event has no task text: hand the coordinator what he said since the
   * last hand-off. Transcript deltas can trail the event slightly, so wait a moment.
   */
  async #delegate(delegationId: string) {
    let text = ''
    for (const wait of [700, 800, 1000]) {
      await new Promise((r) => setTimeout(r, wait))
      text = this.#userText.trim()
      if (text) break
    }
    this.#userText = ''
    const said = this.#assistantText.trim()
    this.#assistantText = ''
    if (!text) {
      this.#append('commentary', delegationId, "I didn't catch the request. Ask him to say it again.")
      return
    }

    const request =
      `[live voice] ${text}` + (said ? `\n(The live voice had just said: "${said.slice(-300)}")` : '')
    live.submit(this, delegationId, request)
  }

  /** The manager tells this call which delegation a coordinator turn belongs to. */
  track(turnId: string, delegationId: string) {
    if (delegationId) this.#delegations.set(turnId, delegationId) // retries have none
    this.#pending.add(turnId)
  }

  /** Result for a turn: answer on its own delegation if this call started it. */
  deliver(turnId: string, text: string) {
    const delegationId = this.#delegations.get(turnId) ?? null
    this.#pending.delete(turnId)
    this.speak(delegationId, text)
  }

  owns(turnId: string) {
    return this.#delegations.has(turnId)
  }

  #hubEvent(e: HubEvent) {
    if (e.type === 'delivery' && e.status === 'delivered') {
      const delegationId = this.#delegations.get(e.id)
      if (delegationId) this.#append('thinking', delegationId, `Delivered to ${e.to}; it hasn't replied yet.`)
    }
  }

  /** Live bills per second while open, even when silent: don't leave it running. */
  #watchdog() {
    const idleMin = env.get('LIVE_IDLE_MINUTES') ?? 3
    const maxMin = env.get('LIVE_MAX_MINUTES') ?? 30
    const now = Date.now()
    if (now - this.#startedAt > maxMin * 60_000) return this.close('max_duration', 'watchdog')
    if (!this.#pending.size && !live.pendingCount && now - this.#lastActivity > idleMin * 60_000) this.close('idle', 'watchdog')
  }

  /** Seconds since start / since he last spoke / since the voice last spoke. */
  #timing() {
    const now = Date.now()
    const ago = (t: number) => (t ? Math.round((now - t) / 1000) : null)
    return {
      callSeconds: ago(this.#startedAt),
      sinceUserSpoke: ago(this.#lastActivity),
      sinceVoiceSpoke: ago(this.#lastAssistant),
      pendingRequests: this.#pending.size,
    }
  }

  #log(level: 'info' | 'warn', msg: string, data: Record<string, unknown> = {}) {
    logger[level]({ id: this.id, ...data }, `live: ${msg}`)
  }

  /** Something the phone reported about this call (see POST /api/live/log). */
  clientEvent(event: string, detail: Record<string, unknown>) {
    this.#log(event.includes('error') || event.includes('failed') ? 'warn' : 'info', `phone ${event}`, { detail, ...this.#timing() })
  }

  #finish(reason: string) {
    if (this.#closed) return
    this.#closed = true
    clearInterval(this.#timer)
    hub.off('event', this.#onHub)
    for (const lost of this.#unacked.values()) live.queue(lost)
    this.#unacked.clear()
    try {
      this.#ws?.close()
    } catch {}
    coordinator.callClosed(`live:${this.id}`)
    hub.publish({
      type: 'live',
      status: 'closed',
      sessionId: this.id,
      reason,
      seconds: Math.round((Date.now() - this.#startedAt) / 1000),
    })
    if (live.current === this) live.current = null
  }
}

/** Errors worth retrying: the coordinator restarted, or Claude/the network hiccupped. */
const TRANSIENT = /restart|claude error|overloaded|connection|network|timeout|econn|fetch failed|unavailable|5\d\d/i
const CONTINUE_WINDOW_MS = 15 * 60_000

class LiveManager {
  current: LiveSession | null = null
  // Conversation state that outlives a single call, so a reconnect continues it.
  #turns = new Map<string, { request: string; attempts: number }>() // live turns not answered yet
  #outbox: string[] = [] // spoken results that no call could take yet
  #recap: Array<{ role: 'user' | 'assistant'; text: string }> = []
  #lastActivity = 0

  constructor() {
    hub.on('event', (e: HubEvent) => this.#hubEvent(e))
  }

  get status() {
    return this.current?.status ?? null
  }

  #retrying = 0

  /** Requests still being worked on or waiting to retry: the silence timer must not hang up. */
  get pendingCount() {
    return this.#turns.size + this.#retrying
  }

  /** Transcript fragments from the current call, kept as a short rolling recap. */
  note(role: 'user' | 'assistant', delta: string) {
    if (!delta) return
    this.#lastActivity = Date.now()
    const last = this.#recap.at(-1)
    if (last && last.role === role) last.text = (last.text + delta).slice(-400)
    else this.#recap.push({ role, text: delta })
    if (this.#recap.length > 12) this.#recap.shift()
  }

  /** A result no call could take: say it on the next (re)connected call. */
  queue(text: string) {
    if (!text.trim()) return
    if (!this.#outbox.includes(text)) this.#outbox.push(text)
    if (this.#outbox.length > 6) this.#outbox.shift()
    logger.info({ queued: this.#outbox.length }, 'live: reply queued for the next connection')
  }

  /** Hand a delegated request to the coordinator; results come back via the hub. */
  submit(session: LiveSession, delegationId: string, request: string, attempts = 0) {
    const id = randomUUID()
    session.track(id, delegationId)
    this.#turns.set(id, { request, attempts })
    try {
      coordinator.submit(id, request, 'live')
    } catch (error) {
      // Coordinator is restarting: keep the request and try again shortly.
      this.#turns.delete(id)
      this.#retry(request, attempts, `coordinator unavailable: ${(error as Error).message}`)
    }
  }

  #retry(request: string, attempts: number, why: string) {
    const delay = Math.min(60_000, 5000 * 2 ** attempts)
    logger.warn({ attempts: attempts + 1, delayMs: delay, why }, 'live: retrying request after a failure')
    this.current?.think(`The backend connection dropped (${why}). The request is being retried automatically; tell him briefly you're still on it if he asks.`)
    this.#retrying++
    setTimeout(() => {
      this.#retrying--
      const session = this.current
      if (session) this.submit(session, '', request, attempts + 1)
      else this.#pendingRetries.push({ request, attempts: attempts + 1 })
    }, delay)
  }

  #pendingRetries: Array<{ request: string; attempts: number }> = []

  #hubEvent(e: HubEvent) {
    if (e.type === 'turn.completed') {
      const turn = this.#turns.get(e.id)
      if (turn) {
        this.#turns.delete(e.id)
        if (!e.text) return
        const owner = this.current?.owns(e.id) ? this.current : null
        if (owner?.usable) owner.deliver(e.id, e.text)
        else if (this.current?.usable) this.current.speak(null, e.text)
        else this.queue(e.text)
        return
      }
      if (e.origin === 'peer' && e.text) {
        const update = e.target ? `Update from ${e.target}: ${e.text}` : e.text
        if (this.current?.usable) this.current.speak(null, update)
        else if (Date.now() - this.#lastActivity < CONTINUE_WINDOW_MS) this.queue(update)
      }
    } else if (e.type === 'turn.failed') {
      const turn = this.#turns.get(e.id)
      if (!turn) return
      this.#turns.delete(e.id)
      // Connection-type failures retry in the background for as long as needed.
      if (TRANSIENT.test(e.error) && turn.attempts < 30) return this.#retry(turn.request, turn.attempts, e.error)
      const text = `That request failed: ${e.error}.`
      if (this.current?.usable) this.current.speak(null, text)
      else this.queue(text)
    }
  }

  /** On a new or re-attached call: continue the conversation and say what was missed. */
  flushTo(session: LiveSession) {
    const recent = Date.now() - this.#lastActivity < CONTINUE_WINDOW_MS
    if (recent && this.#recap.length) {
      const lines = this.#recap.map((l) => `${l.role === 'user' ? 'He' : 'You'}: ${l.text.trim()}`).join('\n')
      session.think(
        `The call reconnected after a network drop; this is the same conversation. Recent exchange:\n${lines}\n` +
          `Continue naturally without re-introducing yourself. This recap is context only: for anything current about his sessions, ask the backend.`
      )
    }
    if (this.#outbox.length) {
      const missed = this.#outbox.splice(0)
      session.speak(null, `The line dropped before this was said. Tell him now: ${missed.join(' Then: ')}`)
    }
    for (const r of this.#pendingRetries.splice(0)) this.submit(session, '', r.request, r.attempts)
  }

  /** Exchange the phone's SDP offer for an answer and attach our sideband. One at a time. */
  async start(offerSdp: string, voice?: string): Promise<{ sessionId: string; sdp: string }> {
    this.current?.close('replaced', 'new_call')
    const chosen = voice && (LIVE_VOICES as readonly string[]).includes(voice) ? voice : env.get('LIVE_VOICE') || 'marin'
    hub.publish({ type: 'live', status: 'connecting' })

    const res = await fetch(`${API}/live/sessions`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${openaiKey()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        session: {
          model: env.get('LIVE_MODEL') || 'gpt-live-1',
          instructions: liveInstructions(),
          audio: { output: { voice: chosen } },
          delegation: { type: 'client' },
          client: {
            data_channel: {
              // The phone is untrusted: audio controls only. Delegation runs on our sideband.
              allowed_client_events: ['session.input_audio.mute', 'session.input_audio.unmute', 'session.close'],
              allowed_server_events: [
                { type: 'session.started' },
                { type: 'session.closed' },
                { type: 'session.input_transcript.delta' },
                { type: 'session.output_transcript.delta' },
                { type: 'session.delegation.created' },
                { type: 'error' },
              ],
            },
          },
        },
        transport: { type: 'webrtc', sdp: offerSdp },
      }),
      signal: AbortSignal.timeout(20_000),
    })
    const data = (await res.json().catch(() => ({}))) as any
    if (!res.ok) {
      hub.publish({ type: 'live', status: 'closed', reason: 'create_failed' })
      throw new SpeechError(`Live session failed (${res.status}): ${data?.error?.message ?? res.statusText}`)
    }

    const session = new LiveSession(data.session.id)
    try {
      await session.attach()
    } catch (error) {
      logger.error({ err: error }, 'live: sideband attach failed')
      session.close('attach_failed')
      throw new SpeechError('Could not attach to the live session')
    }
    this.current = session
    this.flushTo(session)
    return { sessionId: data.session.id, sdp: data.transport.sdp }
  }

  stop(source = 'phone') {
    this.current?.close('close_requested', source)
  }

  /** Diagnostics from the phone; logged against the current call (or alone if none). */
  clientLog(sessionId: string | undefined, event: string, detail: Record<string, unknown>) {
    void import('#services/mic_alarm').then((m) => m.noteMicLog(event, detail)).catch(() => {}) // the microphone gave up: said at once (mic_alarm.ts)
    if (this.current && (!sessionId || sessionId === this.current.id)) return this.current.clientEvent(event, detail)
    logger.info({ id: sessionId ?? null, detail }, `live: phone ${event} (no active call)`)
  }
}

const live = new LiveManager()
export default live
