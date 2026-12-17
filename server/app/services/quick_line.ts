import type { End } from '#services/ending'
import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import hub, { type HubEvent } from '#services/event_hub'
import { listAliases } from '#services/aliases'
import { spokenWordsRule } from '#services/spoken_words'
import { isOwner, languageName, languageNames, languageOf, speaks } from '#services/profile'
import { projectRoot } from '#services/paths'
import { personalize, userName } from '#services/user_name'
import { geminiUpstream, noteBalanceHeader, openaiUpstream, requestHeaders } from '#services/relay'
import { openaiKey, transcriptionPrompt } from '#services/speech'

/**
 * Trial (Settings › Fake real-time › quick reply; Menawer, 2026-12-02: "the moment I finish a
 * request, say a short line that fits what I asked, like «تمام، بلغت الكوردينيتر وناطر منه رد»,
 * then carry on"). One Gemini Flash-Lite call on his recording returns his words and that line
 * together: Kuwaiti if he spoke Arabic, English if he spoke English. It runs next to the usual
 * transcription, which still feeds Claude (nothing waits for this), and the line goes to the phone
 * as a `turn.quick` event. Both transcripts are logged side by side, so his real requests show
 * how Flash-Lite transcribes him (eval/stt-gemini-2026-12-02 is the controlled comparison).
 * Measured in that eval: about 1.3–1.6 s, about $0.0004 a request.
 */
export type QuickLine = {
  transcript: string
  named: string
  /** His words the model quoted for the session (for the log). */
  heard?: string
  /** The session in focus it was given (for the log). */
  focus?: string | null
  /** He was talking straight to a session (direct mode): the line sounds like that session, never a middleman. */
  direct?: boolean
  quick: string
  /** 'ar' | 'en' on his own bridge; a two-letter code on other people's; '' = unknown. */
  lang: string
  ms: number
  /** These words end the conversation (services/ending.ts): `quick` is then the farewell, and the phone stops after it. */
  end?: End
}

const MODEL = () => env.get('QUICK_LINE_MODEL') || 'gemini-3.5-flash-lite'
// Later than this the line would no longer feel like a reply, and his turn falls back to OpenAI.
// 120 of his real turns (2026-12-02): none failed, median 2.2 s, slowest 3.1 s.
const LIMIT_MS = 5000

const INSTRUCTION = (hints: string, context: Context, sessions: string[], fromText = false, lang: string = '') =>
  (isOwner() ? ownerTask(fromText, lang) : theirTask(fromText, lang)) +
  (context.direct ? directRule(context.direct, isOwner()) : '') +
  (context.lines.length
    ? personalize('The conversation just before this (oldest first), only to understand him; never repeat it:\n') +
      `${context.lines.map((l) => `- ${l}`).join('\n')}\n`
    : 'No conversation before this.\n') +
  `Session list: ${sessions.length ? sessions.join('; ') : 'none'}\n` +
  (context.direct ? `Direct mode: ${isOwner() ? 'he is' : 'they are'} talking straight to the session ${context.direct}.\n\n` : `Session in focus: ${context.focus ?? 'none'}\n\n`) +
  (fromText ? '' : `Spelling hints (use a hint only when that word is actually spoken): ${hints}`)

/**
 * Direct mode (Menawer, 17 Dec 2026: "when I talk to a session directly, the quick reply still says «I'll tell the session»; it
 * should sound like the session itself is answering, or neutral"): last in the instruction, so it overrides the hand-off rules.
 */
const directRule = (session: string, owner: boolean) =>
  `DIRECT MODE: ${owner ? 'he is' : 'they are'} talking straight to the session "${session}"; it hears the words and answers itself, nobody passes anything on. So "quick" sounds like that session heard ${owner ? 'him' : 'them'}, never like a middleman: never say you will tell, ask, message or pass anything on, and name no session or person. ` +
  (owner
    ? 'Arabic: «أبشر، لحظة», «تمام، شغال عليها» when he wants something done, «لحظة، أشوف» for a question. English: "On it", "One sec", "Let me check". '
    : 'Say it like "On it", "One sec" or "Let me check", in their language. ') +
  'The cases that return "" still return "".\n\n'

