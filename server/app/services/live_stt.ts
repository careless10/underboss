import logger from '@adonisjs/core/services/logger'
import WebSocket from 'ws'
import env from '#start/env'
import { openaiUpstream } from '#services/relay'
import { cleanTranscript, openaiKey, transcriptionPrompt } from '#services/speech'
import { listeningLanguages } from '#services/profile'
import { sessionVocabulary } from '#services/sessions'
import { loadVocabulary } from '#services/vocabulary'
import { directSession } from '#services/liveg'
import { quickLineFromText, recentContext, type QuickLine } from '#services/quick_line'
import { endingsEnabled, lineOrFarewell } from '#services/ending'
import {
  draftFits,
  fastQuickEnabled,
  lineKind,
  linkFor,
  prepareLine,
  quickDraftEnabled,
  type PreparedLine,
  type Preparer,
  type Voicing,
} from '#services/quick_fast'

/**
 * OpenAI live transcription for Fake real-time (Menawer, 2026-12-03: "build it"). Tested on his own clips
 * (eval/stt-live-2026-12-03): the final text 0.9 s after the audio ends (3 s today from the phone's send), partial
 * text while he talks, 6 clear errors against 8.5 for today's gpt-4o-mini-transcribe, English words kept in English.
 *
 * The phone streams its microphone here (start/stt_ws.ts, /api/stt/ws) from just before his first words to the end of
 * the turn; this relays it to a Realtime transcription session and commits the audio the moment his pause starts. The
 * text is final while the phone is still waiting out his pause (3 s), and the quick reply is picked on it at once:
 * a part of the sentence picked the same reply only 30 of 50 times (he names the session or the question last), the
 * whole sentence after the pause starts is the same text the turn sends. He talks again: the next pause commits the
 * rest and picks again. The turn's POST (turns_controller, `live=1`, no recording) takes the text and the pick; anything
 * missing or broken there, and the phone uploads the recording as before.
 *
 * Nothing is written to disk. The audio is held in memory for the turn only (the no-speech check at the end).
 */

export const LIVE_STT_MODEL = () => env.get('LIVE_STT_MODEL') || 'gpt-live-transcribe'
/**
 * Off with LIVE_STT=0. With a paid relay (a bridge linked to a Dhai account) the socket goes to the relay on the same
 * path, which meters it by the second (relay/src/stt_live_proxy.ts; 2026-12-03, before that it was off with a relay).
 */
export const liveSttEnabled = () => env.get('LIVE_STT') !== '0'

const REALTIME_PATH = '/realtime?intent=transcription'
const RATE_IN = 16_000 // the phone's ring
const RATE_OUT = 24_000 // the only rate a transcription session takes
const MIN_COMMIT = RATE_OUT / 10 // OpenAI refuses a commit under 100 ms of audio
const MAX_SAMPLES = RATE_IN * 120 // one turn is at most 90 s (the phone's GATE.maxTurnMs)
/** How long the POST waits for the phone's 'end' (the last audio) and then for the text. */
export const END_WAIT_MS = 1500
export const TEXT_WAIT_MS = 6000
/**
 * Drafts while he talks (fast quick replies, quick_fast.ts): a line from his words so far once there are DRAFT_MIN_WORDS,
 * again every DRAFT_STEP_WORDS more; at most MAX_DRAFTS lines and MAX_DRAFT_VOICES voices a turn (a new voice only when
 * what the line says changes). Gemini needs ~2.5 s for a line's first sound and the writer ~1 s, so only a draft from
 * all but his last few words can be ready when his pause runs out (3 s).
 */
const DRAFT_MIN_WORDS = 5
const DRAFT_STEP_WORDS = 4
const MAX_DRAFTS = 8
const MAX_DRAFT_VOICES = 3
/** How long the turn's quick line waits for its voice before it goes to the phone without one (the phone then makes it). */
export const VOICE_WAIT_MS = 4000

