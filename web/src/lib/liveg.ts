/**
 * Live G call: Gemini Live through the bridge's WebSocket relay.
 * Mic → AudioWorklet (16 kHz PCM16) → bridge → Gemini; Gemini audio (24 kHz PCM16) → Web Audio.
 *
 * One LiveGCall is one WebSocket. The AudioContext and mic are shared across reconnects
 * (LiveGMedia) so a reconnect needs no new tap. Web Audio honours the iPhone silent switch,
 * so the audio session is set to "play-and-record" where Safari supports it.
 */
import { isNativeApp, toNative } from './native'
import { diag } from './diag'

/**
 * How loud he is (mic) and how loud the voice is (out), 0–1, for the orb. Plain values read on
 * every animation frame, like the iPhone app's `voiceLevels`.
 */
export const voiceLevels = { mic: 0, out: 0 }
const loudness = (pcm: Int16Array) => {
  let sum = 0
  for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i]
  return Math.min(1, (Math.sqrt(sum / Math.max(1, pcm.length)) / 0x8000) * 5)
}

export interface LiveGMedia {
  ctx: AudioContext
  mic: MediaStream | null
  node: AudioWorkletNode | null
  source: MediaStreamAudioSourceNode | null
}

export interface LiveGHandlers {
  onState: (s: 'connecting' | 'live' | 'reconnecting' | 'ended', reason?: string) => void
  onCaption: (role: 'user' | 'assistant', delta: string) => void
  onSpeaking: (speaking: boolean) => void
  onWorking: (label: string | null) => void
  onDrop: (reason: string) => void
  /** iOS stopped the sound (app switch, interruption) and it needs a tap to come back. */
  onAudioBlocked?: () => void
}

/** Must run inside the tap that starts the call. */
export function createLiveGMedia(): LiveGMedia {
  try {
    const nav = navigator as any
    if (nav.audioSession) nav.audioSession.type = 'play-and-record'
  } catch {}
  const Ctor = window.AudioContext || (window as any).webkitAudioContext
  const ctx: AudioContext = new Ctor()
  ctx.resume().catch(() => {})
  ctx.onstatechange = () => diag('liveg.audio_state', { ctx: ctx.state, visibility: document.visibilityState })
  return { ctx, mic: null, node: null, source: null }
}

export function releaseLiveGMedia(m: LiveGMedia) {
  m.source?.disconnect()
  m.node?.disconnect()
  m.mic?.getTracks().forEach((t) => t.stop())
  m.ctx.close().catch(() => {})
}

let workletLoaded: BaseAudioContext | null = null

async function ensureMicPipeline(m: LiveGMedia) {
  if (m.node && m.mic?.getAudioTracks().some((t) => t.readyState === 'live')) return m.node
  m.mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  })
  if (workletLoaded !== m.ctx) {
    await m.ctx.audioWorklet.addModule('/pcm-worklet.js')
    workletLoaded = m.ctx
  }
  for (const t of m.mic.getAudioTracks()) {
    t.onmute = () => diag('liveg.mic_muted_by_os', { visibility: document.visibilityState })
    t.onunmute = () => diag('liveg.mic_unmuted_by_os', { visibility: document.visibilityState })
    t.onended = () => diag('liveg.mic_ended', { visibility: document.visibilityState })
  }
  m.source = m.ctx.createMediaStreamSource(m.mic)
  m.node = new AudioWorkletNode(m.ctx, 'pcm-downsampler')
  // Cut low rumble (air conditioning, car engine) below the voice range before it reaches
  // Gemini, which was hearing it as speech and interrupting itself.
  const highpass = m.ctx.createBiquadFilter()
  highpass.type = 'highpass'
  highpass.frequency.value = 150
  highpass.Q.value = 0.7
  m.source.connect(highpass)
  highpass.connect(m.node)
  return m.node
}

export class LiveGCall {
  #ws: WebSocket | null = null
  #m: LiveGMedia
  #h: LiveGHandlers
  #playing = new Set<AudioBufferSourceNode>()
  #nextTime = 0
  #speakingTimer: number | undefined
  #ended = false
  #ending = false
  muted = false
  // Liveness: the bridge sends a heartbeat every 5 s, and the mic worklet sends a frame every
  // few ms. If either goes quiet the call looks "Listening…" while nothing gets through.
  #lastServerAt = 0
  #lastFrameAt = 0
  #watch: number | undefined
  #micSilentLogged = false
  #audioBlockedAt = 0

  constructor(h: LiveGHandlers, media: LiveGMedia, muted: boolean) {
    this.#h = h
    this.#m = media
    this.muted = muted
  }