const ownerTask = (fromText: boolean, lang: string) =>
  'Menawer is talking by voice from his Underboss phone app. His words go to voice-coordinator (Claude), which relays them to ' +
  'his Claude Code sessions (the session list below) and does the real work. You give the fast first reply. ' +
  (fromText
    ? 'His words, as transcribed, are in the message. Fill in four things and return JSON.\n'
    : 'Fill in five things and return JSON.\n' +
      TRANSCRIPT_RULE) +
  RULES(fromText ? 'his words' : 'your transcript', fromText, lang === 'ar' || lang === 'en' ? lang : '')

/**
 * The same job for anyone else (2026-12-12): no Kuwaiti and none of Menawer's sessions, the line in the language they
 * spoke (`lang`, one of theirs, when the letters could tell). Patterns are in English; the model says them its own way.
 */
const theirTask = (fromText: boolean, lang: string) => {
  const spoken = languageNames()
  const inWhat = lang ? languageName(lang) : '"lang"'
  const arabic = lang.startsWith('ar') || (!lang && speaks('ar'))
  return (
    `${userName()} is talking by voice from their Underboss phone app. Their words go to a coordinator (Claude), which relays them to their Claude Code sessions (the session list below) and does the real work. You give the fast first reply. ` +
    (fromText ? 'Their words, as transcribed, are in the message. Return JSON.\n' : 'Return JSON.\n"transcript": their words exactly as spoken, word for word, in the language and script of each word; never translated.\n') +
    '"heard": the exact words where they say a session\'s name this time, copied letter for letter, or "" if they say none.\n' +
    '"named": the session "heard" refers to, written exactly as in the session list, or "". A person\'s name is not a session.\n' +
    `"lang": the two-letter code of the language most of their words this time are in${spoken && !lang ? ` (they speak ${spoken})` : ''}, or "none" when there are no real words.\n` +
    `"quick": said out loud the moment they stop: a short acknowledgement that they were understood and what happens next; the coordinator answers later. Write it in ${inWhat}, the natural everyday way a native speaker talks${arabic ? ' (Arabic as it is spoken there, in Arabic letters, never Standard Arabic)' : ''}. Decide what they are doing:\n` +
    (lang.startsWith('en') ? '' : '(The lines below are in English only to show what to say: say the same in that language.)\n') +
    '- They want a session or a person told, asked or messaged, or a session to do something: say only who it goes to, then stop; never the task, never their words back. "Okay, I\'ll tell <the session>", "Okay, I\'ll ask <the person>". Name a session only when it is "named", one they said this time; naming nobody ("tell him"): "Okay, I\'ll tell them" with no name, never the session in focus or the last update\'s; a name you can\'t match, or several: "Okay, passing it on".\n' +
    '- They ask about something or want something done: just "Okay, one sec"; add a few words on what only when they are clear words they said ("Okay, one sec, checking the invoice"), never a word you are not sure you heard. Name no session.\n' +
    '- Answering a question, agreeing, thanks, a greeting, talking to someone in the room, or half a sentence: return "".\n' +
    'Rules: names only from what they said this time. Unclear or garbled words: never repeat them, just "Okay, one sec". A statement, never a question; 3 to 10 everyday words; no emoji; never answer them, promise a result or make up facts.\n\n'
  )
}

const TRANSCRIPT_RULE =
  '"transcript": his words exactly as spoken, word for word. He speaks only Kuwaiti Arabic and English, often mixed in one ' +
  'sentence: write the Arabic in Arabic script the way it is said in Kuwaiti dialect (never rewrite it into Modern Standard ' +
  'Arabic, never translate), and English words and names in Latin letters as he said them. Never any other language or ' +
  'script: an unclear word is Kuwaiti Arabic or English, written in Arabic or Latin letters.\n'

