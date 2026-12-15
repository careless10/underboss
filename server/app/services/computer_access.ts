import { execFile } from 'node:child_process'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { createDirectAsk, expiredLine, finish, listAsks, type AskAnswer } from '#services/permissions'
import { notify } from '#services/push'
import { isHidden } from '#services/hidden'
import { noteChats } from '#services/chat_names'
import { projectRoot } from '#services/paths'

/**
 * Computer-use access requests in the Voice app (2026-12-05: meqnas-orchestrator waited 14 hours on one
 * overnight, and on 19 Oct and 2 Dec too, and nothing reached his phone).
 *
 * When a session calls `mcp__computer-use__request_access` ("Claude wants to use Unity"), Claude Code opens
 * its own `computer_use_approval` dialog: Deny, or Allow for this session. That dialog never goes through
 * the PermissionRequest hook that brings normal prompts to the app (bin/permission-hook.mjs), and the
 * session's status only says "waiting" on a "permission prompt" (Claude Code 2.1.337). What does show it:
 * the transcript ends with that call and no result for it.
 *
 * So every 15 s this reads `claude agents --json` (the same list the app's Sessions use) and, for each
 * session that isn't idle, the end of its transcript. A request still without a result on two looks in a
 * row (or while the session says "waiting") becomes an Allow / Deny card with a notification. His tap
 * answers the dialog the way he would at the Mac: bin/answer-computer-use.py attaches to the session and
 * presses the keys, and the answer counts only once the request's result appears in the transcript.
 * Answered at the Mac instead, the card goes away. A session that isn't a background one can't be
 * attached to: it gets a notification only.
 *
 * Also: any session left waiting at the Mac (a prompt or dialog) for over 3 minutes with no card in the
 * app gets one notification, so a prompt the app doesn't show can't hold a session up unseen.
 */

const run = promisify(execFile)
const TOOL = 'mcp__computer-use__request_access'
const POLL_MS = 15_000
const CARD_MS = 12 * 3600_000 // the dialog waits for ever; a card that outlives this is raised again
const WAIT_NOTICE_MS = 3 * 60_000
const MAX_TRIES = 2
const TAIL_BYTES = 256 * 1024
const PROJECTS = path.join(os.homedir(), '.claude', 'projects')

export interface AccessRequest {
  toolUseId: string
  apps: string[]
  reason: string
}

interface Agent {
  name: string
  pid?: number
  id?: string
  kind?: string
  cwd?: string
  sessionId?: string
  status?: string
  waitingFor?: string
}

interface Open {
  askId: string | null // null: notified only (not a background session, or answering it failed twice)
  name: string
  sessionId: string
  attachId: string | null
  req: AccessRequest
  answering: boolean
}

const open = new Map<string, Open>() // tool_use id → its card
const seenOnce = new Set<string>() // pending on the last look
const tries = new Map<string, number>()
const tails = new Map<string, { size: number; mtimeMs: number; req: AccessRequest | null }>()
const paths = new Map<string, string>()
const waitingSince = new Map<string, number>()
const noticed = new Set<string>()

const safeJson = (s: string) => {
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}
const oneLine = (s: unknown, n: number) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n)

/**
 * The computer-use request still waiting for its answer at the end of a transcript, or null. The request
 * is the last `request_access` call in the text; it's answered once a later line carries its result.
 * Exported for the tests.
 */
export function pendingRequestIn(text: string): AccessRequest | null {
  const at = text.lastIndexOf(`"name":"${TOOL}"`)
  if (at < 0) return null
  const start = text.lastIndexOf('\n', at) + 1
  const end = text.indexOf('\n', at)
  const line = safeJson(text.slice(start, end < 0 ? undefined : end))
  const content = line?.message?.content
  let block: { id?: string; input?: Record<string, unknown> } | undefined = Array.isArray(content)
    ? content.filter((b: any) => b?.type === 'tool_use' && b.name === TOOL).at(-1)
    : undefined
  if (!block) {
    // The line was cut by the start of the tail (or isn't a plain message): read the call itself.
    const m = text
      .slice(Math.max(0, at - 120), at + 4000)
      .match(
        /"id":"(toolu_[A-Za-z0-9_]+)","name":"mcp__computer-use__request_access","input":\{"apps":\[([^\]]*)\](?:,"reason":"((?:[^"\\]|\\.)*)")?/
      )
    if (!m) return null
    block = {
      id: m[1],
      input: {
        apps: safeJson(`[${m[2]}]`) ?? [],
        reason: m[3] ? (safeJson(`"${m[3]}"`) ?? '') : '',
      },
    }
  }
  if (!block?.id) return null
  if (text.indexOf(`"tool_use_id":"${block.id}"`, start) >= 0) return null
  const input = block.input ?? {}
  const apps = Array.isArray(input.apps)
    ? input.apps.map((a) => oneLine(a, 60)).filter(Boolean)
    : []
  return { toolUseId: block.id, apps, reason: oneLine(input.reason, 400) }
}

