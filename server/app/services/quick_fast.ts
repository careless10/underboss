import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { projectRoot } from '#services/paths'
import { DIALECTS, dialectOf, geminiTtsEnabled, isArabic, speakable } from '#services/gemini_tts'
import { LIVEG_VOICES } from '#services/liveg'
import { getStream, readStream, registerStream, startStream } from '#services/tts_stream'

/**
 * Faster quick replies in Fake real-time (Menawer by voice, 2026-12-09: "make it feel as fast as ChatGPT's voice", then
 * "draft the quick line and its voice while I'm still talking", behind a switch, build only). Measured on his 241 turns
 * of 7–9 Dec: the quick line's first sound came 6.0 s after he stopped (his 3 s pause, then 2.5 s of Gemini making the
 * voice after the phone got the line), and 54 of 131 lines were exact repeats («أبشر، لحظة» 24 times).
 *
 * Here: the line's voice is made on the bridge the moment the line is written (during his pause, or while he talks for
 * a draft), as the same streamed MP3 the answers use (tts_stream.ts), and a finished one is kept by its words, voice and
 * dialect, so a repeated line starts at once. live_stt.ts drafts while he talks and decides which line goes; the phone
 * plays `audio` from turn.quick instead of asking for the voice itself.
 *
 * Off: QUICK_FAST=off (all of it; the phone then makes the voice as before). The phone's switch (Settings › Fake
 * real-time · fast quick replies) decides per run: without it the phone never asks for any of this.
 */
export const fastQuickEnabled = () => env.get('QUICK_FAST') !== 'off'
/** Drafting while he talks only (the voice made at the pause and the cache stay): QUICK_DRAFT=off. */
export const quickDraftEnabled = () => fastQuickEnabled() && env.get('QUICK_DRAFT') !== 'off'

/** The phone's voice and dialect for this run (null voice: the bridge's default, as for /api/tts/stream). */
export type Voicing = { voice: string | null; dialect: string | null }
/** A line whose voice is being made (or was): `started` gives the link once there's sound, null if it failed. */
export type PreparedLine = {
  key: string
  text: string
  started: Promise<string | null>
  cached: boolean
  at: number
}
export type Preparer = (text: string, voicing: Voicing) => PreparedLine | null

