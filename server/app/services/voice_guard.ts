/**
 * Two safety nets around the live voice, kept as pure functions so they can be tested.
 *
 * 1. shouldPassOn: the voice (Gemini) is told to hand everything he says about his work to
 *    Claude, but it decides turn by turn and sometimes answers on its own instead: from an
 *    earlier result, from general knowledge, or not at all. On 2026-11-01, 25 of his 69 turns
 *    never reached Claude. When he spoke, the voice answered, and no tool was called, the
 *    bridge passes his words on itself.
 * 2. usageLimitMessage: Claude Code's "You've hit your 5-hour limit · resets 4:30pm (UTC)"
 *    turned into one plain sentence in Kuwait time, so the voice can say it instead of
 *    guessing what the limit means.
 */

// Things the voice may handle by itself: hello, thanks, goodbye. Not "yes"/"no"/"okay": those
// often answer a question a session asked, so they go to Claude, which knows what was asked.
const SMALL_TALK =
  /^(hi|hello|hey|hello there|thanks|thank you|thank you so much|bye|goodbye|ألو|الو|آلو|هلا|هلا والله|هلا فيك|أهلين|اهلين|مرحبا|السلام عليكم|وعليكم السلام|شكرا|شكراً|مشكور|يعطيك العافية|الله يعطيك العافية|مع السلامة|باي|يلا باي)$/i

/** The voice stayed quiet (noise, echo, someone else talking), or said only a placeholder. */
const QUIET = /^(<!--.*-->|\.+|-+|…)?$/s

export function shouldPassOn(
  heard: string,
  said: string,
  opts: { ending?: boolean } = {}
): boolean {
  if (opts.ending) return false // hanging up: end_call already handled it
  const words = heard
    .replace(/[.,!?؟،…"'“”()\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (words.length < 2) return false
  // Only when the voice answered him: if it stayed silent, it judged the sound wasn't him.
  if (QUIET.test(said.trim())) return false
  return !SMALL_TALK.test(words)
}

/**
 * 3. saidTalkDirectly: Gemini's talk_to tool switched him into talking straight to a session on
 *    phrasings he didn't mean that way ("هنا بيكلم فنان أوركستريتور، قولي له…", "تكلم جلسة side
 *    projects"). Menawer's rule (2026-11-03): only the words "خلني اكلم مباشرة" switch it, with
 *    an optional session name or pronoun in between ("خلني أكلمه مباشرة", "خلني اكلم فنان
 *    مباشرة"). "وصّل الرسالة مباشرة" (deliver as is) is a different request and doesn't count.
 */
const arabicPlain = (s: string) =>
  s
    .replace(/[ً-ْٰـ]/g, '') // diacritics and tatweel
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

const TALK_DIRECTLY = /(^| )خلي?ني اكلم\S*( \S+){0,4} مباشر/

/** In English only on other people's bridges (`english`): "talk directly to the design session", "let me talk to it directly". */
const TALK_DIRECTLY_EN = /\b(talk|speak) directly (to|with)\b|\b(talk|speak) (to|with)( \S+){1,5} directly\b/i

export function saidTalkDirectly(words: string, english = false): boolean {
  return TALK_DIRECTLY.test(arabicPlain(words)) || (english && TALK_DIRECTLY_EN.test(words))
}

/** talk_to named no session ("خلني اكلم مباشرة" alone): it means the one he was just dealing with. */
export function namesNoSession(session: string): boolean {
  return /^(|it|him|her|them|this( one)?|that( one)?|the same( one)?|same|هو|هي|نفسه|نفس الجلسه|هذا|هذي)$/i.test(
    arabicPlain(session).toLowerCase()
  )
}

const LIMIT_RE =
  /hit your ([\w\s-]*?)\s*limit\b[^\n]*?resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\((utc|gmt)\)/i

/**
 * "You've hit your 5-hour limit · resets 4:30pm (UTC)" → "Claude is out of usage (the 5-hour
 * limit) until 7:30 PM Kuwait time. …". Null when the text isn't a usage-limit message. A reset
 * time without a UTC label is kept as written.
 */
export function usageLimitMessage(raw: string, zone = 'Asia/Kuwait'): string | null {
  if (!/hit your [\w\s-]*limit/i.test(raw)) return null
  const which = raw.match(/hit your ([\w\s-]*?)\s*limit/i)?.[1]?.trim()
  const label = which ? ` (the ${which} limit)` : ''
  const after = ' Nothing reaches your sessions until then, unless you turn on extra usage.'
  const m = raw.match(LIMIT_RE)
  if (!m) {
    const when = raw.match(/resets\s+([^\n·]+)/i)?.[1]?.trim()
    return `Claude is out of usage${label}${when ? ` until ${when}` : ''}.${after}`
  }
  let hour = Number(m[2]) % 12
  if (m[4].toLowerCase() === 'pm') hour += 12
  const now = new Date() // today, so a zone with summer time gets the right hour
  const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, Number(m[3] ?? 0)))
  const local = at.toLocaleTimeString('en-US', {
    timeZone: zone,
    hour: 'numeric',
    minute: '2-digit',
  })
  return `Claude is out of usage${label} until ${local}${zone === 'Asia/Kuwait' ? ' Kuwait time' : ''}.${after}`
}

