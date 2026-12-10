import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/**
 * The bridge's recent log lines for the phone's debug sheet (Live screen, bug button; Menawer,
 * 2026-12-02: "sometimes it gets stuck on Listening or Thinking, I want to see the current logs").
 * Reads only the end of the LaunchAgent's log file (pino JSON lines), never the whole file, and
 * asynchronously. The log never holds keys; it does hold his words (transcripts), which is fine for
 * his own signed-in app.
 */
export const LOG_FILE = () => process.env.VOICE_LOG_FILE || path.join(os.homedir(), 'Library', 'Logs', 'local.voice-bridge.log')
const TAIL_BYTES = 768 * 1024
const SKIP = new Set(['level', 'time', 'pid', 'hostname', 'msg'])
const LEVEL: Record<number, string> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' }

export type DebugLine = { at: number; level: string; msg: string; detail: string }

/** One pino line → what the sheet shows; null for anything that isn't one (a stray stderr line). */
export function debugLine(raw: string): DebugLine | null {
  let o: Record<string, unknown>
  try {
    o = JSON.parse(raw)
  } catch {
    return null
  }
  const at = typeof o.time === 'number' ? o.time : Date.parse(String(o.time ?? ''))
  if (!Number.isFinite(at) || typeof o.msg !== 'string') return null
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(o)) if (!SKIP.has(k)) rest[k] = v
  const detail = Object.keys(rest).length ? JSON.stringify(rest) : ''
  return { at, level: LEVEL[Number(o.level)] ?? String(o.level ?? ''), msg: o.msg.slice(0, 200), detail: detail.length > 400 ? `${detail.slice(0, 399)}…` : detail }
}

/** The last `minutes` of the log, newest first, at most `limit` lines. */
export async function recentLines(minutes: number, limit: number, file = LOG_FILE()): Promise<DebugLine[]> {
  const handle = await fs.open(file, 'r')
  try {
    const { size } = await handle.stat()
    const start = Math.max(0, size - TAIL_BYTES)
    const buf = Buffer.alloc(size - start)
    await handle.read(buf, 0, buf.length, start)
    const lines = buf.toString('utf8').split('\n')
    if (start > 0) lines.shift() // the first one is cut in the middle
    const since = Date.now() - minutes * 60_000
    const out: DebugLine[] = []
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
      const l = debugLine(lines[i])
      if (!l) continue
      if (l.at < since) break
      out.push(l)
    }
    return out
  } finally {
    await handle.close()
  }
}
