import type { QuickLine } from '#services/quick_line'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { isOwner, languageName, languageNames, languageOf, languages } from '#services/profile'
import { notifyPrefs, nativeStatus } from '#services/push'
import { noteBalanceHeader, openaiUpstream, requestHeaders } from '#services/relay'
import { openaiKey } from '#services/speech'
import { personalize, userName } from '#services/user_name'

/**
 * "مع السلامة" and "call me back" end a Voice conversation (Menawer by voice, 2026-12-13: "when I say goodbye or call me
 * later, it doesn't end the call any more"). Pro (Gemini Live) has the voice's own `end_call` tool for this since October;
 * Voice (Fake real-time) never had anything, and he moved to it around 2 December, so it "stopped working" then.
 *
 * Why a check of its own and not one more field of the quick line: the line's prompt stays as it is, and ending someone's
 * conversation by mistake is worse than a clumsy line, so this gets its own rules and its own tests. It costs nothing on
 * most turns: `mightEnd` looks for a word that could mean it first (about one turn in ten for him).
 *
 * Who does what: the bridge decides and arms the call-back; `turn.quick` carries the farewell and `end`; the phone says it
 * and stops (useHandsFree.ts), unless the person talks on. Only phones that send `ends` are asked about (an older app would
 * say goodbye and go on listening). Off: VOICE_ENDINGS=off.
 */
export type End = 'goodbye' | 'call_back'
export type Ending = { end: End; line: string; lang: string; ms: number; by: 'model' | 'words' }
type Verdict = { end: End | null; lang: string; say: string; by: 'model' | 'words'; words?: string; to?: string; ms: number }

export const endingsEnabled = () => env.get('VOICE_ENDINGS') !== 'off'

