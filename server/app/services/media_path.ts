import path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The file a session means, however it wrote the path (15 Dec 2026, Menawer by voice after a tester's report 21: pictures
 * failed "again and again" over folders and paths; "a root fix, not another patch"). A session on Windows writes
 * `C:\Users\…`, `C:/Users/…`, `c:\users\…`, `/c/Users/…` (Git Bash), `file:///C:/…`, `~/…` or a path relative to its own
 * folder; on a Mac `/Users/…`, `file:///…` or `~/…`. Before, only an absolute path that started, letter for letter, with
 * the home or temp folder got through, so most of these were dropped without a word.
 *
 * Pure (the platform, home and the session's folder come in), so Windows paths are tested on a Mac.
 */
export type PathEnv = { platform: NodeJS.Platform; home: string; cwd?: string | null }

export function mediaCandidates(raw: string, env: PathEnv): string[] {
  const win = env.platform === 'win32'
  const p = win ? path.win32 : path.posix
  let s = String(raw ?? '')
    .trim()
    .replace(/^['"`<(]+|['"`>)]+$/g, '')
    .trim()
  if (!s) return []
  if (/^file:\/\//i.test(s)) {
    try {
      s = fileURLToPath(s, { windows: win })
    } catch {
      return []
    }
  }
  if (s === '~' || /^~[\\/]/.test(s)) s = p.join(env.home, s.slice(2))
  if (win) {
    s = s.replace(/^\\\\\?\\/, '') // \\?\C:\… (long-path form)
    // Git Bash /c/Users/…, Cygwin /cygdrive/c/…, WSL /mnt/c/… → C:\Users\…
    const drive = /^\/(?:cygdrive\/|mnt\/)?([a-zA-Z])(?:\/(.*))?$/.exec(s)
    if (drive) s = `${drive[1]}:\\${drive[2] ?? ''}`
    s = s.replace(/\//g, '\\').replace(/^([a-zA-Z]):/, (_, d: string) => `${d.toUpperCase()}:`)
  }
  const absolute = win ? /^[A-Z]:\\|^\\\\[^\\]/.test(s) : p.isAbsolute(s)
  if (absolute) return [p.normalize(s)]
  return env.cwd ? [p.resolve(env.cwd, s)] : []
}

/**
 * Folders that hold keys and sign-ins: never shown, whatever the file is called. Compared without regard to capitals
 * and with either slash, so `C:\Users\x\.SSH\` is caught as well as `/Users/x/.ssh/`.
 */
const SECRET = /\/(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config\/underboss|library\/keychains|appdata\/roaming\/microsoft\/(credentials|protect|crypto|vault))\//
export const inSecretFolder = (file: string) => SECRET.test(`${file.replace(/\\/g, '/').toLowerCase()}/`)
