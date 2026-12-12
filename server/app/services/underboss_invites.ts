import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { projectRoot } from '#services/paths'

/**
 * Underboss invites from the app's side menu (Menawer by voice, 2026-12-11: "the site has no Google/Apple sign-in,
 * so how does it know who I am?"). There is no site login here: the app asks this bridge, and the bridge asks
 * underbossai.com with this computer's own Underboss link:
 *  - a member: the account token `/underboss:setup` saved when it redeemed their invite (bin/join.mjs writes
 *    `underboss.token`, 0600: `~/.voice/underboss.token` beside a plugin install's `~/.voice/bridge`, else this
 *    folder's `storage/`); the server keeps only its hash and answers `/api/me…` for that account;
 *  - the owner (Menawer's own bridge, which never redeemed an invite): the admin key `underboss/bin/ub.mjs` uses
 *    (`~/.config/underboss/admin-key`, 0600), so the server's `/admin/…` answers for the owner account.
 * Only the invite parts are used here: the list, a new invite, cancelling one. `UNDERBOSS_OWNER=off` stops the
 * bridge from using the admin key; `UNDERBOSS_URL`, `UNDERBOSS_TOKEN_FILE`, `UB_ADMIN_KEY_FILE` override paths.
 */

export type Link = { kind: 'member' | 'owner'; token: string }
export type Invite = {
  code: string
  shown: string
  url: string
  for: string | null
  state: 'open' | 'used' | 'expired' | 'revoked'
  usedBy: string | null
  createdAt: number
  expiresAt: number
  usedAt: number | null
}
export type Result = { status: number; body: Record<string, unknown> }

const serverUrl = () => (process.env.UNDERBOSS_URL || 'https://underbossai.com').replace(/\/+$/, '')
const TIMEOUT_MS = 10_000

async function readSecret(file: string | undefined) {
  if (!file) return null
  try {
    const s = (await fs.readFile(file, 'utf8')).trim()
    return s.length >= 16 && s.length <= 512 && !/\s/.test(s) ? s : null
  } catch {
    return null
  }
}

/** Where this computer's member token can be: the plugin's home, then this folder's storage. */
export function tokenFiles(root = projectRoot(), env = process.env) {
  const files = [env.UNDERBOSS_TOKEN_FILE, env.VOICE_HOME ? path.join(env.VOICE_HOME, 'underboss.token') : undefined]
  if (path.basename(root) === 'bridge') files.push(path.join(path.dirname(root), 'underboss.token')) // ~/.voice/bridge → ~/.voice
  files.push(path.join(root, 'storage', 'underboss.token'))
  return files.filter((f): f is string => Boolean(f))
}

/** This computer's Underboss link: its member token first, else the owner's admin key; null when it has neither. */
export async function underbossLink(root?: string, env = process.env): Promise<Link | null> {
  for (const f of tokenFiles(root, env)) {
    const token = await readSecret(f)
    if (token) return { kind: 'member', token }
  }
  if (env.UNDERBOSS_OWNER === 'off') return null
  const key = await readSecret(env.UB_ADMIN_KEY_FILE || path.join(os.homedir(), '.config', 'underboss', 'admin-key'))
  return key ? { kind: 'owner', token: key } : null
}

