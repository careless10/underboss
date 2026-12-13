import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import hub from '#services/event_hub'
import { projectRoot } from '#services/paths'
import { alsoPlain, explain, generic, plainNow, wantsLine, type Plain, type PlainRequest } from '#services/plain_words'
import { userName } from '#services/user_name'

const run = promisify(execFile)

/**
 * "Recently denied" for the Voice app: actions auto mode blocked in his sessions, from his own
 * files (each session's transcript records the denial as the blocked tool call's result) and live
 * from the PermissionDenied hook (bin/notify-blocked.mjs). "Allow from now on" adds a plain-language
 * rule to `autoMode.allow` in his user settings, the same kind of rule as his deploy rule, after he
 * has read and confirmed it. Claude Code's own "Recently denied" tab isn't readable from outside.
 */
export interface Denial {
  id: string
  session: string
  sessionId: string
  cwd: string | null
  tool: string
  /** The command, file or address it tried, on one line and cut short. */
  action: string
  /** All of it, as the session wrote it (Details, and what the coordinator passes on). */
  full: string
  /** What it would do, in plain words in the person's language; null until it's explained. */
  plain: Plain | null
  /** The card's one line: those words, or just what kind of thing it is. */
  line: string
  /** The auto-mode category ("Self-Modification", "Interfere With Workloads"), or how it was blocked. */
  reason: string
  /** The rule it hit, from `claude auto-mode config`: soft (can be allowed), hard (never), server (Anthropic's check). */
  rule: { kind: 'soft' | 'hard' | 'server' | 'unknown'; text: string | null }
  at: number
  /** Refused a while ago: the session may have moved on, so it isn't offered as new. */
  old: boolean
  allowed: boolean
  /** A narrow rule to add for "Allow from now on" (he can edit it before confirming). */
  draft: string
}

const HOME = os.homedir()
// Overridable for tests; normally his own Claude Code folders.
const PROJECTS = () => process.env.CLAUDE_PROJECTS_DIR || path.join(HOME, '.claude', 'projects')
const SESSIONS = () => process.env.CLAUDE_SESSIONS_DIR || path.join(HOME, '.claude', 'sessions')
const SETTINGS = () => process.env.CLAUDE_USER_SETTINGS || path.join(HOME, '.claude', 'settings.json')
const ALLOWED_FILE = () => process.env.DENIALS_ALLOWED_FILE || path.join(projectRoot(), 'storage', 'denials-allowed.json')
const WINDOW_MS = 24 * 3600_000
export const OLD_MS = 6 * 3600_000
const MAX_FULL = 20_000
// How Claude Code words an auto-mode denial in the blocked call's (error) result.
const DENIED_RE = /^\s*Permission for this action was denied by the Claude Code auto mode classifier/

type Raw = Omit<Denial, 'session' | 'rule' | 'allowed' | 'draft' | 'plain' | 'line' | 'old'> & { toolUseId: string; claims?: string }
type FileScan = { size: number; offset: number; rest: string; skipPartial?: boolean; uses: Map<string, { name: string; input: any }>; found: Raw[]; cwd: string | null; title: string | null }
const CHUNK = 8 * 1024 * 1024
const TAIL_BYTES = 64 * 1024 * 1024
const MAX_LINE = 32 * 1024 * 1024
const scans = new Map<string, FileScan>()
const live = new Map<string, Raw>() // from the hook, before the transcript scan sees them

const idFor = (sessionId: string, toolUseId: string) => createHash('sha1').update(`${sessionId}:${toolUseId}`).digest('hex').slice(0, 16)
const oneLine = (s: unknown, n = 300) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

export function describeAction(tool: string, input: any): string {
  const i = input ?? {}
  if (tool === 'Bash') return oneLine(i.command)
  if (i.file_path) return oneLine(i.file_path)
  if (i.url) return oneLine(i.url)
  return oneLine(`${JSON.stringify(i)}`, 200)
}

/** The whole request: the command with its line breaks, a file change with its path, or a tool's arguments. */
export function fullAction(tool: string, input: any): string {
  const i = input ?? {}
  const text =
    tool === 'Bash' && typeof i.command === 'string' ? i.command
    : i.file_path ? [String(i.file_path), i.old_string !== undefined ? `replace:\n${i.old_string}\nwith:\n${i.new_string ?? ''}` : (i.content ?? (i.edits ? JSON.stringify(i.edits, null, 1) : ''))].filter(Boolean).join('\n')
    : i.url ? [String(i.url), i.prompt].filter(Boolean).join('\n')
    : JSON.stringify(i, null, 1)
  return text.length > MAX_FULL ? `${text.slice(0, MAX_FULL)}\n[… ${text.length - MAX_FULL} more characters]` : text
}

