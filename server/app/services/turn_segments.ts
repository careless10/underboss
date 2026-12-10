import { concatPcm, encodeWav16k, parseWav, resampleTo16k, smartTurn, smartTurnAvailable } from '#services/smart_turn'

/**
 * Smart Turn v3 for Fake real-time (Menawer, 2026-11-23: "test and implement Smart Turn v3 in Fake
 * real-time turn detection"). The phone cuts its recording at each short pause and uploads the
 * piece (`POST /api/turns/:id/segment`); the bridge keeps the turn's pieces in memory (never on
 * disk, gone after 3 minutes), asks Smart Turn whether he has finished (it reads the last 8 s), and
 * when the turn is sent (`POST /api/turns` with `segments`), joins the pieces into one 16 kHz WAV
 * for the transcription. The phone's own pause rule (his 1–5 s setting) stays the fallback.
 */
const RATE = 16_000
const TTL_MS = 3 * 60_000
const MAX_SAMPLES = RATE * 120 // a turn is capped at 90 s on the phone; 2 min here
const MAX_PIECES = 200

type Turn = { parts: Map<number, Float32Array>; samples: number; at: number }
const turns = new Map<string, Turn>()

export class SegmentError extends Error {
  constructor(
    message: string,
    public status = 400,
    public missing: number[] = []
  ) {
    super(message)
  }
}

function sweep(now = Date.now()) {
  for (const [id, t] of turns) if (now - t.at > TTL_MS) turns.delete(id)
}

function toPcm16k(wav: Buffer): Float32Array {
  let parsed: ReturnType<typeof parseWav>
  try {
    parsed = parseWav(wav)
  } catch (error) {
    throw new SegmentError(`Not a WAV recording: ${(error as Error).message}`)
  }
  return resampleTo16k(parsed.pcm, parsed.sampleRate)
}

export type SegmentResult = {
  /** null when the model isn't on this computer (the phone then uses its pause rule only) */
  complete: boolean | null
  probability: number | null
  ms: number
  /** seconds of his turn held so far */
  seconds: number
}

/** Adds one piece of a turn and asks Smart Turn about the turn up to it. A repeated upload of a piece is ignored. */
export async function addSegment(id: string, index: number, wav: Buffer, now = Date.now()): Promise<SegmentResult> {
  sweep(now)
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_PIECES) throw new SegmentError('Bad piece number')
  const pcm = toPcm16k(wav)
  const t = turns.get(id) ?? { parts: new Map(), samples: 0, at: now }
  if (!t.parts.has(index)) {
    if (t.samples + pcm.length > MAX_SAMPLES) throw new SegmentError('Turn too long', 413)
    t.parts.set(index, pcm)
    t.samples += pcm.length
  }
  t.at = now
  turns.set(id, t)
  const seconds = Math.round((t.samples / RATE) * 10) / 10
  if (!smartTurnAvailable()) return { complete: null, probability: null, ms: 0, seconds }
  // the turn as he said it up to this pause: the pieces before this one that have arrived, in order
  const upTo: Float32Array[] = []
  for (let i = 0; i <= index; i++) {
    const p = t.parts.get(i)
    if (p) upTo.push(p)
  }
  const r = await smartTurn(concatPcm(upTo))
  return { complete: r.complete, probability: r.probability, ms: r.ms, seconds }
}

/**
 * The whole turn as one 16 kHz WAV: the `count` earlier pieces plus the last recording. Throws a
 * 409 SegmentError listing the pieces that never arrived (the phone uploads them again and retries).
 */
export function joinTurn(id: string, count: number, last: Buffer): Buffer<ArrayBuffer> {
  if (!Number.isSafeInteger(count) || count < 0 || count >= MAX_PIECES) throw new SegmentError('Bad piece count')
  const t = turns.get(id)
  const missing: number[] = []
  for (let i = 0; i < count; i++) if (!t?.parts.has(i)) missing.push(i)
  if (missing.length) throw new SegmentError('Some pieces of this turn never arrived', 409, missing)
  const parts: Float32Array[] = []
  for (let i = 0; i < count; i++) parts.push(t!.parts.get(i)!)
  parts.push(toPcm16k(last))
  turns.delete(id)
  return encodeWav16k(concatPcm(parts))
}

/** For tests. */
export function resetSegments() {
  turns.clear()
}
