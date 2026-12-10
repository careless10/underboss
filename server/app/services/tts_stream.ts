import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { geminiUpstream, noteBalanceHeader, requestHeaders } from '#services/relay'
import { SpeechError } from '#services/speech'
import { speakable } from '#services/gemini_tts'

/**
 * Streamed Gemini speech for Fake real-time and Tap (built 2026-11-29; Menawer: answers made in
 * pieces changed tone sentence to sentence, and one piece made him wait for the whole audio).
 * The whole reply is ONE Gemini request (one tone), streamed: Gemini sends raw 24 kHz PCM as it
 * speaks (measured: first audio after ~0.9 s plain, ~2.4 s with the dialect style; a 16 s answer
 * done in 4.5–7 s), ffmpeg turns it into MP3 frames as they come, and the phone's player reads
 * `GET /api/tts/stream/:id` while it's still being made (iOS plays a growing MP3 like a radio
 * stream; WAV it won't start until the whole file is there).
 *
 * `POST /api/tts/stream` starts it and answers once the first MP3 bytes exist (so the phone's waiting
 * beat runs until there's sound), or fails before any audio (the phone then asks for the old whole
 * file). The id is random and only given to a signed-in phone; the GET sits outside the auth group
 * because the player can't send the cookie (like /api/media's signed links). A stream can be read
 * more than once (the player may probe it) until it expires.
 */

type Stream = {
  id: string
  chunks: Buffer[]
  bytes: number
  done: boolean
  error?: string
  waiters: Set<() => void>
  created: number
  proc?: ChildProcessWithoutNullStreams
  abort: AbortController
}
const streams = new Map<string, Stream>()
const KEEP_MS = 10 * 60_000 // session updates are made on arrival and may wait for a quiet moment
const MAX_STREAMS = 40 // was 20; quick lines drafted while he talks add a few per turn (quick_fast.ts)
const FIRST_SOUND_MS = 20_000

function sweep() {
  const now = Date.now()
  for (const [id, s] of streams) if (now - s.created > KEEP_MS) drop(id)
  while (streams.size > MAX_STREAMS) drop(streams.keys().next().value!)
}
function drop(id: string) {
  const s = streams.get(id)
  if (!s) return
  streams.delete(id)
  s.abort.abort()
  try {
    s.proc?.kill('SIGKILL')
  } catch {}
  wake(s)
}
function wake(s: Stream) {
  for (const w of s.waiters) w()
  s.waiters.clear()
}

export function getStream(id: string) {
  return streams.get(id)
}

/** A finished MP3 (a quick line's voice made before, quick_fast.ts) served like a stream: the same GET, a new random id. */
export function registerStream(mp3: Buffer): string {
  sweep()
  const s: Stream = {
    id: crypto.randomBytes(16).toString('hex'),
    chunks: [mp3],
    bytes: mp3.length,
    done: true,
    waiters: new Set(),
    created: Date.now(),
    abort: new AbortController(),
  }
  streams.set(s.id, s)
  return s.id
}

/** The stream's MP3 from the start, then live until it's finished (or dropped). */
export async function* readStream(s: Stream, signal?: AbortSignal): AsyncGenerator<Buffer> {
  let i = 0
  while (!signal?.aborted) {
    while (i < s.chunks.length) yield s.chunks[i++]
    if (s.done || !streams.has(s.id)) return
    await new Promise<void>((resolve) => s.waiters.add(resolve))
  }
}

/** Pulls `data:` JSON events out of an SSE body. */
async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const dec = new TextDecoder()
  let buf = ''
  for await (const chunk of body as any as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, '\n')
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const ev = buf.slice(0, i)
      buf = buf.slice(i + 2)
      const data = ev
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('')
      if (!data || data === '[DONE]') continue
      try {
        yield JSON.parse(data)
      } catch {}
    }
  }
}

