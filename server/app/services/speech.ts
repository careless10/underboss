import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import env from '#start/env'
import { noteBalanceHeader, openaiUpstream, requestHeaders } from '#services/relay'
import { applyReplacements, loadVocabulary } from '#services/vocabulary'
import { type NoCredit, isOwner, listeningLanguages, speakerNote, speaks, voiceStyle } from '#services/profile'
import { secret } from '#services/secrets'

/**
 * OpenAI speech: /v1/audio/transcriptions (speech-to-text) and /v1/audio/speech
 * (text-to-speech). Audio is passed through in memory and never written to disk here.
 * Model and voice names were checked against developers.openai.com on 2026-10-05.
 */


// Built-in voices for /v1/audio/speech with gpt-4o-mini-tts (tts-1 supports a subset).
export const VOICES = [
  'marin',
  'cedar',
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
] as const

const DEFAULT_TTS_INSTRUCTIONS =
  'Speak naturally and briskly, like a colleague giving a quick status update. ' +
  'Keep a calm, friendly tone. When the text is Arabic, use a natural Gulf Arabic accent; ' +
  'pronounce English technical terms in English.'

// Phrases Whisper-family models are known to invent from silence or noise.
const HALLUCINATIONS = [
  /^thank(s| you)( so much)? for watching/i,
  /^(please )?subscribe/i,
  /شكرا(ً)? (لكم )?(على|لل)مشاهدة/,
  /اشتركوا في القناة/,
  /ترجمة نانسي قنقر/,
  /^you$/i,
  /^\.+$/,
]

export class SpeechError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    /** Out of credit is the reason, and whose: the app then says so instead of "say it again". */
    readonly noCredit?: NoCredit
  ) {
    super(message)
  }
}

/** Is credit the reason an OpenAI request failed, and whose? The relay's own codes, or OpenAI's with the bridge's own key. A rate limit isn't. */
export function creditOf(status: number, error: { code?: unknown; type?: unknown } | undefined): NoCredit | undefined {
  const codes = [error?.code, error?.type].map(String)
  if (status === 402 && codes.includes('out_of_balance')) return 'own'
  return codes.some((c) => /^(upstream_credit|insufficient_quota|credit_balance_exhausted|billing_hard_limit_reached)$/.test(c)) ? 'service' : undefined
}

let cachedKey: string | null = null

export function openaiKey(): string {
  if (cachedKey) return cachedKey
  const fromEnv = secret('OPENAI_API_KEY')
  if (fromEnv) return (cachedKey = fromEnv)
  // op:// reference still resolving (or not configured): fall back to OPENAI_KEY_FILE.
  const file = (env.get('OPENAI_KEY_FILE') || '~/.claude/.env').replace(/^~/, os.homedir())
  try {
    const line = fs
      .readFileSync(path.resolve(file), 'utf8')
      .split('\n')
      .find((l) => /^\s*(export\s+)?OPENAI_API_KEY\s*=/.test(l))
    const value = line?.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '')
    if (value) return (cachedKey = value)
  } catch {}
  throw new SpeechError('No OpenAI API key configured (OPENAI_API_KEY or OPENAI_KEY_FILE).', 500)
}

export function speechConfig() {
  return {
    sttModel: env.get('OPENAI_STT_MODEL') || 'gpt-4o-mini-transcribe',
    sttLanguage: env.get('OPENAI_STT_LANGUAGE') || '',
    ttsModel: env.get('OPENAI_TTS_MODEL') || 'gpt-4o-mini-tts',
    ttsVoice: env.get('OPENAI_TTS_VOICE') || 'marin',
    ttsSpeed: env.get('OPENAI_TTS_SPEED') || 1,
    voices: VOICES,
  }
}

/**
 * Transcribe one recorded utterance. `vocabulary` (session names etc.) is passed as the
 * prompt so names and technical terms come out spelled the way the coordinator expects.
 * `context`: the words said just before this audio (a later piece of a Fake real-time turn,
 * live_transcription.ts); it goes last in the prompt, where the model reads it as what came before.
 */
export async function transcribe(
  audio: Buffer,
  filename: string,
  mime: string,
  vocabulary: string[] = [],
  context = ''
): Promise<{ text: string; empty: boolean }> {
  const cfg = speechConfig()
  const form = new FormData()
  form.append('file', new Blob([audio], { type: mime || 'audio/mp4' }), filename)
  form.append('model', cfg.sttModel)
  form.append('response_format', 'json')
  // Someone who speaks one language is only ever heard in it (services/profile.ts); his own bridge lets the model decide.
  const only = isOwner() ? undefined : listeningLanguages()
  if (cfg.sttLanguage) form.append('language', cfg.sttLanguage)
  else if (only?.length === 1) form.append('language', only[0])

  const before = context.trim() ? ` Just before: ${context.trim().slice(-200)}` : ''
  const prompt = transcriptionPrompt(vocabulary).slice(0, 1500 - before.length) + before
  form.append('prompt', prompt)

  const up = openaiUpstream(openaiKey) // OpenAI with the bridge's own key, or a paid relay (services/relay.ts)
  // One retry on a network error, a timeout or a 5xx (2026-11-29, Menawer: "the app keeps closing":
  // this Mac's internet stalled for seconds, the turn failed, and Fake real-time stopped).
  let res: Response | undefined
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(`${up.http}/audio/transcriptions`, {
        method: 'POST',
        headers: { ...up.headers, ...requestHeaders(up.viaRelay) },
        body: form,
        signal: AbortSignal.timeout(25_000),
      })
      if (res.status < 500 || attempt >= 1) break
      const why = creditOf(res.status, ((await res.clone().json().catch(() => null)) as any)?.error)
      if (why) break // asking again wouldn't help
    } catch (error) {
      if (attempt >= 1) throw error
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  if (up.viaRelay) noteBalanceHeader(res.headers)
  if (!res.ok) {
    const noCredit = creditOf(res.status, ((await res.clone().json().catch(() => null)) as any)?.error)
    throw new SpeechError(`Transcription failed (${res.status}): ${await errorText(res)}`, noCredit ? 424 : 500, noCredit) // not 502: Cloudflare puts its own page in place of that, and the app then says the computer is off
  }
  const data = (await res.json()) as { text?: string }
  const raw = (data.text ?? '').trim()
  return cleanTranscript(raw, prompt)
}