/** What to fill in besides the transcript; `words`: where his words are (the recording's transcript, or the text). */
const RULES = (words: string, fromText: boolean, lang: 'ar' | 'en' | '' = '') =>
  `"heard": the exact words of ${words} where he says a session's name, copied letter for letter, or "" if he says ` +
  'no session name. The session in focus and the conversation do not count: only words he says this time.\n' +
  '"named": the session "heard" refers to, written exactly as in the session list below, or "" when "heard" is "". ' +
  'He says names loosely, in Arabic letters or by a nickname: "الفويس آب" or "voice app" is voice-app, "شوشو" or "شوط شوط" is ' +
  'sho6sho6-orchestrator, "فنان" is fannan-orchestrator. A person\'s name is not a session.\n' +
  '"quick": said out loud the moment he stops. Its only job is a short acknowledgement that he was understood and what ' +
  'happens next; the coordinator answers later. ' +
  'Clear beats detailed: a plain correct line is better than a specific wrong one. Decide what he is doing:\n' +
  '- He wants a session or a person told, asked or messaged, or a session to do something (قول لـ، قله، خل، خلي، اسأل، دز، ' +
  'طرّش، tell, ask, send). ' +
  'Say only who it goes to, then stop: never add the task, never repeat or translate his words or a message he dictates. ' +
  'A session: «تمام، بقول حق <the session>» or «Okay, I\'ll tell <the session>». ' +
  'A person (a message or question for someone, on WhatsApp, Discord or any other way; the person wins over WhatsApp or ' +
  'Discord): the person he named, never a session: «تمام، بسأل <the person>» for a question, «تمام، بطرّش حق <the person>» ' +
  'for a message, «تمام، بطرّشها لك» when it is for himself; English «Okay, I\'ll ask <the person>» or «Okay, I\'ll message ' +
  '<the person>». ' +
  'Which session: only "named", a session he said this time. He names nobody («قوله»، «خله يسوي»، "tell him"): ' +
  '«تمام، بقوله» or «Okay, I\'ll tell them», with no name: never the session in focus or the one the last update was about ' +
  '(17 Dec: a quarter of named lines named a session he never said). A name you cannot match to the session list or to a ' +
  'person, or several names: «تمام، بوصّلها» or «Okay, passing it on».\n' +
  '- Anything else he asks or wants (a question, a status check such as «فنان وين واقف؟», a correction such as "no, not ' +
  'X", a follow-up on the last answer such as "shorten it" or "in English", something for you to do such as opening a ' +
  'map): by default just «أبشر، لحظة» (English: «Okay, one sec»). Add a short topic only when it is two to four clear ' +
  'Arabic words he said, e.g. «أبشر، لحظة، بشوف الاشتراك»: never an English word, an app, product or session name, a number, ' +
  'or anything you are not sure you heard right; when in doubt, no topic. Name no session.\n' +
  '- Agreeing, saying he will do it himself, thanks, a greeting, talking to someone in the room, or half a sentence: ' +
  'return "".\n' +
  'Rules: use only names of people, sessions and things he said this time; the conversation below only tells you which ' +
  'session he is dealing with, never whose name to say. If his words are unclear or look garbled, do not ' +
  'repeat them: say «تمام، وصلت» or «أبشر، لحظة». Never say «زين»: he says «حاضر»، «أبشر» or «اللي تامر عليه». ' +
  'A statement, never a question; 3 to 10 everyday words; no greeting, no emoji; ' +
  'never answer him, promise a result or make up facts; it must read as one natural sentence. For "ar": casual Kuwaiti Arabic ' +
  'in Arabic script, session names too, the way he says them (fannan-orchestrator فنان، sho6sho6-orchestrator شوط شوط، ' +
  'meqnas-orchestrator مقناص، coolify كوليفاي، voice-app الفويس آب، secretary السكرتير، whatsapp ' +
  'الواتساب، discord الديسكورد; any other in Arabic letters), and every ' +
  'other word too: say an English word he used in Kuwaiti (saving → التوفير) or leave it out; no Latin letters in an Arabic ' +
  'line, and never «لـ» or «الـ» joined to an English word. For "en": plain casual English. For a short remark, return "" rather than a vague line.\n' +
  // 2026-12-06: «اسأل <someone>، قول <an English message>» was judged "mostly English" (the message he dictated) and got
  // an English line; 7 such turns since 4 Dec. From his typed-out words the bridge decides (langOf); from audio the model does.
  (lang
    ? `"lang": "${lang}" (decided from his words: write "quick" in ${lang === 'ar' ? 'Kuwaiti Arabic' : 'English'}).\n`
    : '"lang": the language of his own words to you, not of a message he dictates or quotes for someone else: "ar" when he ' +
      'says Arabic words beyond a few English terms, "en" only when he speaks English throughout.\n') +
  (spokenWordsRule() ? `${spokenWordsRule()}\n` : '') +
  (fromText
    ? 'If there are no real words, return "" for quick and "none" for lang.\n\n'
    : 'If the recording has no clear speech, return "" for transcript and quick, and "none" for lang.\n\n')

