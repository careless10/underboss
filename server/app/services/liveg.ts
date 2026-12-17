import { HEARD_MS, markSpoken } from '#services/spoken'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import WebSocket from 'ws'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { addUsage } from '#services/voice_usage'
import coordinator from '#services/coordinator'
import hub, { type HubEvent } from '#services/event_hub'
import { loadVocabulary } from '#services/vocabulary'
import { spokenWordsRule } from '#services/spoken_words'
import { listSessions, sessionVocabulary } from '#services/sessions'
import { listAliases } from '#services/aliases'
import { projectRoot } from '#services/paths'
import { personalize, personalizeDescriptions } from '#services/user_name'
import { isPending } from '#services/secrets'
import { geminiUpstream, noteBalance, RELAY_CLOSE } from '#services/relay'
import { armCallback, callBackPromise, considerCallback, notify, reachNote } from '#services/push'
import { addLine, listLines } from '#services/transcript'
import { FIRST_HELLO, isOwner, languageName, languageOf, languages, liveLanguages, needsInterview, speakingRule } from '#services/profile'
import { historyTurns, namesNoSession, passOnText, saidAllow, saidTalkDirectly, shouldPassOn, spokenAction, type HistoryTurn } from '#services/voice_guard'
import { listDenials, type Denial } from '#services/denials'
import { allowDenial, plainSoon } from '#services/allow_flow'
import { isHidden, listHidden } from '#services/hidden'
import { addReminder, cancelReminder, localNow, pendingReminders, reminderTime, remindersEnabled, spokenWhen } from '#services/reminders'
import { browseViaHandsFree, inKuwait, mapsUrl, phoneActionsReachable, sendLink, sendMaps } from '#services/phone_actions'

/**
 * "Live G": a trial of Gemini Live next to the OpenAI Live mode.
 *
 *   phone ──WebSocket (PCM 16k up / 24k down)──▶ this bridge ──WebSocket──▶ Gemini Live
 *                                                      │ ask_claude tool call → coordinator
 *                                                      ◀ result → toolResponse (WHEN_IDLE)
 *
 * Gemini has no WebRTC/sideband, so the bridge relays the audio; the API key never leaves
 * the Mac. Verified 2026-10-07 against gemini-3.8-live: setup → setupComplete, a NON_BLOCKING
 * tool gets a self-contained request string, a late toolResponse is spoken when idle, and
 * sessionResumptionUpdate handles let a dropped connection continue the same conversation.
 */

/** What a refused request would do, for the voice: its plain words (with what to know before allowing it), else the kind of action. */
const doing = (d: Denial, p = d.plain) => (p ? `«${p.does}»${p.risk ? ` (to know before allowing it: ${p.risk})` : ''}` : spokenAction(d.tool, d.action))

// Proactive audio (the model may stay silent on noise, other voices or echo) exists only on
// v1alpha; LIVEG_PROACTIVE=0 goes back to v1beta without it.
const PROACTIVE = env.get('LIVEG_PROACTIVE') !== '0'
// More v1alpha-only settings our model accepts (each can be switched off with its env "0"):
// transcription biased to his project and session names, "smart" (cleaned-up) transcription,
// and turns made only of the parts where he actually speaks, not the noise in between.
const VOCAB = env.get('LIVEG_VOCAB') !== '0'
const SMART = env.get('LIVEG_SMART_TRANSCRIPT') !== '0'
const SPEECH_ONLY_TURNS = env.get('LIVEG_SPEECH_ONLY_TURNS') !== '0'
// The voice keeps only the recent part of a call; the coordinator holds the real work memory.
// Gemini Live bills every reply for everything in its context, and the default window only trims
// near the model's limit: on 2026-11-12, 7.5M audio tokens were billed for 0.9M actually spoken
// ($34.53 for 9.8 h of calls in 12 days). Compression starts at TRIGGER tokens and trims back to
// TARGET (system instructions and tools are always kept), so it remembers roughly the last 2-6 minutes.
const CTX_TRIGGER = env.get('LIVEG_CTX_TRIGGER') ?? 12_000
const CTX_TARGET = env.get('LIVEG_CTX_TARGET') ?? 6_000

/** His words for the speech recogniser: project terms plus live session names, as spoken. */
async function vocabularyPhrases(): Promise<string[]> {
  const names = await Promise.race([sessionVocabulary(), new Promise<string[]>((r) => setTimeout(() => r([]), 800))])
  const all = [...loadVocabulary().terms, ...names.map((n) => n.replace(/[-_]+/g, ' '))]
  return [...new Set(all.map((t) => t.trim()).filter((t) => t && t.length <= 40))].slice(0, 100)
}
// Host and key come from geminiUpstream(): Google with the bridge's own key, or a paid relay (services/relay.ts).
const GEMINI_WS_PATH = `/ws/google.ai.generativelanguage.${PROACTIVE ? 'v1alpha' : 'v1beta'}.GenerativeService.BidiGenerateContent`
const TRANSIENT = /restart|claude error|connection|overloaded|network|timeout|econn|fetch failed|unavailable|5\d\d/i

// All 30 prebuilt Gemini voices (each accepted by gemini-3.8-live setup, checked 2026-10-07).
export const LIVEG_VOICES = [
  'Kore', 'Puck', 'Charon', 'Fenrir', 'Aoede', 'Leda', 'Orus', 'Zephyr', 'Callirrhoe', 'Autonoe',
  'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia',
  'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix',
  'Sadachbia', 'Sadaltager', 'Sulafat',
] as const

function instructions() {
  const base = fs.readFileSync(path.join(projectRoot(), 'coordinator', 'LIVE_G_VOICE.md'), 'utf8')
  return personalize(`${base}\nOther words he uses: `).replaceAll('__LANGUAGE__', speakingRule()) + `${loadVocabulary().terms.join(', ')}.\n${personalize(spokenWordsRule())}`
}

/** What the call says first on other people's bridges, in their language; the very first call asks the first question. */
const helloLine = (spoken: string | null) =>
  needsInterview()
    ? `The call just connected, and it is your first talk with them. Say: "${FIRST_HELLO}" Then listen. Pass every answer to ask_claude in their words; its replies ask the next questions.`
    : `The call just connected. Greet them now with one short, warm hello in ${languageName(spoken ?? languages()[0] ?? 'en-US')}, nothing more, then listen.`
const backLine = (spoken: string | null) =>
  `The line dropped and the call has just reconnected. Do not greet them again: say only that you are back, in two or three words in ${languageName(spoken ?? languages()[0] ?? 'en-US')}, then carry on where you left off and listen.`
/** The coordinator gets the request in English: the tag says what they really spoke. */
const speakingTag = (spoken: string | null) => (spoken && !spoken.startsWith('en') ? ` [speaking ${languageName(spoken)}]` : '')

/**
 * A browser step from a session on this Mac (a request he made by voice): runs in the Voice app's
 * browser on his phone, over the call if one is open, else on the phone running Fake real-time
 * (phone_actions.ts). `null` = neither is running right now.
 */
export function phoneBrowser(step: { action: string; url?: unknown; target?: unknown; direction?: unknown }) {
  const relay = conversation.relay
  if (relay?.browserReady) return relay.browse(step)
  if (phoneActionsReachable()) return browseViaHandsFree(step)
  return null
}

/**
 * Directions or a web page on his phone (tools/phone.mjs → /local/phone): over the Live call if one
 * is open, else to the phone running Fake real-time. Which way it went, or null when neither runs.
 */
export function phoneOpen(a: { action: 'maps'; destination: string } | { action: 'link'; url: string; title: string }): 'call' | 'handsfree' | null {
  const relay = conversation.relay
  const msg = a.action === 'maps' ? { type: 'open_maps', destination: a.destination, url: mapsUrl(a.destination) } : { type: 'open_link', url: a.url, title: a.title }
  if (relay?.sendToPhone(msg)) return 'call'
  if (!phoneActionsReachable()) return null
  if (a.action === 'maps') sendMaps(a.destination)
  else sendLink(a.url, a.title)
  return 'handsfree'
}

/**
 * He picked a session to talk to directly (or `null` to go back to the coordinator). Kept until
 * he changes it or ends the call; a call that's open hears about the switch once.
 */
export function setDirect(session: string | null, announce = true) {
  if (conversation.direct === session) return
  conversation.direct = session
  logger.info({ session }, 'liveg: direct session')
  hub.publish({ type: 'direct', session }) // the apps show the blue ring and "Talking to …"
  if (!announce || !conversation.relay?.ready) return
  const name = session?.replace(/-/g, ' ')
  conversation.relay.send({
    kind: 'update',
    text: session
      ? `He chose to talk directly to the ${name} session. From now on pass everything he asks, in his own words, to ask_claude: it goes straight to that session. Tell him in a few words that you're talking to ${name} now.`
      : 'He went back to the normal mode: ask_claude goes to the coordinator, which picks the session. Tell him in a few words.',
  })
}

const COORDINATOR_WORDS = /^(the )?(voice[ -]?)?coordinator$|^(back to )?normal$|^none$|^nobody$|منسق|عادي/i
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, ' ').trim()

/** Which session "let me talk to …" means: by name or alias, exactly, then loosely (every word matches). */
export async function resolveSession(said: string): Promise<
  | { kind: 'coordinator' }
  | { kind: 'one'; name: string; live: boolean }
  | { kind: 'many'; names: string[] }
  | { kind: 'none'; running: string[] }
  | { kind: 'hidden'; name: string }
> {
  const q = norm(said)
  if (!q || COORDINATOR_WORDS.test(q) || COORDINATOR_WORDS.test(said.trim())) return { kind: 'coordinator' }
  let sessions: Array<{ name: string; live: boolean }> = []
  try {
    sessions = await listSessions(10_000, true)
  } catch {}
  // Codex agents (services/codex_agents.ts) can be talked to directly too; the coordinator sends to them.
  try {
    const { codexAgents } = await import('#services/codex_agents')
    if (codexAgents.on) for (const a of await codexAgents.list()) if (!sessions.some((s) => s.name === a.name)) sessions.push({ name: a.name, live: true })
  } catch {}
  // Sessions he hid in the Voice app can't be picked; say so if he names one exactly.
  const hidden = new Set(listHidden())
  const hiddenOne = sessions.find((s) => hidden.has(s.name) && norm(s.name) === q)?.name ?? listAliases().find((a) => hidden.has(a.session) && norm(a.alias) === q)?.session
  if (hiddenOne) return { kind: 'hidden', name: hiddenOne }
  sessions = sessions.filter((s) => !hidden.has(s.name))
  const byName = new Map(sessions.map((s) => [s.name, s]))
  const one = (name: string) => ({ kind: 'one' as const, name, live: byName.get(name)?.live ?? false })
  // A session's own name wins over an alias (sessions get renamed; an old alias can go stale).
  const exact = sessions.find((s) => norm(s.name) === q)
  if (exact) return one(exact.name)
  const alias = listAliases().find((a) => norm(a.alias) === q && !hidden.has(a.session))
  if (alias) return one(alias.session)
  const words = q.split(' ')
  const loose = sessions.filter((s) => {
    const n = norm(s.name).split(' ')
    return words.every((w) => n.some((p) => p.startsWith(w) || w.startsWith(p)))
  })
  // A running match beats closed ones with the same words.
  const live = loose.filter((s) => s.live)
  const best = live.length ? live : loose
  if (best.length === 1) return one(best[0].name)
  if (best.length > 1) return { kind: 'many', names: best.slice(0, 3).map((s) => s.name) }
  return { kind: 'none', running: sessions.filter((s) => s.live).slice(0, 4).map((s) => s.name) }
}

/**
 * A short update from the bridge itself (not the coordinator), e.g. a compact he asked for by voice
 * finishing. Said on the open call; false when there's no call (the caller notifies instead).
 */
export function tellCall(text: string, from?: string): boolean {
  if (!conversation.relay?.ready) return false
  conversation.relay.send({ kind: 'update', text, from })
  return true
}

/** The session he's talking to directly, if any (typed requests use it too). */
export const directSession = () => conversation.direct

// ---------------------------------------------------------------------------- tickets
// The phone gets a one-time ticket over an authenticated POST, then opens the WebSocket
// with it (browsers can't add our auth header to a WebSocket).
const tickets = new Map<string, number>()
export function issueTicket() {
  const t = randomBytes(18).toString('base64url')
  tickets.set(t, Date.now() + 60_000)
  return t
}
export function redeemTicket(t: string | null) {
  if (!t) return false
  const exp = tickets.get(t)
  tickets.delete(t)
  for (const [k, e] of tickets) if (e < Date.now()) tickets.delete(k)
  return Boolean(exp && exp > Date.now())
}

