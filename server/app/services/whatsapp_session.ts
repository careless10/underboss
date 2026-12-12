import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { projectRoot } from '#services/paths'
import { userName } from '#services/user_name'

/**
 * The WhatsApp session of the WhatsApp add-on (services/whatsapp.ts): one long-lived headless Claude Code process, opened
 * like the voice coordinator. Other sessions write to it by name, and it takes what they ask as the person's own request
 * (Menawer by voice, 2026-12-12: "any cross-session message as a direct order"), in auto mode, so nothing waits for an
 * approval nobody sees. That is safe because of what it has: no shell, no files, no web, only the WhatsApp tools of
 * tools/whatsapp/mcp.mjs (read, find, prepare) and SendMessage, which tools/whatsapp/guard.mjs limits to whoever asked.
 *
 * It needs no memory (the chats are in the database), so it starts fresh each time, and again when its conversation has
 * grown and it's idle. A connection that hangs or a crash resumes the conversation, so a request isn't lost.
 */
const FRESH_AT = 60_000 // tokens
const STALL_MS = 90_000

class WhatsAppSession {
  #o: { name: string; dir: string; tokenFile: string } | null = null
  #proc: ChildProcessWithoutNullStreams | null = null
  #id: string | null = null
  #startedAt = 0
  #outputAt = 0
  #working = new Set<string>()
  #tokens = 0
  #delay = 1000
  #quickEnds = 0
  #mode: 'auto' | 'dontAsk' = 'auto'
  #resume = false
  #watch: NodeJS.Timeout | undefined