/**
 * What was said just before (Menawer, 2026-12-02 22:07: with only his recording it guessed
 * "secretary" and "fannan orchestrator" while he was on another project; "give it a sensible amount of
 * context"): his last words and the coordinator's replies, each with the session it was about, and
 * the session in focus (the one he picked, or the last reply's). The last CONTEXT_LINES of them,
 * however old (22:40: "he often closes Fake real-time and continues an hour later, so go by message
 * count, not time"). Kept in storage/quick-context.json, so a restart or deploy doesn't lose them,
 * and the event hub's other events can't push them out. Tests keep them in memory only (they share
 * storage/ with the live bridge).
 */
export type Context = { lines: string[]; focus: string | null; direct?: string | null }
const CONTEXT_LINES = 10
/**
 * Each line whole (Menawer, 2026-12-04: the 300-character cut "causes problems, especially with my own words";
 * send his full words and the full replies). Only a safety net on the total: past CONTEXT_TOTAL_CHARS the oldest
 * lines are dropped whole, never cut (speed, and the paid relay refuses a request over 40,000 characters).
 */
const CONTEXT_TOTAL_CHARS = 12_000
const clip = (t: string) =>
  t
    .replace(/\[\[[^\]]*\]\]/g, ' ') // [[link: …]] / [[media: …]] lines
    .replace(/^(\s*\[[^\]]{1,80}\]\s*)+/, '') // [direct: …] / [target: …] tags
    .replace(/\s+/g, ' ')
    .trim()
/** The last CONTEXT_LINES lines, then the oldest dropped whole while they total more than CONTEXT_TOTAL_CHARS (the newest always stays). */
function lastLines(lines: string[]) {
  const kept = lines.slice(-CONTEXT_LINES)
  let total = kept.reduce((n, l) => n + l.length, 0)
  while (kept.length > 1 && total > CONTEXT_TOTAL_CHARS) total -= kept.shift()!.length
  return kept
}
/** One event as a context line (his words, or a reply and the session it was about); null for anything else. */
function lineFor(e: HubEvent): { line: string; focus?: string } | null {
  if (e.type === 'turn.queued') {
    const t = clip(e.text)
    return t ? { line: `${userName()}: ${t}` } : null
  }
  if (e.type !== 'turn.completed') return null
  const t = clip(e.text)
  const target = e.target && e.target !== 'none' ? e.target : undefined
  if (!t) return target ? { line: '', focus: target } : null
  return { line: `Coordinator${target ? ` (about ${target}${e.origin === 'peer' ? ', passing on its message' : ''})` : ''}: ${t}`, focus: target }
}
/** The context in a list of events (tests, and catching up with the hub). */
export function contextFrom(events: HubEvent[], start: Context = { lines: [], focus: null }): Context {
  let { lines, focus } = start
  for (const e of events) {
    const l = lineFor(e)
    if (!l) continue
    if (l.line) lines = lastLines([...lines, l.line])
    if (l.focus) focus = l.focus
  }
  return { lines, focus }
}

