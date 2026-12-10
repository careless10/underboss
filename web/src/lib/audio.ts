/**
 * Microphone, speech detection and playback for iPhone Safari.
 *
 * Choices that matter on iOS:
 *  - Playback uses one reusable <audio> element, not Web Audio: Web Audio is muted by the
 *    ring/silent switch, media elements are not. It is "unlocked" on the first tap.
 *  - The mic is closed whenever we are not recording. An open mic switches iOS into
 *    voice-call audio (quieter, sometimes earpiece) and is how the speaker's own voice
 *    would get transcribed as a new command. Recording and playback never overlap.
 */

const MIME_CANDIDATES = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']

export function pickMime() {
  if (typeof MediaRecorder === 'undefined') return null
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m)) ?? ''
}

export type MicErrorKind = 'denied' | 'unsupported' | 'insecure' | 'busy' | 'unknown'

export class MicError extends Error {
  readonly kind: MicErrorKind
  constructor(message: string, kind: MicErrorKind) {
    super(message)
    this.kind = kind
  }
}

let analysisCtx: AudioContext | null = null

/** Call inside a tap handler: creates/resumes the analysis context while iOS allows it. */
export function primeAudioContext() {
  const Ctor = window.AudioContext || (window as any).webkitAudioContext
  if (!Ctor) return
  analysisCtx ??= new Ctor()
  if (analysisCtx.state === 'suspended') analysisCtx.resume().catch(() => {})
}

export interface RecordingResult {
  blob: Blob
  durationMs: number
  heardSpeech: boolean
}

export interface RecordingOptions {
  /** Stop on its own after this much silence following speech (0 = only manual stop). */
  autoStopSilenceMs: number
  maxMs: number
  onLevel?: (level: number, speaking: boolean) => void
  onAutoStop?: () => void
  /** Hands-free: fires once speech starts. */
  onSpeechStart?: () => void
}

/** One utterance: opens the mic, records, measures level, closes the mic on stop. */
export class Recording {
  #stream: MediaStream | null = null
  #recorder: MediaRecorder | null = null
  #chunks: Blob[] = []
  #source: MediaStreamAudioSourceNode | null = null
  #analyser: AnalyserNode | null = null
  #timer: number | undefined
  #startedAt = 0
  #heardSpeech = false
  #speechMs = 0
  #silenceMs = 0
  #floor = 0.005
  #stopping: Promise<RecordingResult> | null = null
  #opts: RecordingOptions

  constructor(opts: RecordingOptions) {
    this.#opts = opts
  }

  async start() {
    if (!window.isSecureContext) throw new MicError('The microphone needs HTTPS.', 'insecure')
    if (!navigator.mediaDevices?.getUserMedia) throw new MicError('This browser cannot record audio.', 'unsupported')
    const mime = pickMime()
    if (mime === null) throw new MicError('This browser cannot record audio.', 'unsupported')

    try {
      this.#stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      })
    } catch (error) {
      const name = (error as DOMException)?.name
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        throw new MicError('Microphone access is blocked.', 'denied')
      }
      if (name === 'NotReadableError' || name === 'AbortError') {
        throw new MicError('The microphone is in use by another app (a call?).', 'busy')
      }
      throw new MicError(`Could not open the microphone (${name ?? 'error'}).`, 'unknown')
    }

    this.#recorder = new MediaRecorder(this.#stream, mime ? { mimeType: mime, audioBitsPerSecond: 64000 } : {})
    this.#recorder.ondataavailable = (e) => e.data.size && this.#chunks.push(e.data)
    this.#recorder.start(1000)
    this.#startedAt = performance.now()

