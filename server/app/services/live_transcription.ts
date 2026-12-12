import logger from '@adonisjs/core/services/logger'
import { encodeWav16k, parseWav, resampleTo16k } from '#services/smart_turn'
import env from '#start/env'

/**
 * Live transcription of Fake real-time turns (Menawer, 2026-11-27: transcribe the pieces while he's
 * still talking, so only the last second or two waits at the end).
 *
 * The phone already uploads each piece of a turn at a short pause, for Smart Turn
 * (`POST /api/turns/:id/segment`). Each piece now also starts its transcription right away, with the
 * text of the piece before it (when that one is done) as context. When the turn is sent, only the
 * last recording is transcribed, and the texts are put together in order. Every second of audio is
 * still transcribed once, so the cost stays the same.
 *
 * - Only audio that holds speech is transcribed or kept (fixed 2026-11-27 02:05, Menawer: invented
 *   English after he finished, alone in a quiet room: "Sure, let's deploy the backend…", "Hey
 *   ChatGPT, … the meqnas-orchestrator session …", "Hello, how are you doing?"). The phone cuts at
 *   every short pause after speech, so the last recording is nearly always just the quiet it
 *   waited through; sent alone, silence comes back as text made up from the spelling-hint prompt.
 *   (The bad rule, 01:02–02:05: skip it only when 25 dB under his speech; those tails were ~24.)
 *   Now a recording counts as speech only with ≥ MIN_VOICED_MS of sound within SPEECH_RANGE_DB of
 *   his loudest speech this turn: a silent last recording isn't sent at all, and a silent earlier
 *   piece's text is dropped.
 * - Any piece that failed, or is missing, returns null: the caller transcribes the whole turn as
 *   before (`transcribe` on the joined WAV), so a failure costs time, never words.
 * - Kept in memory only, gone after 3 minutes, like the pieces themselves (turn_segments.ts).
 * - STT_LIVE_PIECES=0 in server/.env turns it off (whole-turn transcription as before).
 */
export type PieceText = { text: string; empty: boolean }
/** Transcribes one WAV; `context` is the turn's earlier words (may be ''). */
export type Transcriber = (wav: Buffer, context: string) => Promise<PieceText>

const TTL_MS = 3 * 60_000
/** Sound within this many dB of his loudest 100 ms this turn counts as his speech. */
export const SPEECH_RANGE_DB = 15
/** A recording needs this much of it (ms) to be transcribed or kept. */
export const MIN_VOICED_MS = 200
const HOP_MS = 50
const CONTEXT_CHARS = 200

type Piece = { job: Promise<PieceText | null>; text: string | null; frames: number[] }
type Turn = { pieces: Map<number, Piece>; at: number }
const turns = new Map<string, Turn>()

export const livePiecesEnabled = () => env.get('STT_LIVE_PIECES') !== '0'

function sweep(now: number) {
  for (const [id, t] of turns) if (now - t.at > TTL_MS) turns.delete(id)
}

/** The level of each 100 ms of a WAV, every 50 ms (RMS, dBFS; −160 for silence). */
export function levels(wav: Buffer): number[] {
  const { pcm, sampleRate } = parseWav(wav)
  return levelsOf(pcm, sampleRate)
}

function levelsOf(pcm: Float32Array, sampleRate: number): number[] {
  if (!pcm.length) return [-160]
  const n = Math.min(pcm.length, Math.max(1, Math.round(sampleRate * 0.1)))
  const step = Math.max(1, Math.round((sampleRate * HOP_MS) / 1000))
  const out: number[] = []
  for (let start = 0; start + n <= pcm.length; start += step) {
    let sum = 0
    for (let i = start; i < start + n; i++) sum += pcm[i] * pcm[i]
    out.push(sum > 0 ? Math.max(-160, 10 * Math.log10(sum / n)) : -160)
  }
  return out
}

/** Sound within this many dB of a recording's loudest 100 ms is kept by trimSilence. */
export const TRIM_RANGE_DB = 25
const TRIM_PAD_MS = 300

/**
 * The recording without the quiet before and after his speech, as 16 kHz WAV (2026-11-27,
 * Menawer: invented sentences added after he finished, "for a long time"). Every turn ends with the
 * pause he waits before it sends (2–3 s), and every piece with ~0.7 s of quiet; given silence after
 * his words, gpt-4o-mini-transcribe fills it with sentences made from the spelling-hint prompt
 * ("deploy the backend… the meqnas-orchestrator session"). 0.3 s is kept on each side so the
 * first and last sounds stay whole. Returned unchanged when it can't be read, is silent, or there's
 * under 0.2 s to cut (a loud room: noise near his level isn't cut).
 */
export function trimSilence(wav: Buffer): Buffer {
  let parsed: ReturnType<typeof parseWav>
  try {
    parsed = parseWav(wav)
  } catch {
    return wav
  }
  const pcm = parsed.sampleRate === 16000 ? parsed.pcm : resampleTo16k(parsed.pcm, parsed.sampleRate)
  const frames = levelsOf(pcm, 16000)
  const top = Math.max(...frames)
  if (top <= -60) return wav
  const loud = (db: number) => db >= top - TRIM_RANGE_DB
  const first = frames.findIndex(loud)
  const last = frames.length - 1 - [...frames].reverse().findIndex(loud)
  const hop = (16000 * HOP_MS) / 1000
  const pad = (16000 * TRIM_PAD_MS) / 1000
  const start = Math.max(0, first * hop - pad)
  const end = Math.min(pcm.length, last * hop + 1600 + pad)
  if (pcm.length - (end - start) < 3200) return wav
  return encodeWav16k(pcm.subarray(start, end))
}

