import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { projectRoot } from '#services/paths'
import { parseWav, resampleTo16k, smartTurnRuntimeAvailable } from '#services/smart_turn'

/**
 * Is there a human voice in this recording at all? (2026-11-28, Menawer: "You are ChatGPT, a large
 * language model trained by OpenAI." reached the coordinator as his words. The recording held only
 * quiet background on his Bluetooth mic, loudest -28 dB against -9 for his voice, and OpenAI's
 * transcription filled it with that. The checks from 2026-11-27 compare a recording with itself,
 * so pure background passed them.) Silero VAD v5 (snakers4/silero-vad v5.1.2, MIT, 2.3 MB,
 * `node bin/get-silero-vad.mjs` → storage/models/) on the same onnxruntime-node as Smart Turn: a
 * speech probability for every 32 ms, whatever the loudness. A recording with under MIN_SPEECH_MS
 * of speech isn't sent for transcription (turns_controller wavTranscriber).
 *
 * Fails open: no model, an Intel Node, or an error → null, and the recording is transcribed as before.
 */
const MODEL_NAME = 'silero_vad.onnx'
const FRAME = 512 // 32 ms at 16 kHz, what v5 takes
const CONTEXT = 64 // v5 reads each frame with the 64 samples before it (the official OnnxWrapper)
export const VAD_THRESHOLD = 0.5
export const MIN_SPEECH_MS = 250

type Tensor = { data: Float32Array | BigInt64Array }
type Session = { run: (feeds: Record<string, unknown>) => Promise<Record<string, Tensor>> }
type Ort = { InferenceSession: { create: (p: string, o?: object) => Promise<Session> }; Tensor: new (type: string, data: unknown, dims: number[]) => unknown }

export const vadModelPath = () => process.env.VAD_MODEL || path.join(projectRoot(), 'storage', 'models', MODEL_NAME)

let loading: Promise<{ ort: Ort; s: Session }> | null = null
let broken = false

export function vadAvailable() {
  return !broken && smartTurnRuntimeAvailable() && fs.existsSync(vadModelPath())
}

function session() {
  if (loading) return loading
  loading = (async () => {
    const mod = await import('onnxruntime-node')
    const ort = ((mod as { default?: Ort }).default ?? mod) as Ort
    const s = await ort.InferenceSession.create(vadModelPath(), { executionMode: 'sequential', intraOpNumThreads: 1, interOpNumThreads: 1 })
    return { ort, s }
  })()
  loading.catch((error) => {
    broken = true
    loading = null
    logger.warn({ error: String((error as Error)?.message ?? error).slice(0, 160) }, 'speech vad: could not load the model, recordings are transcribed unchecked')
  })
  return loading
}

/**
 * Speech in 16 kHz mono audio, ms (32 ms per frame at or over VAD_THRESHOLD). With `enoughMs` it
 * stops as soon as that much is found: "is there speech?" costs a moment on real speech.
 */
export async function speechMs(pcm: Float32Array, enoughMs = Infinity): Promise<number> {
  const { ort, s } = await session()
  let state: unknown = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128])
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), [])
  let context = new Float32Array(CONTEXT)
  let speech = 0
  for (let i = 0; i + FRAME <= pcm.length; i += FRAME) {
    const x = new Float32Array(CONTEXT + FRAME)
    x.set(context, 0)
    x.set(pcm.subarray(i, i + FRAME), CONTEXT)
    const out = await s.run({ input: new ort.Tensor('float32', x, [1, CONTEXT + FRAME]), state, sr })
    state = out.stateN
    context = pcm.slice(i + FRAME - CONTEXT, i + FRAME)
    if ((out.output.data as Float32Array)[0] >= VAD_THRESHOLD) {
      speech += 32
      if (speech >= enoughMs) break
    }
  }
  return speech
}

/** Speech in a WAV recording (any rate), or null when it can't be checked (then transcribe it anyway). */
export async function speechInWav(wav: Buffer, enoughMs = MIN_SPEECH_MS): Promise<{ speechMs: number; seconds: number } | null> {
  if (!vadAvailable()) return null
  try {
    const { pcm, sampleRate } = parseWav(wav)
    const x = sampleRate === 16000 ? pcm : resampleTo16k(pcm, sampleRate)
    return { speechMs: await speechMs(x, enoughMs), seconds: Math.round((x.length / 16000) * 10) / 10 }
  } catch (error) {
    logger.warn({ error: String((error as Error)?.message ?? error).slice(0, 160) }, 'speech vad: check failed, transcribing anyway')
    return null
  }
}
