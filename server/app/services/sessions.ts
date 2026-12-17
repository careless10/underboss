import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import env from '#start/env'
import logger from '@adonisjs/core/services/logger'
import { listAsks } from '#services/permissions'
import { listHidden } from '#services/hidden'
import { chatName, noteChats } from '#services/chat_names'

const run = promisify(execFile)

/**
 * Read-only session list for the phone's picker and for the speech-to-text vocabulary.
 * It comes from Claude Code's own `claude agents --json` (no registry or process
 * scanning of our own). The coordinator still uses ListAgents as the source of truth.
 */
export interface SessionSummary {
  name: string
  status: string | null
  state: string | null
  live: boolean
  project: string | null
  /** Spoken aliases from the Sessions tab ("secretary"); filled in by the API. */
  aliases?: string[]
  /** Claude Code's own session id (for its transcript and status file). */
  sessionId?: string | null
  /** The model it runs ("claude-opus-5-5", shown as "Opus 5.5") and how full its context is, 0–100. */
  model?: string | null
  modelName?: string | null
  contextPct?: number | null
  /** Its permission mode ("auto", "default", "plan", "acceptEdits", …), from its transcript. */
  mode?: string | null
  /** A compact from the Voice app in progress: queued (waiting for idle), bracing or compacting. */
  compacting?: CompactStep | null
  /** What it's really doing (running sessions only): see `activityOf`. */
  activity?: Activity | null
  /** When its last turn ended (ms), for "last reply 1 h ago"; null while working or unknown. */
  restingSince?: number | null
}

/**
 * What a running session is really doing (2026-12-06; Menawer: dhai-orchestrator's robot said "working" an hour after
 * its last reply, while it only held for his go, and he couldn't tell whether to compact it). Claude Code reports
 * "busy" while a background command or task runs, even with the session sitting at its prompt; its transcript tells
 * the two apart (`restState`). working = in a turn; background = at its prompt with something running in the
 * background (free to type into and to compact, as `canType` already treats it); idle; waiting = a prompt at the Mac.
 */
export type Activity = 'working' | 'background' | 'idle' | 'waiting'

export function activityOf(status: string | null, sessionId: string | null): { activity: Activity | null; restingSince: number | null } {
  if (!sessionId) return { activity: status === 'idle' ? 'idle' : status === 'busy' ? 'working' : status === 'waiting' ? 'waiting' : null, restingSince: null }
  const rest = restState(sessionId)
  const since = Math.max(rest.turnEndedAt, rest.compactedAt) || null
  if (status === 'idle') return { activity: 'idle', restingSince: since }
  if (status === 'waiting') return { activity: 'waiting', restingSince: null }
  if (status === 'busy') return rest.atRest ? { activity: 'background', restingSince: since } : { activity: 'working', restingSince: null }
  return { activity: null, restingSince: null }
}

const HOME = os.homedir()
const STATUS_DIR = path.join(HOME, '.claude', 'voice-status') // written by ~/.claude/statusline-command.sh
const PROJECTS = path.join(HOME, '.claude', 'projects')

/** Model and context use, from the session's status-line file (fresh while it runs). */
function statusOf(sessionId: string) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(STATUS_DIR, `${sessionId}.json`), 'utf8'))
    const pct = Number(s.contextPct)
    return { model: s.model ?? null, modelName: s.modelName ?? null, contextPct: Number.isFinite(pct) ? Math.round(pct) : null }
  } catch {
    return { model: null, modelName: null, contextPct: null }
  }
}