/** Arabic without harakat and letter variants, Latin in small letters, no punctuation. */
const plain = (s: string) =>
  s
    .toLowerCase()
    .replace(/[ً-ْٰـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

// A whole word (JavaScript's \b doesn't know Arabic letters).
const word = (alternatives: string) => new RegExp(`(?:^| )(?:${alternatives})(?= |$)`, 'u')
const AR_HINT = word(
  [
    '(?:ب|و|ف|ال)?السلامه', 'سلامه', 'سلام', '(?:ال)?باي', 'امان الله', 'في ?مان ?الله', 'فمان', 'تصبح(?:ين|ون)? علي', 'اشوفك(?:م)?', 'نشوفك',
    '(?:و|ف|ب)?(?:ب|ا|ت|ي|ن)?دق(?:ي|وا|و|لي|ق)?', '(?:و|ف)?(?:ب|ا|ت|ي|ن)?تصل(?:ي|وا|و)?', 'رن(?:ي)?', 'ترن', 'خابرني', 'تخابرني', 'كول',
    '(?:و|ف)?(?:ت|ي)?كلم(?:ني|يني|وني)', '(?:ب|ا|ن)كلمك(?:م)?', '(?:ب|ا|ن)تكلم', '(?:ب|ا|خ)?خليك(?:م)?', '(?:ب|ا|ن|ت|ي)?سكر(?:ي|ها|وا)?', 'قفل', 'اترك(?:ك|كم)?', 'ارد لك', '(?:ب|ا)ردلك', '(?:ب|ا)رد لك',
  ].join('|')
)
const EN_HINT =
  /\b(bye|goodbye|good ?night|see (you|ya)|later|talk (to you|soon)|take care|call me|ring me|phone me|call(ing)? (me )?back|give me a (call|ring|buzz)|(hang|hung|hanging) up|end (the|this) (call|conversation)|(gotta|got to|have to|need to) go|im (off|leaving|done)|ciao)\b/

/**
 * Could these words end a conversation at all? Generous: the model decides. Other languages than Arabic and English have
 * no word list here, so someone who speaks one is asked about on every turn (or who hasn't said what they speak yet).
 */
export function mightEnd(text: string): boolean {
  const t = plain(text)
  if (!t) return false
  if (AR_HINT.test(t) || EN_HINT.test(t)) return true
  if (isOwner()) return false
  return !languages().length || languages().some((l) => !/^(ar|en)\b/.test(l)) || !/^(ar|en)\b/.test(languageOf(text) ?? '')
}

/** Nothing but a goodbye or a "call me back": for when the model can't be reached. */
const LEAD = '(?:(?:يلا|زين|تمام|اوكي|اوك|خلاص|عيل|شكرا|مشكور|ممتاز|ok|okay|alright|right|great|thanks|thank you|well|so) )*'
const TAIL = '(?: (?:شكرا|مشكور|زين|تمام|اوكي|لو سمحت|please|then|for now|ok|okay|thanks|thank you|underboss|اندربوس))*'
const ONLY_BYE = new RegExp(`^${LEAD}(?:مع السلامه|(?:يلا )?باي(?: باي)?|في امان الله|فمان الله|تصبح علي خير|bye(?: bye)?|goodbye|good night|see you(?: later| soon)?|talk to you later)${TAIL}$`, 'u')
const ONLY_CALL = new RegExp(
  `^${LEAD}(?:(?:اتصل فيني|اتصل علي|دق علي|كلمني)(?: (?:بعدين|عقب|(?:لما|لين|لي|اذا|عقب ما|اول ما) (?:ت|ي)?خلص(?:ت|وا|ون)?))|call me (?:back|later|(?:when|once) (?:youre|you are|its|it is) (?:done|ready|finished)))${TAIL}$`,
  'u'
)
export function endingByWords(text: string): End | null {
  const t = plain(text)
  return ONLY_BYE.test(t) ? 'goodbye' : ONLY_CALL.test(t) ? 'call_back' : null
}

const RULES = () =>
  `Menawer is in a hands-free voice conversation with Underboss, the assistant on his phone, which keeps listening until someone ends it. From the words he just said, decide whether he is ending THIS conversation now. His words come from speech recognition, so a word may be slightly wrong.\n` +
  'Return JSON:\n' +
  '"words": the exact words that say he is leaving or wants to be phoned later, copied letter for letter, or "".\n' +
  '"to": who he says "words" to: "underboss"; "someone_else" (a person beside him, or on another phone); "dictated" (part of a message or text to be written or sent to someone, or how he wants one worded); "about" (he is talking about goodbyes, calls or this feature, not doing it: what he asked for earlier, why it did or did not happen, how it should work, a question, an example); "none" when "words" is "".\n' +
  '"end": one of\n' +
  '- "call_back": he asks Underboss, now, to phone him later, so he is leaving: "call me later", "call me back", "call me when it\'s done", "call me if anyone needs me", «اتصل فيني بعدين», «دق علي لي خلصت», «تدق علي إذا لقيت شي», «كلمني لي خلصت». Also when it closes a request, whatever the request is: "tell them to fix it, and call me when they\'re done". The words right after "call me" say when, they are not a message.\n' +
  '- "goodbye": a clear goodbye to Underboss at the end of what he says, or he says he is hanging up or asks to end the call now: «مع السلامة», «يلا باي», "bye", "good night", "talk to you later", «بكلمك بعدين», «خلاص بسكر المكالمة», "hang up".\n' +
  '- "no": everything else:\n' +
  '  - thanks, "okay", "done" or "that\'s all for this one" alone;\n' +
  '  - asking for quiet or a minute («دقيقة», "hold on"), or saying he will call or come back in a moment;\n' +
  '  - leaving a task for later ("we\'ll fix it later", «بعدين نشوفها»), or "tell me when it\'s done" with no call;\n' +
  '  - asking that some other person be called, or saying someone called or will call;\n' +
  '  - what he asked before or a complaint («أمس قلت لك اتصل فيني وما اتصلت», "I told you to call me", "why didn\'t you call?"), a question about it («شلون تدق علي لي خلصت؟», "how will you call me?"), and how calling back or goodbyes work;\n' +
  '  - «كلمني» or "talk to me" meaning speak to me now, with no later time;\n' +
  '  - closing an app, a ticket, a tab or a door;\n' +
  '  - "words" said to someone else, dictated, or only talked about;\n' +
  '  - he goes on after it with a new question or subject ("bye... wait, one more thing").\n' +
  'Ending it by mistake cuts him off, so when you are not sure, "no".\n' +
  '(Arabic «دق علي» and «اتصل فيني» mean "phone me"; recognition often writes «دق علي» as «دق عليه», «دقق علي» or «ديك علي».)'

const SAY = (lang: string, promise: string) =>
  `\n"lang": the two-letter code of the language of his words.\n"say": "" when "end" is "no"; otherwise one short warm spoken goodbye to him in ${lang}, at most 10 everyday words, the way people say it there; for "call_back" it first says: ${promise}.`

/** What a call-back becomes with his switches and phones as they are now (the same as Pro's end_call, liveg.ts). */
export type Promise_ = 'call' | 'notify' | 'app'
export function callBackPromise(): Promise_ {
  const prefs = notifyPrefs()
  if (prefs.rings && nativeStatus().canRing) return 'call'
  return prefs.notifications ? 'notify' : 'app'
}
const PROMISE: Record<Promise_, string> = { call: '"I\'ll call you"', notify: '"I\'ll send you a notification"', app: '"the answer will be in the app"' }

/**
 * The farewell. Fixed lines, so their voice is made once and plays at once from then on; other languages: the model's.
 * `ar` is for any Arabic speaker, `kw` is his own.
 */
const FAREWELL: Record<'ar' | 'kw' | 'en', Record<'goodbye' | Promise_, string>> = {
  kw: { goodbye: 'مع السلامة.', call: 'تمام، بدق عليك. مع السلامة.', notify: 'تمام، بطرّش لك إشعار. مع السلامة.', app: 'تمام، بتلقى الرد في التطبيق. مع السلامة.' },
  ar: { goodbye: 'مع السلامة.', call: 'تمام، بتصل فيك. مع السلامة.', notify: 'تمام، برسل لك إشعار. مع السلامة.', app: 'تمام، الرد بيكون في التطبيق. مع السلامة.' },
  en: { goodbye: 'Bye!', call: "Okay, I'll call you. Bye!", notify: "Okay, I'll send you a notification. Bye!", app: "Okay, it'll be in the app. Bye!" },
}
export function farewell(end: End, lang: string, promise: Promise_, say = ''): string {
  const l = lang.startsWith('ar') ? (isOwner() ? 'kw' : 'ar') : lang.startsWith('en') ? 'en' : null
  if (l) return FAREWELL[l][end === 'goodbye' ? 'goodbye' : promise]
  const t = say.replace(/["“”«»*_#]+/g, '').replace(/\s+/g, ' ').trim()
  return t && t.length <= 120 ? t : FAREWELL.en[end === 'goodbye' ? 'goodbye' : promise]
}

/** A goodbye ends what was said: at most a few words after it. Words the model didn't copy from the text don't count. */
export function closes(text: string, words: string): boolean {
  const [t, w] = [plain(text), plain(words)]
  if (w === 'السلامه' && t !== w) return false // half of «مع السلامة» at best: too little to end on
  const at = w ? t.lastIndexOf(w) : -1
  if (at < 0) return false
  const after = t.slice(at + w.length).split(' ').filter(Boolean).length
  return after <= (/[?؟]\s*$/.test(text) ? 1 : 3) // «…مع السلامة، تمام؟» ends it, "bye… so where were we?" doesn't
}

// Right before "call me" these make it a question or a reminder of what was asked, not a request: «شلون تدق علي لي خلصت؟»,
// «أمس قلت لك اتصل فيني وما اتصلت» (both ended the conversation in the tests of 13 December 2026).
const ABOUT_CALLING = new RegExp(
  `(?:^| )(?:شلون|كيف|ليش|ليه|(?:قلت|قايل|قلنا|طلبت)(?: لك| لكم| منك)?(?: ان)?|how (?:do|does|will|would|can) (?:you|it)|why (?:do|did|didnt|dont|would) (?:you|it)|(?:told|asked) you(?: to)?)$`,
  'u'
)
/** Is he talking about being called, not asking for it? Looks at what stands right before the call itself. */
export function aboutCalling(text: string, words: string): boolean {
  const [t, w] = [plain(text), plain(words)]
  const at = w ? t.lastIndexOf(w) : -1
  if (at < 0) return false
  const call = w.search(/(?:^| )(?:(?:و|ف)?(?:ت|ي)?(?:تصل|دق|كلم|رن|خابر)\S*|اتصل\S*|call(?:ing)?|ring|phone)(?= |$)/u)
  // "Call me Sam" is a name, not a phone call
  const next = /(?:^| )call me$/.test(w) ? t.slice(at + w.length).trim().split(' ')[0] : ''
  if (next && !/^(back|later|when|once|if|as|after|at|in|on|tonight|tomorrow|today|soon|please|then|again|and|okay|ok|thanks|thank|bye|underboss)$/.test(next)) return true
  return ABOUT_CALLING.test(`${t.slice(0, at)}${w.slice(0, Math.max(call, 0))}`.trim())
}

/** «يلا أنا سكرت» after asking for his tabs to be closed is about the tabs (6 December 2026; he talked on). Naming the call settles it. */
export function closingThings(text: string, words: string): boolean {
  const [t, w] = [plain(text), plain(words)]
  if (!/سكر/.test(w) || /مكالم|الخط|الكول|call/.test(w)) return false
  return /سكر|تاب|صفح|متصفح|\btabs?\b/.test(t.replace(w, ' '))
}

const MODEL = () => env.get('ENDING_MODEL') || 'gpt-5.4-mini'
const LIMIT_MS = 3500
const schema = (withSay: boolean) => {
  const properties: Record<string, unknown> = {
    words: { type: 'string' },
    to: { type: 'string', enum: ['underboss', 'someone_else', 'dictated', 'about', 'none'] },
    end: { type: 'string', enum: ['no', 'goodbye', 'call_back'] },
    ...(withSay ? { lang: { type: 'string' }, say: { type: 'string' } } : {}),
  }
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

/** The decision on one turn's words (no word filter here). `before`: the last lines of the conversation, oldest first. */
export async function judgeEnding(text: string, before: string[] = []): Promise<Verdict> {
  const t0 = Date.now()
  const code = languageOf(text) ?? ''
  const withSay = !isOwner() && !/^(ar|en)\b/.test(code) // the fixed lines cover Arabic and English
  try {
    const up = openaiUpstream(openaiKey)
    const model = MODEL()
    const said = before.slice(-2).map((l) => `- ${l.length > 600 ? `…${l.slice(-600)}` : l}`)
    const system =
      personalize(RULES()) +
      (withSay ? personalize(SAY(code ? languageName(code) : `the language of his words${languageNames() ? ` (he speaks ${languageNames()})` : ''}`, PROMISE[callBackPromise()])) : '') +
      (said.length ? `\nJust before this (only to understand the words):\n${said.join('\n')}` : '')
    const res = await fetch(`${up.http}/chat/completions`, {
      method: 'POST',
      headers: { ...up.headers, ...requestHeaders(up.viaRelay), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `${userName()} said: ${text}` },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'ending', strict: true, schema: schema(withSay) } },
        max_completion_tokens: 400,
        ...(/^gpt-5/.test(model) ? { reasoning_effort: env.get('ENDING_EFFORT') || 'none' } : { temperature: 0 }),
      }),
      signal: AbortSignal.timeout(LIMIT_MS),
    })
    if (up.viaRelay) noteBalanceHeader(res.headers)
    if (!res.ok) throw new Error(`OpenAI ${res.status}`)
    const out = JSON.parse(((await res.json()) as any).choices?.[0]?.message?.content ?? '{}')
    const words = String(out.words ?? '').trim()
    let end = (out.end === 'goodbye' || out.end === 'call_back') && out.to === 'underboss' && words ? (out.end as End) : null
    if (!end && !words) end = endingByWords(text) // nothing but a goodbye that the model overlooked («في أمان الله»)
    if (end === 'goodbye' && words && (!closes(text, words) || closingThings(text, words))) end = null
    if (end === 'call_back' && aboutCalling(text, words)) end = null
    return { end, lang: code || String(out.lang ?? '').slice(0, 2).toLowerCase(), say: String(out.say ?? ''), by: 'model', words, to: String(out.to ?? ''), ms: Date.now() - t0 }
  } catch (err) {
    logger.warn({ err: (err as Error).message?.slice(0, 160), ms: Date.now() - t0 }, 'ending: the check failed, going by the words alone')
    return { end: endingByWords(text), lang: code, say: '', by: 'words', ms: Date.now() - t0 }
  }
}

/** Are these words the end of the conversation? null: no (or the check is off). */
export async function endingOf(text: string, before: string[] = []): Promise<Ending | null> {
  if (!endingsEnabled() || !mightEnd(text)) return null
  const v = await judgeEnding(text, before)
  logger.info({ end: v.end ?? 'no', by: v.by, ms: v.ms, to: v.to, words: v.words, text: text.slice(0, 160) }, 'ending: checked')
  return v.end ? { end: v.end, line: farewell(v.end, v.lang, callBackPromise(), v.say), lang: v.lang.slice(0, 2), ms: v.ms, by: v.by } : null
}

/**
 * The quick line of a turn, or the farewell when its words end the conversation. Both are asked at once, so this adds
 * nothing to a turn that can't be an ending (most of them) and little to one that could.
 */
export async function lineOrFarewell(text: string, line: Promise<QuickLine | null>, before: string[] = []): Promise<QuickLine | null> {
  line.catch(() => null) // never unhandled while the check runs
  const e = await endingOf(text, before).catch(() => null)
  return e ? { transcript: text, named: '', quick: e.line, lang: e.lang, ms: e.ms, end: e.end } : line
}

/** How long the helper's turn waits for a possible ending (its note goes with the words): the check's own limit and a little. */
export const ENDING_WAIT_MS = LIMIT_MS + 1000

/**
 * For the helper, after the person's words: the conversation is over, so nothing it answers now is heard; a result
 * reaches them by the call-back or a notification.
 */
export function endedNote(e: Pick<Ending, 'end' | 'line'>, promise: Promise_ = 'call'): string {
  const start = `[the voice conversation ended with these words; the app said «${e.line}» and closed it.`
  const rest = 'Do whatever else the words ask for, as usual. A goodbye is not a message for any session, and needs no answer: with nothing else to do or report, reply with only the header, [[state=sent target=none]].]'
  return e.end === 'call_back'
    ? `${start} ${promise === 'call' ? 'The call-back is already set: do not set or confirm it.' : 'Call-backs are off on this phone, so it promised a notification or the app instead: do not set one.'} If it waits for a session's work, make sure you hear when that is done (notify_when_idle). ${rest}`
    : `${start} ${rest}`
}
