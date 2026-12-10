import { execFile } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * The Sessions tab's "Terminal on Mac": an ssh:// link his phone's SSH app (Termius, Blink…)
 * opens. Only over Tailscale, his private network: the link names this Mac's tailnet address,
 * never a public one, and only when Remote Login (sshd) is on. The SSH key lives in that app on
 * the phone; the bridge never sees or stores one. A friend's bridge reports its own Mac, or none.
 */
export type TerminalTarget = { url: string; host: string; user: string } | { url: null; why: string }

let cached: { at: number; value: TerminalTarget } | null = null

const sshdUp = () =>
  new Promise<boolean>((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: 22 })
    const done = (ok: boolean) => {
      s.destroy()
      resolve(ok)
    }
    s.setTimeout(1500, () => done(false))
    s.once('connect', () => done(true))
    s.once('error', () => done(false))
  })

export async function terminalTarget(): Promise<TerminalTarget> {
  if (cached && Date.now() - cached.at < 60_000) return cached.value
  let value: TerminalTarget
  if (!(await sshdUp())) value = { url: null, why: 'Remote Login is off on the Mac.' }
  else {
    try {
      const { stdout } = await run('tailscale', ['status', '--json'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 })
      const st = JSON.parse(stdout)
      const host = String(st?.Self?.DNSName ?? '').replace(/\.$/, '')
      if (st?.BackendState !== 'Running' || !host) value = { url: null, why: 'Tailscale is not running on the Mac.' }
      else {
        const user = os.userInfo().username
        value = { url: `ssh://${user}@${host}`, host, user }
      }
    } catch {
      value = { url: null, why: 'Tailscale is not installed on the Mac.' }
    }
  }
  cached = { at: Date.now(), value }
  return value
}
