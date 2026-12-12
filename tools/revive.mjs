#!/usr/bin/env node
// Wakes a closed Claude Code session by name, so the voice coordinator can message it. Ships to other people's computers
// (Menawer's own bridge uses his message-session skill's revive.py, which this follows).
//
// Usage: node tools/revive.mjs "<session name>" [--dry-run]
// Prints one JSON line with `status`: live | revived | would_revive | not_found | folder_missing | copied | timeout | failed.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const claude = process.env.CLAUDE_BIN || 'claude'

/** What to do about `name`, from the official `claude agents --json --all` list. */
export function plan(name, agents, folderExists = fs.existsSync) {
  const same = agents.filter((a) => a.name === name)
  if (same.some((a) => a.pid)) return { status: 'live', name }
  const closed = same.filter((a) => a.sessionId).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
  if (!closed) return { status: 'not_found', name, hint: 'Not a background session on this computer. A chat from the Claude app or a terminal has to be opened there.' }
  const found = { name, sessionId: closed.sessionId, folder: closed.cwd ?? null }
  return closed.cwd && folderExists(closed.cwd) ? { status: 'would_revive', ...found } : { status: 'folder_missing', ...found }
}

const list = async () => JSON.parse((await run(claude, ['agents', '--json', '--all'], { timeout: 30000, maxBuffer: 32e6, windowsHide: true })).stdout)

async function main(args) {
  const name = args.find((a) => !a.startsWith('--'))
  if (!name) return { status: 'failed', error: 'Usage: revive.mjs "<session name>" [--dry-run]' }
  const todo = plan(name, await list())
  if (todo.status !== 'would_revive' || args.includes('--dry-run')) return todo
  // Only ever on a closed session, and with no other option: on a running one, or with any extra flag, Claude starts a
  // COPY with the same history instead of reopening the session itself.
  const { stdout, stderr } = await run(claude, ['--bg', '--resume', todo.sessionId], { cwd: todo.folder, timeout: 60000, windowsHide: true })
  if (/started a copy/i.test(stdout + stderr)) return { ...todo, status: 'copied', hint: 'Claude started a copy instead of the session itself. Do not message the copy; say so.' }
  for (const end = Date.now() + 60000; Date.now() < end; ) {
    if (plan(name, await list()).status === 'live') return { ...todo, status: 'revived' }
    await new Promise((r) => setTimeout(r, 2000))
  }
  return { ...todo, status: 'timeout' }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  main(process.argv.slice(2))
    .catch((e) => ({ status: 'failed', error: String(e.stderr || e.message).trim().slice(-300) }))
    .then((r) => console.log(JSON.stringify(r)))