/**
 * 4. Gemini's own markup when it chooses silence ("<no speech>{pause}", "<!-- Silence -->", a
 *    stray "</td>"), stripped from what it said. Empty when it said nothing real.
 */
export function stripMarkup(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-z][^<>]{0,40}>/gi, ' ')
    .replace(/\{[a-z _-]{1,20}\}/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 4b. passOnText: what the coordinator gets for words the voice didn't hand over. Since
 *    2026-12-02 (Menawer: "keep chatting with me while the work runs in the background") the
 *    voice may answer plain chat and general questions itself, so the voice's own answer goes
 *    along: the coordinator stays silent (header only) when that answer covered it, and corrects
 *    it when the voice guessed about his work.
 */
export function passOnText(words: string, said = '') {
  const answer = stripMarkup(said).slice(0, 400)
  return `[not passed on by the voice] ${words}${answer ? ` [the voice answered him: «${answer}»]` : ''}`
}

export type HistoryTurn = { role: 'user' | 'model'; parts: Array<{ text: string }> }

/**
 * 5. historyTurns: a fresh Gemini session (a new call, or a restart that couldn't resume) starts
 *    blank, so the voice lost the thread mid-call (2026-11-05: 21 blank restarts in 6 days). The
 *    recent call transcript, what he said and what the voice said, goes back in as its opening
 *    history. Newest lines win when it's long; it starts with something he said.
 */
export function historyTurns(
  lines: Array<{ at: number; role: string; text: string }>,
  now: number,
  opts: { withinMs?: number; maxLines?: number; maxChars?: number } = {}
): HistoryTurn[] {
  const { withinMs = 2 * 3600_000, maxLines = 30, maxChars = 6000 } = opts
  const recent = lines.filter((l) => now - l.at <= withinMs && (l.role === 'you' || l.role === 'voice')).slice(-maxLines)
  const turns: HistoryTurn[] = []
  let chars = 0
  for (const l of [...recent].reverse()) {
    const text = stripMarkup(l.text)
    if (!text) continue
    if (chars + text.length > maxChars) break
    chars += text.length
    const role = l.role === 'you' ? 'user' : 'model'
    if (turns[0]?.role === role) turns[0].parts[0].text = `${text}\n${turns[0].parts[0].text}`
    else turns.unshift({ role, parts: [{ text }] })
  }
  while (turns[0]?.role === 'model') turns.shift()
  return turns
}

/**
 * 6. Approving a blocked request by voice. The voice reads back exactly what would be allowed;
 *    the bridge applies it only when HIS transcribed words, after that read-back finished, are a
 *    short, clear yes. Gemini saying he agreed isn't enough, and the read-back echoing into his
 *    mic ("Allow the orchestrator to…?") is too long to pass and comes before the read-back ended.
 */
const YES_EN = /\b(yes|yeah|yep|yup|allow( it)?|approve( it)?|confirm( it)?|go ahead|do it|sure)\b/i
const NO_EN = /\b(no|nope|don ?t|do not|not|cancel|stop|wait|never)\b/i
// Written as arabicPlain() leaves them (no hamza on alif, ه for ة, ي for ى).
const YES_AR = /(^| )(نعم|ايه|ايوه|اي|اكيد|وافق|موافق|اسمح|اسمحله|اسمحلها|اكد|اعتمد|سوها|سوه)( |$)/
const NO_AR = /(^| )(لا|لاء|مو|ما ابي|ماابي|الغ|الغي|كنسل|وقف|استني|لحظه)( |$)/

export function saidYes(words: string): boolean {
  const plainWords = arabicPlain(words).toLowerCase()
  const count = plainWords.split(' ').filter(Boolean).length
  if (!count || count > 8) return false
  if (NO_EN.test(plainWords) || NO_AR.test(plainWords)) return false
  return YES_EN.test(plainWords) || YES_AR.test(plainWords)
}

/** His words heard after the read-back finished, for confirming a pending allow (2 minutes at most). */
export function confirmedAfterReadBack(
  pending: { at: number; readBackDoneAt: number } | null,
  heard: Array<{ at: number; text: string }>,
  now: number
): boolean {
  if (!pending || !pending.readBackDoneAt || now - pending.at > 120_000) return false
  const after = heard.filter((w) => w.at > pending.readBackDoneAt).map((w) => w.text).join('')
  return saidYes(after)
}

/** A blocked action in a few spoken words: "run `git push origin develop`", "edit config.ts". */
export function spokenAction(tool: string, action: string): string {
  const short = (s: string, n = 110) => (s.length > n ? `${s.slice(0, n)}…` : s)
  if (tool === 'Bash') return `run the command ${short(action)}`
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) return `edit the file ${action.split('/').pop()}`
  if (tool === 'WebFetch') return `fetch ${short(action, 80)}`
  if (tool === 'Agent' || tool === 'Task') {
    try {
      const d = JSON.parse(action)
      if (d?.description) return `start a helper agent to ${String(d.description).replace(/^./, (c) => c.toLowerCase())}`
    } catch {}
    const m = action.match(/"description":"([^"]{3,120})"/)
    if (m) return `start a helper agent to ${m[1].replace(/^./, (c) => c.toLowerCase())}`
  }
  return `use ${tool}`
}