/**
 * Raw PCM out of one streamed audio item. Gemini marks its speech with C2PA content credentials,
 * and in the stream they come inside the audio items:
 *  - the first Interactions item is a small WAV whose `data` chunk is followed by a `C2PA` chunk;
 *  - some later raw `audio/l16` items start with an ID3v2 tag (a GEOB frame, "application/c2pa",
 *    ~7.7 KB) before their samples.
 * Fed to ffmpeg as sound, each was a loud "tshh" at the start of a chunk (build 92, 2026-11-30;
 * Menawer: "every streamed chunk is preceded by a short scratchy noise, like a crackling mic").
 * Only the WAV's `data` chunk is kept (its declared length), and ID3 tags are skipped.
 */
export function pcmOf(b64: string): Buffer {
  let b = Buffer.from(b64, 'base64')
  if (
    b.subarray(0, 4).toString('latin1') === 'RIFF' &&
    b.subarray(8, 12).toString('latin1') === 'WAVE'
  ) {
    let o = 12
    while (o + 8 <= b.length) {
      const id = b.subarray(o, o + 4).toString('latin1')
      const size = b.readUInt32LE(o + 4)
      if (id === 'data') {
        const end = size && size !== 0xffffffff ? Math.min(b.length, o + 8 + size) : b.length
        return b.subarray(o + 8, end)
      }
      o += 8 + size + (size % 2)
    }
    return Buffer.alloc(0)
  }
  while (b.length >= 10 && b.subarray(0, 3).toString('latin1') === 'ID3') {
    // ID3v2: "ID3", version (2), flags (1, 0x10 = a 10-byte footer), size (4 bytes, 7 bits each)
    const size =
      ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f)
    b = b.subarray(Math.min(b.length, 10 + size + (b[5] & 0x10 ? 10 : 0)))
  }
  return b
}