/** One message from the transcription session (only the fields used here). */
type Upstream = {
  type: string
  item_id?: string
  transcript?: string
  delta?: string
  error?: { code?: string; message?: string }
}
/** The OpenAI end of one turn; replaced by a fake in the tests. */
export type UpstreamSocket = { send(msg: object): void; close(): void }
export type Connect = (on: {
  message(m: Upstream): void
  closed(why: string): void
}) => UpstreamSocket
export type Pick = QuickLine | null
export type Picker = (words: string, vocab: string[]) => Promise<Pick>
/** `fast`: the phone's voice and dialect when its fast quick replies switch is on (else null: nothing is voiced here). */
/** `ends`: the phone can stop on a goodbye (services/ending.ts), so the pick also checks for one. */
export type TurnOpts = { quick: boolean; fast?: Voicing | null; ends?: boolean }
/** The quick line chosen for the turn, with its voice's link (a draft's, the pause's, or made for it now). */
export type VoicedLine = QuickLine & {
  audio?: string
  voiceFrom?: 'draft' | 'pause' | 'final'
  cached?: boolean
  voiceWaitMs?: number
}
/** `line`: the words, at once (for the coordinator's `[already said]`); `voiced`: the same line with its voice, for the phone. */
export type FastChoice = { line: Promise<QuickLine | null>; voiced: Promise<VoicedLine | null> }
type Voiced = { line: QuickLine; prep: PreparedLine; from: 'draft' | 'pause' }

/** What the turn's POST gets: his words (raw, cleaned by the controller), the audio for the checks, and the pick if it was made on these words. */
export type LiveTurnResult = {
  raw: string
  wav: Buffer
  pick: Promise<Pick> | null
  vocab: string[]
  /** Fast quick replies on: picks the line that goes (a voiced draft that fits, else the final one) and its voice. */
  fast: ((final: Promise<Pick>) => FastChoice) | null
}

function openaiSocket(on: Parameters<Connect>[0]): UpstreamSocket {
  const up = openaiUpstream(openaiKey)
  const ws = new WebSocket(`${up.ws}${REALTIME_PATH}`, { headers: up.headers })
  const queue: string[] = []
  ws.on('open', () => {
    for (const s of queue.splice(0)) ws.send(s)
  })
  ws.on('message', (raw) => {
    try {
      on.message(JSON.parse(String(raw)))
    } catch {}
  })
  ws.on('error', (e) => on.closed(`error: ${e.message}`.slice(0, 160)))
  ws.on('close', (code) => on.closed(`closed ${code}`))
  return {
    send(msg) {
      const s = JSON.stringify(msg)
      if (ws.readyState === WebSocket.OPEN) ws.send(s)
      else if (ws.readyState === WebSocket.CONNECTING) queue.push(s)
    },
    close() {
      try {
        ws.close()
      } catch {}
    },
  }
}

// The quick line written by OpenAI from his words (pre-recorded clips were removed 2026-12-04; a `clips` key from older apps is ignored).
export const defaultPicker: Picker = (words, vocab) =>
  quickLineFromText(words, vocab, recentContext(directSession()))

/** The line, or the farewell when the words end the conversation. */
export type Ender = (words: string, line: Promise<Pick>) => Promise<Pick>
const defaultEnder: Ender = (words, line) => lineOrFarewell(words, line, recentContext(directSession()).lines)

/** The transcription settings tested on his clips: Arabic and English, his terms and the live session names as keywords. */
function transcription(vocab: string[]) {
  const model = LIVE_STT_MODEL()
  if (model !== 'gpt-live-transcribe') return { model } // gpt-realtime-whisper takes no prompt or keywords
  const keywords = [...new Set([...loadVocabulary().terms, ...vocab])]
    .map((k) =>
      String(k)
        .replace(/[<>\r\n]/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .slice(0, 100)
  const languages = listeningLanguages() // services/profile.ts: Arabic and English for him, theirs for anyone else
  return { model, ...(languages ? { languages } : {}), keywords, prompt: transcriptionPrompt(vocab) }
}

/** 16 kHz PCM16 → 24 kHz by linear interpolation (what the eval used); continues across chunks. */
export function upsample(
  pcm: Int16Array,
  length: number,
  from: number
): { out: Int16Array; next: number } {
  // output sample i sits at input position i * 2/3; it needs the input sample after it, so the last one waits for the next chunk
  const last = Math.floor(((length - 1) * RATE_OUT) / RATE_IN)
  const n = Math.max(0, last + 1 - from)
  const out = new Int16Array(n)
  for (let k = 0; k < n; k++) {
    const x = ((from + k) * RATE_IN) / RATE_OUT
    const a = Math.floor(x)
    const f = x - a
    const b = Math.min(a + 1, length - 1)
    out[k] = Math.round(pcm[a] * (1 - f) + pcm[b] * f)
  }
  return { out, next: from + n }
}

function wav16k(pcm: Int16Array, length: number): Buffer {
  const bytes = length * 2
  const b = Buffer.alloc(44 + bytes)
  b.write('RIFF', 0, 'ascii')
  b.writeUInt32LE(36 + bytes, 4)
  b.write('WAVE', 8, 'ascii')
  b.write('fmt ', 12, 'ascii')
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(RATE_IN, 24)
  b.writeUInt32LE(RATE_IN * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36, 'ascii')
  b.writeUInt32LE(bytes, 40)
  Buffer.from(pcm.buffer, pcm.byteOffset, bytes).copy(b, 44)
  return b
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms).unref?.())])

