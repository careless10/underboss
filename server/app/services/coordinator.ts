import { spokenWordsRule } from '#services/spoken_words'
import { OWNER, personalize, userName } from '#services/user_name'
import { updateNotes } from '#services/asked_update'
import { newSessionNotes, newSessionsOn } from '#services/new_session'
import { featureNotes, installedVersion } from '#services/features'
import { NEWS, chatName, chatNotes } from '#services/chat_names'
import { heardLimits } from '#services/claude_limits'
import restaurants, { restaurantNotes } from '#services/restaurants'
import codexAddon, { codexNotes } from '#services/codex_addon'
import { codexAgents, codexAgentNotes } from '#services/codex_agents'
import whatsapp, { draftChoices, whatsappNotes } from '#services/whatsapp'
import { aboutThem, isOwner, phoneWords, profileStamp, writingRule } from '#services/profile'
import { CONNECTORS, claudeAccount, connectorSettings, connectorTools, connectorsOn, elsewhere, fresh, freshStatus, keepOwn, lookedAt, mailAndCalendar, namedServers, readStatus } from '#services/connectors'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import app from '@adonisjs/core/services/app'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import hub, { type Allowed, type ReplyRef, type TurnSource, type TurnState } from '#services/event_hub'
import { addMedia, MEDIA_WHY, type MediaResult } from '#services/media'
import { sessionFolder } from '#services/sessions'
import { stopRinging } from '#services/ring_line'
import { publishSettled, resolveSettles } from '#services/reading'
import { usageLimitMessage } from '#services/voice_guard'
import { limitRecovery } from '#services/limit_recovery'
/** The smart queue (docs/smart-queue-design.md; live 15 Dec 2026). READING_QUEUE=off: as before. */
const readingOn = () => process.env.READING_QUEUE !== 'off'

/**
 * Owns one long-lived headless Claude Code process: the "voice coordinator".
 *
 * The bridge does not discover sessions or deliver messages itself. It hands Menawer's
 * words to this Claude process over stream-json stdin. The process uses Claude Code's
 * built-in ListAgents / SendMessage tools (and the existing message-session and
 * agent-bridge skills) to talk to the existing sessions. Replies from those sessions
 * arrive in this process as turns of their own, which we see on stdout and forward
 * to the phone.
 *
 * Verified behaviour this relies on (Claude Code 2.1.289):
 *  - a `uuid` on a stdin user message comes back as `command_lifecycle.command_uuid`
 *  - turns injected by other sessions get their own (random) command_uuid
 *  - `result.result` holds the final assistant text of every turn
 */

export interface TurnRecord {
  id: string
  text: string
  source: TurnSource
  status: 'queued' | 'running' | 'completed' | 'failed'
  createdAt: number
  result?: { state: TurnState; target: string | null; text: string }
  error?: string
}

type Status = 'starting' | 'ready' | 'restarting' | 'down'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
// Everything up to the closing brackets belongs to the header: a chat made in the Claude app is named by its title, spaces
// and all ("My puzzle game 2"), and a name may carry its own brackets ("wake test [9023e5]"). Before
// 2026-12-12 a name with a space made the whole line show in Chat, be read aloud, and lose its state and session.
const HEADER_RE = /^\s*\[\[\s*state\s*=\s*([a-z]*)(.*?)\]\](?!\])\s*/i
const TARGET_RE = /\btarget\s*=\s*(.*)$/i

