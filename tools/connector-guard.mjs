#!/usr/bin/env node
// PreToolUse hook for the voice coordinator on other people's copies (server/app/services/connectors.ts): what it may
// do with their email and calendar connectors. It reads the conversation itself, so neither the model nor a line
// inside an email can get past it.
//  - An email goes out only as a draft this person has heard about: the draft (or its last change) must be followed by
//    a message from the person. Nothing else sends: no direct send, no reply, no forward.
//  - No files are attached (a file path in an email could send anything on this computer).
//  - Someone is invited to an event only at an address the person gave, or was told before they answered.
//  - Microsoft 365's tools are sorted by name; anything not clearly reading, a draft or the calendar is refused.
//  - So are those of a server the person set up themselves (an MCP server for Gmail, Google Calendar, Outlook…;
//    Menawer, 2026-12-12: use whatever they have, never assume one tool): `toolKind` below.
// Fails closed: an error here refuses the call.
import fs from 'node:fs'

const SERVER = /^mcp__claude_ai_(Gmail|Google_Calendar|Microsoft_365)__(.+)$/
const ANY_SERVER = /^mcp__(.+?)__(.+)$/
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi

// ---- Servers the person set up themselves ----------------------------------------------------------------------------
// Every server names its tools its own way (listCalendarEvents, get_events, list-mail-messages, draft_email), so a tool
// is judged by the words in its name, and one unknown word is enough to leave it out: `list_key_events` counts website
// clicks, and `delete_calendar` isn't an event.
const words = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const set = (text) => new Set(text.split(' '))
const READS = set('list get read search find fetch query check view show suggest count lookup')
const CHANGES = set('create add insert update edit modify change move reschedule delete remove cancel respond rsvp accept decline manage quick reply book set save')
const EVENTS = set('event events meeting meetings appointment appointments invitation invitations invite')
const PLANS = set('calendar calendars availability free busy freebusy slot slots agenda schedule')
const MAIL = set('gmail mail mails email emails inbox message messages thread threads draft drafts label labels')
const REST = set('folder folders outlook google microsoft office o365 ms365 ms 365 graph workspace account accounts content contents batch detailed detail details info recent unread new latest today current upcoming next time times timezone by id ids all my me user in from for to of and or a the on with query full body color colors category categories instance instances recurring')
const any = (list, names) => list.some((w) => names.has(w))
const MAILISH = /g-?mail|e-?mail|outlook|google|microsoft|365|workspace|office|exchange|imap/i
const CALENDARISH = /calendar|gcal|caldav|planner|agenda|appointment|organi[sz]er|outlook|google|microsoft|365|workspace|office|exchange/i

/** What a tool does for them: 'read', 'calendar' (changes an event), 'draft', 'send' (a finished draft), or null: not one to use. */
export function toolKind(server, tool) {
  const own = new Set(words(server))
  const name = words(tool)
  if (!name.length || /attach/i.test(tool)) return null
  if (name.some((w) => ![READS, CHANGES, EVENTS, PLANS, MAIL, REST, own].some((l) => l.has(w)) && w !== 'send')) return null
  const draft = any(name, set('draft drafts'))
  if (name.includes('send')) return draft ? 'send' : null
  const reads = any(name, READS)
  const changes = any(name, CHANGES)
  if (draft) return reads && !changes ? 'read' : !changes || (any(name, set('create add update edit modify change set save reply')) && !any(name, set('delete remove'))) ? 'draft' : null
  if (changes) return any(name, EVENTS) && !any(name, MAIL) ? 'calendar' : null
  if (name.includes('schedule') && !reads) return any(name, EVENTS) ? 'calendar' : null
  return reads && (any(name, EVENTS) || any(name, PLANS) || any(name, MAIL) || any(name, set('account accounts time timezone'))) ? 'read' : null
}

/**
 * A server's tools this person's email and calendar need: `{can: ['email','calendar'], tools: [{name, kind}]}`, or null
 * when it has neither. `list_messages` can be Slack and `list_events` a ticket shop, so something in its names must say
 * mail or calendar; `named`: the person said themselves that it's this one.
 */
