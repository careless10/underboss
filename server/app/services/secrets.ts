import { execFile } from 'node:child_process'
import os from 'node:os'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'

/**
 * Keys stored in server/.env as op:// references (1Password) are resolved here, in the
 * background, after the server is already up. Under launchd 1Password can take 30 s or
 * more to answer, so startup must not wait for it. Values live in memory only: never
 * logged, never written to disk.
 */
type Name = 'OPENAI_API_KEY' | 'GEMINI_API_KEY'
const resolved = new Map<Name, string>()

// Shape checks so a mask or error text is never used as a key.
const LOOKS_VALID: Record<Name, (v: string) => boolean> = {
  GEMINI_API_KEY: (v) => /^AIza[0-9A-Za-z_-]{35}$/.test(v),
  OPENAI_API_KEY: (v) => /^sk-[0-9A-Za-z_-]{20,}$/.test(v),
}

export function secret(name: Name): string | undefined {
  const raw = env.get(name)
  if (!raw) return undefined
  if (!raw.startsWith('op://')) return raw
  return resolved.get(name)
}

export function isPending(name: Name) {
  return Boolean(env.get(name)?.startsWith('op://')) && !resolved.has(name)
}

// Keychain copies (made by Menawer with `security add-generic-password`): read instantly
// under launchd with no prompts, unlike `op`, which stalls there. 1Password stays the source.
const KEYCHAIN: Partial<Record<Name, string>> = { GEMINI_API_KEY: 'voice-bridge-gemini' }

function fromKeychain(name: Name): Promise<string> {
  const service = KEYCHAIN[name]
  if (!service) return Promise.reject(new Error('no keychain copy configured'))
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-a', 'voice-bridge', '-w'], { timeout: 10_000 }, (error, stdout) => {
      const value = String(stdout ?? '').trim()
      if (error || !LOOKS_VALID[name](value)) return reject(new Error('no valid keychain copy'))
      resolve(value)
    })
  })
}

function resolveOnce(name: Name, ref: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      `${os.homedir()}/.claude/bin/op-mcp`,
      ['sh', '-c', `printf %s "$${name}"`],
      // Service-account token only (op-mcp reads it from the Keychain). Never fall back to
      // the 1Password app: its approval prompt on the Mac's screen is what blocked startup.
      {
        // op run masks secrets in output by default ("<concealed by 1Password>"), so the
        // captured value would be the mask, not the key. We capture it in memory on purpose.
        env: { ...process.env, [name]: ref, OP_BIOMETRIC_UNLOCK_ENABLED: 'false', OP_RUN_NO_MASKING: 'true' },
        timeout: 120_000,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
      },
      (error, stdout) => {
        const value = String(stdout ?? '').trim()
        if (error || !value || value.startsWith('op://')) return reject(error ?? new Error('empty value'))
        if (/concealed/i.test(value) || !LOOKS_VALID[name](value)) return reject(new Error('1Password returned a masked or malformed value'))
        resolve(value)
      }
    )
  })
}

export function startResolvingSecrets() {
  for (const name of ['OPENAI_API_KEY', 'GEMINI_API_KEY'] as Name[]) {
    const ref = env.get(name)
    if (!ref?.startsWith('op://')) continue
    const attempt = async (n: number) => {
      const t0 = Date.now()
      if (KEYCHAIN[name]) {
        // Keychain only: calling op from the background service makes 1Password show
        // approval prompts on the Mac ("op"/"node" wants access). Never do that.
        try {
          resolved.set(name, await fromKeychain(name))
          logger.info({ name, ms: Date.now() - t0 }, 'secrets: loaded from the Keychain copy')
        } catch {
          if (n === 1) logger.warn({ name, service: KEYCHAIN[name] }, 'secrets: no Keychain copy yet; checking every 30 s')
          setTimeout(() => attempt(n + 1), 30_000)
        }
        return
      }
      try {
        resolved.set(name, await resolveOnce(name, ref))
        logger.info({ name, ms: Date.now() - t0 }, 'secrets: resolved from 1Password')
      } catch (error) {
        logger.warn({ name, attempt: n, error: String((error as Error)?.message ?? error).slice(0, 120) }, 'secrets: 1Password did not answer, retrying')
        setTimeout(() => attempt(n + 1), 30_000)
      }
    }
    attempt(1)
  }
}