const transcriptPaths = new Map<string, string | null>()
/** "claude-opus-5-5" → "Opus 5.5" (when the status file hasn't been written yet). */
const prettyModel = (id: string) => {
  const m = id.match(/claude-([a-z]+)-(\d+)-(\d+)/)
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}.${m[3]}` : id
}

/** The session's current permission mode and model: the last ones its transcript recorded (read from the end). */
export function transcriptFile(sessionId: string): string | null {
  let file = transcriptPaths.get(sessionId)
  if (file === undefined || file === null) {
    file = null
    try {
      for (const d of fs.readdirSync(PROJECTS)) {
        const p = path.join(PROJECTS, d, `${sessionId}.jsonl`)
        if (fs.existsSync(p)) {
          file = p
          break
        }
      }
    } catch {}
    if (file) transcriptPaths.set(sessionId, file)
  }
  return file
}

function transcriptState(sessionId: string): { mode: string | null; model: string | null } {
  const file = transcriptFile(sessionId)
  if (!file) return { mode: null, model: null }
  try {
    const size = fs.statSync(file).size
    const len = Math.min(size, 512 * 1024)
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    fs.closeSync(fd)
    const text = buf.toString('utf8')
    const modes = [...text.matchAll(/"permissionMode":"([a-zA-Z]+)"/g)]
    const models = [...text.matchAll(/"model":"(claude-[a-z0-9.-]+)"/g)]
    return { mode: modes.at(-1)?.[1] ?? null, model: models.at(-1)?.[1] ?? null }
  } catch {
    return { mode: null, model: null }
  }
}

function liveState(sessionId: string) {
  const st = statusOf(sessionId)
  const tr = transcriptState(sessionId)
  const model = st.model ?? tr.model
  return { model, modelName: st.modelName ?? (model ? prettyModel(model) : null), contextPct: st.contextPct, mode: currentMode(sessionId, tr.mode) }
}

let cache: { at: number; list: SessionSummary[] } | null = null
/** The running sessions as last listed, if that was within `maxAgeMs` (null otherwise); starts nothing (services/doing.ts). */
export const lastSessions = (maxAgeMs: number) => (cache && Date.now() - cache.at < maxAgeMs ? cache.list : null)
let allCache: { at: number; list: SessionSummary[] } | null = null

/** Running sessions; with `all`, closed ones too (for the Sessions tab and aliases). */
/** Each session's own folder (from the last list), for a picture it named with a relative path (media.ts addMedia). */
const folders = new Map<string, string>()
export const sessionFolder = (name: string | null | undefined) => (name ? (folders.get(name) ?? null) : null)

export async function listSessions(maxAgeMs = 10_000, all = false): Promise<SessionSummary[]> {
  const hit = all ? allCache : cache
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.list
  const coordinatorName = env.get('COORDINATOR_NAME') || 'voice-coordinator'
  const args = all ? ['agents', '--json', '--all'] : ['agents', '--json']
  const { stdout } = await run(env.get('CLAUDE_BIN') || 'claude', args, {
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  const raw = JSON.parse(stdout) as any[]
  void noteChats(raw, all)
  for (const a of raw) if (a?.name && a?.cwd) folders.set(String(a.name), String(a.cwd))
  const seen = new Set<string>()
  const list = raw
    // Neither coordinator is a robot: his own, nor the Voice Dev test one (voice-coordinator-dev,
    // bin/dev.mjs), which runs on the same Mac and so shows in the same list.
    .filter(
      (a) => a.name && a.name !== coordinatorName && !String(a.name).startsWith('voice-coordinator')
    )
    .map((a) => {
      const sessionId = a.sessionId ? String(a.sessionId) : null
      return {
        name: String(a.name),
        status: a.status ?? null,
        state: a.state ?? null,
        live: Boolean(a.pid),
        project: a.cwd ? String(a.cwd).split('/').filter(Boolean).pop() ?? null : null,
        sessionId,
        // Only running sessions: a closed one's numbers are stale.
        ...(sessionId && a.pid ? liveState(sessionId) : {}),
        ...(a.pid ? activityOf(a.status ?? null, sessionId) : {}),
        compacting: compacting.get(String(a.name)) ?? null,
      }
    })
    .sort((a, b) => Number(b.live) - Number(a.live) || a.name.localeCompare(b.name))
    .filter((s) => (seen.has(s.name) ? false : (seen.add(s.name), true)))
  if (all) allCache = { at: Date.now(), list }
  else cache = { at: Date.now(), list }
  return list
}

/** Session names for the transcription prompt; never throws. */
export async function sessionVocabulary(): Promise<string[]> {
  try {
    const hidden = new Set(listHidden()) // hidden sessions shouldn't pull his words toward them
    return (await listSessions(60_000))
      .filter((s) => !hidden.has(s.name))
      .slice(0, 40)
      .map((s) => s.name)
  } catch {
    return cache?.list.map((s) => s.name) ?? []
  }
}

/** The bridge's environment without its secrets or the markers of a Claude session, for the claude CLI. */
function cleanEnv() {
  const childEnv = { ...process.env }
  for (const k of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'AUTH_PASSPHRASE', 'APP_KEY', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE']) delete childEnv[k]
  return childEnv
}

// ---------------------------------------------------------------------------- permission mode
/** The modes the Voice app may switch a session to (never "bypassPermissions" or "dontAsk"). */
export const SWITCHABLE_MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const
export type SwitchableMode = (typeof SWITCHABLE_MODES)[number]

// The repo root (bin/ lives there): ENV_PATH is <root>/server/ when deployed, cwd is server/ in dev.
const ROOT = path.resolve(process.env.ENV_PATH || process.cwd(), '..')
const MODE_SCRIPT = path.join(ROOT, 'bin', 'set-session-mode.py')

/**
 * Modes switched from the app that its transcript doesn't show yet (it records the mode only with
 * the next message): session id → the mode, and the transcript's size when it was set. Kept until
 * the transcript records a mode after that point.
 */
const modeSet = new Map<string, { mode: string; size: number }>()

/** Claude Code 2.1.3xx calls the default mode "manual"; the apps know it as "default". */
const appMode = (mode: string | null) => (mode === 'manual' ? 'default' : mode)

function currentMode(sessionId: string, fromTranscript: string | null): string | null {
  const set = modeSet.get(sessionId)
  if (!set) return appMode(fromTranscript)
  const file = transcriptFile(sessionId)
  try {
    const size = file ? fs.statSync(file).size : 0
    if (file && size > set.size) {
      const from = Math.max(set.size, size - 512 * 1024)
      const fd = fs.openSync(file, 'r')
      const buf = Buffer.alloc(size - from)
      fs.readSync(fd, buf, 0, buf.length, from)
      fs.closeSync(fd)
      const later = [...buf.toString('utf8').matchAll(/"permissionMode":"([a-zA-Z]+)"/g)].at(-1)?.[1]
      if (later) {
        modeSet.delete(sessionId) // the transcript has caught up (or he changed it since)
        return appMode(later)
      }
    }
  } catch {}
  return set.mode
}

const MODE_ERRORS: Record<string, string> = {
  dialog: 'it has a question or permission prompt open; answer that first',
  no_status: "its status bar didn't show a mode",
  not_in_cycle: "that mode isn't available in it",
  attach_failed: "couldn't open it",
}

/**
 * Switch a running session's permission mode from the Voice app: the same as pressing Shift+Tab in
 * its terminal (bin/set-session-mode.py), so it stays the same session and keeps working.
 *
 * It used to stop the session and run `claude --bg --resume <id> --permission-mode X`. Since Claude
 * Code 2.1.3xx a background session keeps its own saved options, and flags start a copy under a new
 * id instead: the mode never changed, the copy had no transcript (so its mode read as unknown), and
 * on 2026-11-03 fannan-orchestrator ended up running twice.
 */
export async function switchMode(name: string, mode: SwitchableMode): Promise<{ ok: true; mode: string } | { ok: false; error: string }> {
  if (!SWITCHABLE_MODES.includes(mode)) return { ok: false, error: 'That mode is not allowed from the app.' }
  const coordinatorName = env.get('COORDINATOR_NAME') || 'voice-coordinator'
  if (name === coordinatorName) return { ok: false, error: "The voice coordinator's mode can't be changed from here." }
  if (compacting.has(name)) return { ok: false, error: `${name} is being compacted; switch its mode once that's done.` }
  const a = await agentByName(name)
  if (!a) return { ok: false, error: `${name} isn't running.` }
  if (listAsks().some((q) => q.session === name)) return { ok: false, error: `${name} has a permission prompt waiting; answer it first.` }
  let r: { ok?: boolean; why?: string; mode?: string; from?: string }
  try {
    const { stdout } = await run('python3', ['-I', MODE_SCRIPT, String(a.id), mode], { timeout: 45_000, env: cleanEnv() })
    r = JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}')
  } catch (error: any) {
    try {
      r = JSON.parse(String(error?.stdout ?? '').trim().split('\n').at(-1) ?? '')
    } catch {
      r = { ok: false, why: String(error?.message ?? error).slice(0, 160) }
    }
  }
  logger.info({ name, mode, result: r }, 'sessions: mode switch')
  if (!r.ok) return { ok: false, error: `Couldn't switch ${name}: ${MODE_ERRORS[r.why ?? ''] ?? r.why ?? 'unknown error'}.` }
  if (a.sessionId) {
    const file = transcriptFile(String(a.sessionId))
    let size = 0
    try {
      size = file ? fs.statSync(file).size : 0
    } catch {}
    modeSet.set(String(a.sessionId), { mode, size })
  }
  cache = allCache = null
  return { ok: true, mode }
}

