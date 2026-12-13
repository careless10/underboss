import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { projectRoot } from '#services/paths'
import { transcriptFile } from '#services/sessions'

/**
 * Gives chats of the Claude app back to it (14 Dec 2026; Menawer by voice: Underboss wakes those chats by itself).
 *
 * `tools/revive.mjs` continues a closed chat of the Claude app in the background. While it runs there the app can't
 * open it ("This session is running in the background"), and Claude would leave it running for about an hour. So once
 * it has been quiet for QUIET_MS, this stops it; the chat, its files and its folder stay. The next message wakes it
 * again. Only chats in storage/woken-chats.json, which the tool writes, are ever touched.
 */
const run = promisify(execFile)
const TICK_MS = 20_000
export const QUIET_MS = 2 * 60_000

const file = () => process.env.WOKEN_FILE || path.join(projectRoot(), 'storage', 'woken-chats.json')

interface Woken {
  woken: Record<string, { name: string; at: number }>
  copies?: string[]
}
function read(): Woken | null {
  try {
    const w = JSON.parse(fs.readFileSync(file(), 'utf8'))
    return w?.woken && Object.keys(w.woken).length ? w : null
  } catch {
    return null
  }
}

/**
 * What to do with one woken chat. `row`: its line in Claude's list, if it runs. `lastAt`: when it was woken or last
 * wrote anything. Busy or waiting for an answer to a prompt: it stays.
 */
export function nextFor(row: { kind?: string; status?: string } | undefined, lastAt: number, now: number): 'stay' | 'give_back' | 'forget' {
  if (!row) return 'give_back' // it stopped by itself; its leftover line has to go
  if (row.kind !== 'background') return 'forget' // open in the app or a terminal: not ours any more
  return row.status === 'idle' && now - lastAt >= QUIET_MS ? 'give_back' : 'stay'
}

let looking = false
export async function look(now = Date.now()) {
  const list = read()
  if (!list || looking) return
  looking = true
  try {
    const claude = env.get('CLAUDE_BIN') || 'claude'
    const cli = (args: string[]) => run(claude, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
    const agents = JSON.parse((await cli(['agents', '--json'])).stdout) as any[]
    for (const [id, w] of Object.entries(list.woken)) {
      const t = transcriptFile(id)
      const wrote = t ? fs.statSync(t).mtimeMs : 0
      const next = nextFor(agents.find((a) => a.pid && a.sessionId === id), Math.max(w.at, wrote), now)
      if (next === 'stay') continue
      if (next === 'give_back') {
        const said: string[] = []
        for (const what of ['stop', 'rm']) await cli([what, id.slice(0, 8)]).catch((e) => said.push(String(e.stderr || e.message).slice(0, 120)))
        const left = said.length ? (JSON.parse((await cli(['agents', '--json'])).stdout) as any[]) : []
        if (left.some((a) => a.pid && a.sessionId === id)) {
          logger.warn({ name: w.name, said }, 'woken chat: still running, trying again')
          continue
        }
      }
      const fresh = read()
      // Woken again while this ran: that run is the new one's.
      if (fresh && fresh.woken[id]?.at === w.at) {
        delete fresh.woken[id]
        fs.writeFileSync(`${file()}.tmp`, JSON.stringify(fresh), { mode: 0o600 })
        fs.renameSync(`${file()}.tmp`, file())
      }
      logger.info({ name: w.name, next, quietMs: now - Math.max(w.at, wrote) }, 'woken chat')
    }
  } catch (e: any) {
    logger.warn({ err: String(e?.message ?? e).slice(0, 200) }, 'woken chats: could not look')
  } finally {
    looking = false
  }
}

export function watchWokenChats() {
  setInterval(() => void look(), TICK_MS).unref()
}
