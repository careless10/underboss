/**
 * What may be a session's name: one line, 1 to 120 characters, spaces and any language included. Menawer's own
 * sessions are named like "fannan-developer", but a chat made in the Claude app is called by its title ("My puzzle game 2"), and those were refused until 2026-12-12. Names are only ever compared with the
 * running sessions' names, never put on a command line.
 */
const SESSION_NAME_RE = /^(?=.*\S)[^\p{Cc}\p{Zl}\p{Zp}]{1,120}$/u

export const isSessionName = (name: unknown): name is string => typeof name === 'string' && SESSION_NAME_RE.test(name)

/** The name in an address (/api/sessions/:name/…), which the router hands over still encoded ("My%20game"). Null when it isn't one. */
export function sessionParam(raw: unknown): string | null {
  try {
    const name = decodeURIComponent(String(raw ?? ''))
    return isSessionName(name) ? name : null
  } catch {
    return null
  }
}