// ---------------------------------------------------------------------------- what a line says
const norm = (s: string) =>
  s
    .replace(/[ً-ْـ]/g, '') // harakat and tatweel: «بطرّش» and «بطرش» are the same word
    .replace(/[«»"']/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()

/**
 * What a quick line says, ignoring wording: `silent`, `pass:<who>` (it goes to a session or a person), `send-it`,
 * `deliver` (to someone not matched), `wait` or `wait:<topic>` («أبشر، لحظة، بشوف فنان»), else the words themselves.
 * The lines follow a few patterns (quick_line.ts RULES), so this is enough to tell a draft that still fits.
 */
export function lineKind(quick: string, named = ''): string {
  const q = norm(quick)
  if (!q) return 'silent'
  if (named.trim()) return `pass:${named.trim().toLowerCase()}`
  const pass =
    q.match(/(?:بقول حق|بقول لـ?|بسأل|بطرش حق|بكلم)\s*([^،,.!?؟]+)/) ??
    q.match(/i'?ll (?:ask|tell|message|let) ([^,.!?]+?)(?: know)?(?:[,.!?]|$)/)
  if (pass) return `pass:${pass[1].trim()}`
  if (/بطرشها|بطرشه|i'?ll send it/.test(q)) return 'send-it'
  if (/بوصلها|بوصله|pass(?:ing)? it on/.test(q)) return 'deliver'
  const wait = q.match(/(?:لحظة|ثواني|ثانية|one sec(?:ond)?|a moment|just a sec)[،,]?\s*(.*)$/)
  if (wait) {
    const topic = wait[1]
      .replace(/^(?:بشوف|بشيك على|بشيك|بتأكد من|checking|let me check|i'?ll check)\s*/, '')
      .trim()
    return topic ? `wait:${topic}` : 'wait'
  }
  return `text:${q}`
}

type Line = { quick: string; named?: string; lang?: string }
/**
 * A draft (written from his words so far) may stand in for the final line when it says the same thing: the same
 * person or session, the same kind of line. A plain "one moment" fits any "one moment, checking X". A draft never
 * decides whether to speak: a silent final line stays silent. Tested on 200 of his turns (2026-12-09): the line from
 * all but his last 4 words said the same as the final one in 67% (the writer agrees with itself in 82%).
 */
export function draftFits(draft: Line, final: Line): boolean {
  if (!draft.quick?.trim() || !final.quick?.trim()) return false
  if ((draft.lang ?? '') !== (final.lang ?? '')) return false
  if (norm(draft.quick) === norm(final.quick)) return true
  const d = lineKind(draft.quick, draft.named)
  const f = lineKind(final.quick, final.named)
  return d === f || (d === 'wait' && f.startsWith('wait'))
}

// ---------------------------------------------------------------------------- the voice, made once
const persist = process.env.NODE_ENV !== 'test' // tests share storage/ with the live bridge
const dir = () => path.join(projectRoot(), 'storage', 'quick-audio')
const MEM_MAX = 200
const DISK_MAX = 600
const memory = new Map<string, Buffer>() // finished MP3s, most recent last
const making = new Map<string, PreparedLine>() // asked in the last few minutes (a draft and the final share one)
const MAKING_MS = 5 * 60_000

function remember(key: string, mp3: Buffer) {
  memory.delete(key)
  memory.set(key, mp3)
  while (memory.size > MEM_MAX) memory.delete(memory.keys().next().value!)
}

function cached(key: string): Buffer | null {
  const m = memory.get(key)
  if (m) return m
  if (!persist) return null
  try {
    const b = fs.readFileSync(path.join(dir(), `${key}.mp3`)) // our own folder (never a session's path)
    remember(key, b)
    return b
  } catch {
    return null
  }
}

function keepOnDisk(key: string, mp3: Buffer) {
  if (!persist) return
  try {
    fs.mkdirSync(dir(), { recursive: true })
    fs.writeFileSync(path.join(dir(), `${key}.mp3`), mp3, { mode: 0o600 })
    const files = fs.readdirSync(dir()).filter((f) => f.endsWith('.mp3'))
    if (files.length > DISK_MAX) {
      const byAge = files
        .map((f) => ({ f, t: fs.statSync(path.join(dir(), f)).mtimeMs }))
        .sort((a, b) => a.t - b.t)
      for (const { f } of byAge.slice(0, files.length - DISK_MAX))
        fs.rmSync(path.join(dir(), f), { force: true })
    }
  } catch (error) {
    logger.warn({ err: (error as Error).message }, 'quick voice: not kept')
  }
}

/** The finished stream, kept for next time (only whole, error-free ones). */
async function keepWhenDone(key: string, id: string) {
  const s = getStream(id)
  if (!s) return
  const parts: Buffer[] = []
  for await (const c of readStream(s)) parts.push(c)
  if (s.error || !s.done) return
  const mp3 = Buffer.concat(parts)
  if (mp3.length < 1500) return
  remember(key, mp3)
  keepOnDisk(key, mp3)
}

function voiceOf(v: Voicing) {
  return v.voice && (LIVEG_VOICES as readonly string[]).includes(v.voice)
    ? v.voice
    : env.get('LIVEG_VOICE') || 'Charon'
}

/**
 * Starts the line's voice (or finds it made): the same voice, dialect and name swaps the phone's own request would
 * use (speech_controller.ttsStream). null when off or Gemini isn't available (the phone then makes it).
 */
export const prepareLine: Preparer = (text, voicing) => {
  if (!fastQuickEnabled() || !geminiTtsEnabled() || !text.trim()) return null
  const voice = voiceOf(voicing)
  const style = isArabic(text) ? DIALECTS[dialectOf(voicing.dialect)] : undefined
  const key = crypto
    .createHash('sha1')
    .update(`q1|${voice}|${style ?? ''}|${speakable(text)}`)
    .digest('hex')
  const now = Date.now()
  for (const [k, p] of making) if (now - p.at > MAKING_MS) making.delete(k)
  const had = making.get(key)
  if (had) return had
  const mp3 = cached(key)
  const started: Promise<string | null> = mp3
    ? Promise.resolve(`/api/tts/stream/${registerStream(mp3)}`)
    : startStream(text, voice, style).then(
        ({ id }) => {
          void keepWhenDone(key, id).catch(() => {})
          return `/api/tts/stream/${id}`
        },
        (error) => {
          logger.warn({ err: (error as Error).message, chars: text.length }, 'quick voice failed')
          making.delete(key) // next time it's tried again
          return null
        }
      )
  const p: PreparedLine = { key, text, started, cached: Boolean(mp3), at: now }
  making.set(key, p)
  return p
}

/**
 * The line's link once it has sound (waits at most `waitMs`), still served: a stream older than tts_stream's KEEP_MS,
 * or pushed out by newer ones, is served again from the kept MP3 (else null: the phone makes the voice).
 */
export async function linkFor(p: PreparedLine, waitMs: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const link = await Promise.race([
    p.started,
    new Promise<null>((r) => {
      timer = setTimeout(() => r(null), waitMs)
    }),
  ])
  clearTimeout(timer)
  if (!link) return null
  if (getStream(link.slice(link.lastIndexOf('/') + 1))) return link
  const mp3 = cached(p.key)
  return mp3 ? `/api/tts/stream/${registerStream(mp3)}` : null
}

/** Tests: forget what was made (`keepMade`: only the recent asks, so the next ask finds the kept MP3). */
export function resetQuickVoices(keepMade = false) {
  if (!keepMade) memory.clear()
  making.clear()
}
