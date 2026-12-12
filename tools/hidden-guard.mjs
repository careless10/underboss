#!/usr/bin/env node
// PreToolUse hook for the voice coordinator (wired in server/app/services/coordinator.ts): blocks
// SendMessage to, and the revive and compact scripts for, sessions Menawer hid in the Voice app's Sessions tab
// (storage/hidden-sessions.json). Anything else passes. Reads the hook's JSON on stdin; prints a
// "deny" decision only when it blocks. Never fails closed on its own errors: no list, no block.
import fs from 'node:fs'
import path from 'node:path'

const file = process.env.HIDDEN_FILE || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'storage', 'hidden-sessions.json')
let input = {}
let hidden = []
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'))
  hidden = JSON.parse(fs.readFileSync(file, 'utf8'))
} catch {
  process.exit(0)
}
if (!Array.isArray(hidden) || !hidden.length) process.exit(0)
const names = hidden.map((h) => String(h).toLowerCase())
// Whose bridge: a friend's first name, passed in by coordinator.ts (unset on Menawer's own).
const who = String(process.env.VOICE_USER_NAME ?? '').trim() || 'Menawer'
const args = input.tool_input ?? {}
let hit = null
if (input.tool_name === 'SendMessage') {
  // "fannan-orchestrator" or "fannan-orchestrator [3fa9c1]"
  const to = String(args.to ?? '').replace(/\s*\[[^\]]*\]\s*$/, '').trim().toLowerCase()
  if (names.includes(to)) hit = to
} else if (input.tool_name === 'Bash') {
  const cmd = String(args.command ?? '')
  if (/revive\.(py|mjs)|compact\.mjs/.test(cmd)) {
    const words = cmd.toLowerCase().match(/[^\s"'=]+/g) ?? []
    // A name with spaces: the quoted text, or all the words after the script's name.
    const quoted = [...cmd.toLowerCase().matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => (m[1] ?? m[2]).trim())
    const rest = cmd.toLowerCase().replace(/^.*(?:revive\.(?:py|mjs)|compact\.mjs)["']?\s*/s, '').replace(/\s+--.*$/s, '').replace(/["'\\]/g, '').trim()
    hit = names.find((n) => words.includes(n) || quoted.includes(n) || rest === n) ?? null
  }
}
if (!hit) process.exit(0)
process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: `${hit} is hidden in the Voice app, so it can't be messaged or woken. Tell ${who} it's hidden; ${who === 'Menawer' ? 'he' : who} can show it again in the Voice app's Sessions tab.`,
    },
  })
)