const contextFile = () => path.join(projectRoot(), 'storage', 'quick-context.json')
const persist = process.env.NODE_ENV !== 'test'
let kept: (Context & { at: number }) | null = null
function keptContext() {
  if (kept) return kept
  let saved: Context & { at: number } = { lines: [], focus: null, at: 0 }
  if (persist) {
    try {
      const j = JSON.parse(fs.readFileSync(contextFile(), 'utf8'))
      if (Array.isArray(j.lines)) saved = { lines: lastLines(j.lines.filter((x: unknown) => typeof x === 'string')), focus: typeof j.focus === 'string' ? j.focus : null, at: Number(j.at) || 0 }
    } catch {}
  }
  // What happened since it was last saved, and before this module was first loaded (the hub's replay window).
  const newer = hub.since(0).filter((e) => e.at > saved.at)
  kept = { ...contextFrom(newer, saved), at: Date.now() }
  hub.on('event', (e: HubEvent) => {
    if (!lineFor(e)) return
    kept = { ...contextFrom([e], keptContext()), at: e.at }
    save()
  })
  save()
  return kept
}
let saveTimer: ReturnType<typeof setTimeout> | null = null
function save() {
  if (!persist || saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      fs.mkdirSync(path.dirname(contextFile()), { recursive: true })
      fs.writeFileSync(contextFile(), JSON.stringify(kept), { mode: 0o600 })
    } catch (error) {
      logger.warn({ err: (error as Error).message }, 'quick line: context not saved')
    }
  }, 1000)
}

/** `direct`: the session he is talking straight to (direct mode), which is also the one in focus. */
export function recentContext(direct: string | null = null): Context {
  const { lines, focus } = keptContext()
  return { lines, focus: direct || focus, direct: direct || null }
}

/** Other people's: any language, decided before the line is written (written after it, a French request got an English line). */
const langFirst = <T extends { properties: Record<string, unknown> }>(s: T, lang: unknown) => {
  const { lang: _enum, quick, ...rest } = s.properties
  return { ...s, properties: { ...rest, lang, quick }, ...('required' in s ? { required: [...Object.keys(rest), 'lang', 'quick'] } : {}) }
}
const schema = () => (isOwner() ? SCHEMA : { ...langFirst(SCHEMA, { type: 'STRING' }), propertyOrdering: ['transcript', 'heard', 'named', 'lang', 'quick'] })
const textSchema = () => (isOwner() ? TEXT_SCHEMA : langFirst(TEXT_SCHEMA, { type: 'string' }))
const SCHEMA = {
  type: 'OBJECT',
  properties: { transcript: { type: 'STRING' }, heard: { type: 'STRING' }, named: { type: 'STRING' }, quick: { type: 'STRING' }, lang: { type: 'STRING', enum: ['ar', 'en', 'none'] } },
  required: ['transcript', 'heard', 'named', 'quick', 'lang'],
  // "heard" and "named" before "quick": it decides who he asked for, quoting his words, before writing the line
  // (2026-12-02 23:30: he said "voice app" and the line still named fannan-orchestrator, the session in focus;
  // without the quote it filled "named" with the session in focus).
  propertyOrdering: ['transcript', 'heard', 'named', 'quick', 'lang'],
}

/**
 * Who hears Fake real-time. OpenAI by default: its transcription (live pieces while he talks), then the quick line written
 * by an OpenAI text model from that transcript (`quickLineFromText`). Menawer, 2026-12-03 01:20, after an hour of Gemini
 * alone (two of his turns lost as "no speech", names garbled): "use openai to generate quick reply … good old stt only".
 * `HANDSFREE_STT=gemini` brings back the single Gemini call for transcript and line (`quickLine`, OpenAI only as fallback).
 */
export function geminiTranscribesHandsFree() {
  return env.get('HANDSFREE_STT') === 'gemini' && Boolean(geminiUpstream())
}

/** On for every Fake real-time turn the phone marks `quick=1` (Menawer, 2026-12-02: "simply on, no toggle"); QUICK_LINE=off turns it off on the bridge. */
export function quickLineAvailable() {
  return env.get('QUICK_LINE') !== 'off'
}

