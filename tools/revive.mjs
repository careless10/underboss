#!/usr/bin/env node
// Wakes a closed Claude Code session by name, so the voice coordinator can message it. Ships to other people's computers
// (Menawer's own bridge uses his message-session skill's revive.py, which this follows).
//
// Usage: node tools/revive.mjs "<session name>" [--session <id>] [--dry-run]
//        node tools/revive.mjs "<session name>" --release    give a chat of the Claude app back to it now
// Prints one JSON line with `status`: live | revived | would_revive | several | not_found | folder_missing |
// not_trusted | copied | timeout | failed, and for --release: released | not_ours.
//
// Two kinds of closed session:
//   - a background one, still in `claude agents --all`: `claude --bg --resume <id>` with no other option. Claude Code
//     kept its options (mode, name); any option given here would start a COPY instead.
//   - a chat made in the Claude app, which no list knows once the app was closed (desktop-chats.mjs). It's continued in
//     the background too, the same chat under the same id, with nothing opening on the screen. Here the options must be
//     given, or it would run in this computer's default mode (a chat set to ask would stop asking), lose its name, and
//     put its file edits in a separate worktree. Checked on Windows with Claude Code 2.1.345, 14 Dec 2026.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { splitAddress } from './chat-names.mjs'
import { changeWoken, closedChats, readWoken, sameName } from './desktop-chats.mjs'

const run = promisify(execFile)
const claude = process.env.CLAUDE_BIN || 'claude'
const cli = (args, opts = {}) => run(claude, args, { timeout: 60000, maxBuffer: 32e6, windowsHide: true, ...opts })

/** What to do about `name`, from the official `claude agents --json --all` list. */
export function plan(name, agents, folderExists = fs.existsSync) {
  const exact = agents.filter((a) => a.name === name)
  // Said without its dot or emoji, or a little differently: fine while only one chat can be meant.
  const loose = exact.length ? [] : agents.filter((a) => a.name && sameName(a.name) === sameName(name))
  const called = [...new Set(loose.map((a) => a.name))]
  if (called.length > 1) return { status: 'several', name, chats: called.slice(0, 5).map((n) => ({ name: n, running: loose.some((a) => a.name === n && a.pid) })), hint: 'More than one chat can be meant. Ask which one, then use its name exactly as written here.' }
  const same = exact.length ? exact : loose
  if (called.length) name = called[0]
  if (same.some((a) => a.pid)) return { status: 'live', name }
  const closed = same.filter((a) => a.sessionId).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
  if (!closed) return { status: 'not_found', name, hint: 'No chat with this name on this computer: not a background session and not one of the Claude app. Check the name with sessions.mjs. A terminal tab, or a session on another machine or in the cloud, has to be opened there.' }
  const found = { name, sessionId: closed.sessionId, folder: closed.cwd ?? null }
  return closed.cwd && folderExists(closed.cwd) ? { status: 'would_revive', ...found } : { status: 'folder_missing', ...found }
}

/** The same for a chat of the Claude app. `chats`: closedChats(); `session`: the start of an id, when two share a name. */
export function planChat(name, chats, session = '', folderExists = fs.existsSync) {
  const exact = chats.filter((c) => c.name === name)
  let same = exact.length ? exact : chats.filter((c) => sameName(c.name) === sameName(name))
  if (session) same = same.filter((c) => c.sessionId.startsWith(session))
  if (!same.length) return null
  if (same.length > 1)
    return {
      status: 'several',
      name,
      chats: same.slice(0, 5).map((c) => ({ session: c.sessionId.slice(0, 8), folder: c.folder, lastUsed: new Date(c.lastUsed).toLocaleString('en-GB') })),
      hint: 'More than one closed chat has this name. Ask which one, by its folder or when it was last used, then run this again with --session <session>.',
    }
  const [c] = same
  const found = { name: c.name, sessionId: c.sessionId, folder: c.folder, app: true }
  return c.folder && folderExists(c.folder) ? { status: 'would_revive', ...found, mode: c.mode } : { status: 'folder_missing', ...found }
}

/** The options that keep a chat of the Claude app as it was. Never the mode that skips every check. */
export function chatOptions({ name, mode }) {
  const known = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk']
  return [
    ...['--name', name],
    ...['--permission-mode', known.includes(mode) ? mode : 'default'],
    ...['--settings', JSON.stringify({ worktree: { bgIsolation: 'none' } })],
  ]
}

const list = async () => JSON.parse((await cli(['agents', '--json', '--all'], { timeout: 30000 })).stdout)
const short = (id) => id.slice(0, 8)

/**
 * Stops the background run of a chat and takes it off Claude's list, so the Claude app can open it again and the next
 * wake can give options. The chat itself, its folder and its worktree stay (checked). Throws when it still runs.
 */