/** One turn's stream: the phone's audio in, OpenAI's text out, the quick reply picked when his pause starts. */
export class LiveTurn {
  readonly id: string
  readonly opts: TurnOpts
  readonly startedAt = Date.now()
  #upstream: UpstreamSocket
  #picker: Picker
  #ender: Ender
  #vocab: Promise<string[]>
  #pcm = new Int16Array(RATE_IN * 10)
  #length = 0
  #sent = 0 // 24 kHz samples sent upstream
  #sentAtCommit = 0
  #ready = false // the session took its settings
  #commitWanted = false // a commit asked for before it was ready
  #speech = true // he has spoken since the last commit (a stream starts at his first words)
  #talking = true
  #items: { id: string; text: string | null }[] = []
  #awaitingCommit = 0
  #broken: string | null = null
  #ended = false
  #endWaiters: (() => void)[] = []
  #expected = 0 // samples the phone says it streamed (the POST's `samples`)
  #textWaiters: (() => void)[] = []
  #pick: { raw: string; job: Promise<Pick>; at: number } | null = null
  #finishing: Promise<LiveTurnResult | null> | null = null
  #closed = false
  // for the log
  #firstDeltaAt: number | null = null
  #pauses = 0
  #commits = 0
  #picks = 0
  #pausedAt: number | null = null
  #textAt: number | null = null
  #pickedAt: number | null = null
  // fast quick replies (quick_fast.ts)
  #prepare: Preparer
  #deltas = new Map<string, string>() // item id → OpenAI's partial words while he talks
  #voiced: Voiced[] = []
  #draftBusy = false
  #draftAgain = false
  #draftWords = 0
  #drafts = 0

