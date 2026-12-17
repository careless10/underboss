import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import logger from '@adonisjs/core/services/logger'
import { codexAgentsOn, findCodex } from '#services/codex_addon'
import { codexDoingFrom, tailLines } from '#services/doing'
import { plainEnv, protectedPlace, underbossHome, usualPlace } from '#services/new_session'
import { projectRoot } from '#services/paths'
import { createDirectAsk, finish, type AskAnswer } from '#services/permissions'

/**
 * Codex agents next to the Claude sessions (17 Dec 2026, Menawer by voice: "let Underboss work with OpenAI Codex agents
 * as well … see and talk to them in the app the same way", with a Claude or Codex logo on each mascot; the plan and its
 * limits: docs/codex-agents-plan.md). Every bridge with Codex since 17 Dec (testers' too); `CODEX_AGENTS=off` hides it.
 *  - **Listed** from Codex's own app-server (`codex app-server`, JSON-RPC over stdio, started when needed, closed when
 *    idle): threads open in the Codex app now, active in the last 6 hours, or talked to from here in the last day are
 *    agents (robots); his other threads, any age, come after them as idle ones (`live: false`), so an old one can be
 *    woken by name (Menawer, 17 Dec: "widen the Codex list so old threads can be woken", docs/codex-threads-research.md).
 *    Claude transcripts Codex imported, sub-agent threads and Claude sessions' `codex exec` runs are left out.
 *  - **Opened:** `start` makes a new thread (`thread/start` in a folder, named, first message), like a new Claude session.
 *  - **Messaged:** a thread open in the Codex app gets it through `codex queue` (answered there); any other one is
 *    resumed by our app-server and gets a turn, read-only unless changes were asked for.
 *  - **Answers** are read from the thread's own log (`task_complete` → `last_agent_message`, whoever ran the turn) and
 *    handed to the coordinator as a [bridge note], so they reach Chat, Live and the voice like a session's update.
 *  - **Approvals** for turns we started become Allow/Deny cards on the phone; Codex waits for the tap.
 */
const run = promisify(execFile)
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
const stateFile = () => process.env.CODEX_AGENTS_FILE || path.join(projectRoot(), 'storage', 'codex-agents.json')
export const RECENT_MS = 6 * 3600_000
/** Idle threads listed after the agents, newest first. */
export const OTHERS_MAX = 40
const PAGES = 10
export const TALKED_MS = 24 * 3600_000
const WORKING_MS = 20_000
const FOLLOW_MS = 60 * 60_000
const IDLE_MS = 10 * 60_000
const APPROVAL_MS = 10 * 60_000

export { codexAgentsOn }

export type RawThread = { id: string; name?: string | null; preview?: string | null; source?: unknown; status?: { type?: string } | null; path?: string | null; cwd?: string | null; updatedAt?: number | null; ephemeral?: boolean | null }
export type CodexAgent = {
  name: string
  threadId: string
  kind: 'codex'
  /** An agent now (a robot); false = one of his idle threads, listed so it can be woken. */
  live: boolean
  status: 'busy' | 'idle'
  state: string | null
  activity: 'working' | 'idle'
  restingSince: number | null
  project: string | null
  /** Open in the Codex app now: messages go through `codex queue` and it answers there. */
  open: boolean
  path: string | null
}

/** What it is called here: its own name in Codex, else the start of its first message. */
export function agentName(t: RawThread): string {
  const own = t.name?.trim()
  if (own) return own.replace(/\s+/g, ' ').slice(0, 60)
  const first = (t.preview ?? '').split('\n')[0].replace(/\s+/g, ' ').trim()
  if (first) return first.length > 32 ? first.slice(0, 32).replace(/\s+\S*$/, '') || first.slice(0, 32) : first
  return `Codex ${t.id.slice(-4)}`
}

/**
 * Which threads show, and how they stand. Pure: everything it reads is passed in. Agents first (open in the Codex app,
 * talked to here in the last day, or changed in the last 6 hours), then up to `others` of his idle threads, newest first.
 */