    if (analysisCtx) {
      try {
        this.#source = analysisCtx.createMediaStreamSource(this.#stream)
        this.#analyser = analysisCtx.createAnalyser()
        this.#analyser.fftSize = 1024
        this.#source.connect(this.#analyser)
      } catch {}
    }
    this.#timer = window.setInterval(() => this.#tick(), 50)
  }

  get elapsedMs() {
    return this.#startedAt ? performance.now() - this.#startedAt : 0
  }

  get heardSpeech() {
    return this.#heardSpeech
  }

  #tick() {
    const level = this.#level()
    const threshold = Math.max(0.012, this.#floor * 2.5)
    const speaking = level > threshold
    if (speaking) {
      this.#speechMs += 50
      this.#silenceMs = 0
      if (!this.#heardSpeech && this.#speechMs >= 250) {
        this.#heardSpeech = true
        this.#opts.onSpeechStart?.()
      }
    } else {
      this.#floor = this.#floor * 0.95 + level * 0.05
      this.#speechMs = Math.max(0, this.#speechMs - 25)
      if (this.#heardSpeech) this.#silenceMs += 50
    }
    this.#opts.onLevel?.(level, speaking)

    const { autoStopSilenceMs, maxMs } = this.#opts
    if (
      (autoStopSilenceMs && this.#heardSpeech && this.#silenceMs >= autoStopSilenceMs) ||
      this.elapsedMs >= maxMs
    ) {
      window.clearInterval(this.#timer)
      this.#opts.onAutoStop?.()
    }
  }

  #level() {
    if (!this.#analyser) return 0.05 // no analysis available: assume speech
    const data = new Float32Array(this.#analyser.fftSize)
    this.#analyser.getFloatTimeDomainData(data)
    let sum = 0
    for (const v of data) sum += v * v
    return Math.sqrt(sum / data.length)
  }

  stop(): Promise<RecordingResult> {
    this.#stopping ??= new Promise((resolve) => {
      window.clearInterval(this.#timer)
      const finish = () => {
        const type = this.#recorder?.mimeType || this.#chunks[0]?.type || 'audio/mp4'
        const result = {
          blob: new Blob(this.#chunks, { type }),
          durationMs: this.elapsedMs,
          // Without level analysis we can't judge; let the server decide.
          heardSpeech: this.#analyser ? this.#heardSpeech : true,
        }
        this.#release()
        resolve(result)
      }
      if (this.#recorder && this.#recorder.state !== 'inactive') {
        this.#recorder.onstop = finish
        this.#recorder.stop()
      } else finish()
    })
    return this.#stopping
  }

  cancel() {
    window.clearInterval(this.#timer)
    try {
      if (this.#recorder && this.#recorder.state !== 'inactive') this.#recorder.stop()
    } catch {}
    this.#chunks = []
    this.#release()
  }

  #release() {
    this.#source?.disconnect()
    this.#stream?.getTracks().forEach((t) => t.stop())
    this.#stream = null
  }
}

/** Plays replies through one <audio> element that iOS lets us reuse after the first tap. */
export class Player {
  #el: HTMLAudioElement
  #resolve: ((r: 'ended' | 'stopped' | 'error') => void) | null = null
  #unlocked = false

  constructor() {
    this.#el = document.createElement('audio')
    this.#el.setAttribute('playsinline', '')
    this.#el.preload = 'auto'
    document.body.appendChild(this.#el)
    this.#el.onended = () => this.#settle('ended')
    this.#el.onerror = () => this.#settle('error')
  }

  /** Must run inside a user gesture (tap) once. */
  unlock() {
    if (this.#unlocked) return
    this.#unlocked = true
    this.#el.src = SILENCE
    this.#el.play().catch(() => (this.#unlocked = false))
  }

  get playing() {
    return Boolean(this.#resolve)
  }

  play(src: string): Promise<'ended' | 'stopped' | 'error'> {
    this.stop()
    return new Promise((resolve) => {
      this.#resolve = resolve
      this.#el.src = src
      this.#el.play().catch(() => this.#settle('error'))
    })
  }

  stop() {
    if (!this.#resolve) return
    this.#el.pause()
    this.#settle('stopped')
  }

  #settle(r: 'ended' | 'stopped' | 'error') {
    const resolve = this.#resolve
    this.#resolve = null
    resolve?.(r)
  }
}

// ---------------------------------------------------------------------------
// Earcons: tiny generated tones so state changes can be heard without looking.

function tone(notes: Array<[freq: number, ms: number]>, volume = 0.25) {
  const rate = 22050
  const samples: number[] = []
  for (const [freq, ms] of notes) {
    const n = Math.floor((rate * ms) / 1000)
    for (let i = 0; i < n; i++) {
      const env = Math.min(1, i / 200, (n - i) / 400)
      samples.push(freq ? Math.sin((2 * Math.PI * freq * i) / rate) * volume * env : 0)
    }
  }
  const buf = new ArrayBuffer(44 + samples.length * 2)
  const v = new DataView(buf)
  const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)))
  w(0, 'RIFF')
  v.setUint32(4, 36 + samples.length * 2, true)
  w(8, 'WAVEfmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  w(36, 'data')
  v.setUint32(40, samples.length * 2, true)
  samples.forEach((s, i) => v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 0x7fff, true))
  let bin = ''
  new Uint8Array(buf).forEach((b) => (bin += String.fromCharCode(b)))
  return `data:audio/wav;base64,${btoa(bin)}`
}

const SILENCE = tone([[0, 60]], 0)

export const EARCONS = {
  listen: tone([[740, 70], [0, 20], [1110, 90]]),
  sent: tone([[880, 80]], 0.18),
  update: tone([[990, 70], [0, 40], [990, 70]], 0.18),
  error: tone([[330, 120], [0, 30], [247, 180]]),
}