/** "[Self-Modification]" → that label; Anthropic's server-side check gives no label. */
export function reasonOf(text: string): string {
  const label = text.match(/Reason:\s*\[([^\]]+)\]/)?.[1]
  if (label) return label
  if (/server-side/i.test(text)) return 'Server-side check'
  if (/could not evaluate/i.test(text)) return 'Could not evaluate'
  return oneLine(text.match(/Reason:\s*([^.]+)/)?.[1] ?? 'Auto mode', 80)
}

const claimsOf = (input: any) => (typeof input?.description === 'string' ? input.description : undefined)

/** One transcript line: remember tool calls (for their name and input) and collect denials. */
function scanLine(s: FileScan, sessionId: string, line: string) {
  // The name the session was given: the list of running sessions doesn't know it once the session is closed.
  if (line.length < 2000 && line.includes('"custom-title"')) {
    try {
      const r = JSON.parse(line)
      if (r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim()) s.title = r.customTitle.trim()
    } catch {}
    return
  }
  // Only lines that can matter; the rest (long tool output, pasted images) isn't parsed at all.
  if (!line.includes('"tool_use"') && !line.includes('Permission for this action was denied')) return
  let r: any
  try {
    r = JSON.parse(line)
  } catch {
    return
  }
  if (r.cwd) s.cwd = String(r.cwd)
  const content = r.message?.content
  if (!Array.isArray(content)) return
  for (const b of content) {
    if (b?.type === 'tool_use') s.uses.set(b.id, { name: String(b.name), input: b.input })
    else if (b?.type === 'tool_result') {
      const t = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x: any) => x?.text ?? '').join(' ') : ''
      if (b.is_error !== true || !DENIED_RE.test(t)) continue
      // Claude Code (2.1.34x) also writes copies of earlier conversation into the file (`api-request-blob`), without a
      // time. They took the file's own, so a refusal of 5 December was offered as new on the 13th: only dated lines count.
      const at = Date.parse(r.timestamp)
      if (!at) continue
      const use = s.uses.get(b.tool_use_id)
      const tool = use?.name ?? 'tool'
      s.found.push({
        id: idFor(sessionId, b.tool_use_id),
        toolUseId: String(b.tool_use_id),
        sessionId,
        cwd: s.cwd,
        tool,
        action: describeAction(tool, use?.input),
        full: fullAction(tool, use?.input),
        claims: claimsOf(use?.input),
        reason: reasonOf(t),
        at,
      })
    }
  }
}

/** What's new in a transcript since the last look (it only grows), read in chunks. */
function readNew(file: string): Raw[] {
  let st: fs.Stats
  try {
    st = fs.statSync(file)
  } catch {
    scans.delete(file)
    return []
  }
  let s = scans.get(file)
  if (!s || st.size < s.size) {
    s = { size: 0, offset: 0, rest: '', uses: new Map(), found: [], cwd: null, title: null }
    // A long session's file can be huge: its last 64 MB is far more than a day of it.
    if (st.size > TAIL_BYTES) {
      s.offset = st.size - TAIL_BYTES
      s.skipPartial = true
    }
  }
  if (st.size > s.offset) {
    const sessionId = path.basename(file, '.jsonl')
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.alloc(Math.min(CHUNK, st.size - s.offset))
      let pos = s.offset
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - pos), pos)
        if (n <= 0) break
        pos += n
        const lines = (s.rest + buf.toString('utf8', 0, n)).split('\n')
        s.rest = lines.pop() ?? ''
        if (s.rest.length > MAX_LINE) s.rest = '' // a giant line (a pasted image) is never a denial
        for (const line of lines) {
          // After jumping into the middle of a file, the first line is a fragment.
          if (s.skipPartial) s.skipPartial = false
          else scanLine(s, sessionId, line)
        }
      }
    } finally {
      fs.closeSync(fd)
    }
    s.offset = st.size
    if (s.uses.size > 2000) s.uses = new Map([...s.uses].slice(-500)) // results come soon after their calls
  }
  s.size = st.size
  scans.set(file, s)
  return s.found
}

function sessionNames(): Map<string, string> {
  const names = new Map<string, string>()
  try {
    for (const f of fs.readdirSync(SESSIONS()).filter((f) => f.endsWith('.json'))) {
      try {
        const s = JSON.parse(fs.readFileSync(path.join(SESSIONS(), f), 'utf8'))
        if (s.sessionId && s.name) names.set(String(s.sessionId), String(s.name))
      } catch {}
    }
  } catch {}
  return names
}

