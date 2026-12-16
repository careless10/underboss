import { execFile } from 'node:child_process'
import env from '#start/env'

/**
 * Is the person using this computer right now? (16 Dec 2026, Menawer by voice: "there's no point notifying the phone while
 * he's already on the computer".) Measured by how long ago the keyboard, mouse or trackpad was last used:
 *  - macOS: IOHIDSystem's HIDIdleTime (nanoseconds), read with `ioreg`, no permission needed.
 *  - Windows: GetLastInputInfo through PowerShell. The bridge runs in the person's own sign-in session (bin/win-service.mjs),
 *    where that call sees their input.
 * Used `AT_COMPUTER_IDLE_SECONDS` (default 120) ago or less = at the computer; 0 turns it off. Anything it can't read (Linux,
 * a failed or slow read, a locked machine that reports nonsense) counts as not at the computer, so notifications still go.
 */
export type IdleReader = () => Promise<number | null> // seconds since the last input, null when unknown

const run = (cmd: string, args: string[], timeout: number) =>
  new Promise<string>((resolve, reject) =>
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
  )

/** `ioreg -c IOHIDSystem` output → idle seconds. */
export function parseIoreg(text: string): number | null {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(text)
  if (!m) return null
  const s = Number(m[1]) / 1e9
  return Number.isFinite(s) && s >= 0 ? s : null
}

/** The PowerShell line (milliseconds since the last input) → idle seconds. */
export function parseWindows(text: string): number | null {
  const m = /^\s*(\d+)\s*$/m.exec(text)
  if (!m) return null
  const s = Number(m[1]) / 1000
  return Number.isFinite(s) && s >= 0 ? s : null
}

const WINDOWS_SCRIPT = [
  "Add-Type @'",
  'using System; using System.Runtime.InteropServices;',
  'public static class UbIdle {',
  '  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
  '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO l);',
  '  public static long Ms() { var l = new LASTINPUTINFO(); l.cbSize = (uint)Marshal.SizeOf(l); if (!GetLastInputInfo(ref l)) return -1; return (long)(unchecked((uint)Environment.TickCount - l.dwTime)); }',
  '}',
  "'@",
  '[UbIdle]::Ms()',
].join('\n')

const systemReader: IdleReader = async () => {
  if (process.platform === 'darwin') return parseIoreg(await run('ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-k', 'HIDIdleTime'], 3000))
  if (process.platform === 'win32') return parseWindows(await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], 8000))
  return null
}

let reader: IdleReader = systemReader
let last: { at: number; idleS: number | null } | null = null
let reading: Promise<number | null> | null = null
const FRESH_MS = 10_000

/** Tests only: read idle time from here instead of the system. */
export function setIdleReader(r: IdleReader | null) {
  reader = r ?? systemReader
  last = null
  reading = null
}

const limitS = () => {
  const v = Number(env.get('AT_COMPUTER_IDLE_SECONDS') ?? 120)
  return Number.isFinite(v) && v > 0 ? v : 0
}

/** Seconds since the keyboard or mouse was last used here (read at most every 10 s), null when unknown. */
export async function idleSeconds(now = Date.now()): Promise<number | null> {
  if (last && now - last.at < FRESH_MS) return last.idleS === null ? null : last.idleS + (now - last.at) / 1000
  reading ??= reader()
    .catch(() => null)
    .finally(() => (reading = null))
  const idleS = await reading
  last = { at: now, idleS }
  return idleS
}

/** At the computer now: used within the limit. Off (limit 0) or unknown = false. */
export async function atComputer(now = Date.now()): Promise<{ at: boolean; idleS: number | null }> {
  const limit = limitS()
  if (!limit) return { at: false, idleS: null }
  const idleS = await idleSeconds(now)
  return { at: idleS !== null && idleS <= limit, idleS: idleS === null ? null : Math.round(idleS) }
}