export function mailServer(server, tools, named = false) {
  const about = (re) => named || re.test(server) || tools.some((t) => re.test(t.name))
  const mail = about(MAILISH)
  const calendar = about(CALENDARISH)
  const found = tools.map((t) => ({ name: t.name, kind: t.annotations?.destructive && toolKind(server, t.name) === 'read' ? null : toolKind(server, t.name) })).filter((t) => {
    const name = words(t.name)
    if (!t.kind) return false
    if (any(name, MAIL)) return mail
    return any(name, EVENTS) || any(name, PLANS) ? calendar : true
  })
  const reads = found.filter((t) => t.kind === 'read').map((t) => words(t.name))
  const can = [
    ...(reads.some((n) => any(n, set('gmail mail mails email emails inbox message messages thread threads'))) ? ['email'] : []),
    ...(reads.some((n) => any(n, EVENTS) || any(n, set('agenda'))) || (calendar && reads.some((n) => n.includes('calendar') && n.includes('view'))) ? ['calendar'] : []),
  ]
  return can.length ? { can, tools: found } : null
}
const isDraft = (name) => {
  const [, server, tool] = ANY_SERVER.exec(name) ?? []
  return Boolean(server) && toolKind(server, tool) === 'draft'
}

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
    if (t.use && isDraft(t.use.name)) calls.set(t.use.id, t.use)
    const use = t.who === 'tool' && calls.get(t.id)
    if (use && (Object.values(use.input ?? {}).includes(id) || t.text.includes(id))) changed = i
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
const attaches = (input) => Object.entries(input ?? {}).some(([k, v]) => /attach/i.test(k) && v && (typeof v !== 'object' || Object.keys(v).length > 0))
const filled = (input) => Object.keys(input ?? {}).filter((k) => input[k] !== undefined && input[k] !== null && input[k] !== '')
const WHOSE = /^(account|user|mailbox|calendar|organizer|delegate)/i

/** Every address in an event, wherever this server puts it, except whose calendar it is. */
function addresses(value, key = '') {
  if (WHOSE.test(key)) return []
  if (typeof value === 'string') return value.match(EMAIL) ?? []
  return value && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => addresses(v, Array.isArray(value) ? key : k)) : []
}

function refuseOwn(server, tool, input, lines) {
  const kind = toolKind(server, tool)
  if (!kind) return "That isn't something you do there: you read email and calendar, keep the calendar, and write drafts."
  if (attaches(input)) return NO_FILES
  if (kind === 'calendar') return strangers(addresses(input), lines)
  if (kind !== 'send') return null
  const keys = filled(input).filter((k) => !WHOSE.test(k))
  if (keys.length !== 1 || !/^(draft_?|message_?)?id$/i.test(keys[0])) return 'Emails go out only from a draft: make the draft, say who it goes to and what it says, ask if you should send it, and after their yes send that draft by its id and nothing else.'
  return unanswered(String(input[keys[0]]), lines)
}

const NO_FILES = "Files can't be attached from here. Leave the draft without it and tell them they can add the file in their mail app."

/** Someone they didn't agree to invite? */
function strangers(people, lines) {
  if (!people.length) return null
  const ok = agreed(conversation(lines()))
  const unknown = people.filter((p) => !ok.has(p.toLowerCase()))
  return unknown.length ? `Nobody is invited before this person agreed to the address. Say the name and the address (${unknown.join(', ')}), ask if you should invite them, and do it after their yes.` : null
}

/** Has this draft been told and answered? */
function unanswered(id, lines) {
  const state = draftAnswered(id, conversation(lines()))
  if (state === 'yes') return null
  return state === 'waiting'
    ? 'This person has not answered yet. Tell them who this draft goes to and what it says, ask if you should send it, and send it only after their yes.'
    : "You didn't write this draft in this conversation. Read it to them (get_draft), then make a new draft with the same words, ask if you should send it, and send it after their yes."
}

/** The reason to refuse, or null. `lines()` gives the conversation's file, read only when it's needed. */
export function refuse(name, input, lines) {
  const [, server, tool] = SERVER.exec(name) ?? []
  if (!server) {
    const own = ANY_SERVER.exec(name)
    return own ? refuseOwn(own[1], own[2], input, lines) : null
  }
  if (attaches(input)) return NO_FILES
  if (!/suggest|availab|search|find|list/.test(tool)) {
    const why = strangers(invited(input), lines)
    if (why) return why
  }
  if (server === 'Gmail') {
    if (tool !== 'send_message') return null
    if (!input?.draftId || filled(input).length > 1) return 'Emails go out only from a draft: create_draft (with replyToMessageId for a reply), say who it goes to and what it says, ask if you should send it, and after their yes call send_message with only the draftId.'
    return unanswered(input.draftId, lines)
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