/** A compact in progress from the Voice app: waiting for the session to go idle, bracing, or compacting. */
export type CompactStep = 'queued' | 'bracing' | 'compacting'
const compacting = new Map<string, CompactStep>()
export const compactStep = (name: string): CompactStep | null => compacting.get(name) ?? null
type CompactEvents = { onStep?: (step: CompactStep | 'done' | 'failed', detail?: string) => void }

async function agentByName(name: string) {
  const bin = env.get('CLAUDE_BIN') || 'claude'
  const { stdout } = await run(bin, ['agents', '--json'], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })
  const running = (JSON.parse(stdout) as any[]).filter((x) => x.pid)
  return running.find((x) => x.name === name) ?? running.find((x) => x.name === chatName(name)) ?? null
}

// ---------------------------------------------------------------------------- compact (typed into the session)
const TYPE_SCRIPT = path.join(ROOT, 'bin', 'type-into-session.py')
// Short: a long line typed into its box counts as a paste, and Enter then only adds a line.
const COMPACT_LINE = '/compact Keep the brace-for-compact resume file path and its next steps.'
// /compact only runs while a terminal is attached: the helper stays until it shows one of these.
const COMPACT_SEEN = 'Compacted|Error compacting|Not enough messages'
const TURN_TYPES = new Set(['user', 'assistant', 'system'])
const BOOKKEEPING = new Set(['attachment', 'file-history-snapshot', 'custom-title', 'agent-name', 'mode', 'permission-mode', 'atis-latch', 'last-prompt', 'api-request-shape', 'api-request-blob', 'api-request', 'tools-used', 'summary'])

