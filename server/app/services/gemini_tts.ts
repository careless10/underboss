import { createHash } from 'node:crypto'
import env from '#start/env'
import { isOwner, voiceStyle } from '#services/profile'
import { geminiUpstream, noteBalanceHeader, requestHeaders } from '#services/relay'
import { applySpokenWords, spokenWords } from '#services/spoken_words'
import { SpeechError } from '#services/speech'

/**
 * Gemini text-to-speech for Tap mode and hands-free (2026-11-18): Menawer found OpenAI's voice
 * slow and robotic next to Gemini Live's. Same Gemini key as the Live call, and the same voice names
 * (the phone sends the one its calls use), so it sounds like the call.
 *
 * Only the reply's own words are sent. Any instruction in front of them ("Say in a Kuwaiti accent:",
 * "بلهجة كويتية:") is read out loud by these models, and `systemInstruction` is refused ("Developer
 * instruction is not enabled for this model"). The coordinator already answers in Kuwaiti, so the
 * words carry the accent. Tested on gemini-3.8-flash-tts: about 3–4 s to make a two-sentence reply.
 * Flash-lite made the same reply twice as long, and these models can't stream.
 */

// Host and key come from geminiUpstream(): Google with the bridge's own key, or a paid relay (services/relay.ts).
const cache = new Map<string, Buffer>()
const CACHE_MAX = 40

export function geminiTtsEnabled() {
  return (env.get('TAP_TTS') ?? 'gemini') === 'gemini' && Boolean(geminiUpstream())
}

/**
 * Names the speech models say wrong, written the way he says them. Gemini TTS has no per-word
 * pronunciation setting, so the text is swapped (Menawer, 2026-12-01: Sho6sho6 came out as "shoot
 * shoot" or "شي شي"; it's «شوط شوط»). Links are already gone, so a domain like sho6sho6.com is safe.
 */
const SAY_AS: [RegExp, string][] = [
  [/sho6[\s-]*sho6/gi, 'شوط شوط'],
  [/شطشط/g, 'شوط شوط'],
  // Dhai, his product (mydhai.com), is «ضي» (2026-12-04); not inside a longer word such as mydhai
  [/(?<![\p{L}\p{N}])dhai(?![\p{L}\p{N}])/giu, 'ضي'],
]
export function sayNamesRight(text: string) {
  if (!isOwner()) return text // his names, his words
  // then his own words said his way (coordinator/SPOKEN_WORDS.md: «وصّلته», «طرّشته» …)
  return applySpokenWords(SAY_AS.reduce((t, [re, say]) => t.replace(re, say), text), spokenWords())
}

/** What a reply looks like read aloud: no links, markdown or emoji to spell out, names as he says them. */
export function speakable(text: string) {
  return sayNamesRight(text.replace(/https?:\/\/\S+/g, ''))
    .replace(/[*_`#>|]+/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** The reply as a WAV file (24 kHz mono, as Gemini returns it). */
export async function geminiSpeech(text: string, voice: string): Promise<Buffer> {
  const up = geminiUpstream()
  if (!up) throw new SpeechError('Gemini key not available on the bridge', 503)
  const model = env.get('GEMINI_TTS_MODEL') || 'gemini-3.8-flash-tts'
  const input = speakable(text).slice(0, 3000)
  if (!input) throw new SpeechError('Nothing to say', 400)
  const id = createHash('sha256').update(`${model}|${voice}|${input}`).digest('hex')
  const hit = cache.get(id)
  if (hit) return hit

  const res = await fetch(`${up.http}/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { ...up.headers, ...requestHeaders(up.viaRelay), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: input }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      },
    }),
    signal: AbortSignal.timeout(45_000),
  })
  if (up.viaRelay) noteBalanceHeader(res.headers)
  if (!res.ok) {
    let detail = res.statusText
    try {
      detail = String(((await res.json()) as any)?.error?.message ?? detail).slice(0, 300)
    } catch {}
    throw new SpeechError(`Gemini speech failed (${res.status}): ${detail}`)
  }
  const data = (await res.json()) as any
  const part = data?.candidates?.[0]?.content?.parts?.find((p: any) => p?.inlineData?.data)
  if (!part) throw new SpeechError('Gemini speech returned no audio')
  let audio = Buffer.from(part.inlineData.data, 'base64')
  // It answers with a whole WAV file today; raw PCM ("audio/L16;rate=24000") gets a header.
  if (audio.subarray(0, 4).toString('ascii') !== 'RIFF') {
    const rate = Number(/rate=(\d+)/.exec(String(part.inlineData.mimeType))?.[1] ?? 24000)
    audio = Buffer.concat([wavHeader(audio.length, rate), audio])
  }
  cache.set(id, audio)
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!)
  return audio
}