  constructor(
    id: string,
    opts: TurnOpts,
    connect: Connect = openaiSocket,
    picker: Picker = defaultPicker,
    vocab: Promise<string[]> = sessionVocabulary(),
    prepare: Preparer = prepareLine,
    ender: Ender = defaultEnder
  ) {
    this.id = id
    this.opts = opts
    this.#picker = picker
    this.#prepare = prepare
    this.#ender = ender
    this.#vocab = vocab.catch(() => [])
    this.#upstream = connect({
      message: (m) => this.#onUpstream(m),
      closed: (why) => this.#onClosed(why),
    })
  }

  get broken() {
    return this.#broken
  }

  /** From the start of his last pause: the text final, the pick ready (null: not yet). For the log and the live test. */
  get timing() {
    const after = (t: number | null) =>
      this.#pausedAt && t && t >= this.#pausedAt ? t - this.#pausedAt : null
    return {
      firstTextMs: this.#firstDeltaAt === null ? null : this.#firstDeltaAt - this.startedAt,
      textAfterPauseMs: after(this.#textAt),
      pickAfterPauseMs: after(this.#pickedAt),
    }
  }

  /** Base64 PCM16 from the phone (16 kHz mono). */
  audio(b64: string) {
    if (this.#broken || this.#ended || this.#closed) return
    const bytes = Buffer.from(b64, 'base64')
    const n = Math.floor(bytes.length / 2)
    if (!n) return
    if (this.#length + n > MAX_SAMPLES) return this.#break('too long')
    if (this.#length + n > this.#pcm.length) {
      const bigger = new Int16Array(
        Math.min(MAX_SAMPLES, Math.max(this.#pcm.length * 2, this.#length + n))
      )
      bigger.set(this.#pcm.subarray(0, this.#length))
      this.#pcm = bigger
    }
    for (let i = 0; i < n; i++) this.#pcm[this.#length + i] = bytes.readInt16LE(i * 2)
    this.#length += n
    this.#flush()
    if (this.#expected && this.#length >= this.#expected)
      for (const w of this.#endWaiters.splice(0)) w()
  }

  /** His pause started: what he said so far is final; the pick is made on it as soon as the text is in. */
  pause() {
    if (!this.#talking || this.#broken || this.#closed) return
    this.#talking = false
    this.#pauses++
    this.#pausedAt = Date.now()
    if (this.#speech) this.#commit()
    else this.#maybePick()
  }

  /** He talks again: the pick made on the pause's text holds only if the words that follow turn out empty. */
  resume() {
    if (this.#talking || this.#closed) return
    this.#talking = true
    this.#speech = true
  }

  /** The phone sent the turn ('end') or dropped it: no more audio comes. */
  end() {
    if (this.#ended) return
    this.#ended = true
    for (const w of this.#endWaiters.splice(0)) w()
  }

  /** The turn won't be sent: close it all. */
  drop() {
    this.end()
    this.close()
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    this.#upstream.close()
    for (const w of this.#textWaiters.splice(0)) w()
  }

  /**
   * For the turn's POST: waits for the last audio (the phone's 'end', or all `expected` samples), commits what he said
   * since his last pause, and waits for the text. null when anything is missing or broken: fewer samples arrived than
   * the phone streamed, OpenAI failed or was too slow (the phone then uploads the recording). Once per turn.
   */
  finish(
    expected = 0,
    endWaitMs = END_WAIT_MS,
    textWaitMs = TEXT_WAIT_MS
  ): Promise<LiveTurnResult | null> {
    this.#finishing ??= (async () => {
      const t0 = Date.now()
      this.#expected = expected
      if (!this.#ended && !(expected && this.#length >= expected))
        await withTimeout(new Promise<void>((r) => this.#endWaiters.push(r)), endWaitMs, undefined)
      if (this.#length < expected)
        this.#break(`audio missing: ${this.#length} of ${expected} samples`)
      if (this.#speech && !this.#broken) this.#commit()
      const settled = await withTimeout(this.#waitText(), textWaitMs, false)
      const raw = this.#raw()
      const reused = Boolean(this.#pick && this.#pick.raw === raw)
      this.#log(
        settled && !this.#broken
          ? 'live stt: turn'
          : 'live stt: turn failed, the phone uploads the recording',
        {
          waitMs: Date.now() - t0,
          settled,
          reused,
          chars: raw.length,
          text: raw.slice(0, 240),
        }
      )
      this.close()
      if (!settled || this.#broken) return null
      const pick = reused ? this.#pick!.job : null
      return {
        raw,
        wav: wav16k(this.#pcm, this.#length),
        pick,
        vocab: await this.#vocab,
        fast: this.opts.fast ? (final: Promise<Pick>) => this.choose(final) : null,
      }
    })()
    return this.#finishing
  }

  #log(msg: string, extra: Record<string, unknown> = {}) {
    logger.info(
      {
        turn: this.id.slice(0, 8),
        model: LIVE_STT_MODEL(),
        audioS: +(this.#length / RATE_IN).toFixed(1),
        ...this.timing,
        pauses: this.#pauses,
        commits: this.#commits,
        picks: this.#picks,
        drafts: this.opts.fast ? this.#drafts : undefined,
        voices: this.opts.fast
          ? this.#voiced.map((v) => v.from[0] + (v.prep.cached ? 'c' : '')).join('')
          : undefined, // d/p, c = kept from before
        broken: this.#broken ?? undefined,
        ...extra,
      },
      msg
    )
  }

  #break(why: string) {
    if (this.#broken) return
    this.#broken = why
    this.#log('live stt: broken', {})
    this.close()
  }

  #onClosed(why: string) {
    if (!this.#closed && !this.#broken) this.#break(`openai ${why}`)
  }

  #onUpstream(m: Upstream) {
    switch (m.type) {
      case 'session.created':
        void this.#vocab.then((vocab) => {
          if (this.#closed) return
          this.#upstream.send({
            type: 'session.update',
            session: {
              type: 'transcription',
              audio: {
                input: {
                  format: { type: 'audio/pcm', rate: RATE_OUT },
                  turn_detection: null,
                  transcription: transcription(vocab),
                },
              },
            },
          })
        })
        return
      case 'session.updated':
        if (this.#ready) return
        this.#ready = true
        this.#flush()
        if (this.#commitWanted) this.#commit()
        return
      case 'input_audio_buffer.committed':
        this.#awaitingCommit = Math.max(0, this.#awaitingCommit - 1)
        if (m.item_id) this.#items.push({ id: m.item_id, text: null })
        return
      case 'conversation.item.input_audio_transcription.delta':
        this.#firstDeltaAt ??= Date.now()
        if (m.item_id && m.delta)
          this.#deltas.set(m.item_id, (this.#deltas.get(m.item_id) ?? '') + m.delta)
        this.#maybeDraft()
        return
      case 'conversation.item.input_audio_transcription.completed': {
        const item = this.#items.find((i) => i.id === m.item_id)
        if (item) item.text = (m.transcript ?? '').trim()
        else if (m.item_id) this.#items.push({ id: m.item_id, text: (m.transcript ?? '').trim() }) // completed before committed: keep it
        this.#settledCheck()
        return
      }
      case 'conversation.item.input_audio_transcription.failed':
        return this.#break('transcription failed')
      case 'error':
        // A commit with too little audio: no item comes for it.
        if (m.error?.code === 'input_audio_buffer_commit_empty') {
          this.#awaitingCommit = Math.max(0, this.#awaitingCommit - 1)
          return this.#settledCheck()
        }
        return this.#break(`openai: ${m.error?.code ?? ''} ${m.error?.message ?? ''}`.slice(0, 160))
    }
  }

  #flush() {
    if (!this.#ready || this.#closed) return
    const { out, next } = upsample(this.#pcm, this.#length, this.#sent)
    if (!out.length) return
    this.#sent = next
    this.#upstream.send({
      type: 'input_audio_buffer.append',
      audio: Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64'),
    })
  }

  #commit() {
    if (this.#closed || this.#broken) return
    if (!this.#ready) {
      this.#commitWanted = true
      return
    }
    this.#commitWanted = false
    this.#flush()
    this.#speech = false
    if (this.#sent - this.#sentAtCommit < MIN_COMMIT) return this.#settledCheck()
    this.#sentAtCommit = this.#sent
    this.#awaitingCommit++
    this.#commits++
    this.#upstream.send({ type: 'input_audio_buffer.commit' })
  }

  #settled() {
    return (
      !this.#commitWanted && this.#awaitingCommit === 0 && this.#items.every((i) => i.text !== null)
    )
  }

  #settledCheck() {
    if (!this.#settled()) return
    this.#textAt = Date.now()
    for (const w of this.#textWaiters.splice(0)) w()
    this.#maybePick()
  }

  #waitText(): Promise<boolean> {
    return new Promise((resolve) => {
      const check = () => resolve(!this.#broken && this.#settled() && !this.#closed)
      if (this.#broken || this.#closed || (this.#settled() && !this.#speech)) return check()
      this.#textWaiters.push(check)
    })
  }

  #raw() {
    return this.#items
      .map((i) => i.text ?? '')
      .filter(Boolean)
      .join(' ')
      .trim()
  }

  /** In his pause with all the text in: pick on it, unless the last pick was made on these same words. */
  #maybePick() {
    if (
      !(this.opts.quick || this.opts.ends) ||
      this.#talking ||
      this.#speech ||
      this.#broken ||
      this.#closed ||
      !this.#settled()
    )
      return
    const raw = this.#raw()
    if (!raw || this.#pick?.raw === raw) return
    const at = Date.now()
    this.#picks++
    const job = this.#vocab.then((vocab) => {
      const words = cleanTranscript(raw, transcriptionPrompt(vocab))
      if (words.empty) return null
      const line = this.opts.quick ? this.#picker(words.text, vocab) : Promise.resolve(null)
      return this.opts.ends ? this.#ender(words.text, line) : line
    })
    const pick = { raw, job: job.catch(() => null), at }
    this.#pick = pick
    void pick.job.then((line) => {
      if (this.#pick !== pick) return
      this.#pickedAt = Date.now()
      // fast quick replies: its voice starts now, during his pause (unless a draft already says it)
      if (line?.quick && !this.#talking) this.#voice(line, 'pause')
    })
  }

  /** His words so far: the final text of each piece, else OpenAI's partial words for it (while he talks). */
  #soFar() {
    const seen = new Set<string>()
    const parts: string[] = []
    for (const i of this.#items) {
      seen.add(i.id)
      parts.push(i.text ?? this.#deltas.get(i.id) ?? '')
    }
    for (const [id, t] of this.#deltas) if (!seen.has(id)) parts.push(t)
    return parts
      .map((p) => p.trim())
      .filter(Boolean)
      .join(' ')
  }

  /** While he talks: a draft line from his words so far (one at a time; more words since → another after it). */
  #maybeDraft() {
    if (!this.opts.quick || !this.opts.fast || !quickDraftEnabled()) return
    if (!this.#talking || this.#closed || this.#broken || this.#ended) return
    if (this.#draftBusy) {
      this.#draftAgain = true
      return
    }
    const text = this.#soFar()
    const words = text.split(/\s+/).filter(Boolean).length
    if (words < DRAFT_MIN_WORDS || words - this.#draftWords < DRAFT_STEP_WORDS) return
    if (this.#drafts >= MAX_DRAFTS) return
    this.#draftBusy = true
    this.#draftWords = words
    this.#drafts++
    void this.#vocab
      .then((vocab) => {
        const w = cleanTranscript(text, transcriptionPrompt(vocab))
        return w.empty ? null : this.#picker(w.text, vocab)
      })
      .catch(() => null)
      .then((line) => {
        this.#draftBusy = false
        if (line?.quick && !this.#closed && this.#talking) this.#voice(line, 'draft') // after his pause: the pause's line covers it
        if (this.#draftAgain) {
          this.#draftAgain = false
          this.#maybeDraft()
        }
      })
  }

  /** Starts a line's voice: a draft only when it says something new (and at most MAX_DRAFT_VOICES), the pause's pick unless a draft fits it. */
  #voice(line: QuickLine, from: 'draft' | 'pause') {
    const fast = this.opts.fast
    if (!fast || !line.quick.trim()) return
    if (from === 'draft') {
      const kind = lineKind(line.quick, line.named)
      if (
        this.#voiced.some(
          (v) => v.line.lang === line.lang && lineKind(v.line.quick, v.line.named) === kind
        )
      )
        return
      if (this.#voiced.filter((v) => v.from === 'draft').length >= MAX_DRAFT_VOICES) return
    } else if (!line.end && this.#voiced.some((v) => draftFits(v.line, line))) return
    const prep = this.#prepare(line.quick, fast)
    if (prep) this.#voiced.push({ line, prep, from })
  }

  /**
   * The turn's quick line once `finalJob` (the line from all his words) is in: a voiced line that says the same thing
   * (its exact words first, then the latest draft that fits, quick_fast.ts draftFits) goes instead, with the voice it
   * already has; otherwise the final line, its voice started now. The words are known at once; the voice waits at most
   * VOICE_WAIT_MS (then the phone makes it). A silent final line stays silent.
   */
  choose(finalJob: Promise<Pick>): FastChoice {
    const t0 = Date.now()
    const decided = finalJob.then((final) => {
      if (!final?.quick?.trim() || !this.opts.fast) return { final, use: null as Voiced | null }
      const exact = this.#voiced.find((v) => v.line.quick.trim() === final.quick.trim())
      if (final.end) return { final, use: exact ?? null } // a farewell is never replaced by a draft made before it
      const fits = [...this.#voiced].reverse().find((v) => draftFits(v.line, final))
      return { final, use: exact ?? fits ?? null }
    })
    const line = decided.then(({ final, use }) =>
      final && use ? { ...final, quick: use.line.quick, lang: use.line.lang } : final
    )
    const voiced = decided.then(async ({ final, use }): Promise<VoicedLine | null> => {
      if (!final?.quick?.trim() || !this.opts.fast) return final
      const prep = use?.prep ?? this.#prepare(final.quick, this.opts.fast)
      const audio = prep ? await linkFor(prep, VOICE_WAIT_MS) : null
      return {
        ...final,
        quick: use ? use.line.quick : final.quick,
        lang: use ? use.line.lang : final.lang,
        audio: audio ?? undefined,
        voiceFrom: use ? use.from : 'final',
        cached: prep?.cached || undefined,
        voiceWaitMs: Date.now() - t0,
      }
    })
    return { line, voiced }
  }
}

// ---------------------------------------------------------------------------- the turns
const turns = new Map<string, LiveTurn>()
const TURN_TTL_MS = 3 * 60_000

/** The phone's stream started for this turn (a repeated start of the same id replaces nothing). */
export function startLiveTurn(
  id: string,
  opts: TurnOpts,
  connect?: Connect,
  picker?: Picker,
  vocab?: Promise<string[]>,
  prepare?: Preparer
): LiveTurn {
  const had = turns.get(id)
  if (had) return had
  const t = new LiveTurn(id, opts, connect, picker, vocab, prepare)
  turns.set(id, t)
  setTimeout(() => {
    if (turns.get(id) === t) {
      t.close()
      turns.delete(id)
    }
  }, TURN_TTL_MS).unref?.()
  return t
}

export const liveTurn = (id: string) => turns.get(id)

/** A turn streamed live and not broken: its pieces don't need transcribing (turns_controller.segment). */
export const liveTurnActive = (id: string) => {
  const t = turns.get(id)
  return Boolean(t && !t.broken)
}

/** For the turn's POST (live=1, `samples` streamed): the text and the pick, or null (no stream, audio missing, broken or too slow: upload the recording). */
export async function finishLiveTurn(id: string, samples: number): Promise<LiveTurnResult | null> {
  const t = turns.get(id)
  if (!t) return null
  return t.finish(samples)
}

export function dropLiveTurn(id: string) {
  const t = turns.get(id)
  if (!t) return
  t.drop()
  turns.delete(id)
}

export function resetLiveTurns() {
  for (const t of turns.values()) t.close()
  turns.clear()
}

// ---------------------------------------------------------------------------- the phone's socket
/** Messages from the phone: start/a(udio)/pause/resume/end/drop, JSON text frames. */
type PhoneMsg =
  | {
      t: 'start'
      id: string
      quick?: boolean
      /** The app can stop on a goodbye (2026-12-13). */
      ends?: boolean
      clips?: string | null
      /** Fast quick replies (the app's switch, 2026-12-09): voice the line here, in this voice and dialect. */
      fast?: boolean
      voice?: string | null
      dialect?: string | null
    }
  | { t: 'a'; d: string }
  | { t: 'pause' | 'resume' | 'end' | 'drop'; id?: string }

const isUuid = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s)

/**
 * One phone connection (start/stt_ws.ts): turns one after another, each from 'start' to 'end' or 'drop'. A turn still
 * streaming when the phone goes away is broken (its POST then asks for the recording); an ended one waits for its POST.
 */
export function phoneStream(
  socket: WebSocket,
  deps: {
    connect?: Connect
    picker?: Picker
    vocab?: () => Promise<string[]>
    prepare?: Preparer
  } = {}
) {
  let current: LiveTurn | null = null
  socket.send(JSON.stringify({ t: 'hello', model: LIVE_STT_MODEL() }))
  socket.on('message', (data) => {
    let m: PhoneMsg
    try {
      m = JSON.parse(String(data))
    } catch {
      return
    }
    if (m.t === 'start') {
      if (!isUuid(m.id)) return
      if (current && current.id !== m.id) current.end() // a turn never ended: its POST waits no longer for audio
      const fast: Voicing | null =
        m.fast === true && fastQuickEnabled()
          ? {
              voice: typeof m.voice === 'string' ? m.voice.slice(0, 40) : null,
              dialect: typeof m.dialect === 'string' ? m.dialect.slice(0, 20) : null,
            }
          : null
      current = startLiveTurn(
        m.id,
        { quick: m.quick === true, fast, ends: m.ends === true && endingsEnabled() }, // builds up to 102 also send `clips`: ignored since 2026-12-04
        deps.connect,
        deps.picker,
        deps.vocab?.(),
        deps.prepare
      )
      return
    }
    if (!current) return
    if (m.t === 'a' && typeof m.d === 'string') current.audio(m.d)
    else if (m.t === 'pause') current.pause()
    else if (m.t === 'resume') current.resume()
    else if (m.t === 'end') {
      current.end()
      current = null
    } else if (m.t === 'drop') {
      dropLiveTurn(current.id)
      current = null
    }
  })
  socket.on('close', () => {
    if (current && !current.broken) {
      // gone mid-turn: what it has may be all of it (the send raced the close), so its POST decides; nothing more comes
      current.end()
    }
    current = null
  })
}