/** How long the coordinator's turn waits for the line after his transcript is ready (Flash-Lite took 0.8–2 s from the upload, the transcript ~0.6 s). */
export const QUICK_WAIT_MS = 1500

/**
 * His plan (2026-12-02): the coordinator learns what the phone is saying to him at once, so its
 * real answer carries on from it instead of repeating it (the same opener twice). Added after his words.
 */
export function alreadySaid(line: string) {
  return `[already said to him: «${line}»]`
}

/** The live sessions, each with the names he gave it out loud (storage/aliases.json): "fannan-orchestrator (also: منسق فنان)". */
export function sessionList(names: string[]) {
  const aliases = listAliases()
  return names.map((n) => {
    const also = aliases.filter((a) => a.session === n).map((a) => a.alias)
    return also.length ? `${n} (also: ${also.join(', ')})` : n
  })
}

/** The session he named, only when the words quoted for it really are in the transcript (for the log). */
export function namedSession(out: any, sessionNames: string[]) {
  const heard = String(out.heard ?? '').trim()
  const named = String(out.named ?? '')
  return heard && String(out.transcript ?? '').includes(heard) && sessionNames.includes(named) ? named : ''
}

/** His recording (a WAV) → his words and the quick line; null if Gemini can't be reached, fails or is too slow. */
export async function quickLine(wav: Buffer, sessionNames: string[] = [], context: Context = { lines: [], focus: null }): Promise<QuickLine | null> {
  const up = geminiUpstream()
  if (!up) return null
  const t0 = Date.now()
  try {
    const res = await fetch(`${up.http}/v1beta/models/${MODEL()}:generateContent`, {
      method: 'POST',
      headers: { ...up.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ inline_data: { mime_type: 'audio/wav', data: wav.toString('base64') } }, { text: INSTRUCTION(transcriptionPrompt(sessionNames), context, sessionList(sessionNames)) }] }],
        generationConfig: {
          temperature: 0, // it's his transcript too now: the most likely words, every time
          maxOutputTokens: 512,
          thinkingConfig: { thinkingLevel: 'minimal' },
          responseMimeType: 'application/json',
          responseSchema: schema(),
        },
      }),
      signal: AbortSignal.timeout(LIMIT_MS),
    })
    if (!res.ok) {
      const body = await res.text()
      logger.warn({ status: res.status, body: body.slice(0, 300), model: MODEL() }, 'quick line: Gemini refused')
      return null
    }
    const j: any = await res.json()
    const raw = (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('')
    const out = JSON.parse(raw)
    const transcript = String(out.transcript ?? '').trim()
    return { transcript, ...pick(out, sessionNames, context), ...(context.direct ? { direct: true } : {}), ms: Date.now() - t0 }
  } catch (err) {
    logger.warn({ err: (err as Error).message?.slice(0, 200), ms: Date.now() - t0 }, 'quick line: failed')
    return null
  }
}

export const TEXT_MODEL = () => env.get('QUICK_LINE_OPENAI_MODEL') || 'gpt-5.4-mini'
const TEXT_SCHEMA = {
  type: 'object',
  properties: { heard: { type: 'string' }, named: { type: 'string' }, quick: { type: 'string' }, lang: { type: 'string', enum: ['ar', 'en', 'none'] } },
  required: ['heard', 'named', 'quick', 'lang'],
  additionalProperties: false,
}

/**
 * The quick line from his transcribed words (OpenAI's transcript), by an OpenAI text model: same rules, context and
 * session list as the Gemini call, no audio. gpt-5.4-mini with no reasoning answered in about 0.65 s (2026-12-03).
 * Null if it fails or takes over 4 s: then nothing is said and the coordinator's answer comes as usual.
 */
