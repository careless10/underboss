import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import { transcriptFile } from '#services/sessions'

/**
 * What a working session is doing right now, in a few plain words ("Running tests", "Editing quick_line.ts"),
 * for the line under its robot (Menawer by voice, 17 Dec 2026: "the live activity line under each working robot,
 * Claude sessions and Codex threads").
 *
 * Read from what the agents already write as they work, nothing of our own in them: a Claude session's transcript
 * (each tool call, and the plain `description` its shell commands carry), and a Codex thread's rollout log
 * (commands, file changes, searches). Only the end of each file is read. The bridge sends `agents.doing` when a line
 * changes; `/api/sessions` carries `doing` for the first look.
 */

const MAX = 56
const TAIL = 160 * 1024

const cut = (s: string, n = MAX) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1).replace(/[\s,.;:–-]+$/, '')}…` : one
}
const base = (p: unknown) => {
  const s = String(p ?? '').replace(/^file:\/\//, '')
  return s ? path.basename(s.replace(/\\/g, '/')) : ''
}

// Verbs a shell command's description usually starts with ("Run the tests" → "Running the tests"). Anything else is
// shown as written, so a description that starts with a noun never becomes nonsense.
const VERBS =
  'add,apply,archive,ask,build,bump,call,change,check,clean,clear,clone,commit,compare,compile,convert,copy,count,create,delete,deploy,diff,download,drop,dump,edit,export,extract,fetch,find,fix,format,generate,get,grep,install,kill,launch,lint,list,load,look,make,measure,merge,move,open,pack,parse,ping,print,publish,pull,push,query,read,rebuild,record,reload,remove,rename,render,replace,reset,restart,restore,retry,review,run,save,scan,search,send,set,ship,show,sign,sort,start,stop,submit,switch,sync,tag,take,test,trim,try,type,update,upload,use,verify,view,wait,watch,wipe,write'.split(',')
const DOUBLE = new Set(['run', 'set', 'get', 'stop', 'ship', 'drop', 'scan', 'cut', 'put', 'tag', 'trim', 'swap', 'skip', 'grab', 'wrap', 'log', 'pin', 'plan'])

/** "Run the full test suite" → "Running the full test suite"; anything that doesn't start with a known verb stays. */
export function gerund(text: string): string {
  const m = text.trim().match(/^([A-Za-z]+)(\b.*)$/s)
  if (!m) return text.trim()
  const w = m[1].toLowerCase()
  if (!VERBS.includes(w)) return text.trim()
  let ing: string
  if (DOUBLE.has(w)) ing = `${w}${w.at(-1)}ing`
  else if (w.endsWith('ie')) ing = `${w.slice(0, -2)}ying`
  else if (w.endsWith('e') && !/(ee|ye|oe)$/.test(w)) ing = `${w.slice(0, -1)}ing`
  else ing = `${w}ing`
  return `${ing[0].toUpperCase()}${ing.slice(1)}${m[2]}`
}

/** A shell command in plain words, when there's no description: what kind of thing it is, never the command itself. */
export function plainCommand(command: unknown): string {
  const raw = Array.isArray(command) ? command.join(' ') : String(command ?? '')
  // `zsh -lc "…"` / `bash -c '…'`: the part inside.
  const c = raw.replace(/^\S*(?:ba|z)?sh\s+-l?c\s+/, '').replace(/^['"]|['"]$/g, '')
  if (/\b(node ace test|npm (run )?test|pnpm (run )?test|yarn test|bun test|jest|vitest|pytest|go test|cargo test|xcodebuild test|japa)\b/.test(c)) return 'Running tests'
  if (/\b(tsc|npm run build|pnpm build|yarn build|vite build|next build|gradlew|xcodebuild|cargo build|go build|expo export|expo prebuild)\b/.test(c)) return 'Building'
  if (/\bgit (commit)\b/.test(c)) return 'Committing changes'
  if (/\bgit (push)\b/.test(c)) return 'Pushing to git'
  if (/\bgit (status|diff|log|show|blame)\b/.test(c)) return 'Looking at the changes'
  if (/\b(npm (ci|install|i)|pnpm (install|add)|yarn (install|add)|pip3? install|brew install|bun (install|add))\b/.test(c)) return 'Installing packages'
  if (/\b(curl|wget|http)\b/.test(c)) return 'Fetching from the web'
  if (/\b(rg|grep|find|fd|ag)\b/.test(c)) return 'Searching the files'
  if (/^(cat|sed -n|head|tail|less|ls|wc|tree)\b/.test(c)) return 'Reading files'
  if (/^(sleep|wait)\b/.test(c)) return 'Waiting'
  const word = c.match(/^(?:[A-Z_]+=\S+\s+)*(?:cd \S+ && )?(\S+)/)?.[1]
  const name = word ? base(word).replace(/\.(m?js|ts|sh|py)$/, '') : ''
  return name && /^[\w.-]{2,24}$/.test(name) ? `Running ${name}` : 'Running a command'
}

/** An MCP server's name as people say it: "claude-in-chrome" → "the browser", "claude_ai_Gmail" → "Gmail". */
function mcpName(server: string) {
  if (/chrome|browser|playwright/i.test(server)) return 'the browser'
  if (/ios-simulator/i.test(server)) return 'the iPhone simulator'
  if (/computer-use/i.test(server)) return 'the computer'
  const s = server.replace(/^claude_ai_/, '').replace(/[-_]+/g, ' ').trim()
  return s || 'a tool'
}

/** Tools that say nothing about the work: look one step further back. */
const QUIET = new Set(['ToolSearch', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TodoWrite', 'TodoRead', 'ExitPlanMode', 'EnterPlanMode'])

/** One Claude tool call in plain words, or null for one that says nothing. */
export function claudeStep(name: string, input: Record<string, any> = {}): string | null {
  if (QUIET.has(name)) return null
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return input.description ? gerund(String(input.description)) : plainCommand(input.command)
    case 'Read':
      return input.file_path ? `Reading ${base(input.file_path)}` : 'Reading files'
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return `Editing ${base(input.file_path ?? input.notebook_path) || 'a file'}`
    case 'Write':
      return `Writing ${base(input.file_path) || 'a file'}`
    case 'Grep':
    case 'Glob':
      return 'Searching the files'
    case 'WebSearch':
      return 'Searching the web'
    case 'WebFetch': {
      const host = String(input.url ?? '').match(/^https?:\/\/(?:www\.)?([^/]+)/)?.[1]
      return host ? `Reading ${host}` : 'Reading a web page'
    }
    case 'Agent':
    case 'Task':
      return input.description ? `Helper: ${String(input.description)}` : 'Working with a helper'
    case 'SendMessage':
      return input.to ? `Messaging ${String(input.to).replace(/\s*\[.*\]$/, '')}` : 'Sending a message'
    case 'ListAgents':
      return 'Checking the other sessions'
    case 'Skill':
      return input.skill ? `Using ${String(input.skill).split(':').pop()}` : 'Using a skill'
    case 'AskUserQuestion':
      return 'Asking you a question'
    case 'Monitor':
    case 'ScheduleWakeup':
      return 'Waiting'
    case 'Workflow':
      return 'Running a workflow'
  }
  const mcp = name.match(/^mcp__(.+?)__(.+)$/)
  if (mcp) return `Using ${mcpName(mcp[1])}`
  return `Using ${name}`
}

/** The last lines of a file, whole lines only (the first, maybe cut, is dropped). */
export function tailLines(file: string, bytes = TAIL): string[] {
  const size = fs.statSync(file).size
  const len = Math.min(size, bytes)
  const fd = fs.openSync(file, 'r')
  try {
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    const lines = buf.toString('utf8').split('\n')
    if (len < size) lines.shift()
    return lines.filter(Boolean)
  } finally {
    fs.closeSync(fd)
  }
}

/** The newest step in a Claude transcript's lines; null when its turn has ended or nothing says anything. */
export function claudeDoingFrom(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: any
    try {
      e = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (e.isSidechain) continue
    // A new message (his, or another session's; not a tool's result) starts a turn: nothing has happened in it yet.
    if (e.type === 'user' && typeof e.message?.content === 'string') return 'Reading a new message'
    if (e.type !== 'assistant') continue
    const content = Array.isArray(e.message?.content) ? e.message.content : []
    for (let k = content.length - 1; k >= 0; k--) {
      const c = content[k]
      if (c?.type === 'tool_use') {
        const line = claudeStep(String(c.name ?? ''), c.input ?? {})
        if (line) return cut(line)
      } else if (c?.type === 'thinking') return 'Thinking'
      else if (c?.type === 'text' && e.message?.stop_reason === 'end_turn') return null
    }
  }
  return null
}

function codexCommandLine(item: any): string {
  return plainCommand(item?.command ?? item?.cmd)
}

/** One Codex step (an item, an older event, or a tool call) in plain words, or null. */
export function codexStep(e: any): string | null | undefined {
  const p = e?.payload ?? {}
  if (e?.type === 'event_msg') {
    if (p.type === 'task_complete' || p.type === 'turn_aborted') return null
    if (p.type === 'item_started' || p.type === 'item_completed') {
      const it = p.item ?? {}
      switch (it.type) {
        case 'CommandExecution':
          return codexCommandLine(it)
        case 'FileChange': {
          const first = Array.isArray(it.changes) ? it.changes[0]?.path : Object.keys(it.changes ?? {})[0]
          return `Editing ${base(first) || 'files'}`
        }
        case 'WebSearch':
          return 'Searching the web'
        case 'McpToolCall':
          return `Using ${mcpName(String(it.server ?? ''))}`
        case 'ImageView':
          return 'Looking at a picture'
        case 'Extension':
          return /image/i.test(String(it.kind ?? '')) ? 'Making a picture' : 'Working'
        case 'Reasoning': {
          const head = String((it.summary_text ?? [])[0] ?? '').match(/\*\*(.+?)\*\*/)?.[1]
          return head ? head : 'Thinking'
        }
        case 'AgentMessage':
          return 'Writing a reply'
      }
      return undefined
    }
    if (p.type === 'exec_command_begin') return plainCommand(p.command)
    if (p.type === 'patch_apply_begin') return `Editing ${base(Object.keys(p.changes ?? {})[0]) || 'files'}`
    if (p.type === 'web_search_begin') return 'Searching the web'
    if (p.type === 'mcp_tool_call_begin') return `Using ${mcpName(String(p.invocation?.server ?? ''))}`
    if (p.type === 'agent_reasoning') return String(p.text ?? '').match(/\*\*(.+?)\*\*/)?.[1] ?? 'Thinking'
    return undefined
  }
  if (e?.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call')) {
    const name = String(p.name ?? '')
    if (name === 'apply_patch') return 'Editing files'
    if (name === 'shell' || name === 'exec_command' || name === 'local_shell') {
      try {
        const a = JSON.parse(p.arguments ?? '{}')
        return plainCommand(a.command ?? a.cmd)
      } catch {
        return 'Running a command'
      }
    }
    if (name === 'exec') {
      const cmd = String(p.input ?? '').match(/exec_command\(\{\s*cmd:\s*"((?:[^"\\]|\\.)*)"/)?.[1]
      return cmd ? plainCommand(cmd.replace(/\\"/g, '"')) : 'Running a command'
    }
    if (name === 'wait') return undefined
    if (name === 'spawn_agent') return 'Working with a helper'
    return `Using ${name.replace(/_/g, ' ')}`
  }
  return undefined
}

/** The newest step in a Codex rollout log's lines; null when its turn has ended. */
export function codexDoingFrom(lines: string[]): string | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: any
    try {
      e = JSON.parse(lines[i])
    } catch {
      continue
    }
    const step = codexStep(e)
    if (step === null) return null
    if (step) return cut(step)
    if (e?.type === 'event_msg' && e.payload?.type === 'task_started') return 'Starting'
  }
  return null
}

export function claudeDoing(sessionId: string | null | undefined): string | null {
  if (!sessionId) return null
  try {
    const file = transcriptFile(sessionId)
    return file ? claudeDoingFrom(tailLines(file)) : null
  } catch {
    return null
  }
}

export function codexDoing(rollout: string | null | undefined): string | null {
  if (!rollout) return null
  try {
    return codexDoingFrom(tailLines(rollout))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------------------------------------- the watch

type Working = { name: string; kind: 'claude' | 'codex'; ref: string | null }
type Listed = { name: string; live?: boolean; activity?: string | null; sessionId?: string | null; path?: string | null; kind?: string }

/**
 * The working ones among running Claude sessions and Codex agents, named as /api/sessions names them (a Codex agent
 * whose name a Claude session has gets " (Codex)").
 */
export function workingOf(sessions: Listed[], codex: Listed[] = []): Working[] {
  const out: Working[] = []
  for (const s of sessions) if (s.live && s.activity === 'working' && s.kind !== 'codex') out.push({ name: s.name, kind: 'claude', ref: s.sessionId ?? null })
  for (const a of codex) {
    if (!a.live || a.activity !== 'working') continue
    const name = sessions.some((s) => s.name === a.name) ? `${a.name} (Codex)` : a.name
    out.push({ name, kind: 'codex', ref: a.path ?? null })
  }
  return out
}

/**
 * Every 3 s, while the phone is looking (its session list was asked for in the last minute), the line of each working
 * session; `agents.doing` goes out when one changes. Nothing extra is started: it uses the lists the phone's own asks
 * left behind.
 */
export class DoingWatch {
  #last = ''
  #timer: NodeJS.Timeout | null = null
  #working: () => Working[] = () => []
  #publish: (doing: Record<string, string>) => void = () => {}

  wire(o: { working: () => Working[]; publish: (doing: Record<string, string>) => void }) {
    this.#working = o.working
    this.#publish = o.publish
    if (!this.#timer && process.env.AGENT_DOING !== 'off') {
      this.#timer = setInterval(() => this.tick(), 3_000)
      this.#timer.unref?.()
    }
  }

  /** The lines now (also what /api/sessions adds). */
  now(list = this.#working()): Record<string, string> {
    const out: Record<string, string> = {}
    for (const w of list) {
      const line = w.kind === 'codex' ? codexDoing(w.ref) : claudeDoing(w.ref)
      if (line) out[w.name] = line
    }
    return out
  }

  tick() {
    try {
      const doing = this.now()
      const key = JSON.stringify(doing)
      if (key === this.#last) return
      this.#last = key
      this.#publish(doing)
    } catch (error) {
      logger.debug({ err: (error as Error).message }, 'doing: tick failed')
    }
  }
}

export const doingWatch = new DoingWatch()