/** Rough voice check on a PCM16 chunk: RMS above typical room noise means he's talking. */
const SPEECH_RMS = Number(process.env.LIVEG_SPEECH_RMS ?? 700)
function speaking(pcm: Buffer) {
  let sum = 0
  let n = 0
  for (let i = 0; i + 1 < pcm.length; i += 8) {
    const v = pcm.readInt16LE(i)
    sum += v * v
    n++
  }
  return n > 0 && Math.sqrt(sum / n) > SPEECH_RMS
}

// A coordinator update that only restates what a session already said ("X has finished. Its
// answer is the same as before", "matches the last one", "we've already described").
const RESTATE_WINDOW_MS = 120_000
// Gemini sometimes goes silent mid-call: no audio, no transcript, nothing, while the socket stays
// open (2026-10-29 12:27: an answer arrived and was never said; he hung up a minute later). When it
// owes us something and has sent nothing for this long, the watchdog reconnects it.
const STALL_MS = Number(process.env.LIVEG_STALL_MS ?? 15_000)
/** Unheard talking (by mic level) before "it isn't hearing him" counts; noise in a car reached 3 s easily. */
const NOT_HEARING_MS = Number(process.env.LIVEG_NOT_HEARING_MS ?? 8000)

/** Approving blocked requests by voice: kept here (not LIVE_G_VOICE.md) so it ships with the tools. */
/** Reminders by voice (services/reminders.ts), with the time now so he can say "tomorrow at 5". */
const reminderNote = () =>
  `\n\nReminders and alarms: when he asks to be reminded or woken at a time ("remind me at 5 to call Ali", "remind me in 20 minutes", "ذكرني بكرة الساعة ٨", "صحني الساعة ٦"), don't use ask_claude and don't ask him to confirm: call set_reminder straight away, then say in a few words that it's set and for when (no question). It is now ${localNow()}, his local time. "At 5" means the soonest 5 o'clock from now. To hear or cancel his reminders, call list_reminders, then cancel_reminder with its number. On an iPhone with iOS 26 it rings as an alarm, even on silent, with Stop and Snooze; on any other phone the computer calls him at that time.`

/** The reminder tools (only offered when remindersEnabled()). */
const reminderTools = [
  {
    name: 'set_reminder',
    description:
      'Set a reminder or alarm for him at a time, straight away: his phone rings then, even on silent. Give either time (his local time) or in_minutes.',
    parameters: {
      type: 'OBJECT',
      properties: {
        text: { type: 'STRING', description: 'What to remind him of, short, in his words (e.g. "call Ali", "صلاة الفجر"). "Wake up" for a plain alarm.' },
        time: { type: 'STRING', description: 'Local date and time, 24-hour "YYYY-MM-DD HH:MM", e.g. "2026-11-12 17:00".' },
        in_minutes: { type: 'INTEGER', description: 'Instead of time: minutes from now, for "in 20 minutes".' },
      },
      required: ['text'],
    },
  },
  {
    name: 'list_reminders',
    description: 'List his upcoming reminders, numbered, soonest first. Call it when he asks what reminders or alarms he has, or before cancel_reminder.',
  },
  {
    name: 'cancel_reminder',
    description: 'Cancel one of his reminders by its number from list_reminders.',
    parameters: {
      type: 'OBJECT',
      properties: { number: { type: 'INTEGER', description: 'Its number from list_reminders (1 = the soonest).' } },
      required: ['number'],
    },
  },
]

/**
 * Quiet mode (2026-11-13): he tells the voice to be quiet for a while ("اسكت شوي", "mute", "be quiet
 * for 10 minutes") and it stays silent, holding updates and answers, until he asks it to talk again
 * or the time is up. The bridge enforces it (no audio reaches the phone), not just the instructions.
 * Off until Menawer says to deploy it (LIVEG_QUIET=1).
 */
const quietEnabled = () => env.get('LIVEG_QUIET') === '1'
const QUIET_NOTE =
  "\n\nQuiet mode: when he asks you to be quiet or mute yourself for a while (\"اسكت شوي\", \"خلك ساكت\", \"ميوت\", \"mute\", \"be quiet for 10 minutes\"), call quiet_mode with on true (and minutes if he gave a time), say only \"تمام\" / \"Okay\", then stay silent: no updates, no answers, no tools for what you hear. When he asks you to talk again (\"تكلم\", \"رجعت\", \"unmute\", \"you can talk\"), call quiet_mode with on false. A plain \"stop\" or \"خلاص\" only stops your current sentence."
const quietTool = {
  name: 'quiet_mode',
  description: 'Turn quiet mode on (he asked you to be quiet or mute yourself for a while) or off (he asked you to talk again).',
  parameters: {
    type: 'OBJECT',
    properties: {
      on: { type: 'BOOLEAN', description: 'true = be quiet; false = talk again.' },
      minutes: { type: 'INTEGER', description: 'How long, if he said (e.g. 10); leave it out for "until I say".' },
    },
    required: ['on'],
  },
}

/**
 * Mute = "I've finished speaking" (Menawer, 2026-11-17). The phone sends no audio while muted, not
 * even silence, and Gemini only ends his turn after hearing silence, so words said just before Mute
 * waited until he unmuted (tested: no reply in 10 s). Now Mute tells Gemini the audio stream ended
 * (`audioStreamEnd`), which makes it answer at once (tested: heard in 0.4 s, answered in 0.9 s).
 * The phone says when it mutes ({type: 'mic', muted}, build 58+); for older builds and dropped
 * frames, MIC_GAP_MS without any audio counts too (long enough not to split a sentence on a slow line).
 */
const MIC_GAP_MS = 1200

/**
 * The bridge's pass-on (his words, when the voice answered without calling ask_claude) waits this
 * long first: the voice often hands the same words over itself a moment later, and both reached
 * the coordinator. In the week to 2026-11-18, 43 of 125 pass-ons were followed by the voice's own
 * ask_claude for the same words, 0.4 to 9.8 s later (it read an update or answered first). If it
 * does within this time and he hasn't said anything new, the pass-on is dropped.
 * Off (0 = pass on at once, as before) until Menawer approves it: LIVEG_PASS_ON_GRACE_MS=8000.
 */
const PASS_ON_GRACE_MS = env.get('LIVEG_PASS_ON_GRACE_MS') ?? 0
/** After an ask_claude call, his words within this time still belong to the request (late transcript). */
const BEAT_KEEP_MS = 2500

const BLOCKED_NOTE =
  "\n\nBlocked requests: auto mode sometimes blocks an action in one of his sessions. When he asks to allow one (\"allow it\", \"approve it\", \"اسمح له\", \"وافق عليه\", \"خله يسويها\"), don't use ask_claude and don't ask him to confirm: call blocked_requests if you don't know which one, then allow_blocked with its number. It is applied straight away; tell him in a few words what was allowed."

/** Added to the instructions when a fresh session starts with the restored conversation. */
const RESTORED_NOTE =
  "\n\nThis connection continues an earlier conversation: its recent turns (what he said, what you said) were restored as history. Use them only to follow what he means (\"it\", \"that one\", the topic) and to keep his language. They are not current facts: anything about his sessions still goes to ask_claude. Don't repeat earlier answers unless he asks."
// A voice turn that starts this soon after a "sent"/"ack" result is Gemini re-saying it.
const HANDOFF_REPEAT_MS = 4000
// Call ids of words the bridge passed on itself (no tool call from the voice behind them).
const AUTO = 'auto:'
const RESTATED =
  /\b(same as (before|the last|what)|matches (the|its) (last|previous)|already (gave|given|described|told|said|shared|put|passed)|the one we|nothing new|no new (info|information|details)|(has finished|finished its turn)\W+(it|its|the|this) [^.]{0,80}\b(confirms|still|again|as before))\b|نفس (الرد|الجواب|الكلام)|ما (في|فيه) (شي )?جديد/i

// ---------------------------------------------------------------------------- conversation
/** State that outlives a single phone or Gemini connection. */
class Conversation {
  handle: string | null = null // Gemini session resumption handle
  // This conversation has had its hello. A call that dropped (network switch, 2026-11-27: "the new
  // call greets me from scratch") carries on without another one, even when Gemini's resumption
  // handle expired and the voice starts a fresh session; reset() (a deliberate end) clears it.
  greeted = false
  droppedAt = 0 // when a call last ended without him ending it (phone gone, replaced)
  calls = new Map<string, { callId: string; name: string; request: string; attempts: number; gen: number }>() // coordinator turn → tool call
  // `final`: the coordinator labelled it done (the task is complete), versus an acknowledgement,
  // progress note or open question. Only finals hold a closing call open.
  outbox: Array<
    | { kind: 'tool'; callId: string; name: string; text: string; gen: number; request: string; final?: boolean; state?: string; target?: string; turnIds?: string[] }
    | { kind: 'update'; text: string; from?: string; final?: boolean; state?: string; turnIds?: string[] }
  > = []
  lastActivity = Date.now()
  relay: Relay | null = null
  // Answers handed to the voice but not yet spoken; they survive a dropped connection.
  unspoken: string[] = []
  epoch = 0 // bumped when he ends the conversation; stale retries check it
  #answeredAt = new Map<string, number>() // session → when its last real answer was passed on
  // The session he picked on a mascot card ("Talk to this agent"): his requests go straight to
  // it through the coordinator. null = the coordinator decides, as usual.
  direct: string | null = null
  // The session the coordinator's latest reply was about: "خلني اكلم مباشرة" without a name means it.
  lastTarget: string | null = null
  // What he has been speaking lately (from Gemini's transcript of his voice), so a new
  // call and the coordinator's replies continue in the same language.
  #heard = ''
  get arabic() {
    const ar = (this.#heard.match(/[\u0600-\u06FF]/g) ?? []).length
    const en = (this.#heard.match(/[A-Za-z]/g) ?? []).length
    return ar > en
  }
  /** On other people's bridges: which of their languages they've been speaking, when the letters can tell (profile.ts). */
  get language(): string | null {
    return isOwner() || !this.#heard.trim() ? null : languageOf(this.#heard)
  }
  heard(text: string) {
    this.#heard = (this.#heard + ' ' + text).slice(-240)
  }

  /** He hung up (or it went idle): forget pending work so nothing retries or speaks later. */
  reset() {
    this.epoch++
    this.calls.clear()
    this.outbox = []
    this.unspoken = []
    this.handle = null
    this.greeted = false
    this.droppedAt = 0
    if (this.direct) hub.publish({ type: 'direct', session: null })
    this.direct = null
    this.lastTarget = null
  }

  constructor() {
    hub.on('event', (e: HubEvent) => this.#hubEvent(e))
  }

  #hubEvent(e: HubEvent) {
    if (e.type === 'denial' && this.relay?.ready) {
      // Auto mode just blocked something in one of his sessions: a one-line heads-up on the call.
      listDenials()
        .then(async (list) => {
          const d = list.find((x) => x.id === e.id)
          if (!d || d.allowed || d.rule.kind === 'hard' || isHidden(d.session)) return
          const plain = await plainSoon(d).catch(() => null) // in plain words: a command is no use read aloud
          if (!this.relay?.ready) return
          this.#deliver({
            kind: 'update',
            text: `Heads-up from the bridge: auto mode blocked the ${d.session.replace(/-/g, ' ')} session from trying to ${doing(d, plain)}. Tell him in one short sentence; if he wants it allowed, he can say so.`,
            from: d.session,
          })
        })
        .catch(() => {})
      return
    }
    if (e.type === 'turn.completed') {
      if (e.target && e.target !== (env.get('COORDINATOR_NAME') || 'voice-coordinator')) this.lastTarget = e.target
      const call = this.calls.get(e.id)
      const answered = e.state !== 'sent' && e.state !== 'ack'
      if (call?.callId.startsWith(AUTO)) {
        // Words the bridge passed on itself: there's no tool call waiting, so a real answer is
        // said as an update; "passed it on" stays quiet (the voice already replied to him).
        this.calls.delete(e.id)
        if (answered && e.text) this.#deliver({ kind: 'update', text: e.text, from: e.target ?? undefined, final: e.state === 'done', state: e.state, turnIds: [e.id] })
        return
      }
      if (call) {
        this.calls.delete(e.id)
        if (answered && e.target) this.#answeredAt.set(e.target, Date.now())
        return this.#deliver({ kind: 'tool', callId: call.callId, name: call.name, text: e.text || 'Done.', gen: call.gen, request: call.request, final: e.state === 'done', state: e.state, target: e.target ?? undefined, turnIds: [e.id] })
      }
      if (e.origin === 'peer' && e.text && this.relay) {
        if (isHidden(e.target)) {
          logger.info({ from: e.target }, 'liveg: not saying an update from a hidden session')
          return
        }
        // A session's "finished" (idle) notice right after it already answered: the coordinator
        // tends to restate the same answer ("has finished, same as before"). Don't say it twice.
        const last = e.target ? this.#answeredAt.get(e.target) : undefined
        if (last && Date.now() - last < RESTATE_WINDOW_MS && RESTATED.test(e.text)) {
          logger.info({ from: e.target, text: e.text.slice(0, 160) }, 'liveg: dropped a repeat of an answer already given')
          return
        }
        if (answered && e.target) this.#answeredAt.set(e.target, Date.now())
        this.#deliver({ kind: 'update', text: e.target ? `Update from ${e.target}: ${e.text}` : e.text, from: e.target ?? undefined, final: e.state === 'done', state: e.state, turnIds: [e.id] })
      }
    } else if (e.type === 'turn.failed') {
      const call = this.calls.get(e.id)
      if (!call) return
      this.calls.delete(e.id)
      if (TRANSIENT.test(e.error) && call.attempts < 30) {
        const delay = Math.min(60_000, 5000 * 2 ** call.attempts)
        logger.warn({ delay, error: e.error }, 'liveg: retrying request after a failure')
        const epoch = this.epoch
        setTimeout(() => epoch === this.epoch && this.submit(call.callId, call.name, call.request, call.gen, call.attempts + 1), delay)
        return
      }
      if (call.callId.startsWith(AUTO)) {
        logger.warn({ error: e.error }, 'liveg: his words could not be passed on')
        return
      }
      this.#deliver({ kind: 'tool', callId: call.callId, name: call.name, text: `That request failed: ${e.error}.`, gen: call.gen, request: call.request })
    }
  }