export async function quickLineFromText(text: string, sessionNames: string[] = [], context: Context = { lines: [], focus: null }): Promise<QuickLine | null> {
  const t0 = Date.now()
  const lang = isOwner() ? langOf(text) : (languageOf(text) ?? '')
  try {
    const up = openaiUpstream(openaiKey)
    const model = TEXT_MODEL()
    const res = await fetch(`${up.http}/chat/completions`, {
      method: 'POST',
      headers: { ...up.headers, ...requestHeaders(up.viaRelay), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: INSTRUCTION('', context, sessionList(sessionNames), true, lang) },
          { role: 'user', content: text },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'quick_line', strict: true, schema: textSchema() } },
        max_completion_tokens: 300,
        ...(/^gpt-5/.test(model) ? { reasoning_effort: 'none' } : { temperature: 0 }),
      }),
      signal: AbortSignal.timeout(4000),
    })
    if (up.viaRelay) noteBalanceHeader(res.headers)
    if (!res.ok) {
      const body = await res.text()
      logger.warn({ status: res.status, body: body.slice(0, 300), model }, 'quick line: OpenAI refused')
      return null
    }
    const j: any = await res.json()
    const out = JSON.parse(j.choices?.[0]?.message?.content ?? '{}')
    // The language is the bridge's (langOf): a line the model wrote in the other one is dropped by pick().
    return { transcript: text, ...pick({ ...out, transcript: text, lang: lang || out.lang }, sessionNames, context), focus: context.focus, ...(context.direct ? { direct: true } : {}), ms: Date.now() - t0 }
  } catch (err) {
    logger.warn({ err: (err as Error).message?.slice(0, 200), ms: Date.now() - t0 }, 'quick line: OpenAI failed')
    return null
  }
}

/** The named session, line and language from a model's JSON, with the line checked (same for Gemini and OpenAI). */
function pick(out: any, sessionNames: string[], context: Context = { lines: [], focus: null }) {
  const raw = cleanLine(String(out.quick ?? ''))
  const named = namedSession(out, sessionNames)
  let quick = guardLine(raw, {
    lang: String(out.lang ?? '').slice(0, 2).toLowerCase(),
    direct: context.direct ?? null,
    named,
    words: String(out.transcript ?? ''),
    sessionNames,
  })
  if (!isOwner()) {
    const lang = String(out.lang ?? '').slice(0, 2).toLowerCase()
    // In another language than they spoke, by its letters: not said.
    const spoken = languageOf(String(out.transcript ?? ''))
    const written = quick ? languageOf(quick) : null
    if (spoken && written && spoken.slice(0, 2) !== written.slice(0, 2)) quick = ''
    return { named, heard: String(out.heard ?? '').trim(), quick, lang: lang === 'no' ? '' : lang }
  }
  const lang: QuickLine['lang'] = out.lang === 'ar' || out.lang === 'en' ? out.lang : ''
  // A line in the other language than he spoke (seen 2026-12-03: "Okay, one sec" after Arabic): not said.
  if ((lang === 'ar' && !/[\u0600-\u06FF]/.test(quick)) || (lang === 'en' && /[\u0600-\u06FF]/.test(quick))) quick = ''
  return { named, heard: String(out.heard ?? '').trim(), quick, lang }
}