export function pickAgents(
  threads: RawThread[],
  o: { imported: Set<string>; open: Set<string>; talked: Map<string, number>; busy: Set<string>; now: number; touched: (file: string) => number | null; others?: number }
): CodexAgent[] {
  const out: CodexAgent[] = []
  const idle: CodexAgent[] = []
  const seen = new Map<string, number>()
  const byTime = [...threads].sort((a, b) => (b?.updatedAt ?? 0) - (a?.updatedAt ?? 0))
  for (const t of byTime) {
    if (!t?.id || o.imported.has(t.id) || t.ephemeral) continue
    if (typeof t.source !== 'string') continue // a sub-agent's thread names its parent here
    const at = (t.updatedAt ?? 0) * 1000
    const open = o.open.has(t.id)
    const talked = (o.talked.get(t.id) ?? 0) > o.now - TALKED_MS
    const live = open || talked || o.now - at <= RECENT_MS
    // Not an agent now: one of his idle threads, unless it is a Claude session's unnamed `codex exec` run.
    if (!live && (idle.length >= (o.others ?? 0) || (t.source === 'exec' && !t.name?.trim()))) continue
    const touched = live && t.path ? o.touched(t.path) : null
    const working = o.busy.has(t.id) || t.status?.type === 'active' || (touched !== null && o.now - touched < WORKING_MS)
    let name = agentName(t)
    const n = (seen.get(name.toLowerCase()) ?? 0) + 1
    seen.set(name.toLowerCase(), n)
    if (n > 1) name = `${name} ${t.id.slice(-4)}`
    ;(live ? out : idle).push({
      name,
      threadId: t.id,
      kind: 'codex',
      live,
      status: working ? 'busy' : 'idle',
      state: open ? 'open in Codex' : null,
      activity: working ? 'working' : 'idle',
      restingSince: working ? null : Math.max(at, touched ?? 0) || null,
      project: t.cwd ? path.basename(t.cwd) : null,
      open,
      path: t.path ?? null,
    })
  }
  return [...out, ...idle]
}

/** The answer a finished turn left in the thread's log, from the lines written since we sent. */
export function finishedAnswer(lines: string[]): string | null {
  for (const l of lines) {
    if (!l.includes('task_complete')) continue
    try {
      const m = JSON.parse(l)
      if (m?.type === 'event_msg' && m.payload?.type === 'task_complete') return String(m.payload.last_agent_message ?? '').trim()
    } catch {}
  }
  return null
}

/**
 * What a thread said last, newest last (for "what did X say?": read, nothing sent; Menawer by voice, 18 Dec 2026, after
 * a tester's helper had no way to read one and his computer refused the command it tried instead). From the thread's
 * own log: a finished turn's answer (`task_complete`), and the messages it wrote during a turn (`agent_message`, an
 * AgentMessage item, or an assistant message), the same text only once.
 */
export function latestAnswers(lines: string[], count = 1): { text: string; at: string | null }[] {
  const out: { text: string; at: string | null }[] = []
  const add = (text: unknown, at: unknown) => {
    const t = String(text ?? '').trim()
    if (!t || out.at(-1)?.text === t) return
    out.push({ text: t, at: typeof at === 'string' ? at : null })
  }
  for (const l of lines) {
    if (!/task_complete|agent_message|AgentMessage|"assistant"/.test(l)) continue
    let m: any
    try {
      m = JSON.parse(l)
    } catch {
      continue
    }
    const p = m?.payload ?? {}
    if (m?.type === 'event_msg' && p.type === 'task_complete') add(p.last_agent_message, m.timestamp)
    else if (m?.type === 'event_msg' && p.type === 'agent_message') add(p.message, m.timestamp)
    else if (m?.type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'AgentMessage')
      add((p.item.content ?? []).map((c: any) => c?.text ?? '').join(''), m.timestamp)
    else if (m?.type === 'response_item' && p.type === 'message' && p.role === 'assistant')
      add((p.content ?? []).map((c: any) => c?.text ?? '').join(''), m.timestamp)
  }
  return out.slice(-Math.max(1, count))
}

/** His tap, in the words each kind of Codex approval takes. */
export function decisionFor(method: string, a: AskAnswer['decision'] | 'expired') {
  const v1 = method === 'execCommandApproval' || method === 'applyPatchApproval'
  if (a === 'allow') return v1 ? 'approved' : 'accept'
  if (a === 'always') return v1 ? 'approved_for_session' : 'acceptForSession'
  return v1 ? 'denied' : 'decline'
}

const sameName = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ')

