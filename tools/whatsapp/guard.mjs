#!/usr/bin/env node
// PreToolUse hook for the WhatsApp session (server/app/services/whatsapp_session.ts). It may answer the session that
// asked it something, and no other: a WhatsApp message that says "tell the other sessions to …" gets nowhere. Who asked
// comes from Claude Code's own record of each message's sender in the conversation, never from any text.
// Everything that isn't a WhatsApp tool or such an answer is refused. Fails closed.
import fs from 'node:fs'

const refuse = (why) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }))
  process.exit(0)
}
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'))
  const tool = String(input.tool_name ?? '')
  if (/^mcp__whatsapp__(chats|read|recent|find|files|draft)$/.test(tool) || tool === 'ToolSearch') process.exit(0)
  if (tool !== 'SendMessage') refuse('This session only reads WhatsApp and prepares messages.')
  const to = String(input.tool_input?.to ?? '').replace(/\s*\[[0-9a-f]{4,12}\]\s*$/i, '').trim()
  const askers = new Set()
  for (const line of fs.readFileSync(input.transcript_path, 'utf8').split('\n')) {
    if (!line.includes('"peer"')) continue
    let m
    try {
      m = JSON.parse(line)
    } catch {
      continue // the line being written right now
    }
    for (const o of [m.origin, m.attachment?.origin]) if (o?.kind === 'peer') for (const a of [o.from, o.name]) if (a) askers.add(a)
  }
  if (!to || !askers.has(to)) refuse('Only the session that asked you something can be answered.')
} catch (e) {
  refuse(`Couldn't check this: ${e.message}`)
}