/** How he says the usual sessions out loud (the same names the rules above give the model). */
const SPOKEN: Record<string, string> = {
  fannan: 'فنان',
  sho6sho6: 'شوط شوط',
  meqnas: 'مقناص',
  coolify: 'كوليفاي',
  'voice-app': 'الفويس آب',
  secretary: 'السكرتير',
  whatsapp: 'الواتساب',
  discord: 'الديسكورد',
}
/** The ways a session can be said: its name, with spaces, without "-orchestrator", his nicknames, the Arabic above. */
function spokenForms(session: string): string[] {
  const base = session.replace(/-orchestrator(-\d+)?$/i, '')
  const forms = new Set([session, session.replace(/-/g, ' '), base, base.replace(/-/g, ' ')])
  for (const [k, ar] of Object.entries(SPOKEN)) if (base.toLowerCase() === k || base.toLowerCase().startsWith(`${k}-`)) forms.add(ar)
  for (const a of listAliases()) if (a.session === session) forms.add(a.alias)
  return [...forms].filter((x) => x.trim().length >= 3)
}
const said = (text: string, form: string) => {
  const t = text.toLowerCase()
  const f = form.toLowerCase()
  return /[a-z0-9]/.test(f) ? new RegExp(`(^|[^a-z0-9])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(t) : t.includes(f)
}
const HANDOFF = /(بقول|بقوله|بقولها|بوصّل|بوصل|بطرّش|بطرش|بسأل|أسأل|\b(tell|ask|message|send|pass(ing)? it on)\b)/i
const PLAIN: Record<string, string> = { ar: 'أبشر، لحظة', en: 'Okay, one sec' }
const UNNAMED: Record<string, string> = { ar: 'تمام، بقوله', en: "Okay, I'll tell them" }

/**
 * The line checked after the model (17 Dec 2026, from 1,483 of his real turns: docs/quick-replies-review.md), so these can't
 * slip through whatever the model writes:
 *  - direct mode: no hand-off and no session's name; the session itself is answering, so a plain wait instead;
 *  - a session he didn't say this time (the model took the one in focus or guessed: a quarter of named lines): the
 *    hand-off without a name, «تمام، بقوله»;
 *  - English letters inside an Arabic line (misheard or English words said back): only its wait part, «أبشر، لحظة»;
 *  - hyphens in an Arabic line become spaces.
 * '' when nothing fits a language without a set wording (other people's languages).
 */
export function guardLine(quick: string, o: { lang: string; direct: string | null; named: string; words: string; sessionNames: string[] }): string {
  if (!quick) return quick
  const arabic = /[\u0600-\u06FF]/.test(quick)
  const lang = arabic ? 'ar' : o.lang === 'ar' ? 'ar' : o.lang
  const q = arabic ? quick.replace(/(?<=\S)-(?=\S)/g, ' ') : quick
  const mentioned = o.sessionNames.filter((s) => spokenForms(s).some((f) => said(q, f)))
  if (o.direct) return HANDOFF.test(q) || mentioned.length ? (PLAIN[lang] ?? '') : q
  // A name two sessions share («فنان» for fannan-orchestrator and fannan-demo) counts for the one he named.
  const namedForms = o.named ? spokenForms(o.named) : []
  const guessed = mentioned.filter(
    (s) =>
      s !== o.named &&
      !spokenForms(s).some((f) => said(o.words, f)) &&
      !spokenForms(s).filter((f) => said(q, f)).every((f) => namedForms.includes(f))
  )
  if (guessed.length) return HANDOFF.test(q) ? (UNNAMED[lang] ?? '') : (PLAIN[lang] ?? '')
  if (arabic && /[A-Za-z]/.test(q)) {
    const head = q.split('،').slice(0, 2).join('،').trim()
    if (!/[A-Za-z]/.test(head) && !HANDOFF.test(head)) return head
    return HANDOFF.test(q) ? UNNAMED.ar : PLAIN.ar
  }
  return q
}

/**
 * The language of his words: Arabic when he says two or more Arabic words (or only Arabic), English when there are Latin
 * words and at most one Arabic word, '' with neither. He speaks Kuwaiti Arabic with English terms, and often dictates an
 * English message inside an Arabic request («اسأل <someone>، قول <an English message>»): the line follows his own words, in Arabic.
 */
export function langOf(text: string): 'ar' | 'en' | '' {
  const arabic = text.match(/[\u0600-\u06FF]+/g)?.length ?? 0
  const latin = text.match(/[A-Za-z]+/g)?.length ?? 0
  if (arabic >= 2 || (arabic === 1 && latin === 0)) return 'ar'
  return latin ? 'en' : ''
}

/** One short spoken line: no quotes or markup, nothing long (a model that answered instead is dropped). */
export function cleanLine(s: string) {
  const t = s
    .replace(/[*_`#"“”«»]+/g, '')
    .replace(/([A-Za-z0-9])-(?=[A-Za-z0-9])/g, '$1 ') // session names are said with spaces
    .replace(/\s+/g, ' ')
    .trim()
  if (!t || t.split(' ').length > 18 || t.length > 140) return ''
  // A template's placeholder said as a word («بقول حق الشخص», seen 2026-12-06): not said.
  if (/[<>]|الشخص|the person|the session/i.test(t)) return ''
  return t
}