/**
 * 7. Allowing a blocked request straight away (Menawer, 2026-11-13: no read-back, no "shall I allow
 *    it?"). It's applied only when HIS own words in that turn ask for it ("allow it", "approve the
 *    second one", "اسمح له", "ايه سوها"), so the voice misreading a conversation can't approve
 *    anything. A negated ask ("don't allow it", "لا تسمح له") never counts.
 */
const ALLOW_EN = /\b(allow|approve|let (it|him|her|them)|go ahead|yes|yeah|yep|sure|do it)\b/i
const ALLOW_AR = /(^| )(اسمح\S*|وافق\S*|موافق|خله يسوي\S*|خلها تسوي\S*|خلهم يسوو\S*|سوها|سوه|ايه|ايوه|نعم|اكيد|اعتمد\S*|مسموح)( |$)/
const DENY_EN = /\b(don ?t|do not|never|cancel|stop|deny|block)\b/i
const DENY_AR = /(^| )(لا تسمح\S*|لا توافق\S*|لا تخلي\S*|ما ابي|ماابي|الغ|الغي|كنسل|وقف|ارفض\S*)( |$)/

export function saidAllow(words: string): boolean {
  const plainWords = arabicPlain(words).toLowerCase()
  if (!plainWords) return false
  if (DENY_EN.test(plainWords) || DENY_AR.test(plainWords)) return false
  return ALLOW_EN.test(plainWords) || ALLOW_AR.test(plainWords)
}