export async function release(sessionId) {
  let failed
  for (const what of ['stop', 'rm']) await cli([what, short(sessionId)], { timeout: 20000 }).catch((e) => (failed = e))
  if (failed && (await list()).some((a) => a.pid && a.sessionId === sessionId)) throw failed
  changeWoken((w) => delete w.woken[sessionId])
}

async function main(args) {
  const at = args.indexOf('--session')
  const asked = splitAddress(args.filter((a, i) => !a.startsWith('--') && !(at >= 0 && i === at + 1)).join(' '))
  const session = at >= 0 ? String(args[at + 1] ?? '') : (asked.id ?? '')
  const name = asked.name
  if (!name) return { status: 'failed', error: 'Usage: revive.mjs "<session name>" [--session <id>] [--dry-run | --release]' }
  const { woken, copies, known } = readWoken()

  if (args.includes('--release')) {
    const [id] = Object.entries(woken).find(([, w]) => sameName(w.name) === sameName(name)) ?? []
    if (!id) return { status: 'not_ours', name, hint: 'Underboss is not running a chat with this name, so there is nothing to give back.' }
    await release(id)
    return { status: 'released', name, hint: 'The Claude app can open it again: press Try again there.' }
  }

  const agents = await list()
  // With --session: that one, even when another chat of the same name is already running.
  let todo = plan(name, session ? agents.filter((a) => a.sessionId?.startsWith(session)) : agents)
  let freed = null
  if (todo.sessionId && woken[todo.sessionId]) {
    // One of ours that stopped by itself. Its entry would force the old options on it: take it off, and look again.
    await release((freed = todo.sessionId))
    todo = { status: 'not_found', name }
  }
  if (todo.status === 'not_found') {
    const running = agents.filter((a) => a.pid && a.sessionId).map((a) => a.sessionId)
    const chat = planChat(name, closedChats({ running, ignore: copies, known }), session)
    // They call it a little differently from its title, and it's running.
    const live = !chat && !session && agents.find((a) => a.pid && a.name && sameName(a.name) === sameName(name))
    if (live) return { status: 'live', name: live.name }
    todo = chat ?? todo
  }
  if (todo.status !== 'would_revive' || args.includes('--dry-run')) return todo

  // An entry someone else made (they ran this chat in the background themselves) keeps its own options.
  const entry = todo.app && todo.sessionId !== freed && agents.some((a) => a.id && a.sessionId === todo.sessionId)
  const theirs = entry && !woken[todo.sessionId]
  if (entry && !theirs) await release(todo.sessionId)
  const options = todo.app && !theirs ? chatOptions(todo) : []
  let said
  try {
    const { stdout, stderr } = await cli(['--bg', '--resume', todo.sessionId, ...options], { cwd: todo.folder })
    said = stdout + stderr
  } catch (e) {
    if (/not trusted/i.test(`${e.stdout ?? ''}${e.stderr ?? ''}`)) return { ...todo, status: 'not_trusted', hint: 'Claude has not been told to trust this folder on this computer. They open the chat once in the Claude app and accept its question about the folder; after that it can be woken from here.' }
    throw e
  }
  if (/started a copy/i.test(said)) {
    // It was opened somewhere else at that moment. The copy is ours: take it away again.
    const copy = said.match(/started a copy as ([0-9a-f]{8})/i)?.[1]
    if (copy) {
      const full = (await list().catch(() => [])).find((a) => a.id === copy)?.sessionId
      if (full) changeWoken((w) => w.copies.push(full))
      await cli(['stop', copy], { timeout: 20000 }).catch(() => {})
      await cli(['rm', copy], { timeout: 20000 }).catch(() => {})
    }
    const up = (await list().catch(() => [])).find((a) => a.pid && a.sessionId === todo.sessionId)
    if (up) return { status: 'live', name: up.name ?? todo.name }
    // Seen with a chat made in a terminal and then opened in the Claude app without typing in it.
    return { ...todo, status: 'copied', hint: 'The chat is open in the Claude app but nothing was typed in it there yet, and until then it cannot be reached. One word typed in it on the computer is enough, or closing the Claude app.' }
  }
  if (todo.app) changeWoken((w) => (w.woken[todo.sessionId] = { name: todo.name, at: Date.now() }))
  for (const end = Date.now() + 60000; Date.now() < end; ) {
    const up = (await list()).find((a) => a.pid && a.sessionId === todo.sessionId)
    if (up) return { ...todo, name: up.name ?? todo.name, status: 'revived', ...(todo.app ? { hint: 'It runs in the background now and goes back to the Claude app by itself about two minutes after it goes quiet. Until then the app says "This session is running in the background" if they open it there; --release gives it back at once.' } : {}) }
    await new Promise((r) => setTimeout(r, 1500))
  }
  return { ...todo, status: 'timeout' }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main(process.argv.slice(2))
    .catch((e) => ({ status: 'failed', error: String(e.stderr || e.message).trim().slice(-300) }))
    .then((r) => console.log(JSON.stringify(r)))