  submit(callId: string, name: string, request: string, gen: number, attempts = 0) {
    const id = randomUUID()
    this.calls.set(id, { callId, name, request, attempts, gen })
    try {
      const direct = this.direct ? ` [direct: ${this.direct}]` : ''
      coordinator.submit(id, `[live voice]${isOwner() ? (this.arabic ? ' [he is speaking Arabic]' : '') : speakingTag(this.language)}${direct} ${request}`, 'live')
    } catch (error) {
      this.calls.delete(id)
      const epoch = this.epoch
      setTimeout(() => epoch === this.epoch && this.submit(callId, name, request, gen, attempts + 1), Math.min(60_000, 5000 * 2 ** attempts))
      logger.warn({ error: String(error) }, 'liveg: coordinator unavailable, will retry')
    }
  }

  /** His words the voice didn't hand over: the bridge passes them to Claude itself (see voice_guard). */
  passOn(words: string, gen: number, said = '') {
    this.submit(`${AUTO}${randomUUID()}`, 'ask_claude', passOnText(words, said), gen)
  }

  #deliver(item: Conversation['outbox'][number]) {
    if (this.relay?.ready) this.relay.send(item)
    else this.outbox.push(item)
  }

  flush(relay: Relay) {
    for (const item of this.outbox.splice(0)) relay.send(item)
  }

  get pending() {
    return this.calls.size
  }
}

const conversation = new Conversation()

/**
 * Why Gemini counts as stuck, or null: it was given an answer or update and hasn't started saying
 * it, it began a turn and never finished it, or he has been talking for 3 s and it hasn't reacted.
 * Waiting on Claude owes nothing, so a slow answer never counts.
 */
export function stallReason(
  s: { lifeAt: number; owedSince: number; voiceBusy: boolean; unheardMs: number; unheardSince: number },
  now: number,
  stallMs = STALL_MS,
  notHearingMs = NOT_HEARING_MS
): 'answer_not_said' | 'turn_never_finished' | 'not_hearing_him' | null {
  if (s.owedSince && now - Math.max(s.owedSince, s.lifeAt) > stallMs) return 'answer_not_said'
  if (s.voiceBusy && now - s.lifeAt > stallMs) return 'turn_never_finished'
  if (s.unheardMs >= notHearingMs && s.unheardSince && s.lifeAt < s.unheardSince && now - s.unheardSince > stallMs) return 'not_hearing_him'
  return null
}

/**
 * Session updates wait while his words are owed an answer. Until 2026-11-09 an update went 2 s
 * after he stopped talking, often before the voice had answered him (it was still calling
 * ask_claude, or waiting for the hand-off result): the update became the newest turn, was read out
 * first, and his question was left unanswered (5 times in 6 minutes on one call).
 */
export const OWED_HOLD_MS = 10_000 // after his words, at most this long for the voice to answer
export const TOOL_REPLY_HOLD_MS = 5_000 // after a tool's result reaches the voice, time to say it
/** A call back within this long after a dropped one carries on the same conversation, without a hello. */
export const CONTINUE_AFTER_DROP_MS = 30 * 60_000
export const RESUMED_HOLD_MS = 2_500 // a resumed connection: he may be mid-sentence after a drop

/**
 * When a turn ends: until when updates are still held for his words (0 = not held).
 * - The voice read an update: that doesn't answer him. If he talked over it, his words wait their turn.
 * - It called a tool without saying anything: its answer follows the tool's result.
 * - It answered him, or stayed silent (it judged the sound wasn't for it): nothing is owed.
 */
export function holdAfterTurn(t: { heldUntil: number; heard: boolean; said: boolean; tool: boolean; updateTurn: boolean }, now: number): number {
  if (t.updateTurn) return t.heard ? Math.max(t.heldUntil, now + OWED_HOLD_MS) : t.heldUntil
  if (t.tool && !t.said) return Math.max(t.heldUntil, now + OWED_HOLD_MS)
  return 0
}

export type Unsaid = { text: string; target?: string; state?: string }

/**
 * A call he ended on purpose: what reached the bridge for him but was never said. That's answers
 * handed to the voice that it didn't say (`unspoken`), results held back while closing, and updates
 * still waiting in the queue or outbox. The conversation is reset right after, so anything
 * left out here was lost without a call-back or notification. Until 2026-11-18 the waiting updates
 * were. Hand-off confirmations ("sent", "ack") were already said, and the same text counts once.
 */
export function unsaidOnClose(unspoken: string[], heldBack: Unsaid[], waiting: Conversation['outbox']): Unsaid[] {
  const all: Unsaid[] = [
    ...unspoken.map((text) => ({ text, state: 'answer' })),
    ...heldBack,
    ...waiting
      .filter((w) => w.state !== 'sent' && w.state !== 'ack')
      .map((w) => ({ text: w.text, target: w.kind === 'tool' ? w.target : w.from, state: w.state })),
  ]
  const seen = new Set<string>()
  return all.filter((m) => Boolean(m.text.trim()) && !seen.has(m.text) && Boolean(seen.add(m.text)))
}