/** A session's transcript: ~/.claude/projects/<its folder, as Claude Code names it>/<session id>.jsonl. */
async function transcriptPath(sessionId: string, cwd?: string): Promise<string | null> {
  const known = paths.get(sessionId)
  if (known) return known
  const tryDir = async (dir: string) => {
    const p = path.join(PROJECTS, dir, `${sessionId}.jsonl`)
    try {
      await fsp.access(p)
      return p
    } catch {
      return null
    }
  }
  let found = cwd ? await tryDir(cwd.replace(/[^a-zA-Z0-9]/g, '-')) : null
  if (!found)
    for (const d of await fsp.readdir(PROJECTS).catch(() => [] as string[])) {
      found = await tryDir(d)
      if (found) break
    }
  if (found) paths.set(sessionId, found)
  return found
}

/** The end of a transcript, read only when it changed. */
async function pendingFor(
  sessionId: string,
  cwd?: string,
  fresh = false
): Promise<AccessRequest | null> {
  const file = await transcriptPath(sessionId, cwd)
  if (!file) return null
  const fh = await fsp.open(file, 'r')
  try {
    const st = await fh.stat()
    const hit = tails.get(sessionId)
    if (!fresh && hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.req
    const len = Math.min(st.size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, st.size - len)
    const req = pendingRequestIn(buf.toString('utf8'))
    tails.set(sessionId, { size: st.size, mtimeMs: st.mtimeMs, req })
    return req
  } finally {
    await fh.close()
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms).unref())])