/** Gemini's streamed speech as raw 24 kHz 16-bit mono PCM chunks. `style` (the dialect) goes through the Interactions API, unspoken. */
async function* geminiPcm(
  text: string,
  voice: string,
  style: string | undefined,
  signal: AbortSignal
): AsyncGenerator<Buffer> {
  const up = geminiUpstream()
  if (!up) throw new SpeechError('Gemini key not available on the bridge', 503)
  const model = env.get('GEMINI_TTS_MODEL') || 'gemini-3.8-flash-tts'
  const headers = {
    ...up.headers,
    ...requestHeaders(up.viaRelay),
    'Content-Type': 'application/json',
  }
  const res = style
    ? await fetch(`${up.http}/v1beta/interactions?alt=sse`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          stream: true,
          input: [
            {
              type: 'user_input',
              content: [
                {
                  type: 'text',
                  text,
                  annotations: [{ type: 'speech_metadata', style: style.slice(0, 300) }],
                },
              ],
            },
          ],
          response_format: { type: 'audio', mime_type: 'audio/wav' },
          generation_config: { speech_config: [{ voice }] },
        }),
        signal,
      })
    : await fetch(`${up.http}/v1beta/models/${model}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          contents: [{ parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
        }),
        signal,
      })
  if (up.viaRelay) noteBalanceHeader(res.headers)
  if (!res.ok || !res.body) {
    let detail = res.statusText
    try {
      detail = String(((await res.json()) as any)?.error?.message ?? detail).slice(0, 300)
    } catch {}
    throw new SpeechError(`Gemini speech stream failed (${res.status}): ${detail}`)
  }
  for await (const j of sseEvents(res.body)) {
    if (style) {
      const d = j?.delta
      if (j?.event_type === 'step.delta' && d?.type === 'audio' && typeof d.data === 'string')
        yield pcmOf(d.data)
      if (j?.event_type === 'error' || j?.error)
        throw new SpeechError(
          `Gemini speech stream error: ${String(j?.error?.message ?? 'unknown').slice(0, 200)}`
        )
    } else {
      for (const p of j?.candidates?.[0]?.content?.parts ?? [])
        if (p?.inlineData?.data) yield pcmOf(p.inlineData.data)
      if (j?.error)
        throw new SpeechError(
          `Gemini speech stream error: ${String(j.error.message ?? 'unknown').slice(0, 200)}`
        )
    }
  }
}

/**
 * Starts a streamed answer; resolves once its first MP3 bytes exist, rejects if it fails before any
 * sound (with a dialect style, it tries plain speech once before giving up).
 */
export async function startStream(
  rawText: string,
  voice: string,
  style?: string
): Promise<{ id: string; engine: string }> {
  sweep()
  const text = speakable(rawText).slice(0, 3000)
  if (!text) throw new SpeechError('Nothing to say', 400)
  const s: Stream = {
    id: crypto.randomBytes(16).toString('hex'),
    chunks: [],
    bytes: 0,
    done: false,
    waiters: new Set(),
    created: Date.now(),
    abort: new AbortController(),
  }
  streams.set(s.id, s)
  const t0 = Date.now()
  let engine = style ? 'gemini-styled' : 'gemini'
  let firstPcmMs: number | undefined
  let firstMp3Ms: number | undefined
  let pcmBytes = 0

  const proc = spawn('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-f',
    's16le',
    '-ar',
    '24000',
    '-ac',
    '1',
    '-i',
    'pipe:0',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '64k',
    '-f',
    'mp3',
    '-flush_packets',
    '1',
    'pipe:1',
  ])
  s.proc = proc
  let firstSound!: () => void
  let failed!: (e: Error) => void
  const started = new Promise<void>((resolve, reject) => {
    firstSound = resolve
    failed = reject
  })
  proc.stdout.on('data', (c: Buffer) => {
    if (firstMp3Ms === undefined) {
      firstMp3Ms = Date.now() - t0
      firstSound()
    }
    s.chunks.push(c)
    s.bytes += c.length
    wake(s)
  })
  proc.stderr.on('data', () => {})
  proc.stdin.on('error', () => {}) // ffmpeg gone (dropped): the write loop stops on the abort
  proc.on('error', (e) => {
    s.error = `ffmpeg: ${e.message}`
    failed(new SpeechError(s.error))
  })
  proc.on('close', () => {
    s.done = true
    wake(s)
    if (firstMp3Ms === undefined) failed(new SpeechError(s.error ?? 'No audio came back'))
    logger.info(
      {
        chars: text.length,
        engine,
        firstPcmMs,
        firstMp3Ms,
        ms: Date.now() - t0,
        audioS: Math.round((pcmBytes / 48_000) * 10) / 10,
        kb: Math.round(s.bytes / 1024),
        error: s.error,
      },
      'tts: streamed'
    )
  })

  const pump = async () => {
    const attempts: (string | undefined)[] = style ? [style, undefined] : [undefined]
    for (const [n, st] of attempts.entries()) {
      let carry: Buffer = Buffer.alloc(0)
      try {
        for await (const piece of geminiPcm(text, voice, st, s.abort.signal)) {
          // whole 16-bit samples only: an odd byte waits for the next item, so the samples never slip
          const all = carry.length ? Buffer.concat([carry, piece]) : piece
          const pcm = all.length % 2 ? all.subarray(0, all.length - 1) : all
          carry = all.length % 2 ? all.subarray(all.length - 1) : Buffer.alloc(0)
          if (!pcm.length) continue
          if (firstPcmMs === undefined) firstPcmMs = Date.now() - t0
          pcmBytes += pcm.length
          if (s.abort.signal.aborted) break
          if (!proc.stdin.write(pcm))
            await new Promise<void>((r) => {
              proc.stdin.once('drain', () => r())
              s.abort.signal.addEventListener('abort', () => r(), { once: true }) // ffmpeg killed: never drains
            })
        }
        break
      } catch (error) {
        if (s.abort.signal.aborted) break
        if (pcmBytes === 0 && n < attempts.length - 1) {
          logger.warn(
            { err: (error as Error).message },
            'gemini styled tts stream failed, trying plain'
          )
          engine = 'gemini (styled failed)'
          continue
        }
        s.error = (error as Error).message.slice(0, 200) // mid-answer: what was said so far still plays
        break
      }
    }
    try {
      proc.stdin.end()
    } catch {}
  }
  void pump()

  const timer = setTimeout(() => failed(new SpeechError('No sound within 20 s')), FIRST_SOUND_MS)
  try {
    await started
    return { id: s.id, engine }
  } catch (error) {
    drop(s.id)
    throw error
  } finally {
    clearTimeout(timer)
  }
}