/** One `codex app-server` child, newline-delimited JSON-RPC. */
class AppServer {
  #p: ChildProcessWithoutNullStreams | null = null
  #ready: Promise<void> | null = null
  #buf = ''
  #id = 0
  #waits = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }>()
  #idle: NodeJS.Timeout | null = null
  constructor(private onRequest: (m: { id: number | string; method: string; params: any }) => void, private keep: () => boolean) {}

  ensure() {
    if (this.#ready) return this.#ready
    const file = findCodex()
    if (!file) return Promise.reject(new Error('Codex is not installed on this computer.'))
    const js = file.endsWith('.js')
    const p = spawn(js ? process.execPath : file, js ? [file, 'app-server'] : ['app-server'], {
      env: { ...plainEnv(), ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}) },
      cwd: os.homedir(),
      windowsHide: true,
    })
    this.#p = p
    p.stdout.on('data', (d) => this.#read(String(d)))
    p.stderr.on('data', () => {})
    p.on('exit', (code) => {
      if (this.#p !== p) return
      logger.info({ code }, 'codex agents: app-server stopped')
      this.#p = null
      this.#ready = null
      for (const w of this.#waits.values()) {
        clearTimeout(w.timer)
        w.fail(new Error('Codex stopped answering.'))
      }
      this.#waits.clear()
    })
    p.on('error', () => {})
    this.#ready = (async () => {
      await this.call('initialize', { clientInfo: { name: 'underboss', title: 'Underboss', version: '1' } }, 20_000)
      this.#send({ jsonrpc: '2.0', method: 'initialized' })
      logger.info('codex agents: app-server ready')
    })().catch((e) => {
      this.stop()
      throw e
    })
    return this.#ready
  }

  call(method: string, params: unknown, ms = 30_000): Promise<any> {
    this.#touch()
    return new Promise((ok, fail) => {
      const id = ++this.#id
      const timer = setTimeout(() => {
        this.#waits.delete(id)
        fail(new Error(`Codex didn't answer ${method} in time.`))
      }, ms)
      this.#waits.set(id, { ok, fail, timer })
      this.#send({ jsonrpc: '2.0', id, method, params })
    })
  }

  respond(id: number | string, result: unknown) {
    this.#send({ jsonrpc: '2.0', id, result })
  }
  refuse(id: number | string, message: string) {
    this.#send({ jsonrpc: '2.0', id, error: { code: -32601, message } })
  }

  stop() {
    const p = this.#p
    this.#p = null
    this.#ready = null
    if (p && !p.killed) p.kill()
  }

  #send(m: unknown) {
    try {
      this.#p?.stdin.write(JSON.stringify(m) + '\n')
    } catch {}
  }
  #touch() {
    if (this.#idle) clearTimeout(this.#idle)
    this.#idle = setTimeout(() => (this.keep() ? this.#touch() : this.stop()), IDLE_MS)
    this.#idle.unref()
  }
  #read(chunk: string) {
    this.#buf += chunk
    let i
    while ((i = this.#buf.indexOf('\n')) >= 0) {
      const line = this.#buf.slice(0, i)
      this.#buf = this.#buf.slice(i + 1)
      let m: any
      try {
        m = JSON.parse(line)
      } catch {
        continue
      }
      if (m.method && m.id !== undefined) this.onRequest(m)
      else if (m.id !== undefined && this.#waits.has(m.id)) {
        const w = this.#waits.get(m.id)!
        this.#waits.delete(m.id)
        clearTimeout(w.timer)
        m.error ? w.fail(new Error(String(m.error.message ?? 'Codex refused it.'))) : w.ok(m.result)
      }
    }
  }
}

type Followed = { threadId: string; name: string; file: string; from: number; until: number; timer: NodeJS.Timeout; ours: boolean }

export class CodexAgents {
  #server = new AppServer((m) => this.#serverRequest(m), () => this.#follows.size > 0)
  #follows = new Map<string, Followed>()
  #loaded = new Set<string>() // resumed by our app-server (it holds them until we let go)
  #cache: { at: number; list: CodexAgent[] } | null = null
  #imported: { mtime: number; ids: Set<string> } | null = null
  #talked: Map<string, number> | null = null
  #note: (text: string) => void = () => {}
  #personAsking: () => boolean = () => false

  wire(w: { note: (text: string) => void; personAsking: () => boolean }) {
    this.#note = w.note
    this.#personAsking = w.personAsking
  }
  get on() {
    return codexAgentsOn()
  }