/**
 * Could this much text have been said in this recording? (2026-11-27 19:33, Menawer: "ChatGPT,
 * please confirm receipt of the document." arrived as his words; his phone had sent 3 s with 0.4 s
 * of sound, a tap or a breath.) Speech runs ~2.5–4 words and ~12–15 Arabic letters a second; text
 * at over twice that for the sound actually in the recording (within SPEECH_RANGE_DB of its
 * loudest) was made up by the transcriber, not heard. Short answers ("اي", "ok") always pass.
 */
export const MAX_WORDS_PER_S = 6
export const MAX_LETTERS_PER_S = 30
export function plausibleText(text: string, wav: Buffer): { ok: boolean; words: number; letters: number; voicedMs: number } {
  let voicedMs = 0
  try {
    const frames = levels(wav)
    voicedMs = voicedMs_(frames, Math.max(...frames))
  } catch {
    return { ...plausibleFor(text, 0), ok: true }
  }
  return plausibleFor(text, voicedMs)
}
/** The same for a recording that was measured somewhere else (a voice note's `heardMs`, from the phone). */
export function plausibleFor(text: string, voicedMs: number): { ok: boolean; words: number; letters: number; voicedMs: number } {
  const words = text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length
  const letters = (text.match(/[\p{L}\p{N}]/gu) ?? []).length
  const seconds = Math.max(0.1, voicedMs / 1000)
  const tooManyWords = words >= 4 && words / seconds > MAX_WORDS_PER_S
  const tooManyLetters = letters >= 20 && letters / seconds > MAX_LETTERS_PER_S
  return { ok: !(tooManyWords || tooManyLetters), words, letters, voicedMs }
}

/** The loudest 100 ms of a WAV (RMS, dBFS), or −160 for silence. */
export function loudestDb(wav: Buffer): number {
  return Math.max(...levels(wav))
}

/** How much of a recording (ms) is within SPEECH_RANGE_DB of his loudest speech. */
export function voicedMs(frames: number[], speechDb: number): number {
  return frames.filter((db) => db >= speechDb - SPEECH_RANGE_DB).length * HOP_MS
}
const voicedMs_ = voicedMs

/**
 * A piece arrived (it passed addSegment's checks): start its transcription. A repeated upload of the
 * same piece is ignored. False when it wasn't started.
 */
export function startPiece(id: string, index: number, wav: Buffer, transcriber: Transcriber, now = Date.now()): boolean {
  sweep(now)
  const t = turns.get(id) ?? { pieces: new Map<number, Piece>(), at: now }
  t.at = now
  turns.set(id, t)
  if (t.pieces.has(index)) return false
  let frames: number[]
  try {
    frames = levels(wav)
  } catch {
    return false
  }
  const context = (t.pieces.get(index - 1)?.text ?? '').slice(-CONTEXT_CHARS)
  const piece: Piece = { job: Promise.resolve(null), text: null, frames }
  piece.job = transcriber(wav, context).then(
    (r) => {
      piece.text = r.empty ? '' : r.text.trim()
      return r
    },
    (error) => {
      logger.warn({ turn: id.slice(0, 8), index, error: String((error as Error)?.message ?? error).slice(0, 160) }, 'transcription: a piece failed, the whole turn will be transcribed')
      return null
    }
  )
  t.pieces.set(index, piece)
  return true
}

export type LiveResult = PieceText & { pieces: number; skippedLast: boolean; dropped: number; lastDb: number; speechDb: number; lastVoicedMs: number }

/**
 * The turn was sent with `count` earlier pieces and this last recording: transcribe the last one,
 * wait for the others, put the text together. Null: use the whole-turn transcription instead.
 */
export async function finishTurn(id: string, count: number, last: Buffer, transcriber: Transcriber): Promise<LiveResult | null> {
  const t = turns.get(id)
  turns.delete(id)
  if (!t || count < 1) return null
  const earlier: Piece[] = []
  for (let i = 0; i < count; i++) {
    const p = t.pieces.get(i)
    if (!p) return null
    earlier.push(p)
  }
  let lastFrames: number[]
  try {
    lastFrames = levels(last)
  } catch {
    return null
  }
  const speechDb = Math.max(...earlier.flatMap((p) => p.frames))
  const lastVoicedMs = voicedMs(lastFrames, speechDb)
  const skippedLast = lastVoicedMs < MIN_VOICED_MS
  const context = (earlier[count - 1].text ?? '').slice(-CONTEXT_CHARS)
  const lastJob: Promise<PieceText | null> = skippedLast ? Promise.resolve({ text: '', empty: true }) : transcriber(last, context).catch(() => null)
  const results = await Promise.all([...earlier.map((p) => p.job), lastJob])
  if (results.some((r) => r === null)) return null
  // An earlier piece with no speech in it (noise the phone took for speech): its text is made up.
  const silent = earlier.map((p) => voicedMs(p.frames, speechDb) < MIN_VOICED_MS)
  const kept = (results as PieceText[]).filter((r, i) => !r.empty && !(i < count && silent[i]))
  const texts = kept.map((r) => r.text.trim()).filter(Boolean)
  const lastDb = Math.max(...lastFrames)
  return {
    text: texts.join(' '),
    empty: texts.length === 0,
    pieces: count + (skippedLast ? 0 : 1),
    skippedLast,
    dropped: silent.filter(Boolean).length,
    lastDb: Math.round(lastDb),
    speechDb: Math.round(speechDb),
    lastVoicedMs,
  }
}

/** For tests. */
export function resetLiveTranscription() {
  turns.clear()
}