const restSeen = new Map<string, { size: number; mtimeMs: number; ended: boolean; turnEndedAt: number; compactedAt: number }>()

/**
 * Where a session's turn stands, from its own transcript (Claude Code's busy flag stays on while
 * a session has a background task running, even when it sits at its prompt). At rest: its last
 * turn ended (or a local command like /compact finished) and nothing was written for 4 s.
 */
export function restState(sessionId: string): { atRest: boolean; turnEndedAt: number; compactedAt: number } {
  const none = { atRest: false, turnEndedAt: 0, compactedAt: 0 }
  const file = transcriptFile(sessionId)
  if (!file) return none
  try {
    const st = fs.statSync(file)
    // The session list asks for every running session every 10 s: read a transcript again only once it changed.
    const seen = restSeen.get(sessionId)
    if (seen && seen.size === st.size && seen.mtimeMs === st.mtimeMs) {
      return { atRest: seen.ended && Date.now() - st.mtimeMs > 4000, turnEndedAt: seen.turnEndedAt, compactedAt: seen.compactedAt }
    }
    const len = Math.min(st.size, 512 * 1024)
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, st.size - len)
    fs.closeSync(fd)
    let last: any = null
    let turnEndedAt = 0
    let compactedAt = 0
    for (const line of buf.toString('utf8').split('\n')) {
      let r: any
      try {
        r = JSON.parse(line)
      } catch {
        continue // the first line of the window is cut
      }
      // Only the conversation counts: Claude Code keeps adding bookkeeping lines after a turn ends (2026-12-06:
      // data-flow-records and api-request-route made whatsapp look mid-turn an hour after its answer).
      if (!r || BOOKKEEPING.has(r.type) || !TURN_TYPES.has(r.type)) continue
      const at = Date.parse(r.timestamp ?? '') || 0
      if (r.type === 'system' && r.subtype === 'turn_duration') turnEndedAt = Math.max(turnEndedAt, at)
      if (r.type === 'system' && r.subtype === 'compact_boundary') compactedAt = Math.max(compactedAt, at)
      if (r.type === 'system' && r.subtype !== 'turn_duration' && r.subtype !== 'compact_boundary') continue
      last = r
    }
    const content = last?.message?.content
    const ended =
      (last?.type === 'system' && (last.subtype === 'turn_duration' || last.subtype === 'compact_boundary')) ||
      (last?.type === 'user' && typeof content === 'string' && /<local-command-stdout>|<local-command-caveat>/.test(content))
    restSeen.set(sessionId, { size: st.size, mtimeMs: st.mtimeMs, ended: Boolean(ended), turnEndedAt, compactedAt })
    return { atRest: Boolean(ended) && Date.now() - st.mtimeMs > 4000, turnEndedAt, compactedAt }
  } catch {
    return none
  }
}