async function ask(link: Link, method: 'GET' | 'POST', p: string, body?: unknown): Promise<Result> {
  try {
    const res = await fetch(serverUrl() + p, {
      method,
      headers: { 'Authorization': `Bearer ${link.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    return { status: res.status, body: json }
  } catch {
    return { status: 0, body: {} }
  }
}

const NOT_LINKED: Result = {
  status: 200,
  body: { linked: false, message: "This computer isn't linked to an Underboss account. Run /underboss:setup with an invite code on it first." },
}

/** The server's failure, as one plain sentence for the app. */
function failure(r: Result): Result {
  if (r.status === 0) return { status: 502, body: { error: 'unreachable', message: "Couldn't reach underbossai.com from your computer. Try again in a minute." } }
  if (r.status === 401) return { status: 409, body: { error: 'unlinked', message: "Underboss doesn't recognise this computer any more. Run /underboss:setup on it again." } }
  if (r.status === 429) return { status: 429, body: { error: 'too_many_tries', message: 'Too many tries. Wait ten minutes and try again.' } }
  const message = typeof r.body.message === 'string' ? r.body.message : `Underboss answered ${r.status}.`
  return { status: r.status >= 400 && r.status < 500 ? r.status : 502, body: { error: String(r.body.error ?? 'failed'), message } }
}

const base = (l: Link) => (l.kind === 'owner' ? '/admin' : '/api/me')

/** Someone this person invited: `at` is when they joined, or when the newest waiting invite was made. */
export type Invited = { name: string | null; joined: boolean; at: number }

// The names our own tests use on the live server. They're invites of the owner, but nobody he invited.
const TESTS = new Set(['setup test', 'payment check'])
const keyOf = (name: string | null) => (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
const nameOf = (i: Invite) => (i.for ?? i.usedBy)?.trim() || null

/**
 * The "People" list on the app's Invites page (Menawer by voice, 2026-12-13: "as the admin, why can't I see who I
 * already invited?"; before, only waiting invites were shown). One line per person, whoever set up twice included;
 * a cancelled or run-out invite is nobody; invites without a name can't be put together, so each has its own line.
 */
export function invitedPeople(invites: Invite[]): Invited[] {
  const people = new Map<string, Invited>()
  for (const i of invites) {
    if (i.state !== 'used' && i.state !== 'open') continue
    const name = nameOf(i)
    const joined = i.state === 'used'
    const at = joined ? (i.usedAt ?? i.createdAt) : i.createdAt
    const key = keyOf(name) || `code:${i.code}`
    const had = people.get(key)
    if (!had || (joined && !had.joined)) people.set(key, { name, joined, at })
    else if (joined === had.joined) had.at = joined ? Math.min(had.at, at) : Math.max(had.at, at)
  }
  return [...people.values()].sort((a, b) => b.at - a.at)
}

/** Who this computer is on Underboss, how many invites are left (null = no limit) and its invites, newest first. */
export async function invitesState(root?: string): Promise<Result> {
  const link = await underbossLink(root)
  if (!link) return NOT_LINKED
  const r = await ask(link, 'GET', link.kind === 'owner' ? '/admin/state' : '/api/me')
  if (r.status !== 200) return failure(r)
  const me = (r.body.me ?? {}) as Record<string, unknown>
  const all = (Array.isArray(r.body.invites) ? r.body.invites : []) as Invite[]
  const invites = link.kind === 'owner' ? all.filter((i) => !TESTS.has(keyOf(nameOf(i)))) : all
  return {
    status: 200,
    body: {
      linked: true,
      name: me.name ?? null,
      role: me.role === 'owner' ? 'owner' : 'member',
      invitesLeft: typeof me.invitesLeft === 'number' ? me.invitesLeft : null,
      allowance: typeof me.allowance === 'number' ? me.allowance : null,
      invites: invites.map(pick).sort((a, b) => b.createdAt - a.createdAt),
      invited: invitedPeople(invites),
    },
  }
}

const pick = (i: Invite): Invite => ({
  code: i.code,
  shown: i.shown,
  url: i.url,
  for: i.for ?? null,
  state: i.state,
  usedBy: i.usedBy ?? null,
  createdAt: i.createdAt,
  expiresAt: i.expiresAt,
  usedAt: i.usedAt ?? null,
})

/** A new invite, always for a name (Menawer, 2026-12-13), so it's clear later who each one was for. */
export async function newInvite(forName: unknown, root?: string): Promise<Result> {
  const link = await underbossLink(root)
  if (!link) return { status: 409, body: { error: 'not_linked', message: String(NOT_LINKED.body.message) } }
  const name = typeof forName === 'string' ? forName.trim().slice(0, 40) : ''
  if (!name) return { status: 400, body: { error: 'no_name', message: 'Write who the invite is for first.' } }
  const r = await ask(link, 'POST', `${base(link)}/invites`, { for: name })
  if (r.status !== 201) return failure(r)
  return { status: 201, body: { code: r.body.code, shown: r.body.shown, url: r.body.url, for: r.body.for ?? null, expiresAt: r.body.expiresAt, invitesLeft: r.body.invitesLeft ?? null } }
}

/** Cancels an open invite of this account; its invite comes back to them. */
export async function cancelInvite(code: string, root?: string): Promise<Result> {
  const link = await underbossLink(root)
  if (!link) return { status: 409, body: { error: 'not_linked', message: String(NOT_LINKED.body.message) } }
  const clean = code.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  if (clean.length !== 6) return { status: 400, body: { error: 'bad_code', message: 'That is not an invite code.' } }
  const r = await ask(link, 'POST', `${base(link)}/invites/${clean}/revoke`)
  if (r.status === 404) return { status: 404, body: { error: 'not_found', message: 'That invite is already used, cancelled or not yours.' } }
  if (r.status !== 200) return failure(r)
  return { status: 200, body: { ok: true, invitesLeft: r.body.invitesLeft ?? null } }
}

/**
 * A link that opens this person's web page (underbossai.com/console) already signed in: works once, for 10 minutes. The
 * app asks for it and opens it in the phone's browser, so nobody signs in on the site (Menawer, 2026-12-12). It is a
 * sign-in secret: never logged.
 */
export async function consoleLink(root?: string): Promise<Result> {
  const link = await underbossLink(root)
  if (!link) return { status: 409, body: { error: 'not_linked', message: String(NOT_LINKED.body.message) } }
  const r = await ask(link, 'POST', link.kind === 'owner' ? '/admin/login-link' : '/api/me/web-link', { to: 'console' })
  if (r.status !== 200) return failure(r)
  const url = typeof r.body.url === 'string' ? r.body.url : ''
  if (!url.startsWith(`${serverUrl()}/`)) return { status: 502, body: { error: 'bad_link', message: 'Underboss answered something unexpected. Try again in a minute.' } }
  return { status: 200, body: { url } }
}