  get running() {
    return Boolean(this.#proc)
  }

  start(o: { name: string; dir: string; tokenFile: string }) {
    if (this.#proc && this.#o?.name === o.name) return
    void this.stop()
    this.#o = o
    this.#quickEnds = 0
    this.#mode = 'auto'
    this.#spawn()
    this.#watch = setInterval(() => {
      if (!this.#working.size || Date.now() - this.#outputAt < STALL_MS) return
      logger.warn('whatsapp session: no answer from Claude, restarting it')
      this.#resume = true
      this.#outputAt = Date.now()
      this.#proc?.kill('SIGTERM')
    }, 10_000).unref()
  }

  /** Resolves once it has really ended (it writes its conversation down at the end), or after 5 s. */
  stop(): Promise<void> {
    clearInterval(this.#watch)
    this.#o = null
    const p = this.#proc
    this.#proc = null
    if (!p || p.exitCode !== null || p.signalCode !== null) return Promise.resolve()
    const ended = new Promise<void>((r) => {
      p.once('exit', () => r())
      setTimeout(r, 5000).unref()
    })
    p.stdin.end()
    setTimeout(() => p.exitCode === null && p.kill('SIGTERM'), 2000).unref()
    return ended
  }

  /** Where it works, and where Claude Code keeps its conversations: both hold chats, so both go when WhatsApp is disconnected. */
  #cwd = (dir: string) => path.join(dir, 'session')
  forget(dir: string) {
    const cwd = this.#cwd(dir)
    let real = cwd
    try {
      real = fs.realpathSync(cwd)
    } catch {}
    const base = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')
    for (const p of new Set([cwd, real])) {
      const folder = p.replace(/[^a-zA-Z0-9]/g, '-')
      if (/whatsapp-session$/.test(folder)) fs.rmSync(path.join(base, folder), { recursive: true, force: true })
    }
  }

  #args(o: { name: string; tokenFile: string }) {
    const tool = (name: string) => {
      const p = path.join(projectRoot(), 'tools', 'whatsapp', name)
      return process.platform === 'win32' ? p.replaceAll('\\', '/') : p
    }
    const prompt = fs
      .readFileSync(path.join(projectRoot(), 'coordinator', 'WHATSAPP.md'), 'utf8')
      .replaceAll('__NAME__', o.name)
      .replaceAll('__PERSON__', userName())
      .replaceAll('__COORDINATOR__', env.get('COORDINATOR_NAME') || 'voice-coordinator')
      .replaceAll('__ZONE__', process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone)
    const hook = { hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: `node "${tool('guard.mjs')}"` }] }] } }
    const mcp = { mcpServers: { whatsapp: { type: 'stdio', command: process.execPath, args: [tool('mcp.mjs')], env: { WHATSAPP_TOKEN_FILE: o.tokenFile } } } }
    return [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '-n', o.name,
      '--model', env.get('WHATSAPP_MODEL') || 'sonnet',
      '--effort', 'low',
      '--permission-mode', this.#mode,
      '--permission-prompts', 'none',
      '--setting-sources', 'user',
      '--settings', JSON.stringify(hook),
      '--strict-mcp-config',
      '--mcp-config', JSON.stringify(mcp),
      '--tools', 'SendMessage,ToolSearch',
      '--allowedTools', 'SendMessage', 'ToolSearch', 'mcp__whatsapp',
      '--append-system-prompt', prompt,
      '--system-prompt-snapshot', 'off',
      ...(this.#resume && this.#id ? ['--resume', this.#id] : []),
    ]
  }

  #spawn() {
    const o = this.#o
    if (!o || this.#proc) return
    const cwd = this.#cwd(o.dir)
    fs.mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const childEnv = { ...process.env }
    for (const k of ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'VOICE_RELAY_TOKEN', 'AUTH_PASSPHRASE', 'APP_KEY', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE']) delete childEnv[k]
    // The guard's `node`, also when the bridge's own Node isn't on the PATH.
    childEnv.PATH = [path.dirname(process.execPath), childEnv.PATH].filter(Boolean).join(path.delimiter)
    const resumed = this.#resume
    const proc = spawn(env.get('CLAUDE_BIN') || 'claude', this.#args(o), { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.#proc = proc
    this.#resume = false
    this.#startedAt = this.#outputAt = Date.now()
    this.#working.clear()
    this.#tokens = 0
    let stderr = ''
    proc.stdin.on('error', () => {})
    proc.stderr.on('data', (d) => (stderr = (stderr + String(d)).slice(-600)))
    proc.on('error', (e) => logger.warn({ err: e }, "whatsapp session: couldn't start"))
    readline.createInterface({ input: proc.stdout }).on('line', (line) => this.#proc === proc && this.#onLine(line))
    proc.on('exit', (code) => {
      if (this.#proc !== proc) return // stopped on purpose
      this.#proc = null
      const uptime = Date.now() - this.#startedAt
      const midway = this.#working.size > 0
      logger.info({ code, uptime, midway, stderr: stderr.slice(-300) }, 'whatsapp session ended')
      this.#quickEnds = uptime < 8000 ? this.#quickEnds + 1 : 0
      // Auto mode isn't open to every account. Without it the same tools are allowed by name, so it works the same.
      if (this.#quickEnds === 2 && this.#mode === 'auto') this.#mode = 'dontAsk'
      this.#resume = (midway || this.#resume) && !(resumed && uptime < 8000)
      this.#delay = uptime > 60_000 ? 500 : Math.min(this.#delay * 2, 60_000)
      setTimeout(() => this.#spawn(), this.#delay).unref()
    })
  }

  #onLine(line: string) {
    this.#outputAt = Date.now()
    let m: any
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (m.type === 'system' && m.subtype === 'init') this.#id = m.session_id ?? this.#id
    else if (m.type === 'system' && m.subtype === 'permission_denied') logger.info({ tool: m.tool_name, reason: m.message }, 'whatsapp session: refused')
    else if (m.type === 'command_lifecycle') {
      if (m.state === 'started') this.#working.add(m.command_uuid)
      else this.#working.delete(m.command_uuid)
    } else if (m.type === 'assistant') {
      const u = m.message?.usage
      if (u) this.#tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
    } else if (m.type === 'result') {
      const proc = this.#proc
      // Grown big: begin again once it has been quiet for a minute.
      if (this.#tokens > FRESH_AT)
        setTimeout(() => {
          if (this.#proc !== proc || this.#working.size || Date.now() - this.#outputAt < 55_000) return
          this.#resume = false
          proc?.kill('SIGTERM')
        }, 60_000).unref()
    }
  }
}

const whatsappSession = new WhatsAppSession()
export default whatsappSession