/**
 * Free to be typed into: its turn has ended and no permission prompt or question of its is waiting.
 * Claude Code's own "idle" counts too: a turn can end without the transcript's turn-end marker
 * (2026-11-07: fannan-orchestrator never looked free, so its Compact waited an hour for nothing).
 * The typing helper still refuses to type over an open dialog.
 */
const canType = (a: { name?: string; sessionId?: string; status?: string | null }) =>
  Boolean(a.sessionId) && !listAsks().some((q) => q.session === a.name) && (a.status === 'idle' || restState(String(a.sessionId)).atRest)

/**
 * Type one line into the session's own terminal (bin/type-into-session.py), as if he typed it.
 * With `stayUntil`, it stays attached until that shows on its screen (a local command like /compact
 * stops if the terminal lets go).
 */
async function typeLine(shortId: string, text: string, stayUntil?: string): Promise<{ ok: boolean; why?: string; seen?: boolean }> {
  const args = ['-I', TYPE_SCRIPT, shortId, text, ...(stayUntil ? [stayUntil, '600'] : [])]
  try {
    const { stdout } = await run('python3', args, { timeout: stayUntil ? 640_000 : 45_000, env: cleanEnv() })
    return JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}')
  } catch (error: any) {
    try {
      return JSON.parse(String(error?.stdout ?? '').trim().split('\n').at(-1) ?? '')
    } catch {
      return { ok: false, why: String(error?.message ?? error).slice(0, 200) }
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Wait (up to maxMs) until the session is free, then type the line. */
async function typeWhenFree(name: string, text: string, maxMs: number, stayUntil?: string): Promise<{ ok: true; at: number } | { ok: false; error: string }> {
  const until = Date.now() + maxMs
  let why = ''
  while (Date.now() < until) {
    const a = await agentByName(name).catch(() => null)
    if (!a) return { ok: false, error: `${name} stopped running.` }
    if (canType(a)) {
      const at = Date.now()
      const r = await typeLine(String(a.id), text, stayUntil)
      if (r.ok) return { ok: true, at }
      why = r.why ?? 'unknown'
      logger.info({ name, why }, 'compact: could not type yet')
    }
    await sleep(10_000)
  }
  return { ok: false, error: `${name} wasn't free to type into within ${Math.round(maxMs / 60_000)} minutes${why ? ` (${why})` : ''}, so it wasn't compacted.` }
}

/**
 * Wait until a transcript moment after `since` (its turn ending, or the compact landing). For a turn
 * ending, Claude Code reporting it idle again (15 s or more after the line went in) counts as well,
 * since that marker isn't always written.
 */
async function waitFor(sessionId: string, since: number, what: 'turnEndedAt' | 'compactedAt', maxMs: number, name?: string) {
  const until = Date.now() + maxMs
  while (Date.now() < until) {
    await sleep(4000)
    const r = restState(sessionId)
    // A compact marker after the request is the compact itself; the entry after it is the summary,
    // which never looks like a finished turn (2026-11-08: real compacts were reported as failed).
    if (what === 'compactedAt' && r.compactedAt >= since - 1000) return true
    if (r[what] >= since - 1000 && r.atRest) return true
    if (what === 'turnEndedAt' && name && Date.now() - since > 15_000) {
      const a = await agentByName(name).catch(() => null)
      if (a?.status === 'idle') return true
    }
  }
  return false
}

/**
 * Compact a session's context from the Voice app, exactly as if he typed it in its terminal:
 * `/brace-for-compact` (it verifies its state and writes a resume file), then the real `/compact`,
 * in the same session: no restart, no copy, same id, same mode. A busy session is queued: this
 * starts once its turn has ended (up to an hour), so no work is cut off. It runs in the background;
 * each step is reported through `onStep`, and the reply only says whether it was accepted.
 */
export async function compactSession(name: string, events: CompactEvents = {}): Promise<{ ok: true; queued: boolean } | { ok: false; error: string }> {
  const coordinatorName = env.get('COORDINATOR_NAME') || 'voice-coordinator'
  if (name === coordinatorName) return { ok: false, error: "The voice coordinator can't be compacted from here." }
  if (compacting.has(name)) return { ok: false, error: `${name} is already being compacted.` }
  const a = await agentByName(name)
  if (!a) return { ok: false, error: `${name} isn't running.` }
  const sessionId = String(a.sessionId)
  const queued = !canType(a)
  const step = (st: CompactStep | 'done' | 'failed', detail?: string) => {
    if (st === 'done' || st === 'failed') compacting.delete(name)
    else compacting.set(name, st)
    events.onStep?.(st, detail)
  }
  step(queued ? 'queued' : 'bracing')
  ;(async () => {
    try {
      // 1. Brace: once its turn has ended, it saves its resume file.
      const brace = await typeWhenFree(name, '/brace-for-compact', 60 * 60_000)
      if (!brace.ok) return step('failed', brace.error)
      step('bracing')
      if (!(await waitFor(sessionId, brace.at, 'turnEndedAt', 10 * 60_000, name)))
        return step('failed', `${name} was still working 10 minutes after it was asked to save its resume file, so it wasn't compacted.`)
      // 2. The real /compact, in the same session (the helper stays attached until it's done).
      step('compacting')
      const compact = await typeWhenFree(name, COMPACT_LINE, 5 * 60_000, COMPACT_SEEN)
      if (!compact.ok) return step('failed', compact.error)
      if (!(await waitFor(sessionId, compact.at, 'compactedAt', 2 * 60_000)))
        return step('failed', `${name} didn't finish compacting within 2 minutes.`)
      step('done')
    } catch (error) {
      step('failed', String(error))
    }
  })()
  return { ok: true, queued }
}