async function agents(): Promise<Agent[]> {
  const { stdout } = await run(env.get('CLAUDE_BIN') || 'claude', ['agents', '--json'], {
    timeout: 20_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  return (JSON.parse(stdout) as Agent[]).filter((a) => a?.name && a.pid && a.sessionId)
}

/** The bridge's environment without its secrets or the markers of a Claude session, for the claude CLI. */
function cleanEnv() {
  const childEnv = { ...process.env }
  for (const k of [
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'AUTH_PASSPHRASE',
    'APP_KEY',
    'CLAUDE_CODE_CHILD_SESSION',
    'CLAUDECODE',
  ])
    delete childEnv[k]
  return childEnv
}

const appsText = (apps: string[]) => (apps.length ? apps.join(', ') : 'some apps')

function raise(a: Agent, req: AccessRequest) {
  const apps = appsText(req.apps)
  const attachId = a.kind === 'background' && a.id ? String(a.id) : null
  const title = `${a.name} wants to use your computer`
  const body = `${apps}${req.reason ? `: ${req.reason}` : ''}`
  const o: Open = {
    askId: null,
    name: a.name,
    sessionId: String(a.sessionId),
    attachId,
    req,
    answering: false,
  }
  open.set(req.toolUseId, o)
  if (!attachId || (tries.get(req.toolUseId) ?? 0) >= MAX_TRIES) {
    logger.info(
      { session: a.name, apps, attachable: Boolean(attachId) },
      'computer: access request, notified only'
    )
    notify({
      title,
      body: `${body}. Answer it at your computer.`,
      tag: `computer-${req.toolUseId}`,
    }).catch(() => {})
    return
  }
  const ask = createDirectAsk({
    session: a.name,
    cwd: a.cwd ?? null,
    tool: 'Computer use',
    summary: body,
    detail:
      `It wants to see and control ${apps} on your computer.\n\n${req.reason}\n\n` +
      `Allow is "Allow for this session" at the computer: it may use ${req.apps.length === 1 ? 'it' : 'them'} until the session ends (up to 24 hours). Deny tells it no.`,
    waitMs: CARD_MS,
    untimed: true,
    notice: { title, body },
    onAnswer: (answer) => void answerIt(req.toolUseId, answer),
  })
  o.askId = ask.id
  logger.info({ session: a.name, apps, askId: ask.id }, 'computer: access request, card shown')
}

const WHY: Record<string, string> = {
  no_dialog: 'the dialog was no longer on its screen',
  focus_unclear: "couldn't tell which choice was selected",
  attach_failed: "couldn't open the session",
}

async function answerIt(toolUseId: string, answer: AskAnswer) {
  const o = open.get(toolUseId)
  if (!o || !o.attachId || o.answering) return
  o.answering = true
  const action = answer.decision === 'deny' ? 'deny' : 'allow'
  const script = path.join(projectRoot(), 'bin', 'answer-computer-use.py')
  let r: { ok?: boolean; why?: string; pressed?: string }
  try {
    const { stdout } = await run('python3', ['-I', script, o.attachId, action], {
      timeout: 90_000,
      env: cleanEnv(),
    })
    r = safeJson(stdout.trim().split('\n').at(-1) ?? '') ?? { ok: false, why: 'no output' }
  } catch (error: any) {
    r = safeJson(
      String(error?.stdout ?? '')
        .trim()
        .split('\n')
        .at(-1) ?? ''
    ) ?? { ok: false, why: oneLine(error?.message ?? error, 160) }
  }
  // It took once the request's result is in the transcript (the session goes on at once).
  let took = false
  for (let i = 0; i < 20 && r.ok && !took; i++) {
    await new Promise((res) => setTimeout(res, 1000))
    // (a new request right after, e.g. asking again after a Deny, still means this one was answered)
    const now = await withTimeout(pendingFor(o.sessionId, undefined, true), 5000, o.req).catch(
      () => o.req
    )
    took = now?.toolUseId !== toolUseId
  }
  logger.info(
    { session: o.name, action, result: { ok: r.ok, why: r.why, pressed: r.pressed }, took },
    'computer: answered from the app'
  )
  open.delete(toolUseId)
  if (took) return
  // Still open: the next look raises the card again (or, after two tries, only notifies).
  tries.set(toolUseId, (tries.get(toolUseId) ?? 0) + 1)
  seenOnce.add(toolUseId)
  notify({
    title: `Couldn't answer ${o.name}`,
    body: `Its request to use ${appsText(o.req.apps)} is still open at your computer${r.why ? ` (${WHY[r.why] ?? r.why})` : ''}.`,
    tag: `computer-${toolUseId}`,
  }).catch(() => {})
}

/** A session waiting at the Mac with nothing in the app: tell him once, after a while. */
function noticeWaiting(a: Agent) {
  const key = String(a.sessionId)
  const since = waitingSince.get(key) ?? Date.now()
  waitingSince.set(key, since)
  if (noticed.has(key) || Date.now() - since < WAIT_NOTICE_MS || isHidden(a.name)) return
  if (listAsks().some((q) => q.session === a.name)) return
  noticed.add(key)
  logger.info(
    { session: a.name, waitingFor: a.waitingFor },
    'computer: session waiting at the Mac, notified'
  )
  // Its card on the phone ran out unanswered: say again, in plain words, what it wants (15 Dec 2026: a bare
  // "has a prompt open" left a tester not knowing what was being asked).
  const wants = expiredLine(a.name)
  notify({
    title: `${a.name} is waiting for you`,
    body: wants
      ? `${wants}\nThe request on your phone ran out, so answer it on your computer.`
      : `It has ${a.waitingFor ? `a ${a.waitingFor}` : 'a prompt'} open at your computer and can't go on until it's answered there.`,
    tag: `waiting-${key}`,
  }).catch(() => {})
}

async function look() {
  const list = await agents()
  void noteChats(list)
  const pendingNow = new Set<string>()
  const waitingNow = new Set<string>()
  for (const a of list) {
    if (a.status === 'idle') continue
    const req = await withTimeout(pendingFor(String(a.sessionId), a.cwd), 5000, null).catch(
      () => null
    )
    if (req) {
      pendingNow.add(req.toolUseId)
      // A request an earlier grant covers comes back at once: only one still open on a second look
      // (or with the session saying it's waiting) is a dialog.
      if (!open.has(req.toolUseId) && (a.status === 'waiting' || seenOnce.has(req.toolUseId)))
        raise(a, req)
      continue
    }
    if (a.status === 'waiting') {
      waitingNow.add(String(a.sessionId))
      noticeWaiting(a)
    }
  }
  // Answered at the Mac (or the session ended): take its card away.
  for (const [id, o] of open)
    if (!pendingNow.has(id) && !o.answering) {
      open.delete(id)
      if (o.askId) finish(o.askId, 'cancelled')
      logger.info(
        { session: o.name },
        'computer: access request closed (answered at the Mac or the session ended)'
      )
    }
  seenOnce.clear()
  for (const id of pendingNow) seenOnce.add(id)
  for (const key of [...waitingSince.keys()])
    if (!waitingNow.has(key)) {
      waitingSince.delete(key)
      noticed.delete(key)
    }
  for (const id of [...tries.keys()]) if (!pendingNow.has(id)) tries.delete(id)
  if (!firstLookLogged) {
    firstLookLogged = true
    const notIdle = list.filter((a) => a.status !== 'idle').length
    logger.info(
      { sessions: list.length, notIdle, pending: pendingNow.size, waiting: waitingNow.size },
      'computer: first look done'
    )
  }
}
let firstLookLogged = false

let started = false
export function watchComputerAccess() {
  if (started) return
  started = true
  let busy = false
  let lastError = ''
  let failures = 0
  const tick = () => {
    if (busy) return
    busy = true
    look()
      .then(() => {
        if (lastError) logger.info({ failures }, 'computer: looking again after failures')
        lastError = ''
        failures = 0
      })
      .catch((error: any) => {
        // Each new failure once, not every 15 s (seen 2026-12-05 while a TestFlight archive loaded the Mac).
        failures++
        const why = [
          error?.killed ? 'timed out' : '',
          error?.code ?? '',
          error?.signal ?? '',
          String(error?.stderr ?? '')
            .trim()
            .slice(0, 200),
        ]
          .filter(Boolean)
          .join(' ')
        if (String(error) !== lastError)
          logger.warn({ error: String(error).slice(0, 300), why }, 'computer: look failed')
        lastError = String(error)
      })
      .finally(() => (busy = false))
  }
  setInterval(tick, POLL_MS).unref()
  logger.info(
    { everyMs: POLL_MS },
    'computer: watching for computer-use requests and prompts waiting at the Mac'
  )
  tick()
}