/**
 * The accent for Arabic answers (Menawer, 2026-11-21: Fake real-time "sometimes sounds Kuwaiti and
 * sometimes Lebanese"). With only the words to go on, the model guessed the dialect from the wording,
 * and neutral or formal Arabic drifted. Now the dialect goes in the unspoken `style` field
 * (`geminiStyledSpeech`); he picks it in the app's Settings next to the voice, and the bridge uses
 * Kuwaiti when an app build doesn't say (`TTS_DIALECT` in server/.env changes that default).
 * Measured: about 1 s slower than plain speech (5.1 vs 4.0 s for a two-sentence reply).
 */
export const DIALECTS = {
  kuwaiti: 'Speaks Kuwaiti Arabic with a natural Kuwaiti (Gulf) accent, relaxed and conversational.',
  gulf: 'Speaks Gulf Arabic with a natural Khaleeji accent, relaxed and conversational.',
  saudi: 'Speaks Saudi Arabic with a natural Najdi accent, relaxed and conversational.',
  egyptian: 'Speaks Egyptian Arabic with a natural Cairo accent, relaxed and conversational.',
  levantine: 'Speaks Levantine Arabic with a natural Lebanese-Syrian accent, relaxed and conversational.',
  msa: 'Speaks clear Modern Standard Arabic in a neutral, conversational tone.',
} as const
export type Dialect = keyof typeof DIALECTS
export function dialectOf(asked: unknown): Dialect {
  const fallback = (process.env.TTS_DIALECT ?? 'kuwaiti') as Dialect
  const d = String(asked ?? '') as Dialect
  return d in DIALECTS ? d : fallback in DIALECTS ? fallback : 'kuwaiti'
}
/** Only Arabic needs a dialect; English text is spoken as it is. */
export const isArabic = (text: string) => /[\u0600-\u06FF]/.test(text)
/**
 * The unspoken style an answer is read with: his own bridge, his dialect for Arabic and nothing for English. On anyone
 * else's the accent comes from their languages (services/profile.ts), English too: with no style at all a friend's English
 * answers came out Russian-accented (2026-12-12).
 */
export const styleOf = (text: string, dialect: unknown): string | undefined =>
  isOwner() ? (isArabic(text) ? DIALECTS[dialectOf(dialect)] : undefined) : voiceStyle(text)

/**
 * Speech with a delivery that isn't read aloud (2026-11-19, for the phone's waiting and ready words):
 * Gemini 3.8 TTS's Interactions API takes the style as a `speech_metadata` annotation ("muttering
 * to himself, busy mid-task") and treats `text` strictly as the transcript, which may hold English
 * vocal tags in angle brackets (`<sigh>`, `<breath>`, `<short pause>`). generateContent has no
 * such field: there, any style words are spoken. Cached like `geminiSpeech` (same text and style).
 */
export async function geminiStyledSpeech(text: string, voice: string, style?: string): Promise<Buffer> {
  const up = geminiUpstream()
  if (!up) throw new SpeechError('Gemini key not available on the bridge', 503)
  const model = env.get('GEMINI_TTS_MODEL') || 'gemini-3.8-flash-tts'
  const transcript = text.trim().slice(0, 3000)
  if (!transcript) throw new SpeechError('Nothing to say', 400)
  const id = createHash('sha256').update(`${model}|${voice}|${style ?? ''}|${transcript}`).digest('hex')
  const hit = cache.get(id)
  if (hit) return hit
  const res = await fetch(`${up.http}/v1beta/interactions`, {
    method: 'POST',
    headers: { ...up.headers, ...requestHeaders(up.viaRelay), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      input: [
        {
          type: 'user_input',
          content: [{ type: 'text', text: transcript, ...(style ? { annotations: [{ type: 'speech_metadata', style: style.slice(0, 300) }] } : {}) }],
        },
      ],
      response_format: { type: 'audio', mime_type: 'audio/wav' },
      generation_config: { speech_config: [{ voice }] },
    }),
    signal: AbortSignal.timeout(60_000),
  })
  if (up.viaRelay) noteBalanceHeader(res.headers)
  if (!res.ok) {
    let detail = res.statusText
    try {
      detail = String(((await res.json()) as any)?.error?.message ?? detail).slice(0, 300)
    } catch {}
    throw new SpeechError(`Gemini speech failed (${res.status}): ${detail}`)
  }
  const data = (await res.json()) as any
  const audioItems = (data?.steps ?? [])
    .filter((s: any) => s?.type === 'model_output')
    .flatMap((s: any) => s?.content ?? [])
    .filter((c: any) => c?.type === 'audio' && c?.data)
  const last = audioItems.at(-1) ?? data?.output_audio
  if (!last?.data) throw new SpeechError('Gemini speech returned no audio')
  let audio = Buffer.from(last.data, 'base64')
  if (audio.subarray(0, 4).toString('ascii') !== 'RIFF') audio = Buffer.concat([wavHeader(audio.length, 24000), audio])
  cache.set(id, audio)
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!)
  return audio
}

export function wavHeader(bytes: number, rate: number) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + bytes, 4)
  h.write('WAVE', 8)
  h.write('fmt ', 12)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(bytes, 40)
  return h
}