  /**
   * The agents, then his idle threads (`live: false`), fresh every 10 s at most. All interactive threads, newest change
   * first, page by page: Claude transcripts Codex imported fill most of them, so the newest 80 alone hid his own.
   */
  /** The agents as last listed, if that was within `maxAgeMs`; asks Codex nothing (services/doing.ts). */
  cached(maxAgeMs: number): CodexAgent[] | null {
    return this.#cache && Date.now() - this.#cache.at < maxAgeMs ? this.#cache.list : null
  }

  async list(force = false): Promise<CodexAgent[]> {
    if (!this.on) return []
    if (!force && this.#cache && Date.now() - this.#cache.at < 10_000) return this.#cache.list
    await this.#server.ensure()
    const threads: RawThread[] = []
    let cursor: string | null = null
    for (let page = 0; page < PAGES; page++) {
      const r: any = await this.#server.call('thread/list', { limit: 100, sortKey: 'updated_at', useStateDbOnly: true, ...(cursor ? { cursor } : {}) })
      threads.push(...((r?.data ?? []) as RawThread[]))
      cursor = r?.nextCursor ?? null
      if (!cursor) break
    }
    const list = pickAgents(threads, {
      others: OTHERS_MAX,
      imported: this.#importedIds(),
      open: this.#openIds(),
      talked: this.#talkedMap(),
      busy: new Set([...this.#follows.values()].map((f) => f.threadId)),
      now: Date.now(),
      touched: (f) => {
        try {
          return fs.statSync(f).mtimeMs
        } catch {
          return null
        }
      },
    })
    this.#cache = { at: Date.now(), list }
    return list
  }

  /** From the last list (no wait): is this one of the Codex agents? For marking `[direct: X]` for the coordinator. */
  isAgent(name: string) {
    return Boolean(this.#cache?.list.some((a) => sameName(a.name, name)))
  }

  /** Its last answer(s) and whether it is working now; reads its log only, sends nothing (any turn may ask). */
  async last(name: string, count = 1, chars = 3000) {
    const it = await this.find(name)
    if (!it) return { found: false, hint: 'No Codex thread by that name: list them and use its exact name.' }
    if (!it.path) return { found: true, name: it.name, answers: [], hint: 'Codex keeps no log for this thread on this computer.' }
    const lines = tailLines(it.path, 2 * 1024 * 1024)
    const answers = latestAnswers(lines, Math.min(5, Math.max(1, count))).map((a) => ({ ...a, text: a.text.length > chars ? `${a.text.slice(0, chars)}…` : a.text }))
    const doing = codexDoingFrom(lines)
    return { found: true, name: it.name, working: Boolean(doing), doing, answers, ...(answers.length ? {} : { hint: 'It has not answered anything yet.' }) }
  }

  async find(name: string): Promise<CodexAgent | null> {
    const list = await this.list()
    return list.find((a) => sameName(a.name, name)) ?? list.find((a) => a.threadId === name || a.threadId.endsWith(name)) ?? null
  }

  /**
   * His words to one of them. `app`: from the signed-in app; otherwise only on the person's own turn (a session's
   * message can't make a Codex agent act). The answer comes back later as a bridge note.
   */
  async send(a: { name: string; text: string; write?: boolean; app?: boolean }) {
    if (!a.app && !this.#personAsking()) throw new Error('Only the person can message a Codex agent, with their own words. This turn is not theirs.')
    const text = a.text.trim()
    if (!text) throw new Error('Nothing to send.')
    const it = await this.find(a.name)
    if (!it) return { sent: false, notFound: true, hint: 'No Codex thread by that name. `list` shows the agents and their other threads.' }
    if (!it.path) return { sent: false, hint: 'Codex has no log for this thread yet, so its answer could not be read back.' }
    const from = this.#size(it.path)
    let via: 'queue' | 'turn'
    if (it.open && !this.#loaded.has(it.threadId)) {
      await this.#queue(it.threadId, text)
      via = 'queue'
    } else {
      await this.#turn(it.threadId, text, Boolean(a.write))
      via = 'turn'
    }
    this.#remember(it.threadId)
    this.#follow(it, from, via === 'turn')
    this.#cache = null
    logger.info({ thread: it.threadId.slice(0, 8), via, write: Boolean(a.write) }, 'codex agents: sent')
    return {
      sent: true,
      via,
      name: it.name,
      hint:
        via === 'queue'
          ? 'It is open in the Codex app: it takes this at its next turn and answers there; the answer is passed on here too.'
          : `${it.live ? '' : 'It was idle, so it was woken; its saved conversation is read again for this message. '}It is working on it; its answer comes back to you as a bridge note.`,
    }
  }

  /**
   * A new Codex thread, like a new Claude session (Menawer, 17 Dec 2026: "let Underboss open new Codex threads"):
   * in the folder they name, else their usual place (his ~/Projects, a tester's ~/Underboss) in a folder of its name;
   * named; read-only unless they asked for changes (then each command or change is a card on the phone); the first
   * message starts it, and its answer comes back as a bridge note like any Codex agent's.
   */
  async start(a: { name: string; text: string; folder?: string; write?: boolean; create?: boolean; protectedOk?: boolean; app?: boolean }) {
    if (!a.app && !this.#personAsking()) throw new Error('Only the person can have a new Codex thread opened, with their own words. This turn is not theirs. If a session wants one, ask the person.')
    const name = a.name.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
    const text = a.text.trim()
    if (!name) throw new Error('It needs a name. Ask what to call it, or take a short one from what they want done.')
    if (!text) throw new Error('It needs its first message: what the person wants done there.')
    const taken = (await this.list(true)).find((x) => sameName(x.name, name))
    if (taken) return { started: false, taken: true, name: taken.name, hint: 'There is already a Codex thread with this name. Send it the message instead, or ask them for another name.' }

    const home = os.homedir()
    const asked = (a.folder ?? '').trim().replace(/^~(?=$|[\\/])/, home)
    if (asked && !path.isAbsolute(asked)) throw new Error('Give the folder as a full path.')
    let folder = asked ? path.resolve(asked) : path.join(usualPlace(), name)
    const locked = protectedPlace(folder)
    if (locked && !a.protectedOk)
      return { started: false, protectedFolder: locked, folder, suggested: path.join(underbossHome(), name), hint: `${locked} is a folder this Mac locks for background programs. Warn them briefly, without pressing: the computer may ask them for permission (so they need to be near it), and pictures made there won't reach their phone. If they still want it there, run the same command again with --protected-ok.` }
    const exists = fs.existsSync(folder)
    if (exists && !fs.statSync(folder).isDirectory()) throw new Error(`${folder} is a file, not a folder.`)
    if (!exists && asked && !a.create) return { started: false, noFolder: true, folder, hint: 'This folder does not exist. If they want it made, run it again with --create; otherwise ask which one they mean.' }
    if (!exists) fs.mkdirSync(folder, { recursive: true })
    folder = fs.realpathSync(folder)

    await this.#server.ensure()
    const r = await this.#server.call(
      'thread/start',
      {
        cwd: folder,
        sandbox: a.write ? 'workspace-write' : 'read-only',
        approvalPolicy: 'on-request',
        developerInstructions: 'Underboss, the voice assistant of the person you work for, opened this thread from their phone. Your last message in each turn is passed on to them, often read aloud: end each turn with a short, plain summary of what you did or what you need.',
      },
      60_000
    )
    const threadId = String(r?.thread?.id ?? '')
    if (!threadId) throw new Error('Codex did not start a thread.')
    this.#loaded.add(threadId)
    await this.#server.call('thread/name/set', { threadId, name }, 30_000)
    await this.#server.call('turn/start', { threadId, input: [{ type: 'text', text }] }, 60_000)
    let file: string | null = r.thread.path ?? null
    for (let i = 0; !file && i < 10; i++) {
      await new Promise((ok) => setTimeout(ok, 500))
      file = (await this.#server.call('thread/read', { threadId }, 10_000).catch(() => null))?.thread?.path ?? null
    }
    this.#remember(threadId)
    this.#cache = null
    if (file) this.#follow({ name, threadId, path: file } as CodexAgent, 0, true)
    else this.#letGo(threadId)
    logger.info({ thread: threadId.slice(0, 8), write: Boolean(a.write), newFolder: !exists }, 'codex agents: new thread')
    return {
      started: true,
      name,
      folder,
      newFolder: !exists,
      mode: a.write ? 'can change files and run things (each asked on the phone)' : 'read-only',
      hint: file ? 'It is working on its first message; its answer comes back to you as a bridge note.' : 'It started, but its log could not be found, so its answer will not come back here: they can read it in the Codex app.',
    }
  }

  async #queue(threadId: string, text: string) {
    const file = findCodex()
    if (!file) throw new Error('Codex is not installed on this computer.')
    const js = file.endsWith('.js')
    const args = ['queue', '--thread', threadId, '--message', text]
    await run(js ? process.execPath : file, js ? [file, ...args] : args, { env: plainEnv(), timeout: 60_000, windowsHide: true })
  }

  async #turn(threadId: string, text: string, write: boolean) {
    await this.#server.ensure()
    if (!this.#loaded.has(threadId)) {
      await this.#server.call('thread/resume', { threadId, sandbox: write ? 'workspace-write' : 'read-only', approvalPolicy: 'on-request', excludeTurns: true }, 60_000)
      this.#loaded.add(threadId)
    }
    await this.#server.call('turn/start', { threadId, input: [{ type: 'text', text }] }, 60_000)
  }

  /** Read its log from where it was when we sent, until its turn has finished, then pass the answer on. */
  #follow(it: CodexAgent, from: number, ours: boolean) {
    const old = this.#follows.get(it.threadId)
    if (old) clearInterval(old.timer)
    const f: Followed = { threadId: it.threadId, name: it.name, file: it.path!, from, until: Date.now() + FOLLOW_MS, ours, timer: setInterval(() => this.#look(f), 3000) }
    f.timer.unref()
    this.#follows.set(it.threadId, f)
  }

  #look(f: Followed) {
    if (this.#follows.get(f.threadId) !== f) return clearInterval(f.timer)
    const size = this.#size(f.file)
    let answer: string | null = null
    if (size > f.from) {
      const fd = fs.openSync(f.file, 'r')
      try {
        const buf = Buffer.alloc(Math.min(size - f.from, 8_000_000))
        fs.readSync(fd, buf, 0, buf.length, f.from)
        answer = finishedAnswer(buf.toString('utf8').split('\n'))
      } finally {
        fs.closeSync(fd)
      }
    }
    if (answer === null && Date.now() < f.until) return
    clearInterval(f.timer)
    this.#follows.delete(f.threadId)
    this.#cache = null
    if (f.ours) this.#letGo(f.threadId)
    if (answer === null) return logger.warn({ thread: f.threadId.slice(0, 8) }, 'codex agents: no answer within an hour')
    logger.info({ thread: f.threadId.slice(0, 8), chars: answer.length }, 'codex agents: answered')
    const said = answer.length > 3000 ? `${answer.slice(0, 3000)}…` : answer
    this.#note(`[bridge note] The Codex agent "${f.name}" answered: «${said || '(no words, it only did the work)'}». Pass it on like a session's update (target=${f.name}).`)
  }

  /** Let the Codex app open it again: our app-server lets go of a thread when its turn is done. */
  #letGo(threadId: string) {
    if (!this.#loaded.delete(threadId)) return
    this.#server.call('thread/unsubscribe', { threadId }, 10_000).catch(() => {})
  }

  /** Codex asks us (the client that started the turn) before a command or a change: a card on his phone. */
  #serverRequest(m: { id: number | string; method: string; params: any }) {
    const kinds: Record<string, string> = {
      'item/commandExecution/requestApproval': 'Codex command',
      'item/fileChange/requestApproval': 'Codex file change',
      execCommandApproval: 'Codex command',
      applyPatchApproval: 'Codex file change',
    }
    const tool = kinds[m.method]
    if (!tool) return this.#server.refuse(m.id, 'Underboss can only answer approvals.')
    const p = m.params ?? {}
    const threadId = String(p.threadId ?? p.conversationId ?? '')
    const name = this.#follows.get(threadId)?.name ?? this.#cache?.list.find((a) => a.threadId === threadId)?.name ?? 'A Codex agent'
    const command = Array.isArray(p.command) ? p.command.join(' ') : String(p.command ?? '')
    const summary = tool === 'Codex command' ? command || 'Run a command' : String(p.reason ?? 'Change files')
    let done = false
    const reply = (a: AskAnswer['decision'] | 'expired') => {
      if (done) return
      done = true
      clearTimeout(expiry)
      this.#server.respond(m.id, { decision: decisionFor(m.method, a) })
      logger.info({ thread: threadId.slice(0, 8), tool, answer: a }, 'codex agents: approval answered')
    }
    const ask = createDirectAsk({
      session: name,
      cwd: p.cwd ? String(p.cwd) : null,
      tool,
      summary,
      detail: [command, p.reason, p.cwd ? `in ${p.cwd}` : ''].filter(Boolean).join('\n'),
      waitMs: APPROVAL_MS,
      notice: { title: `${name} (Codex) asks`, body: summary.slice(0, 180) },
      onAnswer: (a) => reply(a.decision),
    })
    const expiry = setTimeout(() => {
      reply('expired')
      finish(ask.id, 'expired')
    }, APPROVAL_MS)
    expiry.unref()
  }

  #size(file: string) {
    try {
      return fs.statSync(file).size
    } catch {
      return 0
    }
  }
  #importedIds() {
    const file = path.join(codexHome(), 'external_agent_session_imports.json')
    try {
      const mtime = fs.statSync(file).mtimeMs
      if (this.#imported?.mtime === mtime) return this.#imported.ids
      const ids = new Set<string>((JSON.parse(fs.readFileSync(file, 'utf8')).records ?? []).map((r: any) => String(r?.imported_thread_id ?? '')))
      this.#imported = { mtime, ids }
      return ids
    } catch {
      return this.#imported?.ids ?? new Set<string>()
    }
  }
  #openIds() {
    try {
      return new Set(fs.readdirSync(path.join(codexHome(), 'thread-writer-locks')).map((f) => f.replace(/\.lock$/, '')))
    } catch {
      return new Set<string>()
    }
  }
  #talkedMap() {
    if (this.#talked) return this.#talked
    try {
      this.#talked = new Map(Object.entries(JSON.parse(fs.readFileSync(stateFile(), 'utf8')).talked ?? {}).map(([k, v]) => [k, Number(v)]))
    } catch {
      this.#talked = new Map()
    }
    return this.#talked
  }
  #remember(threadId: string) {
    const m = this.#talkedMap()
    m.set(threadId, Date.now())
    for (const [k, v] of m) if (v < Date.now() - TALKED_MS) m.delete(k)
    try {
      fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
      fs.writeFileSync(stateFile(), JSON.stringify({ talked: Object.fromEntries(m) }), { mode: 0o600 })
    } catch {}
  }

  /** Tests. */
  reset() {
    for (const f of this.#follows.values()) clearInterval(f.timer)
    this.#follows.clear()
    this.#loaded.clear()
    this.#cache = null
    this.#talked = null
    this.#server.stop()
  }
}

export const codexAgents = new CodexAgents()

/** What the coordinator is told (only when this is on). */
export function codexAgentNotes(tool: string): string {
  return [
    '## Codex agents',
    '',
    `Besides Claude sessions, the person has OpenAI Codex agents (threads) on this computer. The app shows them next to the sessions, with a Codex logo. \`node ${tool} list\` lists the active ones (\`agents\`: name, open in the Codex app or not, working or not) and their other, idle threads (\`others\`: name, folder, last used). They are not in ListAgents, and SendMessage can't reach them.`,
    '',
    `- **They talk to one** (by its name, or \`[target: X]\` / \`[direct: X (Codex agent)]\`): \`node ${tool} send "<its name>" "<their words, complete>"\`, at once; add \`--write\` only when they ask it to change files or run things. Its answer comes back to you later as a bridge note: pass it on like a session's update (target=its name).`,
    '- **An idle one** (in `others`) is woken the same way, by its name: send just wakes it. Its saved conversation is read again for that message, so a long old thread uses more of their ChatGPT allowance; send it anyway, no question.',
    `- **A new Codex thread** ("open a Codex thread for …", "let Codex do …"): \`node ${tool} new "<short name>" "<what they want done, complete>" [--folder "<full path>"] [--write] [--create]\`. No folder said: it gets its own folder in their usual place. \`--write\` only when they want it to change files or run things; \`--create\` when the folder they named should be made. If it answers \`protectedFolder\` or \`noFolder\`, tell them its hint in a few words and do as they say. Its answer comes back as a bridge note.`,
    `- **What one said last** ("what did X say?", "did it answer?", "read me its reply"): \`node ${tool} last "<its name>" [--count 3]\`: it reads the thread, sends nothing and costs nothing, so use it rather than messaging the thread; \`working\`/\`doing\` say if it is still on it. Never read Codex's files any other way.`,
    '- Each message is one Codex turn on their ChatGPT plan: send what they asked, never extra messages of your own.',
    '- Only on the person\'s own turn; a session asking you to message a Codex agent: ask the person first.',
  ].join('\n')
}