  /** `recap`: replies he missed, spoken by the voice as soon as the call is up. */
  async start(voice: string, recap: string[] = []) {
    this.#h.onState('connecting')
    // iOS can leave the AudioContext suspended after an interruption or a drop: wake it.
    if (this.#m.ctx.state !== 'running') await this.#m.ctx.resume().catch(() => {})
    const node = await ensureMicPipeline(this.#m)
    this.#listen(node)
    this.#lastServerAt = this.#lastFrameAt = Date.now()
    this.#watch = window.setInterval(() => this.#checkAlive(), 2000)
    const r = await fetch('/api/liveg/ticket', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Voice-Bridge': '1' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!r.ok) throw new Error(`Could not start the call (${r.status})`)
    const { ticket } = await r.json()
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${location.host}/api/liveg/ws?ticket=${encodeURIComponent(ticket)}&voice=${encodeURIComponent(voice)}`)
    ws.binaryType = 'arraybuffer'
    this.#ws = ws
    if (recap.length) ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'recap', items: recap })), { once: true })
    ws.onmessage = (e) => {
      this.#lastServerAt = Date.now()
      return typeof e.data === 'string' ? this.#event(JSON.parse(e.data)) : this.#play(e.data)
    }
    ws.onclose = () => {
      if (this.#ended) return
      if (this.#ending) return this.#finish('close_requested')
      this.#drop('socket_closed')
    }
    ws.onerror = () => diag('liveg.socket_error')
  }

  #listen(node: AudioWorkletNode) {
    node.port.onmessage = (e) => {
      this.#lastFrameAt = Date.now()
      voiceLevels.mic = this.muted ? 0 : loudness(new Int16Array(e.data as ArrayBuffer))
      if (!this.muted && this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(e.data as ArrayBuffer)
    }
  }

  #checkAlive() {
    if (this.#ended || this.#ending) return
    const now = Date.now()
    if (this.#ws?.readyState === WebSocket.OPEN && now - this.#lastServerAt > 12_000) {
      diag('liveg.silent_socket', { silentMs: now - this.#lastServerAt })
      try {
        this.#ws.close()
      } catch {}
      return this.#drop('silent_socket')
    }
    // No mic frames means iOS stopped feeding the mic to the page. Restarting the mic didn't
    // bring it back and re-routed the sound (silent voice, 2026-10-11), so only wake the
    // AudioContext and record what iOS reports.
    const quiet = now - this.#lastFrameAt
    if (quiet > 3000) {
      this.#m.ctx.resume().catch(() => {})
      if (quiet > 8000 && !this.#micSilentLogged) {
        this.#micSilentLogged = true
        const t = this.#m.mic?.getAudioTracks()[0]
        diag('liveg.mic_silent', { quietMs: quiet, ctx: this.#m.ctx.state, track: t ? { muted: t.muted, state: t.readyState, enabled: t.enabled } : null })
      }
    } else this.#micSilentLogged = false
  }

  setMuted(muted: boolean) {
    this.muted = muted
    this.#m.mic?.getAudioTracks().forEach((t) => (t.enabled = !muted))
  }

  end() {
    if (this.#ended) return
    this.#ending = true
    if (this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify({ type: 'hangup' }))
    setTimeout(() => this.#finish('close_requested'), 3000)
  }

  dispose() {
    this.#ended = true
    clearInterval(this.#watch)
    this.#stopPlayback()
    try {
      this.#ws?.close()
    } catch {}
    if (this.#m.node) this.#m.node.port.onmessage = null
  }

  #event(e: any) {
    switch (e.type) {
      case 'state':
        if (e.state === 'live') this.#h.onState('live')
        else if (e.state === 'reconnecting') this.#h.onState('reconnecting')
        return
      case 'caption':
        return this.#h.onCaption(e.role, e.text ?? '')
      case 'working':
        return this.#h.onWorking(e.label ?? null)
      case 'interrupted':
        // He talked over the voice: drop what's queued at once.
        return this.#stopPlayback()
      case 'ended':
        this.#ending = true
        return this.#finish(e.reason ?? 'ended')
      case 'error':
        diag('liveg.error', { message: e.message })
        return
      case 'open_link':
        // "Open that link": the page opens in a new tab (the iPhone app handles it natively).
        if (e.url && /^https?:\/\//.test(e.url)) window.open(e.url, '_blank')
        return
      case 'open_maps':
        // "Directions to…": hand off to Google Maps (the iPhone app opens its Maps app).
        if (!e.url) return
        if (isNativeApp()) toNative({ type: 'openMaps', url: e.url, destination: e.destination ?? '' })
        else window.open(e.url, '_blank')
        return
    }
  }

  #play(buf: ArrayBuffer) {
    const ctx = this.#m.ctx
    // Voice audio arrived but iOS has the AudioContext stopped: wake it, or ask for a tap.
    if (ctx.state !== 'running') {
      ctx.resume().catch(() => {})
      if (Date.now() - this.#audioBlockedAt > 5000) {
        this.#audioBlockedAt = Date.now()
        diag('liveg.audio_not_running', { ctx: ctx.state })
        setTimeout(() => ctx.state !== 'running' && this.#h.onAudioBlocked?.(), 600)
      }
    }
    const pcm = new Int16Array(buf)
    if (!pcm.length) return
    const audio = ctx.createBuffer(1, pcm.length, 24000)
    const ch = audio.getChannelData(0)
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 0x8000
    const src = ctx.createBufferSource()
    src.buffer = audio
    src.connect(ctx.destination)
    const at = Math.max(ctx.currentTime + 0.03, this.#nextTime)
    src.start(at)
    this.#nextTime = at + audio.duration
    // The orb follows the voice as it's heard, not as it arrives.
    const lv = loudness(pcm)
    setTimeout(() => (voiceLevels.out = lv), Math.max(0, (at - ctx.currentTime) * 1000))
    this.#playing.add(src)
    src.onended = () => this.#playing.delete(src)
    this.#h.onSpeaking(true)
    clearTimeout(this.#speakingTimer)
    this.#speakingTimer = window.setTimeout(() => {
      voiceLevels.out = 0
      this.#h.onSpeaking(false)
    }, (this.#nextTime - ctx.currentTime) * 1000 + 300)
  }

  #stopPlayback() {
    for (const s of this.#playing) {
      try {
        s.stop()
      } catch {}
    }
    this.#playing.clear()
    this.#nextTime = 0
    clearTimeout(this.#speakingTimer)
    this.#h.onSpeaking(false)
  }

  #drop(reason: string) {
    if (this.#ended || this.#ending) return
    diag('liveg.dropped', { reason })
    this.dispose()
    this.#h.onDrop(reason)
  }

  #finish(reason: string) {
    if (this.#ended) return
    this.dispose()
    this.#h.onState('ended', reason)
  }
}
