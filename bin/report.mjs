// Sends a failure report to underbossai.com (POST /api/report), so problems on a member's computer reach Menawer's
// sessions without anyone reading them out (Menawer, 2026-12-11). Used by bin/win-service.mjs when a service keeps
// stopping; plugin/scripts/voice.mjs has the same for setup failures (it can run before this folder exists).
// The home folder becomes ~ and anything shaped like a key or token is hidden (the server cleans it again).
// UB_REPORTS=off turns it off. Never throws, gives up after 5 s.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function scrub(text) {
  if (text == null) return null
  const home = os.homedir()
  return String(text)
    .split(home).join('~')
    .split(home.replace(/\\/g, '/')).join('~')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|(?:ub1|vbr1|ubr1)_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,})/g, '[hidden]')
    .replace(/\b([A-Za-z_]*(?:token|secret|password|api[_-]?key)[A-Za-z_]*)\s*[=:]\s*["']?[^\s"']{6,}/gi, '$1=[hidden]')
}

/** The last `n` lines of a log file, without reading the whole file. */
export function tail(file, n = 40) {
  try {
    const size = fs.statSync(file).size
    const fd = fs.openSync(file, 'r')
    const len = Math.min(size, 64 * 1024)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, size - len)
    fs.closeSync(fd)
    return buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-n).join('\n')
  } catch {
    return null
  }
}

export async function sendReport({ kind = 'service', step = null, message, detail = null }) {
  if (process.env.UB_REPORTS === 'off' || !message) return false
  const home = process.env.VOICE_HOME || path.join(os.homedir(), '.voice')
  const read = (f) => {
    try {
      return fs.readFileSync(path.join(home, f), 'utf8')
    } catch {
      return null
    }
  }
  let version = null
  try {
    version = JSON.parse(read('config.json') ?? '{}').pluginVersion ?? null
  } catch {}
  const body = {
    kind,
    step: scrub(step),
    message: scrub(message),
    detail: scrub(detail),
    platform: `${process.platform}-${process.arch}`,
    version,
    installId: read('install-id')?.trim() ?? null,
  }
  const url = `${(process.env.UNDERBOSS_URL || 'https://underbossai.com').replace(/\/+$/, '')}/api/report`
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
    return r.ok
  } catch {
    return false
  }
}
