// The WhatsApp session's only tools (Underboss's WhatsApp add-on): read the chats, and prepare a message. Nothing here
// sends; that takes the person's yes, and the bridge holds that lock (server/app/services/whatsapp.ts). A small MCP
// server over stdin/stdout, started by the session itself; it asks the bridge with the session's own token, which the
// bridge accepts for these questions alone.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { bridgeUrl } from '../../bin/port.mjs'

const who = { type: 'string', description: "A contact's or group's name (or part of it), or a phone number with its country code." }
const count = (what) => ({ type: 'integer', description: `How many ${what}.` })
export const TOOLS = [
  { name: 'chats', description: 'Their chats, newest first, each with its last message.', props: { words: { type: 'string', description: 'Only chats whose name or number contains this.' }, limit: count('chats (default 15, at most 50)') } },
  { name: 'read', description: 'The latest messages of one chat, oldest first.', props: { who, limit: count('messages (default 20, at most 100)') }, required: ['who'] },
  { name: 'recent', description: 'Messages received lately in every chat.', props: { hours: { type: 'integer', description: 'How far back (default 24).' }, limit: count('messages (default 40, at most 100)') } },
  { name: 'find', description: 'Messages that contain these words, in all chats or one.', props: { words: { type: 'string' }, who, limit: count('messages (default 20, at most 50)') }, required: ['words'] },
  { name: 'files', description: 'Saves the latest photos, videos, voice messages or files of one chat on this computer and gives their paths.', props: { who, limit: count('files (default 1, at most 10)') }, required: ['who'] },
  { name: 'draft', description: 'Prepares a text message to one person or group. It is NOT sent: the answer has a draft id to hand to whoever asked, and it goes out only after this person hears it and says yes.', props: { who, text: { type: 'string', description: 'The exact message, word for word as it should arrive.' } }, required: ['who', 'text'] },
]

async function ask(op, args) {
  const token = fs.readFileSync(process.env.WHATSAPP_TOKEN_FILE, 'utf8').trim()
  const res = await fetch(bridgeUrl('/local/whatsapp/chats'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-whatsapp-token': token },
    body: JSON.stringify({ op, args }),
    signal: AbortSignal.timeout(90_000),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error ?? `Refused (${res.status})`)
  return body
}

const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
async function handle(m) {
  if (m.method === 'initialize') return reply(m.id, { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'whatsapp', version: '1' } })
  if (m.method === 'ping') return reply(m.id, {})
  if (m.method === 'tools/list')
    return reply(m.id, { tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object', properties: t.props, required: t.required ?? [], additionalProperties: false } })) })
  if (m.method === 'tools/call') {
    try {
      if (!TOOLS.some((t) => t.name === m.params?.name)) throw new Error('No such tool')
      const out = await ask(m.params.name, m.params.arguments ?? {})
      return reply(m.id, { content: [{ type: 'text', text: JSON.stringify(out) }] })
    } catch (e) {
      return reply(m.id, { isError: true, content: [{ type: 'text', text: e.name === 'TimeoutError' ? "WhatsApp didn't answer in time." : e.cause ? "Underboss isn't answering right now." : e.message }] })
    }
  }
  if (m.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Not supported' } }) + '\n')
}
if (process.argv[1] && path.basename(process.argv[1]) === 'mcp.mjs')
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    try {
      void handle(JSON.parse(line))
    } catch {}
  })
