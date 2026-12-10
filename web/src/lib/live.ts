/**
 * Live mode call: WebRTC audio with OpenAI gpt-live-1. The bridge exchanges the SDP
 * (the OpenAI key never reaches the phone) and does the delegation work server-side; this
 * data channel only carries captions and mute/unmute/close.
 *
 * One LiveCall is one connection. When the line drops, the caller (useLive) starts a new
 * LiveCall on the same speaker element and microphone, so a reconnect needs no new tap.
 */
import { ApiError } from './api'
import { diag, setDiagSession } from './diag'

export type LiveState = 'connecting' | 'live' | 'closing' | 'ended'

export interface LiveHandlers {
  onState: (s: LiveState, reason?: string) => void
  onCaption: (role: 'user' | 'assistant', delta: string) => void
  onSpeaking: (speaking: boolean) => void
  /** The connection was lost (not a hang-up): the caller reconnects. */
  onDrop: (reason: string) => void
}

/** Speaker and microphone shared by every connection of one conversation. */
export interface LiveMedia {
  audio: HTMLAudioElement
  mic: MediaStream | null
}

// Reasons OpenAI gives for a closed session that mean "we/he asked to end it".
const DELIBERATE = new Set(['close_requested', 'idle', 'max_duration', 'expired', 'content'])

export function createLiveMedia(): LiveMedia {
  const audio = document.createElement('audio')
  audio.autoplay = true
  audio.setAttribute('playsinline', '')
  document.body.appendChild(audio)
  // Unlock playback inside the tap that started the call (iOS).
  audio.play().catch(() => {})
  return { audio, mic: null }
}

export async function ensureMic(media: LiveMedia) {
  if (media.mic && media.mic.getAudioTracks().some((t) => t.readyState === 'live')) return media.mic
  media.mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  })
  return media.mic
}

export function releaseLiveMedia(media: LiveMedia) {
  media.mic?.getTracks().forEach((t) => t.stop())
  media.mic = null
  media.audio.srcObject = null
  media.audio.remove()
}

export class LiveCall {
  #pc: RTCPeerConnection | null = null
  #dc: RTCDataChannel | null = null
  #media: LiveMedia
  #h: LiveHandlers
  #speakingTimer: number | undefined
  #closeTimer: number | undefined
  #ended = false
  #ending = false
  sessionId: string | null = null
  muted = false

  constructor(h: LiveHandlers, media: LiveMedia, muted = false) {
    this.#h = h
    this.#media = media
    this.muted = muted
  }