// ---------------------------------------------------------------------------- relay
/** One phone connection, relayed to one (reconnecting) Gemini Live connection. */
export class Relay {
  #phone: WebSocket
  #gemini: WebSocket | null = null
  #closed = false
  #reconnects = 0
  #greeted = false // said hello on this call (a reconnect mid-call doesn't say it again)
  static #gen = 0
  gen = 0 // which Gemini connection is current; tool calls belong to one
  #idleTimer: NodeJS.Timeout
  // Update queue: session updates wait until neither he nor the voice has spoken for 2 s, and until
  // the voice has answered what he said (see holdAfterTurn), then go one at a time, so they never
  // cut into a sentence, into each other, or in front of the answer to his question.
  #queue: Array<{ kind: 'update'; text: string; from?: string; final?: boolean; state?: string; turnIds?: string[] }> = []
  #queueTimer: NodeJS.Timeout | undefined
  #heldUntil = 0 // updates wait until then: his words are owed an answer
  #holdLogged = false
  #usage: any = null // Gemini's token count for the turn under way (usageMetadata), logged at its end
  #toolThisTurn = false // the voice called a tool in the turn under way
  #heardAt = 0 // last time Gemini transcribed his voice
  #voiceBusy = false // the voice is mid-answer
  // Native iPhone call without echo cancellation: the mic hears the loudspeaker, so while the
  // voice is playing his mic audio is replaced with silence (no barge-in, but no echo loop).
  #echoGate = false
  #connectStartedAt = 0
  #endReason: 'user_asked' | 'user_goodbye' = 'user_asked'
  #heldOpen = false
  #ending = false // end_call was called: the call is closing
  #heldBack: Array<{ text: string; target?: string; state?: string }> = [] // arrived while closing, not said
  #heard = '' // his words this turn, from Gemini's transcript
  static #creditsNotifiedAt = 0 // last "out of Gemini credits" notification
  static #relayNotifiedAt = new Map<number, number>() // last notification per relay close code
  #lowSaid = false // the relay's "about five minutes left" was said on this call
  #seed: HistoryTurn[] = [] // the recent conversation, for a fresh Gemini session
  #blockedChoices: string[] = [] // denial ids, in the order blocked_requests read them out
  #reminderChoices: string[] = [] // reminder ids, in the order list_reminders read them out
  // Quiet mode: set when he asks; `active` once the voice has said its "تمام" (until then its audio still plays).
  #quiet: { until: number; armedAt: number; active: boolean } | null = null
  #quietTimers: NodeJS.Timeout[] = []
  #micEnded = false // audioStreamEnd was sent; the next audio frame reopens the stream
  #micGap: NodeJS.Timeout | undefined
  // His words the bridge will pass on unless the voice hands them over itself first (PASS_ON_GRACE_MS).
  #pendingPassOn: { words: string; said: string; gen: number; timer: NodeJS.Timeout; heardSince: string } | null = null
  #recentWords: Array<{ at: number; text: string }> = [] // his words, last ~20 s (talk_to checks them)
  #heardStartAt = 0 // when his words this turn began
  #askedAt = 0 // last ask_claude call
  #beatOn = false // the phone plays the waiting beat ('working' with a label)
  #playUntil = 0 // when the phone finishes playing what was sent (24 kHz PCM16 = 48 bytes/ms)
  #voiceDoneAt = 0
  #awaitingTurn = false // an update was sent; wait for the voice to finish saying it
  #sentAt = 0
  #said = '' // what the voice said this turn (logged, to check its language)
  // The same, for the call transcript in the app (flushed in conversation order, see #flushTranscript).
  #tHeard = ''
  #tSaid = ''
  // His words since the voice last called a tool: if a turn ends without one, the bridge passes them on.
  #unpassed = ''
  // Gemini re-says a hand-off confirmation ("sent") even on SILENT. When a turn starts right after
  // one (and he isn't talking), it is that repeat: the phone doesn't play it.
  #handOffAt = 0
  #turnDecided = false
  #muting = false
  #endAfterGoodbye: NodeJS.Timeout | undefined
  #beat: NodeJS.Timeout | undefined
  #pongAt = Date.now()
  #endRequestedAt = 0
  #turnStartedAt = 0 // when the voice's current turn began producing audio
  // Replies (turn ids) handed to the voice to say, for Chat's "read aloud" mark (services/spoken.ts):
  // the first turn that starts after one was handed over says it: read if that turn ends normally,
  // cut if he talks over it. One repeated on a new connection loses its id (no mark).
  #voicing: { ids: string[]; at: number }[] = []
  #markVoicing(status: 'read' | 'cut') {
    const said = this.#voicing.filter((v) => v.at <= this.#turnStartedAt)
    if (!said.length) return
    this.#voicing = this.#voicing.filter((v) => !said.includes(v))
    const heard = status === 'cut' ? Date.now() - this.#turnStartedAt >= HEARD_MS : undefined
    for (const v of said) for (const id of v.ids) markSpoken(id, status, 'real-time', heard)
  }
  #startedAt = Date.now()
  // Watchdog for a silent Gemini: when it last sent anything (audio, transcript, tool call), since
  // when it owes a reply (an answer or update was sent), and how much of his speech it hasn't reacted to.
  #lifeAt = Date.now()
  #owedSince = 0
  #unheardMs = 0
  #unheardSince = 0
  #unsticks: number[] = []
  ready = false
  voice: string

  #callKey = `liveg:${randomUUID()}`
  #recap: string[] = []
  // The in-app browser (iPhone app only): steps sent to the phone, waiting for its answer.
  #browserOk = false
  #browserWaits = new Map<string, (result: string) => void>()

  constructor(phone: WebSocket, voice: string | null) {
    this.#phone = phone
    this.voice = voice && (LIVEG_VOICES as readonly string[]).includes(voice) ? voice : env.get('LIVEG_VOICE') || 'Charon'
    conversation.relay?.close('replaced')
    conversation.relay = this
    conversation.lastActivity = Date.now() // a new call starts its own silence timer
    phone.on('message', (data, isBinary) => this.#fromPhone(data as Buffer, isBinary))
    phone.on('close', () => this.close('phone_closed'))
    phone.on('error', () => {})
    this.#idleTimer = setInterval(() => this.#watchdog(), 15_000)
    // Liveness both ways: a heartbeat the phone checks, and pings it must answer.
    phone.on('pong', () => (this.#pongAt = Date.now()))
    this.#beat = setInterval(() => {
      if (Date.now() - this.#pongAt > 20_000) {
        this.#log('warn', 'phone stopped answering pings')
        try {
          phone.terminate()
        } catch {}
        return this.close('phone_dead')
      }
      this.#toPhone({ type: 'hb' })
      try {
        phone.ping()
      } catch {}
      this.#checkStall()
    }, 5000)
    coordinator.callOpened(this.#callKey)
    this.#log('info', 'phone connected', { voice: this.voice, resuming: Boolean(conversation.handle) })
    this.#connectGemini()
  }

  #log(level: 'info' | 'warn', msg: string, data: Record<string, unknown> = {}) {
    logger[level]({ seconds: Math.round((Date.now() - this.#startedAt) / 1000), ...data }, `liveg: ${msg}`)
  }

  #toPhone(obj: Record<string, unknown>) {
    if (obj.type === 'working') this.#beatOn = obj.label != null
    if (this.#phone.readyState === WebSocket.OPEN) this.#phone.send(JSON.stringify(obj))
  }

  /** Directions or a link from outside the voice (phoneOpen): false when the phone isn't connected. */
  sendToPhone(obj: Record<string, unknown>) {
    if (this.#phone.readyState !== WebSocket.OPEN) return false
    this.#log('info', String(obj.type), obj.type === 'open_maps' ? { destination: obj.destination, by: 'tool' } : { host: new URL(String(obj.url)).host, by: 'tool' })
    this.#phone.send(JSON.stringify(obj))
    return true
  }

  /**
   * Writes what Gemini heard from him, then what the voice said, to the call transcript. Gemini's
   * transcript of his voice often arrives after the voice has started answering, so lines are
   * written in conversation order at turn ends rather than as the text comes in. A repeated
   * confirmation that was muted on his phone isn't written: he never heard it.
   */
  #flushTranscript({ said = true, interrupted = false }: { said?: boolean; interrupted?: boolean } = {}) {
    try {
      addLine(this.#callKey, 'you', this.#tHeard)
      this.#tHeard = ''
      if (!said) return
      if (!this.#muting) addLine(this.#callKey, 'voice', this.#tSaid, { interrupted })
      this.#tSaid = ''
    } catch (error) {
      this.#log('warn', 'transcript write failed', { error: String(error) })
    }
  }

  #connectGemini() {
    const up = geminiUpstream()
    if (!up) {
      // Still being fetched from 1Password (can take ~30 s after a restart): retry shortly.
      if (isPending('GEMINI_API_KEY') && this.#reconnects < 12) {
        this.#toPhone({ type: 'state', state: 'reconnecting' })
        this.#reconnects++
        setTimeout(() => !this.#closed && this.#connectGemini(), 5000)
        return
      }
      this.#toPhone({ type: 'error', message: 'Gemini key not available on the bridge.' })
      return this.close('no_key')
    }
    // IPv4 only (this Mac's IPv6 is broken and can stall the connect), and give up on a
    // connect that hangs so the reconnect below retries instead of leaving him in silence.
    const ws = new WebSocket(`${up.ws}${GEMINI_WS_PATH}`, { headers: up.headers, family: 4, handshakeTimeout: 8000 })
    this.#gemini = ws
    this.gen = ++Relay.#gen
    this.ready = false
    this.#connectStartedAt = Date.now()
    this.#log('info', 'gemini connecting', { attempt: this.#reconnects, resuming: Boolean(conversation.handle) })
    ws.on('open', async () => {
      this.#log('info', 'gemini socket open', { ms: Date.now() - this.#connectStartedAt })
      // A fresh session (no resumption handle: a new call, or a restart that couldn't resume) starts
      // with the recent call transcript as its history, so the voice keeps the thread.
      this.#seed = conversation.handle ? [] : historyTurns(listLines(), Date.now())
      const phrases = VOCAB ? await vocabularyPhrases() : []
      const langs = liveLanguages()
      this.#log('info', 'gemini setup', { phrases: phrases.length, langs: langs.join(','), smart: SMART, speechOnlyTurns: SPEECH_ONLY_TURNS })
      // Open but never set up: drop it, and the close handler reconnects.
      setTimeout(() => {
        if (this.#gemini === ws && !this.ready && !this.#closed) {
          this.#log('warn', 'gemini setup timed out, retrying', { ms: Date.now() - this.#connectStartedAt })
          ws.terminate()
        }
      }, 10_000)
      ws.send(
        JSON.stringify({
          setup: {
            model: `models/${env.get('LIVEG_MODEL') || 'gemini-3.8-live'}`,
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
            },
            systemInstruction: {
              parts: [
                {
                  text:
                    instructions() +
                    personalize(
                      (isOwner()
                        ? conversation.arabic
                          ? '\n\nHe was speaking Gulf Arabic last time: open and continue in Gulf Arabic until he switches to English.'
                          : ''
                        : conversation.language
                          ? `\n\nHe was speaking ${languageName(conversation.language)} last time: open and continue in it until he switches.`
                          : '') +
                        (this.#seed.length ? RESTORED_NOTE : '') +
                        BLOCKED_NOTE +
                        (remindersEnabled() ? reminderNote() : '') +
                        (quietEnabled() ? QUIET_NOTE : '')
                    ),
                },
              ],
            },
            tools: personalizeDescriptions([
              {
                functionDeclarations: [
                  {
                    name: 'ask_claude',
                    description:
                      "Hand what he says to his Claude coordinator, which does all the real work on his sessions. Use it for everything except greetings, thanks, goodbyes and the other tools here. The answer arrives later by itself.",
                    parameters: {
                      type: 'OBJECT',
                      properties: { request: { type: 'STRING', description: 'His request as one complete sentence.' } },
                      required: ['request'],
                    },
                    behavior: 'NON_BLOCKING',
                  },
                  {
                    name: 'open_directions',
                    description:
                      `Open Google Maps driving directions on his phone ("take me to…", "ودني…"). Pass the place as he said it${inKuwait() ? ', plus "Kuwait" if he gave no area' : ''}.`,
                    parameters: {
                      type: 'OBJECT',
                      properties: { destination: { type: 'STRING', description: inKuwait() ? 'The place, e.g. "The Avenues Mall, Kuwait".' : 'The place, with its city if he said one.' } },
                      required: ['destination'],
                    },
                  },
                  {
                    name: 'open_link',
                    description:
                      'Open a web page in the browser on his phone. Only a full https:// address you were given; never guess one (ask ask_claude for it).',
                    parameters: {
                      type: 'OBJECT',
                      properties: {
                        url: { type: 'STRING', description: 'The full address, starting with https://' },
                        title: { type: 'STRING', description: 'A short name for the page, e.g. "Google Cloud billing".' },
                      },
                      required: ['url'],
                    },
                  },
                  {
                    name: 'browser',
                    description:
                      'Drive the browser in his Underboss app, one step at a time: open (a url), read (the screen, with numbered items), click (a number from the last read), scroll, back, close. Each step returns the new page.',
                    parameters: {
                      type: 'OBJECT',
                      properties: {
                        action: { type: 'STRING', enum: ['open', 'read', 'click', 'scroll', 'back', 'close'] },
                        url: { type: 'STRING', description: 'For open: the full address, or a domain like digitalocean.com.' },
                        target: { type: 'STRING', description: 'For click: the number shown in brackets in the last read, e.g. "12".' },
                        direction: { type: 'STRING', enum: ['down', 'up'], description: 'For scroll.' },
                      },
                      required: ['action'],
                    },
                  },
                  {
                    name: 'talk_to',
                    description:
                      'Send his requests straight to one session, only after the exact words "خلني اكلم مباشرة"; "voice-coordinator" goes back to normal.',
                    parameters: {
                      type: 'OBJECT',
                      properties: {
                        session: {
                          type: 'STRING',
                          description: 'The session he named, in English letters; empty if he named none; or "voice-coordinator".',
                        },
                      },
                      required: ['session'],
                    },
                  },
                  {
                    name: 'blocked_requests',
                    description:
                      'List the recently blocked actions he can still allow, numbered.',
                  },
                  {
                    name: 'allow_blocked',
                    description:
                      'Allow one of them from now on, straight away (only when he asked to allow it): the bridge checks his own words.',
                    parameters: {
                      type: 'OBJECT',
                      properties: { number: { type: 'INTEGER', description: 'Its number from blocked_requests (1 = the newest).' } },
                      required: ['number'],
                    },
                  },
                  ...(remindersEnabled() ? reminderTools : []),
                  ...(quietEnabled() ? [quietTool] : []),
                  {
                    name: 'end_call',
                    description:
                      'End the call: call_back true when he asks to be called back later, false for a plain goodbye to you. Not for a goodbye he wants passed on ("tell my father goodbye" is a request for ask_claude), says to someone beside him, or only talks about. Call it before speaking, then say what the result asks. His requests keep running.',
                    parameters: {
                      type: 'OBJECT',
                      properties: {
                        call_back: {
                          type: 'BOOLEAN',
                          description: 'true = call me back later; false = goodbye.',
                        },
                      },
                    },
                  },
                ],
              },
            ]),
            // Wait longer before deciding he has finished talking (pauses mid-sentence in
            // Arabic were cutting him off). Interrupting the voice still works as before.
            realtimeInputConfig: {
              ...(SPEECH_ONLY_TURNS ? { turnCoverage: 'TURN_INCLUDES_ONLY_ACTIVITY' } : {}),
              automaticActivityDetection: {
                // Background noise (air conditioning, a car engine) was starting "speech" and
                // cutting the voice off: need clearer, sustained sound before he counts as talking.
                startOfSpeechSensitivity: (env.get('LIVEG_START_SENSITIVITY') as string | undefined) ?? 'START_SENSITIVITY_LOW',
                prefixPaddingMs: env.get('LIVEG_PREFIX_MS') ?? 300,
                endOfSpeechSensitivity: 'END_SENSITIVITY_LOW',
                silenceDurationMs: env.get('LIVEG_SILENCE_MS') ?? 1200,
              },
            },
            ...(PROACTIVE ? { proactivity: { proactiveAudio: true } } : {}),
            // Transcribe him only as these languages (his Arabic was coming out as Spanish or
            // Portuguese text). Not in Google's docs, but the setup accepts it; LIVEG_LANGS="" turns it off.
            inputAudioTranscription: {
              ...(langs.length ? { languageCodes: langs } : {}),
              ...(phrases.length ? { customVocabulary: phrases } : {}),
              ...(SMART ? { mode: 'SMART' } : {}),
            },
            outputAudioTranscription: {},
            contextWindowCompression: { triggerTokens: CTX_TRIGGER, slidingWindow: { targetTokens: CTX_TARGET } },
            sessionResumption: conversation.handle ? { handle: conversation.handle } : {},
            // The restored turns are sent right after setupComplete; they don't start a reply.
            ...(this.#seed.length ? { historyConfig: { initialHistoryInClientContent: true } } : {}),
          },
        })
      )
    })
    ws.on('message', (data) => {
      let m: any
      try {
        m = JSON.parse(String(data))
      } catch {
        return
      }
      this.#fromGemini(m)
    })
    ws.on('close', (code, reason) => {
      if (this.#gemini !== ws) return
      this.ready = false
      if (this.#closed) return
      this.#log('warn', 'gemini connection closed', { code, reason: String(reason).slice(0, 200) })
      // A paid relay ended it (docs/relay-billing-plan.md 1.3): out of call time, account refused,
      // daily limit, or Gemini down for everyone. End the call with that reason and tell him once
      // an hour per kind; never the "top up at ai.studio" text below, which is for his own key.
      const relayEnd = RELAY_CLOSE[code]
      if (relayEnd && up.viaRelay) {
        this.#log('warn', 'relay ended the call', { code, reason: relayEnd.reason })
        if (relayEnd.text && Date.now() - (Relay.#relayNotifiedAt.get(code) ?? 0) > 3600_000) {
          Relay.#relayNotifiedAt.set(code, Date.now())
          notify({ title: 'Underboss', body: relayEnd.text, tag: `relay-${relayEnd.reason}` }, { always: true }).catch(() => {})
        }
        return this.close(relayEnd.reason)
      }
      // The Gemini key's prepaid credits ran out: every retry fails the same way and he'd sit on a
      // silent "listening" (2026-11-04 and 11-09). End the call and tell him why, once an hour.
      if (/prepayment credits are depleted|billing/i.test(String(reason))) {
        this.#log('warn', 'gemini out of credits: ending the call')
        if (Date.now() - Relay.#creditsNotifiedAt > 3600_000) {
          Relay.#creditsNotifiedAt = Date.now()
          // sent even with his notifications off (2026-11-22: they were off, so calls just closed with no reason)
          notify(
            {
              title: 'Underboss is out of Gemini credits',
              body: "Gemini refused the call: the API key's prepaid credits ran out. Top up at ai.studio/projects; calls work again right away.",
              tag: 'gemini-credits',
            },
            { always: true }
          ).catch(() => {})
        }
        return this.close('gemini_out_of_credits')
      }
      // An expired resumption handle fails forever, and one still held by the last call ("already
      // connected to an existing client") fails until Gemini lets go: drop it and start fresh.
      if (conversation.handle && /not found|expired|invalid|already connected/i.test(String(reason))) {
        this.#log('warn', 'gemini resumption handle expired, starting a fresh session')
        conversation.handle = null
      }
      this.#reconnectGemini()
    })
    ws.on('error', (err) => this.#log('warn', 'gemini error', { error: err.message }))
  }

  #reconnectGemini() {
    if (this.#closed) return
    const delay = Math.min(15_000, 500 * 2 ** this.#reconnects++)
    this.#toPhone({ type: 'state', state: 'reconnecting' })
    setTimeout(() => !this.#closed && this.#connectGemini(), delay)
  }

  #fromGemini(m: any) {
    // A paid relay's own messages (never sent by Gemini): the balance for the app, and a spoken
    // warning when about five minutes are left. The relay ends the call itself at zero (4402).
    if (m.relay) {
      const r = m.relay
      if (r.availableMicro !== undefined) noteBalance(r.availableMicro)
      this.#log('info', 'relay message', { type: r.type })
      if (r.type === 'low' && !this.#lowSaid) {
        this.#lowSaid = true
        this.send({ kind: 'update', text: 'About five minutes of call time left.' })
      }
      return
    }
    if (m.usageMetadata) this.#usage = m.usageMetadata
    if (m.serverContent || m.toolCall) {
      this.#lifeAt = Date.now()
      this.#unheardMs = 0
      this.#unheardSince = 0
      const sc = m.serverContent
      if (m.toolCall || sc?.turnComplete || sc?.interrupted || sc?.outputTranscription?.text || sc?.modelTurn?.parts?.some((p: any) => p.inlineData?.data))
        this.#owedSince = 0
    }
    if (m.setupComplete) {
      this.#lifeAt = Date.now()
      if (this.#seed.length) {
        // Before any of his audio: history first, ended with turnComplete (no reply is generated).
        this.#gemini?.send(JSON.stringify({ clientContent: { turns: this.#seed, turnComplete: true } }))
        this.#log('info', 'gemini history restored', { turns: this.#seed.length, chars: this.#seed.reduce((n, t) => n + t.parts[0].text.length, 0) })
        this.#seed = []
      }
      this.ready = true
      this.#reconnects = 0
      this.#toolThisTurn = false
      // Back after a drop or a reconnect: give him a moment to go on before anything is read out.
      if (conversation.handle) this.#heldUntil = Math.max(this.#heldUntil, Date.now() + RESUMED_HOLD_MS)
      this.#log('info', 'gemini session ready', { resumed: Boolean(conversation.handle), ms: Date.now() - this.#connectStartedAt })
      this.#toPhone({ type: 'state', state: 'live' })
      // Take what an earlier connection left unsaid before queuing anything new; whatever is
      // sent below is added to `unspoken` itself and must not be repeated (2026-10-11 bug).
      const left = conversation.unspoken.splice(0)
      conversation.flush(this)
      const hadRecap = this.#recap.length > 0
      this.#sendRecap()
      // He picked a session before this call (a resumed connection already knows).
      if (conversation.direct && !conversation.handle) {
        const name = conversation.direct.replace(/-/g, ' ')
        this.#enqueue({
          kind: 'update',
          text: `He is talking directly to the ${name} session: pass everything he asks, in his own words, to ask_claude; it goes straight to that session. Mention it in a few words when you greet him.`,
        })
      }
      if (left.length) {
        this.#log('info', 'repeating answers the drop cut off', { count: left.length })
        this.#enqueue({ kind: 'update', text: `The line dropped before you said this; tell him now: ${left.join(' Then: ')}` })
      }
      // Say hello as the call connects, so he hears it's live. Anything waiting (missed replies, the
      // session he's talking to) is said instead, which tells him the same.
      if (!this.#greeted && !conversation.handle) {
        this.#greeted = true
        // A call that dropped minutes ago (his phone switched networks) continues: no new hello,
        // even though Gemini's session had to start fresh (its history restored above).
        const continuing = conversation.greeted && conversation.droppedAt > 0 && Date.now() - conversation.droppedAt < CONTINUE_AFTER_DROP_MS
        if (continuing) {
          this.#log('info', 'reconnected after a drop: carrying on without a hello', { droppedS: Math.round((Date.now() - conversation.droppedAt) / 1000) })
          if (!left.length)
            this.#enqueue({
              kind: 'update',
              text: !isOwner()
                ? backLine(conversation.language)
                : conversation.arabic
                ? 'The line dropped and the call has just reconnected. Do not greet him again: say only that you are back in one or two Kuwaiti words (e.g. "رجعت"), then carry on where you left off and listen.'
                : 'The line dropped and the call has just reconnected. Do not greet him again: say only that you are back in two or three words (e.g. "I\'m back."), then carry on where you left off and listen.',
            })
        } else if (!hadRecap && !left.length && !conversation.direct)
          this.#enqueue({
            kind: 'update',
            text: !isOwner()
              ? helloLine(conversation.language)
              : conversation.arabic
              ? 'The call just connected. Greet him now with one short, warm hello in Kuwaiti Arabic (e.g. "هلا، آمر؟"), nothing more, then listen.'
              : 'The call just connected. Greet him now with one short hello in English (e.g. "Hi, I\'m here."), nothing more, then listen.',
          })
      }
      conversation.greeted = true
      return
    }
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) {
      conversation.handle = m.sessionResumptionUpdate.newHandle
      return
    }
    if (m.goAway) {
      // Connection is about to end (≈10 min limit): reconnect now with the resumption handle.
      this.#log('info', 'gemini goAway, resuming on a new connection', { timeLeft: m.goAway.timeLeft })
      const old = this.#gemini
      this.#gemini = null
      try {
        old?.close()
      } catch {}
      return this.#connectGemini()
    }
    if (m.toolCall?.functionCalls) {
      this.#toolThisTurn = true
      const unpassed = this.#unpassed
      this.#unpassed = '' // the voice acted on what he said
      // ask_claude already took this turn's words (same message, or an earlier one since he spoke).
      const askedToo =
        m.toolCall.functionCalls.some((c: { name: string }) => c.name === 'ask_claude') || (this.#askedAt > 0 && this.#askedAt >= this.#heardStartAt)
      for (const c of m.toolCall.functionCalls) {
        if (c.name === 'end_call') {
          // "Call me later" arms a call-back ring; a plain goodbye just hangs up.
          this.#endReason = c.args?.call_back === false ? 'user_goodbye' : 'user_asked'
          this.#ending = true
          const pending = conversation.unspoken.splice(0)
          this.#log('info', `end_call: ${this.#endReason === 'user_goodbye' ? 'he said goodbye' : 'he asked to be called back later'}`, { unspoken: pending.length })
          // Rings switched off in the app's Settings, or no phone here that can ring: don't promise a call.
          const promise = this.#endReason === 'user_asked' ? callBackPromise() : 'call'
          const noRing =
            promise === 'notify'
              ? ' Calling him back is not possible now: in the goodbye, say you will send him a notification instead of calling.'
              : promise === 'app'
                ? ' Neither a call nor a notification is possible now: in the goodbye, say the answers will be waiting in the app.'
                : ''
          // An answer already arrived but wasn't said yet: say it before hanging up.
          const result = pending.length
            ? `Now tell him this in one or two sentences, then say a one-line goodbye: ${pending.join(' Then: ')}${noRing}`
            : `Now say a one-line goodbye in his language.${noRing}`
          this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
          // Hang up after the voice has said it (a turn that starts after this response), or after a fallback.
          this.#endRequestedAt = Date.now()
          this.#endAfterGoodbye = setTimeout(() => this.#closeWhenQuiet(), pending.length ? 25_000 : 10_000)
          continue
        }
        if (c.name === 'talk_to') {
          this.#talkTo(c, { askedToo, unpassed })
          continue
        }
        if (c.name === 'blocked_requests' || c.name === 'allow_blocked') {
          this.#blocked(c)
          continue
        }
        if (c.name === 'quiet_mode') {
          this.#quietMode(c)
          continue
        }
        if (c.name === 'set_reminder' || c.name === 'list_reminders' || c.name === 'cancel_reminder') {
          this.#reminder(c)
          continue
        }
        if (c.name === 'open_directions') {
          // Hand off to the Google Maps app with the destination filled in (the phone opens it).
          const destination = String(c.args?.destination ?? '').trim().slice(0, 200)
          const url = mapsUrl(destination)
          this.#log('info', 'open_directions', { destination })
          this.#toPhone({ type: 'open_maps', destination, url })
          const result = destination
            ? `Google Maps is opening on his phone with directions to ${destination}. Tell him in a few words.`
            : 'No destination was given: ask him where to.'
          this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
          continue
        }
        if (c.name === 'open_link') {
          // Hand a web page to the phone, which opens it in Safari (or a notification to tap).
          const raw = String(c.args?.url ?? '').trim()
          const title = String(c.args?.title ?? '').trim().slice(0, 80)
          let url = ''
          try {
            const u = new URL(raw)
            if (u.protocol === 'https:' || u.protocol === 'http:') url = u.toString()
          } catch {}
          this.#log('info', 'open_link', { host: url ? new URL(url).host : 'invalid' })
          if (url) this.#toPhone({ type: 'open_link', url, title })
          const result = url
            ? `${title || 'The page'} is opening on his phone. Tell him in a few words.`
            : 'That is not a full web address. Do not guess one: ask ask_claude for the exact link, or tell him you do not have it.'
          this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
          continue
        }
        if (c.name === 'browser') {
          this.#browserStep(c)
          continue
        }
        if (c.name !== 'ask_claude') continue
        if (this.#pendingPassOn) {
          // The voice is handing words over itself. Nothing new from him since: it's the same request,
          // so the bridge's copy is dropped. Otherwise his earlier words still go, now.
          if (this.#pendingPassOn.heardSince.trim()) this.#firePassOn('he said more')
          else {
            clearTimeout(this.#pendingPassOn.timer)
            this.#log('info', 'pass-on dropped: the voice handed it over itself', { text: this.#pendingPassOn.words.slice(0, 120) })
            this.#pendingPassOn = null
          }
        }
        if (this.#quiet?.active) {
          // He asked for quiet: what the voice hears now (people in the room) isn't for Claude.
          this.#log('info', 'quiet mode: ask_claude ignored', { request: String(c.args?.request ?? '').slice(0, 120) })
          this.#gemini?.send(
            JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result: 'He asked you to stay quiet: pass nothing on. Only when he asks you to talk again, call quiet_mode with on false.', scheduling: 'SILENT' } }] } })
          )
          continue
        }
        const request = String(c.args?.request ?? '').trim()
        this.#log('info', 'ask_claude', { request: request.slice(0, 160) })
        this.#askedAt = Date.now()
        // His words first, then what the voice made of them for Claude.
        this.#flushTranscript({ said: false })
        addLine(this.#callKey, 'handoff', request)
        this.#toPhone({ type: 'working', label: 'Asking Claude…' })
        if (request) conversation.submit(c.id, c.name, request, this.gen)
      }
      return
    }
    const sc = m.serverContent
    if (!sc) return
    if (sc.interrupted) {
      if (!this.#muting && this.#said.trim()) this.#markVoicing('cut') // he talked over what it was reading him
      this.#flushTranscript({ interrupted: true })
      if (this.#muting) this.#log('info', 'muted a repeated confirmation (interrupted)', { text: this.#said.trim().slice(0, 200) })
      this.#muting = false
      this.#turnDecided = false
      this.#playUntil = 0
      this.#toPhone({ type: 'interrupted' })
      this.#voiceBusy = false
      this.#voiceDoneAt = Date.now()
    }
    if (!this.#turnDecided && (sc.modelTurn?.parts?.some((p: any) => p.inlineData?.data) || sc.outputTranscription?.text)) {
      this.#turnDecided = true
      const since = Date.now() - this.#handOffAt
      this.#muting = since < HANDOFF_REPEAT_MS && this.#heardAt < this.#handOffAt
      this.#handOffAt = 0
    }
    for (const p of sc.modelTurn?.parts ?? []) {
      if (p.inlineData?.data) {
        if (!this.#voiceBusy) this.#turnStartedAt = Date.now()
        this.#voiceBusy = true
      }
      if (p.inlineData?.data && !this.#muting && !this.#quiet?.active && this.#phone.readyState === WebSocket.OPEN) {
        const pcm = Buffer.from(p.inlineData.data, 'base64')
        this.#playUntil = Math.max(this.#playUntil, Date.now()) + pcm.length / 48
        this.#phone.send(pcm, { binary: true })
      }
    }
    if (sc.inputTranscription?.text) {
      if (!this.#heard) this.#heardStartAt = Date.now()
      this.#heard += sc.inputTranscription.text
      this.#recentWords.push({ at: Date.now(), text: sc.inputTranscription.text })
      if (this.#recentWords.length > 200) this.#recentWords.splice(0, 100)
      this.#tHeard += sc.inputTranscription.text
      this.#unpassed += sc.inputTranscription.text
      if (this.#pendingPassOn) this.#pendingPassOn.heardSince += sc.inputTranscription.text
      // He's talking again after a hand-off: the conversation goes on while Claude works, so the
      // waiting beat stops (2026-12-02, "keep chatting with me instead of waiting"). The answer
      // still comes in at his next pause. Words arriving just after the call are the same turn's.
      if (this.#beatOn && Date.now() - this.#askedAt > BEAT_KEEP_MS) {
        this.#toPhone({ type: 'working', label: null })
        this.#log('info', 'waiting beat stopped: he is talking again')
      }
      this.#heldUntil = Math.max(this.#heldUntil, Date.now() + OWED_HOLD_MS) // his words come before any update
      conversation.lastActivity = Date.now()
      conversation.heard(sc.inputTranscription.text)
      this.#toPhone({ type: 'caption', role: 'user', text: sc.inputTranscription.text })
    }
    if (sc.outputTranscription?.text) {
      this.#said += sc.outputTranscription.text
      this.#tSaid += sc.outputTranscription.text
      if (!this.#muting && !this.#quiet?.active) this.#toPhone({ type: 'caption', role: 'assistant', text: sc.outputTranscription.text })
    }
    if (sc.turnComplete) {
      const words = this.#unpassed.trim()
      this.#unpassed = '' // each turn is judged once: noise it ignored never joins his next sentence
      const passOn = Boolean(words) && !this.#quiet && shouldPassOn(words, this.#muting ? '' : this.#said, { ending: this.#ending })
      // Quiet starts once the voice has said its short "تمام" (the turn after quiet_mode on).
      if (this.#quiet && !this.#quiet.active && this.#said.trim() && Date.now() > this.#quiet.armedAt) this.#quietStart()
      if (passOn) this.#log('info', 'voice did not pass his words on: passing them to Claude', { text: words.slice(0, 160), said: this.#said.trim().slice(0, 120) })
      this.#flushTranscript() // his words, then what the voice said, then (below) the bridge's hand-off
      if (passOn) {
        this.#firePassOn('replaced') // one at a time: an earlier one still waiting goes now
        const gen = this.gen
        const said = this.#muting ? '' : this.#said.trim()
        this.#pendingPassOn = { words, said, gen, heardSince: '', timer: setTimeout(() => this.#firePassOn('waited'), PASS_ON_GRACE_MS) }
        if (PASS_ON_GRACE_MS <= 0) this.#firePassOn('waited') // the duplicate fix is off: at once, as before
      }
      this.#heldUntil = holdAfterTurn(
        { heldUntil: this.#heldUntil, heard: Boolean(this.#heard.trim()), said: Boolean(this.#said.trim()), tool: this.#toolThisTurn, updateTurn: this.#awaitingTurn },
        Date.now()
      )
      this.#toolThisTurn = false
      // What it heard from him this turn (noise and echo included), next to what it said.
      if (this.#heard.trim()) this.#log('info', 'voice heard', { text: this.#heard.trim().slice(0, 300) })
      // What this turn cost: Gemini bills every reply for its whole context (prompt), so this shows
      // whether the context cap (CTX_TRIGGER/CTX_TARGET) keeps it small.
      if (this.#usage) {
        const u = this.#usage
        const by = (list: any[] | undefined, kind: string) => list?.find((d) => d.modality === kind)?.tokenCount ?? 0
        this.#log('info', 'gemini usage', {
          prompt: u.promptTokenCount ?? 0,
          audioIn: by(u.promptTokensDetails, 'AUDIO'),
          textIn: by(u.promptTokensDetails, 'TEXT'),
          response: u.responseTokenCount ?? 0,
        })
        this.#usage = null
      }
      this.#heard = ''
      if (this.#muting) {
        // Not heard on his phone, so it doesn't count as having said anything waiting.
        this.#log('info', 'muted a repeated confirmation', { text: this.#said.trim().slice(0, 300) })
      } else if (this.#said.trim()) {
        this.#log('info', 'voice said', { text: this.#said.trim().slice(0, 300) })
        conversation.unspoken = []
        this.#markVoicing('read')
      }
      this.#muting = false
      this.#turnDecided = false
      this.#said = ''
      this.#toPhone({ type: 'turn_complete' })
      // A turn already under way when he asked to hang up doesn't count as the goodbye.
      if (this.#endAfterGoodbye && this.#turnStartedAt >= this.#endRequestedAt) {
        clearTimeout(this.#endAfterGoodbye)
        this.#endAfterGoodbye = setTimeout(() => this.#closeWhenQuiet(), 2500)
      }
      this.#voiceBusy = false
      this.#voiceDoneAt = Date.now()
      this.#awaitingTurn = false
      this.#pumpQueue()
    }
  }

  #fromPhone(data: Buffer, isBinary: boolean) {
    if (isBinary) {
      // His voice level, straight from the mic audio (Gemini's transcript arrives seconds late).
      const gated = this.#echoGate && Date.now() < this.#playUntil + 500
      if (!gated && speaking(data)) {
        const now = Date.now()
        // Only steady talking counts (gaps under 4 s), never the voice's own audio playing back.
        if (now - this.#heardAt > 4000) {
          this.#unheardMs = 0
          this.#unheardSince = 0
        }
        this.#heardAt = now
        if (!this.#voiceBusy && now > this.#playUntil + 500) {
          if (!this.#unheardSince) this.#unheardSince = now
          if (!this.#quiet) this.#unheardMs += data.length / 32 // 16 kHz PCM16 = 32 bytes per ms (room talk in quiet mode isn't a stall)
        }
      }
      if (!this.ready || this.#gemini?.readyState !== WebSocket.OPEN) return
      const pcm = gated ? Buffer.alloc(data.length) : data
      this.#micEnded = false // sending audio again reopens the stream
      this.#gemini.send(
        JSON.stringify({ realtimeInput: { audio: { data: pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } })
      )
      // No audio for a while (an older app muted, or the line stalled): his words so far go through.
      clearTimeout(this.#micGap)
      this.#micGap = setTimeout(() => this.#endAudioStream('no audio'), MIC_GAP_MS)
      return
    }
    let m: any
    try {
      m = JSON.parse(String(data))
    } catch {
      return
    }
    if (m.type === 'hangup') this.close('user_tap')
    else if (m.type === 'recap' && Array.isArray(m.items)) {
      this.#recap = m.items.slice(-5).map((t: unknown) => String(t).slice(0, 600))
      if (this.ready) this.#sendRecap()
    }
    else if (m.type === 'caps') this.#browserOk = m.browser === true
    else if (m.type === 'quiet' && m.on === false) this.#quietEnd('he tapped') // the call screen's "tap to let it talk"
    else if (m.type === 'mic' && m.muted === true) this.#endAudioStream('muted') // Mute = he finished speaking
    else if (m.type === 'browser_result' && typeof m.id === 'string') this.#browserWaits.get(m.id)?.(String(m.result ?? '').slice(0, 6000))
    else if (m.type === 'log') {
      if (m.event === 'native_call.opts' && ['0', 'false'].includes(String(m.detail?.vp))) this.#echoGate = true
      this.#log('info', `phone ${String(m.event).slice(0, 40)}`, { detail: m.detail })
    }
  }

  /** The phone on this call has the in-app browser (the iPhone app says so when it connects). */
  get browserReady() {
    return this.#browserOk
  }

  /**
   * One browser step, from the voice's browser tool or a Mac session (`bin/phone-browser.mjs`):
   * the phone runs it in the Voice app's browser and resolves with what the page shows.
   */
  browse(step: { action: string; url?: unknown; target?: unknown; direction?: unknown }, id = `b${randomBytes(6).toString('hex')}`): Promise<string> {
    const action = String(step.action ?? '')
    this.#log('info', 'browser', { action, url: step.url ? String(step.url).slice(0, 120) : undefined, target: step.target })
    if (!this.#browserOk) return Promise.resolve('The browser only works in the Underboss iPhone app, which is not on this call.')
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.#browserWaits.delete(id)
        resolve('The page did not answer in time. Try reading it again, or say it is slow.')
      }, 25_000)
      this.#browserWaits.set(id, (result) => {
        clearTimeout(timeout)
        this.#browserWaits.delete(id)
        resolve(result)
      })
      this.#toPhone({
        type: 'browser',
        id,
        action,
        url: step.url,
        target: step.target != null ? String(step.target) : undefined,
        direction: step.direction,
      })
    })
  }

  /** His words from the last `seconds`, as Gemini transcribed them. */
  #wordsLately(seconds = 20) {
    const since = Date.now() - seconds * 1000
    return this.#recentWords
      .filter((w) => w.at >= since)
      .map((w) => w.text)
      .join('')
  }

  /**
   * "خلني اكلم مباشرة": point his requests straight at one session, or "back to normal" to the
   * coordinator. Gemini decides when to call this and used to switch on any "talk to X", so the
   * bridge only switches to a session when his own words say "خلني اكلم … مباشرة" (Menawer's rule,
   * 2026-11-03). Going back to normal needs no special words.
   */
  async #talkTo(c: { id: string; name: string; args?: any }, turn: { askedToo: boolean; unpassed: string }) {
    const said = String(c.args?.session ?? '').trim()
    const reply = (result: string) =>
      this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
    const nameless = namesNoSession(said)
    let pick = nameless ? null : await resolveSession(said)
    if (pick?.kind === 'coordinator') {
      setDirect(null, false)
      this.#log('info', 'talk_to', { said, pick: 'coordinator' })
      return reply('Back to normal: his requests go to the coordinator, which picks the session again. Tell him in a few words.')
    }
    // His words can trail the tool call by a moment: give the transcript up to 0.75 s.
    let asked = saidTalkDirectly(this.#wordsLately(), !isOwner())
    for (let i = 0; !asked && i < 3; i++) {
      await new Promise((r) => setTimeout(r, 250))
      asked = saidTalkDirectly(this.#wordsLately(), !isOwner())
    }
    this.#recentWords = [] // one "خلني اكلم مباشرة" switches once
    if (!asked) {
      this.#log('info', 'talk_to refused: he did not say "خلني اكلم مباشرة"', { said, heard: turn.unpassed.trim().slice(0, 160) })
      if (turn.askedToo)
        return reply('Not switched, and say nothing about switching: his request already went to Claude with ask_claude. Do not call ask_claude again for it.')
      // If the voice answers without handing his words over, the pass-on check sends them at turn end.
      this.#unpassed = `${turn.unpassed} ${this.#unpassed}`.trim()
      return reply('Not switched, and say nothing about switching. Treat what he said as a normal request: call ask_claude now with his words, then say the usual short confirmation.')
    }
    if (nameless) {
      const last = conversation.lastTarget
      pick = last ? { kind: 'one', name: last, live: true } : null
    }
    let result: string
    if (!pick) {
      result = 'He wants to talk to a session directly but did not say which, and no session has answered yet. Ask him which session, then call talk_to again with it.'
      this.#recentWords = [{ at: Date.now(), text: 'خلني اكلم مباشرة' }] // his answer still counts
    } else if (pick.kind === 'one') {
      setDirect(pick.name, false)
      const name = pick.name.replace(/-/g, ' ')
      result = `From now on everything he asks goes straight to the ${name} session${pick.live ? '' : ' (it is closed; it will be woken up with his first request)'}. Pass his requests to ask_claude in his own words. Tell him in a few words that he's talking to ${name} directly now.`
    } else if (pick.kind === 'hidden') {
      result = `The ${pick.name.replace(/-/g, ' ')} session is hidden in the Underboss app, so it can't be picked. Tell him in a few words; he can show it again under Sessions in the menu on the Live screen.`
    } else if (pick.kind === 'many') {
      result = `Several sessions fit "${said}": ${pick.names.map((n) => n.replace(/-/g, ' ')).join(', ')}. Ask him which one, then call talk_to again.`
      this.#recentWords = [{ at: Date.now(), text: 'خلني اكلم مباشرة' }]
    } else {
      result = `No session matches "${said}". Ask him which session he means${pick.running.length ? `; running now: ${pick.running.map((n) => n.replace(/-/g, ' ')).join(', ')}` : ''}.`
      this.#recentWords = [{ at: Date.now(), text: 'خلني اكلم مباشرة' }]
    }
    this.#log('info', 'talk_to', { said, pick: pick?.kind === 'one' ? pick.name : (pick?.kind ?? 'which?') })
    reply(result)
  }

  /** Pass his words on now (the grace time ran out, he said more, or the call is ending). */
  #firePassOn(why: 'waited' | 'he said more' | 'replaced' | 'closing') {
    const p = this.#pendingPassOn
    if (!p) return
    clearTimeout(p.timer)
    this.#pendingPassOn = null
    this.#log('info', 'pass-on sent', { why })
    addLine(this.#callKey, 'handoff', p.words)
    conversation.passOn(p.words, p.gen, p.said)
  }

  /** Tell Gemini his audio has stopped, so what he just said is handled now (see MIC_GAP_MS). */
  #endAudioStream(why: 'muted' | 'no audio') {
    clearTimeout(this.#micGap)
    if (this.#closed || this.#micEnded || !this.ready || this.#gemini?.readyState !== WebSocket.OPEN) return
    this.#micEnded = true
    this.#gemini.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }))
    // Logged only when he was talking just before (a muted mic on a quiet line isn't news).
    if (Date.now() - this.#heardAt < 5000) this.#log('info', 'mic stopped: audio stream ended', { why, sinceHeardMs: Date.now() - this.#heardAt })
  }

  /**
   * quiet_mode: on = he asked the voice to be quiet for a while (minutes, or until he says); off =
   * talk again. While active, no voice audio or captions reach the phone, updates and answers wait
   * in the queue, nothing he says is passed to Claude, and the idle timeout and the "not hearing
   * him" watchdog pause. It starts once the voice has said its short "تمام" (or after 6 s).
   */
  #quietMode(c: { id: string; name: string; args?: any }) {
    const reply = (result: string) =>
      this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
    if (c.args?.on === false || c.args?.on === 'false') {
      if (!this.#quiet) return reply('Quiet mode was not on. Carry on normally.')
      const waiting = this.#queue.length
      this.#quietEnd('he asked')
      return reply(
        `Quiet mode is off. Say in a few words that you're back${waiting ? ` and that ${waiting} update${waiting > 1 ? 's are' : ' is'} waiting; then give them one at a time` : ''}.`
      )
    }
    const minutes = Math.max(0, Math.min(120, Math.round(Number(c.args?.minutes) || 0)))
    this.#quietTimers.forEach(clearTimeout)
    this.#quietTimers = []
    const now = Date.now()
    this.#quiet = { until: minutes ? now + minutes * 60_000 : Number.POSITIVE_INFINITY, armedAt: now, active: false }
    // If the voice doesn't say its "تمام" (or it's cut off), go quiet anyway.
    this.#quietTimers.push(setTimeout(() => this.#quietStart(), 6000))
    if (minutes) this.#quietTimers.push(setTimeout(() => this.#quietEnd('time up'), minutes * 60_000))
    this.#log('info', 'quiet mode: asked', { minutes: minutes || 'until he says' })
    return reply(
      `Quiet mode on${minutes ? ` for ${minutes} minutes` : ' until he asks you to talk again'}. Say only "تمام" (or "Okay" in English) now, nothing else. Then stay silent: no updates, no answers, and no tools for what you hear, until he asks you to talk again; then call quiet_mode with on false.`
    )
  }

  #quietStart() {
    if (!this.#quiet || this.#quiet.active) return
    this.#quiet.active = true
    this.#unheardMs = 0
    this.#unheardSince = 0
    this.#log('info', 'quiet mode: on', { queued: this.#queue.length })
    // The call screen shows it (and a tap there turns it off: the phone sends {type: 'quiet', on: false}).
    this.#toPhone({ type: 'quiet', on: true, until: Number.isFinite(this.#quiet.until) ? this.#quiet.until : null })
  }

  #quietEnd(why: 'he asked' | 'time up' | 'he tapped') {
    if (!this.#quiet) return
    this.#quietTimers.forEach(clearTimeout)
    this.#quietTimers = []
    this.#quiet = null
    conversation.lastActivity = Date.now() // the idle timer starts fresh
    this.#log('info', 'quiet mode: off', { why, queued: this.#queue.length })
    this.#toPhone({ type: 'quiet', on: false })
    if (why !== 'he asked') {
      // The time ran out, or he tapped it off on his phone (the voice doesn't know yet): say it's
      // over first, then whatever waited.
      const n = this.#queue.length
      const how = why === 'time up' ? 'His quiet time is over.' : 'He turned quiet mode off on his phone.'
      this.#queue.unshift({
        kind: 'update',
        text: `${how} Tell him in a few words that you're back${n ? ` and that ${n} update${n > 1 ? 's are' : ' is'} waiting; then give them one at a time` : ''}.`,
      })
    }
    this.#pumpQueue()
  }

  /** Reminders by voice: set_reminder, list_reminders, cancel_reminder (services/reminders.ts). */
  #reminder(c: { id: string; name: string; args?: any }) {
    const reply = (result: string) =>
      this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
    const now = Date.now()
    try {
      if (c.name === 'set_reminder') {
        const when = reminderTime(c.args ?? {}, now)
        if ('error' in when) return reply(`Not set: ${when.error}`)
        const r = addReminder(when.at, String(c.args?.text ?? ''), 'voice')
        this.#log('info', 'set_reminder', { at: new Date(r.at).toISOString(), text: r.text.slice(0, 80) })
        return reply(`Set for ${spokenWhen(r.at, now)}: "${r.text}". Say in a few words that it's set and for when; don't ask him to confirm.${reachNote() ? ` ${reachNote()}` : ''}`)
      }
      const list = pendingReminders().slice(0, 8)
      if (c.name === 'list_reminders') {
        this.#reminderChoices = list.map((r) => r.id)
        this.#log('info', 'list_reminders', { count: list.length })
        if (!list.length) return reply('He has no reminders set. Tell him in a few words.')
        return reply(`His reminders, soonest first: ${list.map((r, i) => `${i + 1}. ${spokenWhen(r.at, now)}: ${r.text}`).join('; ')}. Tell him briefly.`)
      }
      // cancel_reminder
      if (!this.#reminderChoices.length) this.#reminderChoices = list.map((r) => r.id)
      const id = this.#reminderChoices[Math.round(Number(c.args?.number ?? 1)) - 1]
      const r = id ? cancelReminder(id) : null
      if (!r) return reply('There is no such reminder now. Call list_reminders and ask him which one.')
      this.#reminderChoices = this.#reminderChoices.filter((x) => x !== r.id)
      this.#log('info', 'cancel_reminder', { at: new Date(r.at).toISOString() })
      return reply(`Cancelled the reminder for ${spokenWhen(r.at, now)}: "${r.text}". Tell him in a few words.`)
    } catch (error) {
      return reply(`That didn't work: ${String((error as Error)?.message ?? error).slice(0, 160)}. Tell him in one sentence.`)
    }
  }

  /**
   * Allowing a blocked action by voice: blocked_requests (what can be allowed) and allow_blocked
   * (applied straight away, Menawer 2026-11-13: no read-back or "shall I allow it?"). It's applied
   * only if HIS own words in the last 30 s ask for it (voice_guard's saidAllow), so the voice
   * misreading a conversation can't approve anything. Same rule and retry as the Permissions
   * screen's "Allow from now on".
   */
  async #blocked(c: { id: string; name: string; args?: any }) {
    const reply = (result: string) =>
      this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
    const pretty = (n: string) => n.replace(/-/g, ' ')
    const allowable = async () =>
      (await listDenials()).filter((d) => !d.allowed && d.rule.kind !== 'hard' && !isHidden(d.session) && Date.now() - d.at < 6 * 3600_000).slice(0, 5)
    try {
      if (c.name === 'blocked_requests') {
        const list = await allowable()
        this.#blockedChoices = list.map((d) => d.id)
        this.#log('info', 'blocked_requests', { count: list.length })
        if (!list.length) return reply('Nothing is waiting to be allowed: no recent blocked actions that can be allowed. Tell him in a few words.')
        const mins = (at: number) => Math.max(1, Math.round((Date.now() - at) / 60_000))
        return reply(
          `Recently blocked, newest first: ${list.map((d, i) => `${i + 1}. the ${pretty(d.session)} session tried to ${doing(d)} (${mins(d.at)} min ago)`).join('; ')}. Tell him briefly and ask which one, if any, he wants allowed.`
        )
      }
      // allow_blocked
      const heard = this.#recentWords.filter((w) => Date.now() - w.at < 30_000).map((w) => w.text).join('')
      if (!saidAllow(heard)) {
        this.#log('info', 'allow_blocked refused: he did not ask to allow it', { heard: heard.slice(0, 120) })
        return reply('Not allowed: the bridge did not hear him ask to allow it. Ask him plainly whether he wants it allowed.')
      }
      if (!this.#blockedChoices.length) this.#blockedChoices = (await allowable()).map((d) => d.id)
      const n = Math.round(Number(c.args?.number ?? 1))
      const id = this.#blockedChoices[n - 1]
      const d = id ? (await listDenials()).find((x) => x.id === id) : undefined
      if (!d || d.allowed) return reply('There is no such blocked action now. Call blocked_requests and ask him which one.')
      const r = await allowDenial(d.id, undefined, 'voice')
      this.#log('info', 'allow_blocked', { ok: r.ok, session: d.session, tool: d.tool, action: d.action.slice(0, 160), error: r.ok ? undefined : r.error })
      if (!r.ok) return reply(`It couldn't be allowed: ${r.error} Tell him in one sentence.`)
      this.#blockedChoices = this.#blockedChoices.filter((x) => x !== d.id)
      const caveat = d.rule.kind === 'server' ? ' It was blocked by Anthropic\'s own check, which a rule may not change; mention that.' : ''
      return reply(`Allowed from now on: the ${pretty(d.session)} session may ${doing(d)}, and it was asked to try again.${caveat} Tell him in a few words.`)
    } catch (error) {
      return reply(`That didn't work: ${String((error as Error)?.message ?? error).slice(0, 160)}. Tell him in one sentence.`)
    }
  }

  /** The voice's browser tool: the step's answer goes back to Gemini as the tool result. */
  #browserStep(c: { id: string; name: string; args?: any }) {
    this.browse(c.args ?? {}, c.id).then((result) =>
      this.#gemini?.send(JSON.stringify({ toolResponse: { functionResponses: [{ id: c.id, name: c.name, response: { result } }] } }))
    )
  }

  /** Replies he missed and asked to hear: the app's Hear button starts the call with them. */
  #sendRecap() {
    if (!this.#recap.length) return
    this.send({ kind: 'update', text: `Replies that came in while he was away; tell him now, briefly: ${this.#recap.join(' Then: ')}` })
    this.#recap = []
  }

  /** Called by the conversation: a Claude result (tool response) or an unprompted update. */
  send(item: Conversation['outbox'][number]): void {
    if (!this.#gemini || this.#gemini.readyState !== WebSocket.OPEN) {
      conversation.outbox.push(item)
      return
    }
    // An answer to his own request is the result he's waiting for, whatever its label.
    const isFinal = item.final || (item.kind === 'tool' && item.state !== 'sent' && item.state !== 'ack')
    if (this.#ending && !isFinal) {
      // Closing after "call me later" / goodbye: don't keep him on the line for this. Hand-off
      // confirmations are dropped; the rest reaches him after the hang-up (kept apart from
      // `unspoken`, which the goodbye turn clears).
      if (item.state !== 'sent' && item.state !== 'ack')
        this.#heldBack.push({ text: item.text, target: item.kind === 'tool' ? item.target : item.from, state: item.state })
      this.#log('info', 'closing: not holding the call for a non-final update', { state: item.state })
      return
    }
    // Closing, and this is the result he's waiting for: #closeWhenQuiet keeps the line open until
    // the voice has said it. A tool answer goes to the voice right here, so its turn is owed below;
    // an update is owed only once #pumpQueue hands it over. (Marking an update owed here stopped
    // #pumpQueue from ever sending it, so the voice went quiet and the hang-up waited out its 45 s
    // cap: 2026-11-18 14:56, "ما سكرت المكالمة".)
    if (this.#ending) this.#log('info', 'closing: holding the call to say a final result', { state: item.state, kind: item.kind })
    if (item.kind === 'tool' && item.gen !== this.gen) {
      // The call was made on an earlier connection: say the answer as an update instead.
      this.#toPhone({ type: 'working', label: null })
      return this.send({ kind: 'update', text: `Answer to his earlier request ("${item.request.slice(0, 120)}"): ${item.text}`, final: isFinal, state: item.state, turnIds: item.turnIds })
    }
    if (item.kind === 'tool' && this.#quiet && item.state !== 'sent' && item.state !== 'ack') {
      // He asked for quiet: the answer waits with the updates, and the voice is told to say nothing now.
      this.#gemini.send(
        JSON.stringify({ toolResponse: { functionResponses: [{ id: item.callId, name: item.name, response: { result: 'He asked you to stay quiet: say nothing now. You will be given this answer again when he is back.', scheduling: 'SILENT' } }] } })
      )
      this.#toPhone({ type: 'working', label: null })
      return this.#enqueue({ kind: 'update', text: `Answer to his earlier request ("${item.request.slice(0, 120)}"): ${item.text}`, final: true, turnIds: item.turnIds })
    }
    if (item.kind === 'tool') {
      // A hand-off confirmation ("sent", "ack") was already said out loud before the call, so it
      // goes in SILENT. Its full text is kept: it can carry real news ("it was already running,
      // its last reply says …"). A bare "say nothing" note made the voice say "<no speech>"
      // instead (2026-10-27).
      const handOff = item.state === 'sent' || item.state === 'ack'
      if (!handOff) conversation.unspoken.push(item.text)
      if (!handOff && item.turnIds?.length) this.#voicing.push({ ids: item.turnIds, at: Date.now() })
      const result = item.text
      this.#handOffAt = handOff ? Date.now() : 0 // a real answer is never muted
      if (!handOff) this.#owedSince ||= Date.now()
      // The voice says this (or its "sent" confirmation) next: no update in front of it.
      this.#heldUntil = Math.max(this.#heldUntil, Date.now() + TOOL_REPLY_HOLD_MS)
      if (this.#ending) {
        // Closing: the hang-up waits for the turn that says it (see above).
        this.#awaitingTurn = true
        this.#sentAt = Date.now()
      }
      this.#toPhone({ type: 'working', label: null })
      this.#gemini.send(
        JSON.stringify({
          toolResponse: {
            functionResponses: [{ id: item.callId, name: item.name, response: { result, scheduling: handOff ? 'SILENT' : 'WHEN_IDLE' } }],
          },
        })
      )
    } else {
      this.#enqueue(item)
    }
  }

  #enqueue(item: { kind: 'update'; text: string; from?: string; final?: boolean; state?: string; turnIds?: string[] }) {
    // One topic per session: every waiting update from the same session is said as one, even if
    // other sessions' updates came in between. It counts as final if any part of it is.
    const same = item.from ? this.#queue.find((q) => q.from === item.from) : undefined
    if (same) {
      same.text += ` Then: ${item.text.replace(/^Update from [^:]+: /, '')}`
      same.final = Boolean(same.final || item.final)
      same.turnIds = [...(same.turnIds ?? []), ...(item.turnIds ?? [])]
      this.#log('info', 'update merged with an earlier one from the same session', { from: item.from })
    } else this.#queue.push({ ...item, queuedAt: Date.now() } as typeof item)
    this.#pumpQueue()
  }

  /**
   * Hang up after "call me later" / goodbye, but not over an answer: if one arrived while the call
   * was closing (queued, being sent, or being spoken), keep the line open until the voice has said
   * it. Capped at 45 s after he asked, so a call can never hang open.
   */
  #closeWhenQuiet() {
    if (this.#closed) return
    const busy = this.#queue.length > 0 || this.#awaitingTurn || this.#voiceBusy
    if (busy && Date.now() - this.#endRequestedAt < 45_000) {
      if (!this.#heldOpen) this.#log('info', 'hang-up held: an answer is still being delivered', { queued: this.#queue.length })
      this.#heldOpen = true
      this.#endAfterGoodbye = setTimeout(() => this.#closeWhenQuiet(), 1000)
      return
    }
    this.close(this.#endReason)
  }

  #pumpQueue() {
    clearTimeout(this.#queueTimer)
    if (!this.#queue.length || this.#closed) return
    const now = Date.now()
    // The voice never finished the last update (e.g. a lost turnComplete): don't wait forever.
    if (this.#awaitingTurn && now - this.#sentAt > 25_000) this.#awaitingTurn = false
    const quietFor = Math.min(now - this.#heardAt, this.#voiceBusy ? 0 : now - this.#voiceDoneAt)
    if (this.#quiet) {
      this.#queueTimer = setTimeout(() => this.#pumpQueue(), 1000) // he asked for quiet: everything waits
      return
    }
    const ready = this.ready && this.#gemini?.readyState === WebSocket.OPEN && !this.#awaitingTurn && !this.#voiceBusy && quietFor >= 2000
    if (!ready || now < this.#heldUntil) {
      if (ready && !this.#holdLogged) {
        this.#holdLogged = true
        this.#log('info', 'update held: his words are not answered yet', { from: this.#queue[0].from, forMs: this.#heldUntil - now })
      }
      this.#queueTimer = setTimeout(() => this.#pumpQueue(), 400)
      return
    }
    this.#holdLogged = false
    const item = this.#queue.shift()!
    conversation.unspoken.push(item.text)
    if (item.turnIds?.length) this.#voicing.push({ ids: item.turnIds, at: now })
    this.#log('info', 'update delivered', { from: item.from, waitedMs: now - ((item as any).queuedAt ?? now), stillQueued: this.#queue.length })
    this.#awaitingTurn = true
    this.#sentAt = now
    this.#owedSince ||= now
    this.#handOffAt = 0 // the next turn is this update: never mute it
    this.#gemini!.send(
      JSON.stringify({
        clientContent: { turns: [{ role: 'user', parts: [{ text: `[update from the backend] ${item.text}` }] }], turnComplete: true },
      })
    )
  }

  /**
   * Gemini has gone silent while it owes something: an answer or update it was given and hasn't
   * started saying, a turn it began and never finished, or several seconds of his speech it hasn't
   * transcribed. Reconnect it (resuming the session); what it left unsaid is repeated on the new
   * connection. Only a third stall within 3 minutes starts a fresh session (in case the resumed
   * one is what's stuck), and that one starts with the restored conversation. At most 3 per call
   * and one per minute, so room noise it rightly ignores can't keep reconnecting it. (Until
   * 2026-11-05 a second stall in 2 minutes started a blank session: 21 mid-call memory wipes in 6 days.)
   */
  #checkStall() {
    if (this.#closed || this.#ending || !this.ready || this.#gemini?.readyState !== WebSocket.OPEN) return
    const now = Date.now()
    const quiet = now - this.#lifeAt
    const why = stallReason(
      { lifeAt: this.#lifeAt, owedSince: this.#owedSince, voiceBusy: this.#voiceBusy, unheardMs: this.#unheardMs, unheardSince: this.#unheardSince },
      now
    )
    if (!why) return
    this.#unsticks = this.#unsticks.filter((t) => now - t < 180_000)
    const last = this.#unsticks.at(-1) ?? 0
    if (now - last < 60_000 || this.#unsticksTotal >= 3) return
    this.#unsticks.push(now)
    this.#unsticksTotal++
    const fresh = this.#unsticks.length > 2 && Boolean(conversation.handle)
    this.#log('warn', 'gemini went silent, reconnecting', { why, silentMs: quiet, unheardMs: Math.round(this.#unheardMs), fresh })
    if (fresh) conversation.handle = null
    const old = this.#gemini
    this.#gemini = null
    this.ready = false
    try {
      old?.close()
    } catch {}
    this.#owedSince = 0
    this.#unheardMs = 0
    this.#unheardSince = 0
    this.#voiceBusy = false
    this.#awaitingTurn = false
    this.#turnDecided = false
    this.#muting = false
    this.#said = ''
    this.#heard = ''
    this.#toPhone({ type: 'state', state: 'reconnecting' })
    this.#connectGemini()
  }
  #unsticksTotal = 0

  #watchdog() {
    const idleMin = env.get('LIVE_IDLE_MINUTES') ?? 3
    const maxMin = env.get('LIVE_MAX_MINUTES') ?? 30
    if (Date.now() - this.#startedAt > maxMin * 60_000) return this.close('max_duration')
    // Quiet mode is silent on purpose: it isn't idle (the 30-minute limit still applies).
    if (!this.#quiet && !conversation.pending && Date.now() - conversation.lastActivity > idleMin * 60_000) this.close('idle')
  }

  close(reason: string) {
    if (this.#closed) return
    this.#closed = true
    this.ready = false
    clearInterval(this.#idleTimer)
    clearTimeout(this.#queueTimer)
    clearTimeout(this.#endAfterGoodbye)
    clearInterval(this.#beat)
    this.#quietTimers.forEach(clearTimeout)
    clearTimeout(this.#micGap)
    this.#firePassOn('closing') // the call ends: his words still go
    // Updates not yet said go back to the conversation for the next connection.
    conversation.outbox.push(...this.#queue.splice(0))
    coordinator.callClosed(this.#callKey)
    this.#flushTranscript()
    addUsage('pro', this.#startedAt, Date.now()) // the Voice Usage page (services/voice_usage.ts)
    this.#log('info', 'call ended', { reason, pendingRequests: conversation.pending })
    this.#toPhone({ type: 'ended', reason })
    try {
      this.#gemini?.close()
    } catch {}
    try {
      if (reason !== 'phone_closed') this.#phone.close()
    } catch {}
    if (conversation.relay === this) conversation.relay = null
    // A deliberate end forgets the conversation; a dropped phone keeps it for a reconnect.
    if (['user_tap', 'user_asked', 'user_goodbye', 'idle', 'max_duration'].includes(reason)) {
      // He hung up before the voice said an answer or update that had already arrived.
      const missed = unsaidOnClose(conversation.unspoken, this.#heldBack, conversation.outbox)
      conversation.reset()
      if (reason === 'user_asked') {
        // "Call me back": arm it, then let the smart call-back decide (ring now, or once the
        // session's work is finished) for what's already here.
        armCallback()
        for (const m of missed) {
          const decision = considerCallback(m.text.replace(/^Update from [^:]+: /, ''), m.target ?? null, m.state)
          this.#log('info', 'hung up before an answer was said', { target: m.target, state: m.state, decision })
        }
      } else if (missed.length) {
        const text = missed.map((m) => m.text).join(' ').replace(/^Update from [^:]+: /, '').slice(0, 240)
        this.#log('info', 'hung up before an answer was said; notifying', { count: missed.length })
        notify({ title: 'Underboss · Answer you missed', body: text, tag: `missed-${Date.now()}`, url: '/?from=push' }).catch(() => {})
      }
    }
    else {
      conversation.lastActivity = Date.now()
      conversation.droppedAt = Date.now() // not ended by him: a new call soon carries on (no hello)
    }
  }
}