/** Every transcript changed in the last day (top-level session files, not subagents'). */
function recentTranscripts(): string[] {
  const since = Date.now() - WINDOW_MS
  const out: string[] = []
  let dirs: string[] = []
  try {
    dirs = fs.readdirSync(PROJECTS())
  } catch {
    return out
  }
  for (const d of dirs) {
    const dir = path.join(PROJECTS(), d)
    let files: string[] = []
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    } catch {
      continue
    }
    for (const f of files) {
      const p = path.join(dir, f)
      try {
        if (fs.statSync(p).mtimeMs >= since) out.push(p)
      } catch {}
    }
  }
  return out
}

// ---------------------------------------------------------------------------- auto-mode rules
type AutoRules = { allow: string[]; soft: Array<{ label: string; text: string }>; hard: Array<{ label: string; text: string }> }
let rulesCache: { at: number; rules: AutoRules } | null = null
const labelOf = (rule: string) => oneLine(rule.split(/\s\[|:/)[0], 80)

/** `claude auto-mode config`: the rules auto mode decides by (his settings, defaults otherwise). */
export async function autoModeRules(maxAgeMs = 5 * 60_000): Promise<AutoRules> {
  if (rulesCache && Date.now() - rulesCache.at < maxAgeMs) return rulesCache.rules
  try {
    const { stdout } = await run(env.get('CLAUDE_BIN') || 'claude', ['auto-mode', 'config'], { cwd: HOME, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 })
    const d = JSON.parse(stdout)
    const list = (x: unknown) => (Array.isArray(x) ? x.map(String) : [])
    const rules: AutoRules = {
      allow: list(d.allow),
      soft: list(d.soft_deny).map((t) => ({ label: labelOf(t), text: t })),
      hard: list(d.hard_deny).map((t) => ({ label: labelOf(t), text: t })),
    }
    rulesCache = { at: Date.now(), rules }
    return rules
  } catch (error) {
    logger.warn({ error: String(error) }, 'denials: claude auto-mode config failed')
    return rulesCache?.rules ?? { allow: [], soft: [], hard: [] }
  }
}

function ruleFor(reason: string, rules: AutoRules): Denial['rule'] {
  if (reason === 'Server-side check') return { kind: 'server', text: null }
  const key = reason.toLowerCase()
  const hard = rules.hard.find((r) => r.label.toLowerCase() === key)
  if (hard) return { kind: 'hard', text: hard.text }
  const soft = rules.soft.find((r) => r.label.toLowerCase() === key)
  if (soft) return { kind: 'soft', text: soft.text }
  return { kind: 'unknown', text: null }
}

/** The rule's own copy of the request: whole up to RULE_CHARS, beyond that how it starts and ends (every rule is read at every check). */
const RULE_CHARS = 1200
function exactly(full: string) {
  const text = full.replace(/\s+/g, ' ').trim()
  if (text.length <= RULE_CHARS) return `exactly \`${text}\``
  return `exactly the command of ${text.length} characters that starts with \`${text.slice(0, 700)}\` and ends with \`${text.slice(-300)}\``
}

/** A narrow rule for this one action, in the same plain style as his existing allow rule. */
export function draftRule(d: { session: string; tool: string; action: string; full?: string; cwd: string | null }) {
  const where = d.cwd ? ` in ${d.cwd}` : ''
  const what =
    d.tool === 'Bash'
      ? `running ${exactly(d.full ?? d.action)}`
      : ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(d.tool)
        ? `editing the file ${d.action}`
        : d.tool === 'WebFetch'
          ? `fetching ${d.action}`
          : `using ${d.tool} with ${exactly(d.full ?? d.action)}`
  return `The ${d.session} session${where} ${what}, when ${userName()} asked for it (allowed by ${userName()} from the Underboss app on ${new Date().toLocaleDateString('en-CA')}).`
}

// ---------------------------------------------------------------------------- the list
function allowedIds(): Set<string> {
  try {
    return new Set(JSON.parse(fs.readFileSync(ALLOWED_FILE(), 'utf8')) as string[])
  } catch {
    return new Set()
  }
}

/** The name in the session's own file, for one that isn't running. */
function titleOf(sessionId: string): string | null {
  for (const [f, s] of scans) if (s.title && path.basename(f, '.jsonl') === sessionId) return s.title
  return null
}

const plainRequest = (r: Pick<Raw, 'tool' | 'full' | 'reason' | 'claims'>): PlainRequest => ({ tool: r.tool, text: r.full, reason: r.reason, claims: r.claims })

/** What a refused request would do, in plain words (from memory, or about 5 s with Claude); null when it can't be had. */
export const explainDenial = (d: Pick<Denial, 'id' | 'tool' | 'full' | 'reason'>) => explain(plainRequest({ ...d, claims: claimsFor(d.id) }))
const claimsFor = (id: string) => live.get(id)?.claims ?? [...scans.values()].flatMap((s) => s.found).find((r) => r.id === id)?.claims

/** The Permissions page is open: explain what isn't yet, and tell the app when each one is ready. */
export function explainMissing(list: Denial[]) {
  for (const d of list) if (!d.plain) explainDenial(d).then((p) => p && hub.publish({ type: 'denial.plain', id: d.id }))
}

/** Denials from the last day, newest first. */
export async function listDenials(): Promise<Denial[]> {
  const raws = new Map<string, Raw>()
  for (const f of recentTranscripts()) for (const r of readNew(f)) raws.set(r.id, r)
  for (const [id, r] of live) if (!raws.has(id)) raws.set(id, r)
  const since = Date.now() - WINDOW_MS
  const names = sessionNames()
  const rules = await autoModeRules()
  const allowed = allowedIds()
  return [...raws.values()]
    .filter((r) => r.at >= since)
    .sort((a, b) => b.at - a.at)
    .slice(0, 100)
    .map(({ toolUseId, claims, ...r }) => {
      const session = names.get(r.sessionId) ?? titleOf(r.sessionId) ?? `a session in ${r.cwd ? path.basename(r.cwd) : 'an unknown folder'}`
      const plain = plainNow(plainRequest({ ...r, claims }))
      const line = wantsLine(plain ?? generic({ tool: r.tool, text: r.full }))
      return { ...r, session, plain, line, old: Date.now() - r.at > OLD_MS, rule: ruleFor(r.reason, rules), allowed: allowed.has(r.id), draft: draftRule({ ...r, session }) }
    })
}

/** From the PermissionDenied hook: show it right away (the transcript scan finds it again later). */
export function recordLiveDenial(input: Record<string, any>): string | null {
  const sessionId = String(input.session_id ?? '')
  const toolUseId = String(input.tool_use_id ?? '')
  if (!sessionId || !toolUseId) return null
  const tool = String(input.tool_name ?? 'tool')
  const raw: Raw = {
    id: idFor(sessionId, toolUseId),
    toolUseId,
    sessionId,
    cwd: input.cwd ? String(input.cwd) : null,
    tool,
    action: describeAction(tool, input.tool_input),
    full: fullAction(tool, input.tool_input),
    claims: claimsOf(input.tool_input),
    reason: reasonOf(String(input.reason ?? '')),
    at: Date.now(),
  }
  live.set(raw.id, raw)
  for (const [id, r] of live) if (r.at < Date.now() - WINDOW_MS) live.delete(id)
  hub.publish({ type: 'denial', id: raw.id })
  return raw.id
}

// ---------------------------------------------------------------------------- his settings
function readSettings(): Record<string, any> {
  return JSON.parse(fs.readFileSync(SETTINGS(), 'utf8'))
}
function writeSettings(s: Record<string, any>) {
  const file = SETTINGS()
  // A dated copy before the first change of the day, next to the bridge's other state.
  const dir = process.env.SETTINGS_BACKUP_DIR || path.join(projectRoot(), 'storage', 'settings-backups')
  const backup = path.join(dir, `settings-${new Date().toISOString().slice(0, 10)}.json`)
  if (!fs.existsSync(backup)) {
    fs.mkdirSync(path.dirname(backup), { recursive: true })
    fs.copyFileSync(file, backup)
  }
  const tmp = `${file}.voice-${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n')
  fs.renameSync(tmp, file)
}

/**
 * A project's settings file, read off the main thread with a time limit. Opening a file under
 * ~/Desktop, ~/Documents or ~/Downloads can wait on a macOS privacy dialog ("node would like to
 * access files in your Desktop folder") until someone clicks it; read synchronously, that froze the
 * whole bridge for ten minutes on 2026-11-24. A read still waiting is shared, not started again,
 * so an unanswered dialog holds one libuv thread per file, never more.
 */
const waitingReads = new Map<string, Promise<string | null>>()
function readWithin(file: string, ms: number): Promise<string | null> {
  let read = waitingReads.get(file)
  if (!read) {
    read = fs.promises.readFile(file, 'utf8').then(
      (text) => text,
      () => null
    )
    waitingReads.set(file, read)
    read.finally(() => waitingReads.delete(file))
  }
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)))
  return Promise.race([read, late]).finally(() => clearTimeout(timer))
}

/** His auto-mode allow rules and his permission rules (user settings, and the projects his sessions run in). */
export async function permissionRules(cwds: string[]) {
  const scope = (name: string, file: string, text: string | null) => {
    try {
      if (text === null) return []
      const p = JSON.parse(text).permissions ?? {}
      const list = (k: string) => (Array.isArray(p[k]) ? p[k].map(String) : [])
      const allow = list('allow'),
        deny = list('deny'),
        ask = list('ask')
      return allow.length || deny.length || ask.length ? [{ scope: name, file, allow, deny, ask }] : []
    } catch {
      return []
    }
  }
  const files: Array<[string, string]> = [['All projects', SETTINGS()]]
  for (const cwd of [...new Set(cwds)]) {
    files.push([`${path.basename(cwd)} (shared)`, path.join(cwd, '.claude', 'settings.json')])
    files.push([`${path.basename(cwd)} (this computer)`, path.join(cwd, '.claude', 'settings.local.json')])
  }
  const texts = await Promise.all(files.map(([, file]) => readWithin(file, 3000)))
  const out = files.flatMap(([name, file], i) => scope(name, file, texts[i]))
  let autoAllow: string[] = []
  try {
    const a = readSettings().autoMode?.allow
    autoAllow = Array.isArray(a) ? a.map(String) : []
  } catch {}
  return { autoAllow, autoAllowed: autoAllow.map(readRule), scopes: out }
}

/** A rule the app made (`draftRule`), as the Rules page shows it: which session, what in plain words, and when. */
export type AllowedRule = { rule: string; session: string | null; plain: Plain | null; on: string | null }
const APP_RULE = /^The (.+?) session(?: in \S.*?)? (?:running|editing|fetching|using) [\s\S]*\(allowed by .+? from the (?:Underboss|Voice) app on (\d{4}-\d{2}-\d{2})\)\.?$/
const ruleRequest = (rule: string): PlainRequest => ({ tool: 'allow rule', text: rule })
export function readRule(rule: string): AllowedRule {
  const m = rule.match(APP_RULE)
  return { rule, session: m?.[1] ?? null, on: m?.[2] ?? null, plain: m ? plainNow(ruleRequest(rule)) : null }
}
/** The Rules page is open: explain the app's older rules (his own are sentences already). */
export function explainRules(rules: AllowedRule[]) {
  for (const r of rules) if (r.session && !r.plain) explain(ruleRequest(r.rule)).then((p) => p && hub.publish({ type: 'denial.plain', id: 'rules' }))
}
/** A rule made from a request already explained: the same words. */
export const rulePlain = (rule: string, plain: Plain) => alsoPlain(ruleRequest(rule.replace(/\s+/g, ' ').trim()), plain)

/** "Allow from now on": add his confirmed sentence to autoMode.allow and remember the denial as allowed. */
export function addAutoAllow(rule: string, denialId?: string) {
  rule = rule.replace(/\s+/g, ' ').trim()
  if (rule.length < 20 || rule.length > 2500) throw new Error('The rule should be one clear sentence (20 to 2500 characters).')
  const s = readSettings()
  s.autoMode ??= {}
  const list: string[] = Array.isArray(s.autoMode.allow) ? s.autoMode.allow : []
  if (!list.includes(rule)) list.push(rule)
  s.autoMode.allow = list
  writeSettings(s)
  rulesCache = null
  if (denialId) {
    const ids = allowedIds()
    ids.add(denialId)
    fs.writeFileSync(ALLOWED_FILE(), JSON.stringify([...ids].slice(-500)))
  }
  logger.info({ rule: rule.slice(0, 120), denialId }, 'denials: auto-mode allow rule added from the Voice app')
}

/** Remove one of his auto-mode allow rules (exact text). */
export function removeAutoAllow(rule: string): boolean {
  const s = readSettings()
  const list: string[] = Array.isArray(s.autoMode?.allow) ? s.autoMode.allow : []
  const next = list.filter((r) => r !== rule)
  if (next.length === list.length) return false
  s.autoMode.allow = next
  writeSettings(s)
  rulesCache = null
  logger.info({ rule: rule.slice(0, 120) }, 'denials: auto-mode allow rule removed from the Voice app')
  return true
}