  async start(voice: string) {
    this.#h.onState('connecting')
    const pc = new RTCPeerConnection()
    this.#pc = pc
    pc.addEventListener('track', (e) => {
      this.#media.audio.srcObject = new MediaStream([e.track])
      this.#media.audio.play().catch(() => {})
    })
    pc.addEventListener('connectionstatechange', () => {
      diag('webrtc.connection', { state: pc.connectionState })
      // "disconnected" often recovers by itself; "failed" does not.
      if (pc.connectionState === 'failed') this.#drop('webrtc_failed')
    })
    pc.addEventListener('iceconnectionstatechange', () => diag('webrtc.ice', { state: pc.iceConnectionState }))

    let mic: MediaStream
    try {
      mic = await ensureMic(this.#media)
    } catch (error) {
      this.#finish('mic_denied')
      throw error
    }
    for (const track of mic.getAudioTracks()) {
      track.enabled = !this.muted
      pc.addTrack(track, mic)
    }

    // The event channel must exist before the offer.
    const dc = pc.createDataChannel('oai-events')
    this.#dc = dc
    dc.addEventListener('message', ({ data }) => this.#event(JSON.parse(data)))
    dc.addEventListener('close', () => {
      diag('datachannel.closed', { ended: this.#ended })
      if (!this.#ended && !this.#ending) this.#drop('datachannel_closed')
    })
    dc.addEventListener('error', (e) => diag('datachannel.error', { error: String((e as any)?.error?.message ?? 'unknown') }))

    await pc.setLocalDescription(await pc.createOffer())
    await waitForIce(pc)
    const res = await fetch('/api/live/session', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Voice-Bridge': '1' },
      body: JSON.stringify({ sdp: pc.localDescription!.sdp, voice }),
      signal: AbortSignal.timeout(25_000),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
      this.#finish('start_failed')
      throw new ApiError(body.error ?? 'Could not start Live mode', res.status, body)
    }
    this.sessionId = body.sessionId
    setDiagSession(body.sessionId)
    diag('call.connected', { voice })
    await pc.setRemoteDescription({ type: 'answer', sdp: body.sdp })
    if (this.muted) this.#sendWhenOpen({ type: 'session.input_audio.mute' })
  }

  setMuted(muted: boolean) {
    this.muted = muted
    this.#media.mic?.getAudioTracks().forEach((t) => (t.enabled = !muted))
    this.#send({ type: muted ? 'session.input_audio.mute' : 'session.input_audio.unmute' })
  }

  /** Graceful hang-up: ask for session.close, then clean up when it's confirmed (or after 5 s). */
  /** `why`: user_tap, page_closed, … (logged by the bridge). */
  end(why = 'user_tap') {
    if (this.#ended) return
    this.#ending = true
    diag('call.end_requested', { why })
    this.#h.onState('closing')
    this.#send({ type: 'session.close' })
    fetch('/api/live/close', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'X-Voice-Bridge': '1' },
      body: JSON.stringify({ why }),
    }).catch(() => {})
    this.#closeTimer = window.setTimeout(() => this.#finish('close_requested'), 5000)
  }

  /** Tear down this connection only (used before reconnecting); no state callbacks. */
  dispose() {
    this.#ended = true
    clearTimeout(this.#closeTimer)
    clearTimeout(this.#speakingTimer)
    try {
      this.#dc?.close()
      this.#pc?.close()
    } catch {}
  }

  #send(obj: object) {
    if (this.#dc?.readyState === 'open') this.#dc.send(JSON.stringify(obj))
  }

  #sendWhenOpen(obj: object) {
    if (this.#dc?.readyState === 'open') return this.#send(obj)
    this.#dc?.addEventListener('open', () => this.#send(obj), { once: true })
  }

  #event(e: any) {
    switch (e.type) {
      case 'session.started':
        return this.#h.onState('live')
      case 'session.input_transcript.delta':
        return this.#h.onCaption('user', e.delta ?? '')
      case 'session.output_transcript.delta':
        this.#h.onCaption('assistant', e.delta ?? '')
        // There is no "audio done" event; treat recent assistant transcript as speaking.
        this.#h.onSpeaking(true)
        clearTimeout(this.#speakingTimer)
        this.#speakingTimer = window.setTimeout(() => this.#h.onSpeaking(false), 1200)
        return
      case 'session.closed':
        diag('openai.session_closed', { reason: e.reason })
        if (this.#ending || DELIBERATE.has(e.reason)) return this.#finish(e.reason ?? 'closed')
        return this.#drop(`openai_${e.reason ?? 'closed'}`)
      case 'error':
        diag('openai.error', { error: e.error?.message ?? e.error })
        return
    }
  }

  /** Connection lost while the conversation should go on. */
  #drop(reason: string) {
    if (this.#ended || this.#ending) return
    diag('call.dropped', { reason, pc: this.#pc?.connectionState ?? null })
    this.dispose()
    this.#h.onSpeaking(false)
    this.#h.onDrop(reason)
  }

  /** The conversation is over (hang-up, idle, page closed, …). */
  #finish(reason: string) {
    if (this.#ended) return
    diag('call.cleanup', { reason, pc: this.#pc?.connectionState ?? null })
    this.dispose()
    this.#h.onSpeaking(false)
    this.#h.onState('ended', reason)
  }
}

function waitForIce(pc: RTCPeerConnection) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      if (pc.iceGatheringState !== 'complete') return
      pc.removeEventListener('icegatheringstatechange', done)
      resolve()
    }
    pc.addEventListener('icegatheringstatechange', done)
    // Don't hang on slow candidates; what we have is usually enough.
    setTimeout(() => {
      pc.removeEventListener('icegatheringstatechange', done)
      resolve()
    }, 4000)
  })
}