/** The session a header names, as ListAgents spells it: no quotes, no "[9023e5]" address. Null for none. */
function headerTarget(rest: string): string | null {
  const name = (rest.match(TARGET_RE)?.[1] ?? '')
    .trim()
    .replace(/^["'\x60«“]+|["'\x60»”]+$/g, '')
    .replace(/\s+\[[0-9a-f]{4,12}\]$/i, '')
    .trim()
  return name && name.toLowerCase() !== 'none' ? name : null
}
// `[[media: /abs/path]]` lines name images or videos to show on the phone (never spoken).
const MEDIA_RE = /^[ \t]*\[\[\s*media\s*:\s*(.+?)\s*\]\][ \t]*$/gim
// `[[link: https://… | title]]` lines become tappable buttons on the phone (never spoken).
const LINK_RE = /^[ \t]*\[\[\s*link\s*:\s*(.+?)\s*\]\][ \t]*$/gim
export type ReplyLink = { url: string; title: string }
// `[[choices: B1 | B2 | B3]]`: the options a session asked him to pick from (2026-12-10), shown on the phone as
// buttons under the reply and its pictures; a tap comes back as his own words. At most six, never spoken.
const CHOICES_RE = /^[ \t]*\[\[\s*choices\s*:\s*(.+?)\s*\]\][ \t]*$/gim
const MAX_CHOICES = 6
// `[[draft: 3fa9c1]]`: a WhatsApp message waiting for the person's yes (services/whatsapp.ts). The bridge puts the exact
// recipient and words there, so what they agree to is what is sent.
const DRAFT_RE = /^[ \t]*\[\[\s*draft\s*:\s*([0-9a-f]{4,12})\s*\]\][ \t]*$/gim
// `[[settles: 3f9a 77b1]]`: replies Voice hadn't read yet that this one settles (services/reading.ts). Never shown or spoken.
const SETTLES_RE = /^[ \t]*\[\[\s*settles?\s*:\s*(.*?)\s*\]\][ \t]*$/gim
const STATES: TurnState[] = ['answer', 'question', 'sent', 'ack', 'done', 'blocked', 'error']
const MAX_TURNS = 300

// The coordinator is resumed forever, so its context only grows, and every step re-reads
// it all. Claude Code's own auto-compact waits until the 1M window is nearly full, long
// after replies have become slow, so the bridge compacts much earlier, when it's idle.
const COMPACT_INSTRUCTIONS =
  'Keep only what the voice coordinator still needs: the focused session, which sessions it is ' +
  'waiting on and for what, questions Menawer has not answered yet, and standing preferences or ' +
  'rules he gave in this conversation. Drop finished exchanges and old status reports.'

const compactLimit = () => env.get('COORDINATOR_COMPACT_TOKENS') ?? 100_000

export function isTurnId(id: unknown): id is string {
  return typeof id === 'string' && UUID_RE.test(id)
}

/** Split the coordinator's `[[state=… target=…]]` header from the spoken text. */
export function parseReply(raw: string): {
  state: TurnState
  target: string | null
  text: string
  media: string[]
  links: ReplyLink[]
  choices: string[]
  drafts: string[]
  settles: string[]
} {
  const settles: string[] = []
  raw = raw.replace(SETTLES_RE, (_, body: string) => (settles.push(...(body.match(/[0-9a-f]{4,8}/gi) ?? [])), ''))
  const drafts: string[] = []
  raw = raw.replace(DRAFT_RE, (_, id: string) => (drafts.push(id.toLowerCase()), ''))
  const media: string[] = []
  const links: ReplyLink[] = []
  const choices: string[] = []
  raw = raw.replace(CHOICES_RE, (_, body: string) => {
    for (const part of body.split('|')) {
      const c = part.trim().replace(/^['"`«]|['"`»]$/g, '').trim().slice(0, 40)
      if (c && choices.length < MAX_CHOICES && !choices.some((x) => x.toLowerCase() === c.toLowerCase())) choices.push(c)
    }
    return ''
  })
  raw = raw.replace(MEDIA_RE, (_, file: string) => (media.push(file.replace(/^['"`<]|['"`>]$/g, '')), ''))
  raw = raw.replace(LINK_RE, (_, body: string) => {
    const [rawUrl, ...rest] = body.split('|')
    const url = rawUrl.trim().replace(/^<|>$/g, '')
    // https only, at most four, short titles.
    try {
      if (links.length < 4 && new URL(url).protocol === 'https:') {
        links.push({ url, title: (rest.join('|').trim() || new URL(url).hostname).slice(0, 80) })
      }
    } catch {}
    return ''
  })
  const m = raw.match(HEADER_RE)
  let state: TurnState = 'info'
  let target: string | null = null
  let text = raw
  if (m) {
    const s = m[1].toLowerCase() as TurnState
    state = STATES.includes(s) ? s : 'info'
    target = headerTarget(m[2])
    text = raw.slice(m[0].length)
  }
  // Belt and braces for TTS: drop markdown the model might still emit.
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim()
  // A single option is no choice.
  return { state, target, text, media, links, choices: choices.length >= 2 ? choices : [], drafts, settles }
}

/** A compact that has been silent this long isn't coming back. */
const COMPACT_STUCK_MS = 5 * 60_000
/**
 * A command's lifecycle goes queued → started → completed (or cancelled, failed). "queued" was once taken for the end:
 * the watchdog then didn't know a compact was running and stopped each one that took over 25 s, which tried again five
 * minutes later (110 restarts on 12 Dec 2026; "your connection to the API dropped").
 */
export const lifecycleOver = (state: string) => state === 'completed' || state === 'cancelled' || state === 'failed'

class Coordinator {
  #proc: ChildProcessWithoutNullStreams | null = null
  #status: Status = 'down'
  #stopping = false
  #startedAt = 0
  #restartDelay = 1000
  #sessionId: string | null = null
  #heard = '' // the last NEWS it was given
  #knows = '' // which answers to the first-time questions its instructions hold (services/profile.ts)
  #told = '' // ...and which ones the connected phones were told
  #profileTimer: NodeJS.Timeout | undefined
  #stderrTail = ''

  #turns = new Map<string, TurnRecord>()
  #active: Array<{ id: string; origin: 'user' | 'peer' }> = []
  #toolUses = new Map<string, { turnId: string; name: string; to?: string }>()
  #contextTokens = 0
  #compactId: string | null = null
  #compactTimer: NodeJS.Timeout | undefined
  #calls = new Set<string>()
  // Connection watchdog: the long-lived process's link to the API can go bad (ECONNRESET
  // after 20-40 s hangs, seen 2026-10-09) while other sessions are fine. Claude Code keeps
  // retrying on it for minutes; a fresh process gets a fresh connection in seconds.
  #lastOutputAt = Date.now()
  #limitSaidAt = 0 // when "out of usage" was last announced
  #recycling: { reason: string; peer: boolean; note?: string } | null = null
  #restartNote = '' // restart after this reply, and say this to it then (a connector was just added)
  #statusAsks = new Map<string, (servers: any[]) => void>()
  #stallTimer = setInterval(() => this.#checkStall(), 5000).unref()
  #lastActivity = Date.now() // last turn or call end; compaction waits for quiet

  get status() {
    return {
      status: this.#status,
      sessionId: this.#sessionId,
      busy: this.#active.length > 0,
      queued: [...this.#turns.values()].filter((t) => t.status === 'queued').length,
      name: this.#name,
      context: this.#context,
    }
  }

  /** Its context size against the point where the bridge compacts it (the app's orb fills toward it). */
  get #context() {
    return { tokens: this.#contextTokens, limit: compactLimit(), compacting: Boolean(this.#compactId) }
  }

  #lastContext = ''
  #publishContext() {
    const c = this.#context
    const key = `${Math.round(c.tokens / 1000)}:${c.limit}:${c.compacting}`
    if (key === this.#lastContext) return
    this.#lastContext = key
    hub.publish({ type: 'coordinator.context', ...c })
  }

  get #name() {
    return env.get('COORDINATOR_NAME') || 'voice-coordinator'
  }

  /** The voice-bridge folder (holds coordinator/ and tools/), from dev or a compiled build. */
  get #root() {
    let dir = app.makePath()
    for (let i = 0; i < 4; i++) {
      if (fs.existsSync(path.join(dir, 'coordinator', 'VOICE_COORDINATOR.md'))) return dir
      dir = path.dirname(dir)
    }
    throw new Error('Cannot find coordinator/VOICE_COORDINATOR.md above ' + app.makePath())
  }

  get #stateFile() {
    return path.join(this.#root, 'storage', 'coordinator.json')
  }

  getTurn(id: string) {
    return this.#turns.get(id)
  }

  start() {
    if (this.#proc) return
    this.#stopping = false
    this.#loadState()
    this.#spawn()
  }

  async stop() {
    this.#stopping = true
    clearInterval(this.#stallTimer)
    const proc = this.#proc
    if (!proc) return
    proc.stdin.end()
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        proc.kill('SIGTERM')
        resolve()
      }, 3000)
      proc.once('exit', () => {
        clearTimeout(t)
        resolve()
      })
    })
  }

  /**
   * Queue one utterance. Idempotent on `id`: a retry with the same id (flaky network,
   * double tap) returns the existing record and is never sent to Claude twice. `shown`: what his
   * Chat shows when Claude gets a tagged version (the tags are for Claude only). `allowed`: what's behind that line's Details.
   */
  submit(id: string, text: string, source: TurnSource, shown = text, extra?: { note?: { secs: number; wave: string }; allowed?: Allowed; replyTo?: ReplyRef }): { turn: TurnRecord; duplicate: boolean } {
    const existing = this.#turns.get(id)
    if (existing) return { turn: existing, duplicate: true }
    if (!this.#proc || this.#status === 'down') {
      throw new Error('The coordinator is not running')
    }

    // The yes or no to a WhatsApp message is ours to act on, also when the app addresses it to that session.
    if (whatsapp.waiting) text = text.replace(`[target: ${whatsapp.config?.session}]`, '[about the WhatsApp message]').replace(`[direct: ${whatsapp.config?.session}]`, '[about the WhatsApp message, or else for that session]')
    // A Codex agent is reached with its own tool, not SendMessage: say which kind it is (services/codex_agents.ts).
    text = text.replace(/^\[(target|direct): ([^\]]+)\]/, (all, tag, name) => (codexAgents.on && codexAgents.isAgent(name) ? `[${tag}: ${name} (Codex agent)]` : all))
    const turn: TurnRecord = { id, text, source, status: 'queued', createdAt: Date.now() }
    this.#lastActivity = Date.now()
    clearTimeout(this.#compactTimer)
    // Before the turn is added, or it always counts as busy: time spent idle isn't a stall.
    if (!this.#busy) this.#lastOutputAt = Date.now()
    this.#turns.set(id, turn)
    this.#trimTurns()
    hub.publish({ type: 'turn.queued', id, text: shown, source, ...(extra?.note ? { note: extra.note } : {}), ...(extra?.allowed ? { allowed: extra.allowed } : {}), ...(extra?.replyTo ? { replyTo: extra.replyTo } : {}) })
    this.#write({ type: 'user', uuid: id, message: { role: 'user', content: this.#news() + text } })
    return { turn, duplicate: false }
  }

  /** Once, in front of the first request after an update: what it remembers that isn't true any more (services/chat_names.ts). */
  #news() {
    if (this.#heard === NEWS.id) return ''
    this.#heard = NEWS.id
    this.#saveState()
    return `[bridge note] ${NEWS.text}\n\n`
  }

  /** Is it answering something the person said after `at`? Their yes counts only then (services/whatsapp.ts). */
  spokeAfter(at: number) {
    return this.#active.some((a) => a.origin === 'user' && (this.#turns.get(a.id)?.createdAt ?? 0) > at)
  }

  /** Is it answering the person themselves right now, not a message from another chat? */
  get personAsking() {
    return this.#active.length > 0 && this.#active.every((a) => a.origin === 'user')
  }

  /** Pictures it named that still couldn't be shown (media.ts addMedia), by session and file: told back once in 30 minutes. */
  #missedMedia = new Map<string, number>()
  /**
   * A picture that can't be shown no longer just goes missing (15 Dec 2026, a tester's report 21): the helper is told which
   * file and why, so it gets the right path from the session and sends it again, and says so only if that fails too.
   */
  #mediaMissed(results: MediaResult[], from: string | null) {
    const now = Date.now()
    const missed = results.filter((r): r is Extract<MediaResult, { ok: false }> => {
      if (r.ok || r.why === 'empty') return false
      const key = `${from ?? ''}|${r.name}`
      if (now - (this.#missedMedia.get(key) ?? 0) < 30 * 60_000) return false
      this.#missedMedia.set(key, now)
      return true
    })
    if (!missed.length) return
    const what = missed.map((r) => `«${r.name}»${from ? ` from ${from}` : ''}: ${MEDIA_WHY[r.why]}`).join('; ')
    this.note(
      `[bridge note] Not shown on the phone: ${what}. If a session made it, ask that session for the file's exact full path (or to save it again) and send it once more with a [[media: …]] line. Only if it still can't be shown, tell them in one short sentence why.`
    )
  }

  /** Something it asked for arrived after its reply (services/restaurants.ts): its next turn, told to the person like a session's update. */
  note(text: string, tries = 40) {
    if (this.#stopping) return
    if (this.#proc && this.#status === 'ready' && !this.#recycling) {
      if (!this.#busy) this.#lastOutputAt = Date.now()
      clearTimeout(this.#compactTimer)
      this.#write({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: text } })
    } else if (tries) setTimeout(() => this.note(text, tries - 1), 1500).unref()
    else logger.warn('coordinator: a note could not be given')
  }

  /** Its instructions changed (an add-on was turned on or off): start again with the new ones after this reply, and say this to it. */
  refresh(note: string) {
    this.#restartNote = note
    if (this.#proc && !this.#busy) this.#recycle('instructions changed', note)
  }

  /** The turn it is answering now: the id its reply will have. */
  get turnId() {
    return this.#active[0]?.id ?? null
  }

  /** Ask Claude to stop the turn it is running (same control message the Agent SDK sends). */
  interrupt() {
    if (!this.#proc || !this.#active.length) return false
    this.#write({
      type: 'control_request',
      request_id: randomUUID(),
      request: { subtype: 'interrupt' },
    })
    return true
  }

  // ---------------------------------------------------------------------------

  #args() {
    const home = os.homedir()
    // On Windows the coordinator's Bash runs in Git Bash, which drops backslashes: its tool paths (in its
    // instructions and in these allow rules) are written C:/Users/… there (2026-12-11, Underboss on Windows).
    const tool = (name: string) => {
      const p = path.join(this.#root, 'tools', name)
      return process.platform === 'win32' ? p.replaceAll('\\', '/') : p
    }
    const lastReply = tool('last-reply.mjs')
    const notes = tool('notes.mjs')
    const aliases = tool('aliases.mjs')
    const sessions = tool('sessions.mjs')
    const compact = tool('compact.mjs')
    const callback = tool('callback.mjs')
    const reminder = tool('reminder.mjs')
    // Directions and links on his phone outside a Live call (Fake real-time; /local/phone, 2026-12-01).
    const phone = tool('phone.mjs')
    const unheard = tool('unheard.mjs') // the recent replies he didn't hear (services/unheard.ts)
    // Other people's copies only: their name, languages and background, or the first-time questions (services/profile.ts).
    const about = tool('profile.mjs')
    // Blocks SendMessage to, and reviving, sessions he hid in the Voice app (a hook, not an
    // instruction: the coordinator can't talk its way past it). Quoted for a folder with a space in it.
    // It also fills in each message's address: whatever name the coordinator wrote becomes the chat's own (a chat called
    // "🟢 Garden Plan" never got what was sent to "Garden Plan", 2026-12-14; services/chat_names.ts).
    const guard = tool('send-guard.mjs')
    const preToolUse = [{ matcher: 'SendMessage|Bash', hooks: [{ type: 'command', command: `node "${guard}"` }] }]
    // Other people's copies: email and calendar through their own connectors and servers (services/connectors.ts), each call
    // checked by tools/connector-guard.mjs.
    const connectors = connectorsOn()
    if (connectors) preToolUse.push({ matcher: 'mcp__.*', hooks: [{ type: 'command', command: `node "${tool('connector-guard.mjs')}"` }] })
    // The smart queue: every message it gets comes with what Voice hasn't read yet (services/reading.ts).
    const userPromptSubmit = readingOn() ? [{ hooks: [{ type: 'command', command: `node "${tool('reading-note.mjs')}"`, timeout: 3 }] }] : undefined
    const settings = { hooks: { PreToolUse: preToolUse, ...(userPromptSubmit ? { UserPromptSubmit: userPromptSubmit } : {}) }, ...(connectors ? connectorSettings() : {}) }
    const revive = 'skills/message-session/revive.py'
    const codex = 'skills/agent-bridge/bin'
    // Written for Menawer; a friend's bridge gets their name instead (services/user_name.ts), before his notes,
    // aliases and sessions go in, so their wording is never touched.
    const prompt = personalize(fs.readFileSync(path.join(this.#root, 'coordinator', 'VOICE_COORDINATOR.md'), 'utf8'))
      .replaceAll('__LAST_REPLY__', lastReply)
      .replaceAll('__NOTES__', notes)
      .replaceAll('__ALIASES__', aliases)
      .replaceAll('__SESSIONS__', sessions)
      .replaceAll('__COMPACT__', compact)
      .replaceAll('__CALLBACK__', callback)
      .replaceAll('__REMINDER__', reminder)
      .replaceAll('__PHONE__', phone)
      .replaceAll('__UNHEARD__', unheard)
      .replaceAll('__REVIVE__', tool('revive.mjs'))
      .replaceAll('__ABOUT__', aboutThem(about))
      .replaceAll('__CONNECTORS__', mailAndCalendar(tool('connectors.mjs')))
      .replaceAll('__LANGUAGE__', writingRule()) +
      (spokenWordsRule() ? `\n\n${personalize(spokenWordsRule())}\n` : '') +
      `\n\n${chatNotes(sessions)}\n` +
      `\n\n${featureNotes()}\n` +
      (whatsapp.available ? `\n${whatsappNotes(tool('whatsapp.mjs'))}\n` : '') +
      (restaurants.available ? `\n${restaurantNotes(tool('restaurants.mjs'))}\n` : '') +
      // The older add-on (skill scripts) only where the Codex agents aren't on: one way to Codex for the helper.
      (codexAddon.available && !codexAgents.on ? `\n${codexNotes(tool('codex.mjs'))}\n` : '') +
      (installedVersion() ? `\n${updateNotes(tool('update.mjs'))}\n` : '') +
      (newSessionsOn() ? `\n${newSessionNotes(tool('new-session.mjs'))}\n` : '') +
      (codexAgents.on ? `\n${codexAgentNotes(tool('codex-agents.mjs'))}\n` : '')

    // Only these may run; with --permission-mode dontAsk everything else is denied
    // without a prompt. The coordinator cannot approve anything for other sessions.
    const allowed = [
      'ListAgents',
      'SendMessage',
      'ToolSearch',
      'Skill',
      `Bash(node ${lastReply}:*)`,
      `Bash(node ${notes}:*)`,
      `Bash(node ${aliases}:*)`,
      `Bash(node ${sessions}:*)`,
      `Bash(node ${compact}:*)`,
      `Bash(node ${callback}:*)`,
      `Bash(node ${reminder}:*)`,
      `Bash(node ${phone}:*)`,
      `Bash(node ${unheard}:*)`,
      ...(isOwner() ? [] : [`Bash(node ${about}:*)`, `Bash(node ${tool('revive.mjs')}:*)`]),
      ...(codexAddon.available && !codexAgents.on ? [`Bash(node ${tool('codex.mjs')}:*)`] : []),
      ...(codexAgents.on ? [`Bash(node ${tool('codex-agents.mjs')}:*)`] : []),
      `Bash(python3 ${home}/.claude/${revive}:*)`,
      `Bash(python3 ~/.claude/${revive}:*)`,
      `Bash(python3 -I ${home}/.claude/${revive}:*)`,
      `Bash(python3 -I ~/.claude/${revive}:*)`,
      `Bash(${home}/.claude/${codex}/codex-list.sh:*)`,
      `Bash(~/.claude/${codex}/codex-list.sh:*)`,
      `Bash(${home}/.claude/${codex}/codex-send.sh:*)`,
      `Bash(~/.claude/${codex}/codex-send.sh:*)`,
    ]
    // His Google calendars (Menawer, 2026-11-20): the google-workspace connection this Mac already
    // has (its own sign-ins, no key here), limited to the calendar tools, plus `date` for "tomorrow
    // at 3". All five accounts are readable; new events go to `work` (VOICE_COORDINATOR.md).
    // COORDINATOR_CALENDAR=0 in server/.env turns it off.
    const calendar = isOwner() && env.get('COORDINATOR_CALENDAR') !== '0'
    const mcpConfig = {
      mcpServers: {
        'google-workspace': { type: 'stdio', command: path.join(path.dirname(process.execPath), 'npx'), args: ['-y', 'google-workspace-mcp', 'serve'] },
      },
    }
    if (calendar)
      allowed.push(
        'Bash(date)',
        'Bash(date:*)',
        ...['listAccounts', 'listCalendars', 'listCalendarEvents', 'getCalendarEvent', 'searchCalendarEvents', 'createCalendarEvent', 'updateCalendarEvent', 'deleteCalendarEvent'].map(
          (t) => `mcp__google-workspace__${t}`
        )
      )

    if (whatsapp.available) allowed.push(`Bash(node ${tool('whatsapp.mjs')}:*)`)
    if (newSessionsOn()) allowed.push(`Bash(node ${tool('new-session.mjs')}:*)`)
    if (installedVersion()) allowed.push(`Bash(node ${tool('update.mjs')}:*)`)
    if (restaurants.available) allowed.push(`Bash(node ${tool('restaurants.mjs')}:*)`)
    if (connectors) allowed.push('Bash(date)', 'Bash(date:*)', `Bash(node ${tool('connectors.mjs')}:*)`, ...connectorTools())

    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '-n', this.#name,
      '--model', env.get('COORDINATOR_MODEL') || 'sonnet',
      '--effort', env.get('COORDINATOR_EFFORT') || 'low',
      '--permission-mode', 'dontAsk',
      '--permission-prompts', 'none',
      // User settings carry the skills; local settings may carry broad allow rules. Not 'project' (2026-12-11):
      // it loads every CLAUDE.md up the tree, i.e. the developer handbook voice-bridge/CLAUDE.md (~99k tokens),
      // into every request. That kept the context at ~140k right after each compaction (the menu showed
      // 140-250%) and set off a compaction at every quiet moment. Measured with Haiku from coordinator/:
      // 112k tokens with 'user,project', 13k with 'user'. Its own rules come from VOICE_COORDINATOR.md.
      '--setting-sources', 'user',
      '--settings', JSON.stringify(settings),
      // Strict would keep the account's connectors out too; there `allowedMcpServers` lets in only those for email and calendar.
      ...(connectors ? [] : ['--strict-mcp-config']),
      ...(calendar ? ['--mcp-config', JSON.stringify(mcpConfig)] : []),
      '--tools', 'ListAgents,SendMessage,ToolSearch,Skill,Bash',
      '--allowedTools', ...allowed,
      ...this.#promptArgs(prompt),
      // Re-render the prompt on every request so edits to VOICE_COORDINATOR.md apply
      // after a restart, even though the conversation itself is resumed.
      '--system-prompt-snapshot', 'off',
    ]
    if (this.#sessionId) args.push('--resume', this.#sessionId)
    return args
  }

  /**
   * The coordinator's instructions (VOICE_COORDINATOR.md, ~33 KB): on the command line on a Mac, from a file on Windows.
   * A Windows command line holds at most 32,767 characters, and this prompt alone fills it, so the start failed with
   * "spawn ENAMETOOLONG" and the bridge restarted every 10 s (Menawer's PC, 2026-12-11). Re-written at every start.
   */
  #promptArgs(prompt: string): string[] {
    if (process.platform !== 'win32') return ['--append-system-prompt', prompt]
    const file = path.join(this.#root, 'storage', 'coordinator-prompt.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, prompt)
    return ['--append-system-prompt-file', file]
  }

  #spawn() {
    this.#setStatus(this.#sessionId ? 'restarting' : 'starting')
    const cwd = env.get('COORDINATOR_CWD') || path.join(this.#root, 'coordinator')
    // Don't hand the bridge's own secrets to the Claude process.
    const childEnv = { ...process.env }
    for (const k of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'AUTH_PASSPHRASE', 'APP_KEY']) delete childEnv[k]
    // tools/send-guard.mjs names the person in its refusal, and leaves the coordinator itself out of the chats.
    if (userName() !== OWNER) childEnv.VOICE_USER_NAME = userName()
    childEnv.COORDINATOR_NAME = env.get('COORDINATOR_NAME') || 'voice-coordinator'
    if (env.get('CLAUDE_BIN')) childEnv.CLAUDE_BIN = env.get('CLAUDE_BIN')
    // sessions.mjs may hand out addresses that send-guard.mjs reads.
    childEnv.CHAT_ADDRESSES = '1'

    // A command of its own that hangs (a window waiting on the computer, a session list that doesn't answer) held the
    // reply for Claude Code's usual 2 minutes, in silence (2026-12-13, a tester's third question). After this it goes on
    // in the background and the person gets an answer; the result follows when there is one.
    childEnv.BASH_DEFAULT_TIMEOUT_MS ??= '30000'

    const proc = spawn(env.get('CLAUDE_BIN') || 'claude', this.#args(), {
      cwd,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.#proc = proc
    this.#startedAt = Date.now()
    this.#knows = this.#told = profileStamp()
    this.#stderrTail = ''

    fs.mkdirSync(path.join(this.#root, 'storage'), { recursive: true })
    const trace = env.get('COORDINATOR_TRACE')
      ? fs.createWriteStream(path.join(this.#root, 'storage', 'coordinator-trace.ndjson'), { flags: 'a' })
      : null
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      if (!line.trim()) return
      if (this.#proc === proc) this.#lastOutputAt = Date.now()
      trace?.write(line + '\n')
      let msg: any
      try {
        msg = JSON.parse(line)
      } catch {
        logger.debug({ line }, 'coordinator: non-JSON stdout')
        return
      }
      try {
        this.#onMessage(msg)
      } catch (error) {
        logger.error({ err: error }, 'coordinator: failed to handle message')
      }
    })
    proc.stderr.on('data', (d) => {
      this.#stderrTail = (this.#stderrTail + String(d)).slice(-2000)
    })
    proc.on('error', (error) => {
      logger.error({ err: error }, 'coordinator: spawn failed')
    })
    proc.on('exit', (code, signal) => this.#onExit(code, signal))

    // The process emits `system/init` only when the first turn starts, so it counts
    // as ready once it has stayed up for a moment.
    setTimeout(() => {
      if (this.#proc === proc && this.#status !== 'ready') this.#setStatus('ready')
      if (this.#proc === proc) this.#maybeCompact()
    }, 1500)
  }

  #onExit(code: number | null, signal: string | null) {
    const uptime = Date.now() - this.#startedAt
    this.#proc = null
    logger.warn({ code, signal, uptime, stderr: this.#stderrTail.slice(-500) }, 'coordinator exited')

    // Anything still pending is lost with the process; tell the phone so it can retry.
    for (const turn of this.#turns.values()) {
      if (turn.status === 'queued' || turn.status === 'running') {
        turn.status = 'failed'
        turn.error = this.#recycling ? 'Claude connection error: restarted for a fresh connection' : 'The coordinator restarted before answering'
        hub.publish({ type: 'turn.failed', id: turn.id, error: turn.error })
        this.#turns.delete(turn.id) // let a retry with the same id go through
      }
    }
    this.#active = []
    this.#toolUses.clear()
    this.#compactId = null
    this.#publishContext()

    if (this.#stopping) {
      this.#setStatus('down')
      return
    }
    if (this.#recycling) {
      const { peer, note } = this.#recycling
      this.#recycling = null
      this.#setStatus('restarting', 'fresh connection')
      setTimeout(() => {
        if (this.#stopping) return
        this.#spawn()
        // A session's message was mid-way: make sure it still gets handled.
        if (peer || note) {
          setTimeout(
            async () => {
              if (note) await this.#serversReady()
              this.#write({
                type: 'user',
                uuid: randomUUID(),
                message: {
                  role: 'user',
                  content:
                    note ??
                    '[bridge note] Your connection to the API dropped and you were restarted. If the last message from a session above has no reply from you yet, handle it now; otherwise reply with only the header line.',
                },
              })
            },
            2000
          )
        }
      }, 300)
      return
    }
    // A resume that dies immediately usually means the saved session is unusable.
    if (uptime < 5000 && this.#sessionId) {
      logger.warn('coordinator: resume failed quickly, starting a fresh coordinator session')
      this.#sessionId = null
      this.#saveState()
    }
    this.#restartDelay = uptime > 60_000 ? 1000 : Math.min(this.#restartDelay * 2, 30_000)
    this.#setStatus('restarting', `restarting in ${Math.round(this.#restartDelay / 1000)}s`)
    setTimeout(() => !this.#stopping && this.#spawn(), this.#restartDelay)
  }

  /**
   * Their own email and calendar servers, looked for once a day while nothing else is going on, so the first question
   * about the calendar doesn't have to wait for it.
   */
  async lookForOwn() {
    if (!connectorsOn() || Date.now() - lookedAt() < 24 * 3600_000) return
    const now = await freshStatus(env.get('CLAUDE_BIN') || 'claude', env.get('COORDINATOR_CWD') || path.join(this.#root, 'coordinator'))
    if (!now) return
    const changed = keepOwn([...now.own, ...now.away])
    logger.info({ ...now.connectors, own: now.own.map((o) => o.name), changed }, 'connectors: looked')
    if (changed && !this.#busy) this.#recycle('email and calendar servers changed')
  }

  /**
   * What the person has for email and calendar right now (tools/connectors.mjs). Something the running process doesn't
   * have yet, because it was added after it started: it restarts once this reply is out, then carries on.
   * `use`: a server the person says is the one for their email or calendar, though its tools' names don't.
   */
  async connectors(use?: string) {
    if (!connectorsOn()) return null
    const named = use ? [...new Set([...namedServers(), use])] : namedServers()
    const found = await freshStatus(env.get('CLAUDE_BIN') || 'claude', env.get('COORDINATOR_CWD') || path.join(this.#root, 'coordinator'), named)
    if (!found) return null
    const now = found.connectors
    const running = await this.#servers()
    // One that is still starting here isn't missing: another restart would only begin again.
    const starting = running.filter((s) => s.status === 'pending').map((s) => String(s.name))
    const working = new Set([...running.filter((s) => s.status === 'connected').map((s) => s.name), ...starting])
    const added = [...fresh(now, readStatus(running, true)).map((k) => CONNECTORS[k].label as string), ...found.own.filter((o) => !working.has(o.name)).map((o) => `their own server ${o.name} (${o.can.join(' and ')})`)]
    keepOwn([...found.own, ...found.away], named.filter((n) => !found.others.includes(n)))
    logger.info({ ...now, own: found.own.map((o) => o.name), notWorking: found.notWorking, added }, 'connectors: checked')
    if (added.length)
      this.#restartNote = `[bridge note] You were restarted and can now use: ${added.join(', ')}. If the person asked for something that needs it, do it now and reply to them; otherwise reply with only the header line.`
    const oneProject = elsewhere().filter((e) => !found.own.some((o) => o.name === e.name))
    return {
      connectors: { Gmail: now.gmail, 'Google Calendar': now.calendar, 'Outlook (Microsoft 365)': now.microsoft },
      own: found.own.map((o) => ({ name: o.name, can: o.can })),
      ...(found.notWorking.length ? { notWorking: found.notWorking } : {}),
      ...(found.others.length ? { others: found.others } : {}),
      ...(oneProject.length ? { elsewhere: oneProject } : {}),
      claudeAccount: claudeAccount(),
      ...(added.length ? { restarting: added } : starting.length ? { starting, next: 'Still starting: look for its tools again in ten seconds.' } : {}),
    }
  }

  /** The servers the running helper has, each with its status. */
  #servers(): Promise<any[]> {
    return new Promise((resolve) => {
      const id = randomUUID()
      setTimeout(() => this.#statusAsks.delete(id) && resolve([]), 3000)
      this.#statusAsks.set(id, resolve)
      this.#write({ type: 'control_request', request_id: id, request: { subtype: 'mcp_status' } })
    })
  }

  /** After a restart: a server of their own (often fetched by npx) can need a while before its tools are there. Up to 20 s. */
  async #serversReady() {
    if (!connectorsOn()) return
    for (const until = Date.now() + 20_000; Date.now() < until; await new Promise((r) => setTimeout(r, 1000)))
      if (!(await this.#servers()).some((s) => s.status === 'pending')) return
  }

  #onMessage(msg: any) {
    switch (msg.type) {
      case 'control_response': {
        const asked = this.#statusAsks.get(msg.response?.request_id)
        this.#statusAsks.delete(msg.response?.request_id)
        asked?.(msg.response?.response?.mcpServers ?? [])
        return
      }

      case 'system':
        if (msg.subtype === 'init' && msg.session_id) {
          if (msg.session_id !== this.#sessionId) {
            this.#sessionId = msg.session_id
            this.#saveState()
          }
          if (this.#status !== 'ready') this.#setStatus('ready')
        } else if (msg.subtype === 'api_error') {
          logger.warn({ error: msg.error?.formatted ?? msg.error?.message }, 'coordinator: API error')
          if (this.#busy) this.#recycle('api_error')
        } else if (msg.subtype === 'compact_boundary') {
          logger.info({ before: msg.compact_metadata?.pre_tokens, trigger: msg.compact_metadata?.trigger }, 'coordinator: compacted')
          this.#contextTokens = 0
          this.#saveState()
          this.#publishContext()
        } else if (msg.subtype === 'permission_denied') {
          logger.info({ tool: msg.tool_name, reason: msg.message }, 'coordinator: tool denied')
        }
        return

      case 'rate_limit_event': // how much of the Claude subscription's limits is used (services/claude_limits.ts)
        return heardLimits(msg.rate_limit_info)

      case 'command_lifecycle':
        if (msg.command_uuid === this.#compactId) {
          if (lifecycleOver(msg.state)) {
            this.#compactId = null
            this.#publishContext()
            this.#maybeCompact()
          }
          return
        }
        return this.#onLifecycle(msg.command_uuid, msg.state)

      case 'assistant': {
        const u = msg.message?.usage
        const ctx = u ? (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) : 0
        if (ctx > 0) this.#contextTokens = ctx
        for (const block of msg.message?.content ?? []) {
          if (block.type === 'tool_use') this.#onToolUse(block)
        }
        return
      }

      case 'user':
        if (Array.isArray(msg.message?.content)) {
          for (const block of msg.message.content) {
            if (block.type === 'tool_result') this.#onToolResult(block)
          }
        }
        return

      case 'result':
        this.#lastActivity = Date.now()
        this.#onResult(msg)
        this.#saveState()
        this.#publishContext()
        this.#maybeCompact()
        this.#maybeReload()
        if (this.#restartNote) setTimeout(() => this.#restartNote && !this.#busy && this.#recycle('instructions changed', this.#restartNote), 300)
        return
    }
  }

  get #busy() {
    return this.#active.length > 0 || [...this.#turns.values()].some((t) => t.status === 'queued' || t.status === 'running')
  }

  #checkStall() {
    const limit = env.get('COORDINATOR_STALL_MS') ?? 25_000
    if (!limit || !this.#proc || this.#recycling) return
    // A compact says nothing until it's done (25–40 s is normal, more with a long conversation).
    if (this.#compactId) {
      if (Date.now() - this.#lastOutputAt > COMPACT_STUCK_MS) this.#recycle('compact stuck')
      return
    }
    if (this.#toolUses.size) return
    if (this.#busy && Date.now() - this.#lastOutputAt > limit) this.#recycle('stalled')
  }

  /**
   * Claude's usage limit is over, or a new sign-in has room (services/limit_recovery.ts): a new process reads the current
   * sign-in; the running one would keep the old one. It resumes its session.
   */
  restartForLimit(why: string) {
    if (this.#stopping) return
    if (!this.#proc) return this.start()
    this.#recycle(`usage limit over (${why})`)
  }

  /** Restart the process for a fresh API connection. Live retries the failed request itself. */
  #recycle(reason: string, note?: string) {
    if (this.#recycling || !this.#proc) return
    this.#restartNote = ''
    this.#recycling = { reason, peer: this.#active.some((a) => a.origin === 'peer'), note }
    logger.warn({ reason, silentMs: Date.now() - this.#lastOutputAt }, 'coordinator: restarting for a fresh connection')
    this.#proc.kill('SIGTERM')
  }

  get inCall() {
    return this.#calls.size > 0
  }

  /** Live and Live G calls report in, so compaction never runs while he's talking. */
  callOpened(key: string) {
    this.#calls.add(key)
    clearTimeout(this.#compactTimer)
    stopRinging() // he is on a call now, on whichever phone
  }

  callClosed(key: string) {
    if (!this.#calls.delete(key)) return
    this.#lastActivity = Date.now()
    this.#maybeCompact()
  }

  /**
   * Their name or languages changed: it knows from the conversation, but its instructions still hold the old ones (or the
   * first-time questions), so it starts again with the new ones once it has been quiet for a while. It resumes its session.
   */
  #maybeReload() {
    clearTimeout(this.#profileTimer)
    const stamp = profileStamp()
    if (this.#told !== stamp) {
      this.#told = stamp
      hub.publish({ type: 'says', says: phoneWords() }, { replay: false })
    }
    if (this.#knows === stamp) return
    const quietMs = (env.get('COORDINATOR_COMPACT_QUIET_MINUTES') ?? 5) * 60_000
    this.#profileTimer = setTimeout(() => {
      if (this.#busy || this.#calls.size || !this.#proc || this.#compactId || Date.now() - this.#lastActivity < quietMs) return this.#maybeReload()
      this.#recycle('profile changed')
    }, Math.max(5000, this.#lastActivity + quietMs - Date.now())).unref()
  }

  /**
   * Two rules. Past COORDINATOR_COMPACT_TOKENS, compact once there's been no call and no
   * request for COORDINATOR_COMPACT_QUIET_MINUTES. Past COORDINATOR_COMPACT_MAX_TOKENS
   * (a safety net), compact at the first gap with no call open and nothing in flight.
   */
  #maybeCompact() {
    clearTimeout(this.#compactTimer)
    const limit = compactLimit()
    const max = env.get('COORDINATOR_COMPACT_MAX_TOKENS') ?? 250_000
    const quietMs = (env.get('COORDINATOR_COMPACT_QUIET_MINUTES') ?? 5) * 60_000
    if (!limit || this.#contextTokens < limit || this.#compactId || this.#calls.size) return
    const urgent = this.#contextTokens >= max
    const wait = urgent ? 5000 : Math.max(5000, this.#lastActivity + quietMs - Date.now())
    this.#compactTimer = setTimeout(() => {
      const busy = this.#active.length > 0 || [...this.#turns.values()].some((t) => t.status === 'queued' || t.status === 'running')
      if (busy || this.#calls.size || !this.#proc || this.#compactId) return
      if (!urgent && Date.now() - this.#lastActivity < quietMs) return this.#maybeCompact()
      this.#compactId = randomUUID()
      logger.info({ contextTokens: this.#contextTokens, urgent }, 'coordinator: compacting')
      this.#publishContext()
      this.#write({ type: 'user', uuid: this.#compactId, message: { role: 'user', content: `/compact ${personalize(COMPACT_INSTRUCTIONS)}` } })
    }, wait)
  }

  /**
   * Lifecycle frames bracket each command. A message from another session can arrive
   * while one of our turns is running; Claude then folds it into that turn (a nested
   * started/completed pair) instead of answering it separately.
   */
  #onLifecycle(id: string, state: string) {
    if (state === 'started') {
      const userTurn = this.#turns.get(id)
      const origin = userTurn ? 'user' : 'peer'
      if (userTurn) userTurn.status = 'running'
      this.#active.push({ id, origin })
      if (this.#active.length === 1) {
        hub.publish({ type: 'turn.started', id, origin })
      } else {
        const outer = this.#active[0]
        hub.publish({
          type: 'activity',
          id: outer.id,
          label: origin === 'peer' ? 'A session sent an update' : 'Folding in your next request',
        })
      }
    } else if (lifecycleOver(state)) {
      // 'cancelled' is what an interrupt produces (verified); 'failed' is handled the same.
      this.#active = this.#active.filter((a) => a.id !== id)
      // A user turn that ends without any result naming it still needs an answer.
      const userTurn = this.#turns.get(id)
      if (userTurn && (userTurn.status === 'queued' || userTurn.status === 'running')) {
        this.#finish(id, 'user', '', state !== 'completed', state === 'cancelled' ? 'error_during_execution' : undefined)
      }
    }
  }

  #onToolUse(block: any) {
    const turnId = this.#active[0]?.id ?? 'unknown'
    const input = block.input ?? {}
    this.#toolUses.set(block.id, { turnId, name: block.name, to: input.to })
    if (isOwner() && String(block.name).startsWith('mcp__google-workspace__')) return this.#onToolUseCalendar(turnId, block.name, input)
    if (String(block.name).startsWith('mcp__')) {
      this.#onToolUseCalendar(turnId, block.name, input)
      return hub.publish({ type: 'activity', id: turnId, label: /calendar|event|meeting|suggest_time/i.test(block.name) ? 'Checking your calendar' : 'Looking at your email' })
    }
    switch (block.name) {
      case 'ListAgents':
        return hub.publish({ type: 'activity', id: turnId, label: 'Checking sessions' })
      case 'SendMessage':
        return hub.publish({ type: 'delivery', id: turnId, to: chatName(String(input.to ?? '?')), status: 'sending' })
      case 'Skill':
        return hub.publish({ type: 'activity', id: turnId, label: `Using ${input.skill ?? 'a skill'}` })
      case 'Bash': {
        const cmd = String(input.command ?? '')
        const tag = reminderTag(cmd)
        if (tag) hub.publish({ type: 'turn.tag', id: turnId, kind: 'reminder', ...tag })
        else if (/codex-|codex\.mjs (send|go)/.test(cmd)) hub.publish({ type: 'turn.tag', id: turnId, kind: 'codex' })
        const label = cmd.includes('last-reply')
          ? 'Reading the last response'
          : /revive\.(py|mjs)/.test(cmd)
            ? 'Reviving a session'
            : /codex-|codex\.mjs (send|go|list)/.test(cmd)
              ? 'Contacting Codex'
              : cmd.includes('restaurants.mjs check')
                ? 'Looking for a table'
                : cmd.includes('unheard.mjs')
                  ? 'Looking for what you missed'
                  : cmd.includes('update.mjs')
                    ? 'Looking for an update'
                    : cmd.includes('new-session.mjs open')
                      ? 'Opening a session'
                      : 'Running a helper'
        return hub.publish({ type: 'activity', id: turnId, label })
      }
    }
  }

  #onToolUseCalendar(turnId: string, name: string, input: any) {
    const tag = calendarTag(name, input)
    if (tag) hub.publish({ type: 'turn.tag', id: turnId, kind: 'calendar', ...tag })
  }

  #onToolResult(block: any) {
    const use = this.#toolUses.get(block.tool_use_id)
    if (!use) return
    this.#toolUses.delete(block.tool_use_id)
    if (use.name !== 'SendMessage') return

    const text = Array.isArray(block.content)
      ? block.content.map((c: any) => c.text ?? '').join('')
      : String(block.content ?? '')
    let ok = !block.is_error
    let detail = text
    try {
      const parsed = JSON.parse(text)
      ok = ok && parsed.success !== false
      detail = parsed.message ?? text
    } catch {}
    // send-guard.mjs held it back and said why (closed, or two with that name): the coordinator goes on from there.
    if (!ok && text.includes('Nothing was sent yet:')) return
    hub.publish({
      type: 'delivery',
      id: use.turnId,
      to: chatName(String(use.to ?? '?')),
      status: ok ? 'delivered' : 'failed',
      detail: detail.slice(0, 300),
    })
  }

  /**
   * `result.user_message_uuids` names the stdin messages this result answers (our turn
   * ids). No ids means the turn was started by another session.
   */
  #onResult(msg: any) {
    const isError = Boolean(msg.is_error) || msg.subtype !== 'success'
    const text = typeof msg.result === 'string' ? msg.result : ''
    const ids: string[] = (msg.user_message_uuids ?? (msg.user_message_uuid ? [msg.user_message_uuid] : []))
      .filter((id: string) => this.#turns.has(id))
    if (ids.length) {
      for (const id of ids) this.#finish(id, 'user', text, isError, msg.subtype)
      return
    }
    const outer = this.#active.find((a) => a.origin === 'peer')
    this.#finish(outer?.id ?? `peer-${randomUUID()}`, 'peer', text, isError, msg.subtype)
  }

  #finish(id: string, origin: 'user' | 'peer', raw: string, isError: boolean, subtype?: string) {
    const turn = this.#turns.get(id)
    if (turn && (turn.status === 'completed' || turn.status === 'failed')) return

    // Claude Code reports API/connection failures as error results with text like
    // "API Error: Connection error". Treat them as failures (Live retries those) rather
    // than speaking the error text as if it were an answer.
    if (isError && raw && /api error|connection|unable to connect|overloaded|network|timed out|fetch failed/i.test(raw)) {
      const error = `Claude connection error: ${raw.replace(/\s+/g, ' ').slice(0, 140)}`
      if (turn) {
        turn.status = 'failed'
        turn.error = error
      }
      hub.publish({ type: 'turn.failed', id, error })
      return
    }
    if (isError && !raw) {
      const error = subtype === 'error_during_execution' ? 'Stopped' : `Claude error (${subtype ?? 'unknown'})`
      if (turn) {
        turn.status = 'failed'
        turn.error = error
      }
      hub.publish({ type: 'turn.failed', id, error })
      return
    }
    // Out of usage: say it plainly, with the reset in Kuwait time, so the voice doesn't guess.
    // Session notices keep arriving while it lasts; one announcement per 10 minutes is enough.
    const limit = usageLimitMessage(raw, isOwner() ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone)
    if (limit) {
      const repeat = origin === 'peer' && Date.now() - this.#limitSaidAt < 10 * 60_000
      if (!repeat) this.#limitSaidAt = Date.now()
      raw = repeat ? '' : `[[state=blocked]] ${limit}`
      void limitRecovery.hit() // restarted at the reset Claude reports, or as soon as a new sign-in has room
    } else if (!isError) limitRecovery.answered()
    const { media: files, links, choices, drafts, settles: codes, ...parsed } = raw.trim()
      ? parseReply(raw)
      : { state: 'info' as TurnState, target: null, text: '', media: [], links: [] as ReplyLink[], choices: [] as string[], drafts: [] as string[], settles: [] as string[] }
    const settles = readingOn() ? resolveSettles(codes) : []
    // One message at a time: a yes must be about one.
    if (drafts.length) {
      const told = whatsapp.tell(drafts[0])
      if (told) {
        parsed.state = 'question'
        parsed.text = [parsed.text, told].filter(Boolean).join('\n')
        if (!choices.length) choices.push(...draftChoices(parsed.text))
      } else parsed.text = [parsed.text, "(That message isn't waiting any more. Ask me to write it again.)"].filter(Boolean).join('\n')
    }
    if (parsed.target) parsed.target = chatName(parsed.target)
    if (turn) {
      turn.status = 'completed'
      turn.result = parsed
    }
    // Any way of writing the path, any folder but secret ones, copied on arrival (media.ts); one that still fails is
    // told to the helper, so it fetches the right file instead of the picture just going missing (15 Dec 2026).
    const results = files.slice(0, 8).map((f) => addMedia(f, parsed.target, sessionFolder(parsed.target)))
    const media = results.flatMap((r) => (r.ok ? [r.item] : []))
    this.#mediaMissed(results, parsed.target)
    // Settled before the reply that settles them: the phone drops them before it could start one of them.
    if (settles.length) {
      publishSettled(settles, id)
      logger.info({ turn: id.slice(0, 8), settles: settles.map((s) => s.slice(0, 8)) }, 'reading: settled')
    }
    // Empty peer turns (an update Claude chose not to surface) are not worth an event.
    if (origin === 'peer' && !parsed.text && !media.length && !links.length) return
    hub.publish({
      type: 'turn.completed',
      id,
      origin,
      ...parsed,
      ...(media.length ? { media } : {}),
      ...(links.length ? { links } : {}),
      ...(choices.length ? { choices } : {}),
      ...(readingOn() ? { settles } : {}),
    })
  }

  #write(obj: unknown) {
    const line = JSON.stringify(obj)
    if (env.get('COORDINATOR_TRACE')) {
      fs.appendFileSync(path.join(this.#root, 'storage', 'coordinator-trace.ndjson'), `{"_stdin":${line}}\n`)
    }
    this.#proc?.stdin.write(line + '\n')
  }

  #setStatus(status: Status, detail?: string) {
    this.#status = status
    hub.publish({ type: 'coordinator', status, detail })
  }

  #trimTurns() {
    while (this.#turns.size > MAX_TURNS) {
      const oldest = this.#turns.keys().next().value!
      this.#turns.delete(oldest)
    }
  }

  #loadState() {
    try {
      const data = JSON.parse(fs.readFileSync(this.#stateFile, 'utf8'))
      if (typeof data.sessionId === 'string') this.#sessionId = data.sessionId
      if (typeof data.contextTokens === 'number') this.#contextTokens = data.contextTokens
      if (typeof data.heard === 'string') this.#heard = data.heard
    } catch {}
    if (!this.#sessionId) this.#heard = NEWS.id // a new conversation remembers nothing old
  }

  #saveState() {
    fs.mkdirSync(path.dirname(this.#stateFile), { recursive: true })
    fs.writeFileSync(this.#stateFile, JSON.stringify({ sessionId: this.#sessionId, contextTokens: this.#contextTokens, heard: this.#heard }, null, 2))
  }
}

const coordinator = new Coordinator()
export default coordinator

/** A calendar change as Chat's label: every server has its own names for it (createCalendarEvent, create-event, manage_event…). */
export function calendarTag(name: string, input: any) {
  const tool = name.replace(/^mcp__.+?__/, '')
  if (!/event|meeting|appointment/i.test(tool) || /^(get|list|search|find|read|respond)/i.test(tool)) return null
  const verb = /^manage/i.test(tool) ? String(input?.action ?? '') : tool
  const action = /create|add|insert|book|schedule/i.test(verb) ? 'added' : /delete|remove|cancel/i.test(verb) ? 'removed' : /update|edit|modify|change|move/i.test(verb) ? 'changed' : null
  if (!action) return null
  const title = [input?.summary, input?.title, input?.subject].find((t) => typeof t === 'string')?.slice(0, 80)
  const start = input?.startDateTime ?? input?.startDate ?? input?.startTime ?? input?.start_time ?? input?.start
  const when = String((typeof start === 'object' ? (start?.dateTime ?? start?.date) : start) ?? '') || undefined
  return { action, title, when }
}

/**
 * A reminder the coordinator set or cancelled with tools/reminder.mjs, for Chat's label: `set "YYYY-MM-DD HH:MM" <text>`,
 * `in <minutes> <text>` or `cancel <number>`; null for anything else (list, now).
 */
export function reminderTag(cmd: string): { action: string; when?: string } | null {
  const m = cmd.match(/reminder\.mjs['"]?\s+(set|in|cancel)\b\s*(.*)$/s)
  if (!m) return null
  if (m[1] === 'cancel') return { action: 'cancelled' }
  if (m[1] === 'in') {
    const minutes = Number(m[2].match(/^['"]?(\d+(?:\.\d+)?)/)?.[1])
    return { action: 'set', when: Number.isFinite(minutes) ? new Date(Date.now() + minutes * 60_000).toISOString() : undefined }
  }
  const when = m[2].match(/^['"]?(\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2})/)?.[1]
  return { action: 'set', when }
}
