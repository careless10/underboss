#!/usr/bin/env node
// PreToolUse hook of the voice coordinator (wired in server/app/services/coordinator.ts), for SendMessage and Bash:
//  1. A session hidden in the app's Sessions screen (storage/hidden-sessions.json) can't be messaged, woken or compacted.
//  2. SendMessage: whatever name the helper wrote becomes the chat's real address (chat-names.mjs), so a dot, an emoji,
//     Arabic, a nickname, a rename or a second chat with the same name can't make a message miss.
// Two that fit, or a closed one: nothing is sent and the helper is told what to do (the text starts with NOT_SENT, which
// the bridge knows isn't a failure). Its own errors never stop a message: then it goes out as the helper wrote it.
import fs from 'node:fs'
import path from 'node:path'
import { addressOf, asChats, listAgents, nameKey, pointer, readAliases, readBook, readHidden, resolveChat, splitAddress } from './chat-names.mjs'

const NOT_SENT = 'Nothing was sent yet:'
const say = (o) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...o } }))
  process.exit(0)
}
const deny = (permissionDecisionReason) => say({ permissionDecision: 'deny', permissionDecisionReason })

let input = {}
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'))
} catch {
  process.exit(0)
}
// Whose bridge: a friend's first name, passed in by coordinator.ts (unset on Menawer's own).
const who = String(process.env.VOICE_USER_NAME ?? '').trim() || 'Menawer'
const args = input.tool_input ?? {}
const hidden = new Set(readHidden().map(nameKey))
const refuse = (name) =>
  deny(`${name} is hidden in the Voice app, so it can't be messaged or woken. Tell ${who} it's hidden; ${who === 'Menawer' ? 'he' : who} can show it again in the Voice app's Sessions tab.`)

if (input.tool_name === 'Bash') {
  const after = String(args.command ?? '').split(/(?:revive\.(?:py|mjs)|compact\.mjs)["']?/).slice(1).join(' ')
  if (!after || !hidden.size) process.exit(0)
  const quoted = [...after.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2])
  const rest = after.replace(/\s--.*$/s, '').replace(/["'\\]/g, '')
  const hit = [rest, ...quoted, ...(after.match(/[^\s"'=]+/g) ?? [])].find((n) => n.trim() && hidden.has(nameKey(n)))
  if (hit) refuse(hit.trim())
  process.exit(0)
}
if (input.tool_name !== 'SendMessage') process.exit(0)

const to = String(args.to ?? '').trim()
const { name, ref } = splitAddress(to)
if (!to || to === 'main') process.exit(0)

let chats
try {
  // Itself isn't one it can mean.
  chats = asChats(await listAgents(8000)).filter((c) => c.sessionId !== input.session_id)
} catch {
  if (hidden.has(nameKey(name))) refuse(name)
  process.exit(0)
}
const live = chats.filter((c) => c.live)

// A reply to a message that came in: already an address.
if (/^uds:/i.test(to)) {
  const it = live.find((c) => c.inbox && to.slice(4) === c.inbox)
  if (it && hidden.has(nameKey(it.name))) refuse(it.name)
  process.exit(0)
}

const coordinator = process.env.COORDINATOR_NAME || 'voice-coordinator'
const found = resolveChat(to, chats.filter((c) => c.name !== coordinator), { aliases: readAliases(), book: readBook() })
const send = (address) => {
  if (address === to) process.exit(0)
  say({ permissionDecision: 'allow', updatedInput: { ...args, to: address } })
}

// The newest ListAgents answer: what a mark ("[3fa9c1]") stood for, and the sessions on other computers, which Claude's
// own list here doesn't have.
const listed = fromListing(input.transcript_path)
const marked = ref && listed.find((l) => l.ref === ref)
const away = listed.filter((l) => l.away && nameKey(l.name) === nameKey(name))
const sendListed = (l) => {
  if (hidden.has(nameKey(l.name))) refuse(l.name)
  send(`${l.name} [${l.ref}]`)
}
if (marked?.away) sendListed(marked)
if (found.kind === 'one') {
  const { chat } = found
  if (hidden.has(nameKey(chat.name))) refuse(chat.name)
  if (chat.live) send(addressOf(chat, live))
  if (away.length === 1) sendListed(away[0])
  deny(`${NOT_SENT} "${chat.name}" is closed. Wake it first, with exactly this name: ${chat.name}. Then send this again.`)
}
if (marked) sendListed(marked)
if (found.kind === 'many') {
  const open = found.chats.filter((c) => !hidden.has(nameKey(c.name)))
  if (!open.length) refuse(name)
  if (open.length === 1 && open[0].live) send(addressOf(open[0], live))
  if (!open.some((c) => c.live)) deny(`${NOT_SENT} ${open.length} closed chats are called "${name}". Ask ${who} which one, by its folder, and wake that one first:\n${lines(open)}`)
  deny(`${NOT_SENT} ${open.length} running chats are called "${name}". Ask ${who} which one is meant (say how they differ: the mark in the name, the folder, what it is doing), then send this again with \`to\` set to its line here, exactly as written:\n${lines(open)}`)
}
if (hidden.has(nameKey(name))) refuse(name)
if (away.length === 1) sendListed(away[0])
// A chat of the Claude app that isn't running: no list has it (other people's computers; desktop-chats.mjs).
if (process.env.VOICE_USER_NAME && name) {
  let closed = []
  try {
    const { closedChats, readWoken } = await import('./desktop-chats.mjs')
    const { copies, known } = readWoken()
    closed = closedChats({ running: live.map((c) => c.sessionId), ignore: copies, known }).filter((c) => nameKey(c.name) === nameKey(name))
  } catch {}
  if (closed.length) deny(`${NOT_SENT} "${closed[0].name}" is closed. Wake it first, with exactly this name: ${closed[0].name}. Then send this again.`)
}
process.exit(0)

function lines(list) {
  return list.slice(0, 6).map((c) => `- ${pointer(c)} (folder ${c.folder ? path.basename(c.folder.replaceAll('\\', '/')) : 'unknown'}${c.status ? `, ${c.status}` : ''})`).join('\n')
}
/** The newest ListAgents answer in this conversation: [{ name, ref, away }]; away = not on this computer. */
function fromListing(file) {
  try {
    const size = fs.statSync(file).size
    const buf = Buffer.alloc(Math.min(size, 1024 * 1024))
    const fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, buf.length, size - buf.length)
    fs.closeSync(fd)
    const text = buf.toString('utf8')
    const from = text.lastIndexOf('Peer sessions (')
    if (from < 0) return []
    const answer = text.slice(from, text.indexOf('\n', from) < 0 ? undefined : text.indexOf('\n', from))
    return [...answer.matchAll(/\\n\s*(.+?) \[([0-9a-f]{4,12})\]\s+·\s+(remote control|cloud)?/gi)].map((m) => ({ name: JSON.parse(`"${m[1]}"`), ref: m[2], away: Boolean(m[3]) }))
  } catch {
    return []
  }
}
