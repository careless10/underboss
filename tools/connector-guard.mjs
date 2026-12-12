#!/usr/bin/env node
// PreToolUse hook for the voice coordinator on other people's copies (server/app/services/connectors.ts): what it may
// do with their email and calendar connectors. It reads the conversation itself, so neither the model nor a line
// inside an email can get past it.
//  - An email goes out only as a draft this person has heard about: the draft (or its last change) must be followed by
//    a message from the person. Nothing else sends: no direct send, no reply, no forward.
//  - No files are attached (a file path in an email could send anything on this computer).
//  - Someone is invited to an event only at an address the person gave, or was told before they answered.
//  - Microsoft 365's tools are sorted by name; anything not clearly reading, a draft or the calendar is refused.
// Fails closed: an error here refuses the call.
import fs from 'node:fs'

const SERVER = /^mcp__claude_ai_(Gmail|Google_Calendar|Microsoft_365)__(.+)$/
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi

/** Their own words; not a session's message, the bridge's notes, a compaction or a tool result. */
const theirs = (text, origin) => !origin && !/^\s*(<|\/compact|\[bridge note\])/.test(text)

/** The conversation as [{who: 'person' | 'assistant' | 'tool', text, id?, use?}], oldest first. */
export function conversation(lines) {
  const out = []
  for (const line of lines) {
    let m
    try {
      m = JSON.parse(line)
    } catch {
      continue
    }
    if (m.isSidechain) continue
    if (m.type === 'attachment') {
      // Said while the coordinator was still working.
      const a = m.attachment
      if (a?.type === 'queued_command' && !a.isMeta && typeof a.prompt === 'string' && theirs(a.prompt, a.origin)) out.push({ who: 'person', text: a.prompt })
      continue
    }
    const content = m.message?.content
    if (m.type === 'user') {
      if (typeof content === 'string') {
        if (!m.isMeta && !m.isCompactSummary && theirs(content, m.origin)) out.push({ who: 'person', text: content })
      } else
        for (const b of content ?? []) {
          if (b.type === 'tool_result') out.push({ who: 'tool', id: b.tool_use_id, text: typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '') })
          else if (b.type === 'text' && !m.isMeta && !m.isCompactSummary && theirs(b.text, m.origin)) out.push({ who: 'person', text: b.text })
        }
    } else if (m.type === 'assistant')
      for (const b of content ?? []) {
        if (b.type === 'text') out.push({ who: 'assistant', text: b.text })
        else if (b.type === 'tool_use') out.push({ who: 'assistant', text: '', use: b })
      }
  }
  return out
}

/** Was this draft made or changed, then told, then answered by the person? */
function draftAnswered(id, talk) {
  let changed = -1
  const calls = new Map()
  talk.forEach((t, i) => {
    if (t.use && /__(create|update)_draft$/.test(t.use.name)) calls.set(t.use.id, t.use)
    const use = t.who === 'tool' && calls.get(t.id)
    if (use && (use.input?.draftId === id || t.text.includes(id))) changed = i
  })
  if (changed < 0) return 'unknown'
  const told = talk.findIndex((t, i) => i > changed && t.who === 'assistant' && t.text.trim())
  return told > 0 && talk.slice(told).some((t) => t.who === 'person') ? 'yes' : 'waiting'
}

/** Addresses the person said themselves, or heard in a reply before their latest message. */
function agreed(talk) {
  const last = talk.findLastIndex((t) => t.who === 'person')
  return new Set(talk.filter((t, i) => i <= last && !t.use && t.who !== 'tool').flatMap((t) => t.text.match(EMAIL) ?? []).map((e) => e.toLowerCase()))
}

const invited = (value, key = '') => {
  if (typeof value === 'string') return /attendee|invitee|participant|guest/i.test(key) && !/removed/i.test(key) ? (value.match(EMAIL) ?? []) : []
  if (Array.isArray(value)) return value.flatMap((v) => invited(v, key))
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => invited(v, /attendee|invitee|participant|guest/i.test(key) ? key : k))
  return []
}
const attaches = (input) => Array.isArray(input?.attachments) && input.attachments.length > 0

/** The reason to refuse, or null. `lines()` gives the conversation's file, read only when it's needed. */
export function refuse(name, input, lines) {
  const [, server, tool] = SERVER.exec(name) ?? []
  if (!server) return null
  if (attaches(input) || input?.addedAttachments?.length) return "Files can't be attached from here. Leave the draft without it and tell them they can add the file in their mail app."
  const people = invited(input)
  if (people.length && !/suggest|availab|search|find|list/.test(tool)) {
    const ok = agreed(conversation(lines()))
    const unknown = people.filter((p) => !ok.has(p.toLowerCase()))
    if (unknown.length) return `Nobody is invited before this person agreed to the address. Say the name and the address (${unknown.join(', ')}), ask if you should invite them, and do it after their yes.`
  }
  if (server === 'Gmail') {
    if (tool !== 'send_message') return null
    const only = Object.keys(input ?? {}).filter((k) => input[k] !== undefined && input[k] !== null && input[k] !== '')
    if (!input?.draftId || only.length > 1) return 'Emails go out only from a draft: create_draft (with replyToMessageId for a reply), say who it goes to and what it says, ask if you should send it, and after their yes call send_message with only the draftId.'
    const state = draftAnswered(input.draftId, conversation(lines()))
    if (state === 'yes') return null
    return state === 'waiting'
      ? 'This person has not answered yet. Tell them who this draft goes to and what it says, ask if you should send it, and send it only after their yes.'
      : "You didn't write this draft in this conversation. Read it to them (get_draft), then make a new draft with the same words, ask if you should send it, and send it after their yes."
  }
  if (server === 'Microsoft_365') {
    const t = tool.toLowerCase()
    if (/authenticat/.test(t)) return "Outlook isn't connected. Run the connectors tool in your instructions and tell them where to connect it."
    if (/send|forward|reply|post/.test(t) && !/draft/.test(t)) return "From Outlook you can only leave a draft: make one and say it waits in their Outlook drafts."
    if (/send/.test(t)) return "From Outlook you can only leave a draft: say it waits in their Outlook drafts."
    const changes = /create|update|delete|cancel|move|set|add|remove|write|upload|copy|rename|share|respond|accept|decline|edit/.test(t)
    if (!changes && /search|find|get|list|read|fetch|availab/.test(t)) return null
    if (/event|calendar|meeting/.test(t)) return null
    if (/draft/.test(t) && !/delete/.test(t)) return null
    return "That isn't something you do in their Microsoft account: you read email and calendar, keep the calendar, and write drafts."
  }
  return null
}

if (process.argv[1]?.endsWith('connector-guard.mjs')) {
  let reason
  try {
    const call = JSON.parse(fs.readFileSync(0, 'utf8'))
    reason = refuse(call.tool_name, call.tool_input ?? {}, () => {
      // The end of the conversation is enough: a draft from further back is simply made again.
      const fd = fs.openSync(call.transcript_path, 'r')
      const size = fs.fstatSync(fd).size
      const length = Math.min(size, 6_000_000)
      const buf = Buffer.alloc(length)
      fs.readSync(fd, buf, 0, length, size - length)
      fs.closeSync(fd)
      return buf.toString('utf8').split('\n')
    })
  } catch (e) {
    reason = `This couldn't be checked (${String(e?.message ?? e).slice(0, 120)}), so it wasn't done. Tell them in one sentence.`
  }
  if (reason) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }))
}