/** Any transcript, OpenAI's or Gemini's: empty when it's nothing, a known invention or the hints read back; his word fixes applied. */
export function cleanTranscript(raw: string, prompt: string): { text: string; empty: boolean } {
  const empty = raw.length < 2 || HALLUCINATIONS.some((re) => re.test(raw)) || echoesPrompt(raw, prompt)
  // Persian ی/ک for Arabic ي/ك (Gemini, 2026-12-03: «خلی»): he speaks only Kuwaiti Arabic and English. Not for someone
  // whose own language writes them (Persian, Urdu).
  const arabic = isOwner() || speaks('ar') ? raw.replace(/ی/g, 'ي').replace(/ک/g, 'ك') : raw
  return { text: applyReplacements(arabic, loadVocabulary().replacements), empty }
}

/**
 * The spelling hints sent with every recording. Names lead, since the model weights the
 * start of the prompt most: your vocabulary (Superwhisper), then live session names.
 */
export function transcriptionPrompt(sessionNames: string[] = []) {
  const { terms } = loadVocabulary()
  return [
    terms.length ? `Names and terms: ${terms.join(', ')}.` : '',
    sessionNames.length ? `Session names: ${sessionNames.join(', ')}.` : '',
    env.get('OPENAI_STT_PROMPT') ||
      `Voice commands for managing Claude Code sessions. ${speakerNote()} ` +
        'session, agent, deploy, branch, pull request, merge, backend, frontend, API, tests.',
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 1500)
}

/**
 * On non-speech audio (a chime, a cough) the model sometimes returns its own prompt as
 * the "transcript". Verified 2026-10-05 with gpt-4o-mini-transcribe. Treat that as silence.
 */
export function echoesPrompt(text: string, prompt: string) {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const t = norm(text)
  const p = norm(prompt)
  if (t.length < 12) return false
  if (p.includes(t) || t.includes(p.slice(0, 40))) return true
  const words = t.split(' ')
  if (words.length < 6) return false
  const vocab = new Set(p.split(' '))
  return words.filter((w) => vocab.has(w)).length / words.length > 0.8
}

// Small in-memory cache so a replay or retry of the same reply doesn't pay twice.
const ttsCache = new Map<string, Buffer>()
const TTS_CACHE_MAX = 40

export interface SpeakOptions {
  voice?: string
  speed?: number
}

/**
 * Generate speech. Returns either a cached buffer or a live stream from OpenAI that the
 * controller pipes straight to the phone, so playback can start before synthesis ends.
 */
export async function synthesize(
  text: string,
  opts: SpeakOptions = {}
): Promise<{ cached: Buffer } | { stream: ReadableStream<Uint8Array>; onDone: (buf: Buffer) => void }> {
  const cfg = speechConfig()
  const voice = opts.voice && (VOICES as readonly string[]).includes(opts.voice) ? opts.voice : cfg.ttsVoice
  const speed = Math.min(2, Math.max(0.5, opts.speed ?? cfg.ttsSpeed))
  const input = text.slice(0, 4000)
  const key = createHash('sha256').update(`${cfg.ttsModel}|${voice}|${speed}|${isOwner() ? '' : voiceStyle(input)}|${input}`).digest('hex')

  const hit = ttsCache.get(key)
  if (hit) return { cached: hit }

  const body: Record<string, unknown> = {
    model: cfg.ttsModel,
    voice,
    input,
    response_format: 'mp3',
  }
  if (speed !== 1) body.speed = speed
  if (!cfg.ttsModel.startsWith('tts-1')) {
    body.instructions =
      env.get('OPENAI_TTS_INSTRUCTIONS') ||
      (isOwner()
        ? DEFAULT_TTS_INSTRUCTIONS
        : `Speak naturally and briskly, like a colleague giving a quick status update, in a calm, friendly tone. ${voiceStyle(input)}`)
  }

  const up = openaiUpstream(openaiKey)
  const res = await fetch(`${up.http}/audio/speech`, {
    method: 'POST',
    headers: { ...up.headers, ...requestHeaders(up.viaRelay), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  if (up.viaRelay) noteBalanceHeader(res.headers)
  if (!res.ok || !res.body) throw new SpeechError(`Speech failed (${res.status}): ${await errorText(res)}`)

  return {
    stream: res.body,
    onDone: (buf) => {
      ttsCache.set(key, buf)
      if (ttsCache.size > TTS_CACHE_MAX) ttsCache.delete(ttsCache.keys().next().value!)
    },
  }
}

async function errorText(res: Response) {
  try {
    const data = (await res.json()) as any
    return String(data?.error?.message ?? JSON.stringify(data)).slice(0, 300)
  } catch {
    return res.statusText
  }
}
