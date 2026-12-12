// Underboss's WhatsApp add-on: the connection itself (Menawer by voice, 2026-12-12; off until a person turns it on).
// A child process of the bridge (server/app/services/whatsapp.ts), which talks to it over Node's own channel: no port,
// no socket file. It joins WhatsApp as one more linked device through Baileys (unofficial, MIT), keeps the chats in a
// small database on this computer, and answers the bridge's questions about them.
//
// It never sends by itself. There is one sendMessage, inside the bridge's `send`, and the bridge asks for that only
// with a message the person has heard and agreed to. No read receipts and no "online" either: the phone keeps its
// notifications.
//
//   node daemon.mjs <folder>    holds node_modules (baileys), auth/, chats.db, files/ and whatsapp.log
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const DIR = path.resolve(process.argv[2])
const AUTH = path.join(DIR, 'auth')
const FILES = path.join(DIR, 'files')
const LOG = path.join(DIR, 'whatsapp.log')
const LINK_MS = 3 * 60_000 // how long a code is good for; WhatsApp itself ends the line about 3.5 minutes in (measured 2026-12-13)

/** One line per event, numbers hidden: this file may end up in a failure report. */
function log(...a) {
  try {
    if (fs.statSync(LOG, { throwIfNoEntry: false })?.size > 1_000_000) fs.renameSync(LOG, `${LOG}.old`)
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${a.join(' ')}`.replace(/\d{7,}/g, '#').slice(0, 400) + '\n', { mode: 0o600 })
  } catch {}
}
const words = (o) => (typeof o === 'string' ? o : (o?.err?.message ?? o?.msg ?? o?.trace ?? ''))
const quiet = { level: 'warn', child: () => quiet, trace() {}, debug() {}, info() {}, warn: (o, m) => log('warn', words(o), m ?? ''), error: (o, m) => log('error', words(o), m ?? ''), fatal: (o, m) => log('fatal', words(o), m ?? '') }

const B = await import(pathToFileURL(createRequire(path.join(DIR, 'package.json')).resolve('baileys')).href)
const { BufferJSON, DisconnectReason, getContentType, isJidGroup, jidNormalizedUser, normalizeMessageContent } = B

// ---- What's kept -------------------------------------------------------------------------------------------------
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 })
const db = new DatabaseSync(path.join(DIR, 'chats.db'))
fs.chmodSync(path.join(DIR, 'chats.db'), 0o600)
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS contacts (jid TEXT PRIMARY KEY, lid TEXT, name TEXT, notify TEXT);
  CREATE TABLE IF NOT EXISTS chats (jid TEXT PRIMARY KEY, name TEXT, is_group INTEGER, last_ts INTEGER);
  CREATE TABLE IF NOT EXISTS messages (chat TEXT, id TEXT, from_me INTEGER, sender TEXT, sender_name TEXT, ts INTEGER, type TEXT, text TEXT, raw TEXT, PRIMARY KEY (chat, id));
  CREATE INDEX IF NOT EXISTS messages_ts ON messages (ts);
  CREATE TABLE IF NOT EXISTS lid_map (lid TEXT PRIMARY KEY, pn TEXT);
`)
const none = (v) => (v === undefined || v === '' ? null : v)
const q = {
  mapLid: db.prepare('INSERT OR REPLACE INTO lid_map (lid, pn) VALUES (?, ?)'),
  pnOf: db.prepare('SELECT pn FROM lid_map WHERE lid = ?'),
  contact: db.prepare(`INSERT INTO contacts (jid, lid, name, notify) VALUES (?, ?, ?, ?) ON CONFLICT(jid) DO UPDATE SET
    lid = COALESCE(excluded.lid, lid), name = COALESCE(excluded.name, name), notify = COALESCE(excluded.notify, notify)`),
  chat: db.prepare(`INSERT INTO chats (jid, name, is_group, last_ts) VALUES (?, ?, ?, ?) ON CONFLICT(jid) DO UPDATE SET
    name = COALESCE(excluded.name, name), last_ts = MAX(COALESCE(excluded.last_ts, 0), COALESCE(last_ts, 0))`),
  message: db.prepare(`INSERT INTO messages (chat, id, from_me, sender, sender_name, ts, type, text, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chat, id) DO UPDATE SET raw = COALESCE(excluded.raw, raw)`),
}
const isPn = (j) => typeof j === 'string' && j.endsWith('@s.whatsapp.net')
const isLid = (j) => typeof j === 'string' && j.endsWith('@lid')
const num = (t) => (t == null ? null : typeof t === 'number' ? t : (t.toNumber?.() ?? Number(t)))
// WhatsApp shows some numbers as "+965∙∙∙∙∙∙94": not a name.
const realName = (s) => (s && !s.includes('∙') ? s : null)

/** WhatsApp also knows people by a hidden id (LID). Once the number is known, everything moves to the number. */
function saveLid(lid, pn) {
  if (!isLid(lid) || !isPn(pn)) return
  lid = jidNormalizedUser(lid)
  pn = jidNormalizedUser(pn)
  if (q.pnOf.get(lid)?.pn === pn) return
  q.mapLid.run(lid, pn)
  db.prepare('UPDATE OR IGNORE messages SET chat = ? WHERE chat = ?').run(pn, lid)
  db.prepare('UPDATE messages SET sender = ? WHERE sender = ?').run(pn, lid)
  const chat = db.prepare('SELECT * FROM chats WHERE jid = ?').get(lid)
  if (chat) q.chat.run(pn, chat.name, chat.is_group, chat.last_ts)
  const c = db.prepare('SELECT * FROM contacts WHERE jid = ?').get(lid)
  if (c) q.contact.run(pn, lid, c.name, c.notify)
  db.prepare('DELETE FROM chats WHERE jid = ?').run(lid)
  db.prepare('DELETE FROM contacts WHERE jid = ?').run(lid)
}
function canonical(jid, alt) {
  if (!jid) return null
  jid = jidNormalizedUser(jid)
  if (!isLid(jid)) return jid
  if (isPn(alt)) {
    saveLid(jid, alt)
    return jidNormalizedUser(alt)
  }
  return q.pnOf.get(jid)?.pn ?? jid
}
function saveContact(c) {
  const lid = isLid(c.id) ? c.id : c.lid
  const pn = isPn(c.id) ? c.id : c.phoneNumber
  if (lid && pn) saveLid(lid, pn)
  const jid = canonical(pn || c.id)
  if (jid && !isJidGroup(jid)) q.contact.run(jid, none(lid ? jidNormalizedUser(lid) : null), realName(c.name), realName(c.notify || c.verifiedName))
}

const SKIP = new Set(['protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo'])
const MEDIA = { imageMessage: 'photo', videoMessage: 'video', ptvMessage: 'video', audioMessage: 'voice message', documentMessage: 'file', stickerMessage: 'sticker' }
const OTHER = { contactMessage: 'contact', contactsArrayMessage: 'contacts', locationMessage: 'location', liveLocationMessage: 'live location', pollCreationMessage: 'poll', pollCreationMessageV3: 'poll' }
function record(msg) {
  const k = msg?.key
  if (!k?.remoteJid || msg.statusKind || k.remoteJid === 'status@broadcast' || k.remoteJid.endsWith('@newsletter')) return
  const content = normalizeMessageContent(msg.message)
  const type = content && getContentType(content)
  if (!type || SKIP.has(type)) return
  const chat = canonical(k.remoteJid, k.remoteJidAlt)
  const group = isJidGroup(chat)
  const sender = k.fromMe ? me?.jid : group ? canonical(k.participant, k.participantAlt) : chat
  const ts = num(msg.messageTimestamp) ?? Math.floor(Date.now() / 1000)
  const m = content[type] ?? {}
  const text = type === 'reactionMessage' ? `[reacted ${m.text || 'and took it back'}]` : content.conversation || m.text || m.caption || m.fileName || m.name || m.displayName || ''
  if (!k.fromMe && msg.pushName && sender) q.contact.run(sender, null, null, msg.pushName)
  q.chat.run(chat, null, group ? 1 : 0, ts)
  q.message.run(chat, k.id, k.fromMe ? 1 : 0, none(sender), none(k.fromMe ? 'me' : msg.pushName), ts, type, text, MEDIA[type] ? JSON.stringify(msg, BufferJSON.replacer) : null)
}

// ---- The connection ----------------------------------------------------------------------------------------------
let sock = null
let me = null
let state = 'starting' // starting | unlinked | linking | connecting | open | logged_out | refused
let offered = false // WhatsApp is ready to hand out a code
let linkUntil = 0
let delay = 2000
let stopped = false

const tell = (o) => process.connected && process.send(o)
function setState(s, extra = {}) {
  if (state !== s) log('state', s)
  state = s
  tell({ event: 'state', state, me, ...extra })
}
// Baileys writes a new file and moves it into place, so for a moment there may be only the older copy.
const linked = () =>
  ['creds.json', 'creds.json.bak'].some((f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(AUTH, f), 'utf8')).registered === true
    } catch {
      return false
    }
  })

/** Which WhatsApp Web version is current: the one built into Baileys gets refused (405) after a while. */
async function webVersion() {
  const file = path.join(DIR, 'web-version.json')
  for (const ask of [B.fetchLatestWaWebVersion, B.fetchLatestBaileysVersion]) {
    const r = await ask({ signal: AbortSignal.timeout(10_000) }).catch(() => null)
    if (!r?.isLatest) continue
    fs.writeFileSync(file, JSON.stringify(r.version), { mode: 0o600 })
    return r.version
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) // the last one that was right
  } catch {
    return null
  }
}
let saved = Promise.resolve() // the login being written: the next connection waits for it

async function connect() {
  if (stopped) return
  await saved
  const { state: auth, saveCreds } = await B.useMultiFileAuthState(AUTH)
  if (!auth.creds.registered && Date.now() > linkUntil) return setState('unlinked')
  setState(auth.creds.registered ? 'connecting' : 'linking')
  const version = await webVersion()
  if (stopped) return
  // qrTimeout: Baileys gives up after 6 of these, also on a typed code; at its usual 160 s the code died before its time.
  const s = B.makeWASocket({ auth, ...(version ? { version } : {}), qrTimeout: 40_000, logger: quiet, browser: B.Browsers.macOS('Chrome'), markOnlineOnConnect: false, syncFullHistory: false, getMessage: async () => undefined })
  sock = s
  offered = false
  s.ev.on('creds.update', () => (saved = saved.then(saveCreds).catch((e) => log('login not saved:', e.message))))
  s.ev.on('connection.update', (u) => {
    if (sock !== s) return
    if (u.qr) offered = true
    if (u.connection === 'open') opened(s)
    if (u.connection === 'close') closed(u.lastDisconnect?.error?.output?.statusCode, auth.creds.registered)
  })
  s.ev.on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings }) => {
    log('history', messages?.length ?? 0, 'messages')
    db.exec('BEGIN')
    try {
      for (const m of lidPnMappings ?? []) saveLid(m.lid, m.pn)
      for (const c of contacts ?? []) saveContact(c)
      for (const c of chats ?? []) {
        const jid = canonical(c.id)
        if (jid && jid !== 'status@broadcast') q.chat.run(jid, none(isJidGroup(jid) ? c.name : null), isJidGroup(jid) ? 1 : 0, none(num(c.conversationTimestamp)))
      }
      for (const m of messages ?? []) record(m)
    } finally {
      db.exec('COMMIT')
    }
  })
  s.ev.on('lid-mapping.update', (m) => saveLid(m.lid, m.pn))
  s.ev.on('contacts.upsert', (l) => l.forEach(saveContact))
  s.ev.on('contacts.update', (l) => l.forEach((c) => c.id && saveContact(c)))
  for (const e of ['groups.upsert', 'groups.update']) s.ev.on(e, (l) => l.forEach((g) => g.subject && q.chat.run(g.id, g.subject, 1, null)))
  s.ev.on('messages.upsert', ({ messages }) => messages.forEach(record)) // kept, never answered
}

function opened(s) {
  delay = 2000
  me = { jid: jidNormalizedUser(s.user.id), name: s.user.name ?? null }
  if (s.user.lid) saveLid(s.user.lid, me.jid)
  setState('open')
  s.groupFetchAllParticipating?.()
    .then((all) => Object.values(all).forEach((g) => q.chat.run(g.id, none(g.subject), 1, null)))
    .catch((e) => log('groups:', e.message))
  // The address book comes in collections; ask again for any that never arrived.
  const missing = (B.ALL_WA_PATCH_NAMES ?? []).filter((c) => !fs.existsSync(path.join(AUTH, `app-state-sync-version-${c}.json`)))
  if (missing.length) setTimeout(() => sock === s && s.resyncAppState?.(missing, false).catch((e) => log('names:', e.message)), 5000)
}

function closed(code, wasLinked) {
  sock = null
  offered = false
  if (stopped) return
  log('closed', code ?? '')
  if (code === DisconnectReason.loggedOut && wasLinked) return setState('logged_out')
  if (code === DisconnectReason.forbidden) return setState('refused')
  // Right after the code is typed WhatsApp asks for a new connection (515). Any other end before that: the code is dead.
  if (!wasLinked && !linked() && code !== DisconnectReason.restartRequired) return setState('unlinked', { why: 'code_expired' })
  setState('connecting')
  setTimeout(() => connect().catch(failed), code === DisconnectReason.restartRequired ? 200 : delay)
  delay = Math.min(delay * 2, 60_000)
}
function failed(e) {
  log('connect failed:', e.message)
  if (linked() && !stopped) setTimeout(() => connect().catch(failed), (delay = Math.min(delay * 2, 60_000)))
  else setState('unlinked', Date.now() < linkUntil ? { why: 'no_connection' } : {}) // a login that can't be read is no login
}

/** A code the person types on their phone (WhatsApp › Linked devices › Link with phone number instead). */
async function link({ number }) {
  if (state === 'open') return { already: true }
  const old = sock
  sock = null
  old?.end?.(undefined)
  fs.rmSync(AUTH, { recursive: true, force: true }) // a code belongs to one connection: always a fresh one
  linkUntil = Date.now() + LINK_MS
  await connect()
  const until = Date.now() + 30_000
  while (!offered && Date.now() < until) {
    if (!sock) throw new Error("Couldn't reach WhatsApp. Check the internet connection and try again.")
    await new Promise((r) => setTimeout(r, 200))
  }
  if (!offered) throw new Error("WhatsApp didn't answer in time. Try again in a minute.")
  const code = await sock.requestPairingCode(number).catch((e) => {
    log('no code:', e.message)
    if (/rate|limit|too many/i.test(e.message)) throw new Error('WhatsApp says there were too many tries. Wait an hour, then ask for a new code.')
    if (e.data) throw new Error("WhatsApp didn't give a code for this number. Check the number, and that WhatsApp works on that phone.")
    throw new Error("WhatsApp didn't answer in time. Try again in a minute.")
  })
  linkUntil = Date.now() + LINK_MS
  return { code, until: linkUntil }
}

// ---- Questions about the chats -----------------------------------------------------------------------------------
const phone = (jid) => (isPn(jid) ? `+${jid.split('@')[0]}` : null)
function nameOf(jid) {
  if (me && jid === me.jid) return 'Me (note to self)'
  const c = db.prepare('SELECT name FROM chats WHERE jid = ?').get(jid)?.name
  if (c) return c
  const p = db.prepare('SELECT name, notify FROM contacts WHERE jid = ?').get(jid)
  return p?.name || p?.notify || null
}
const when = (ts) => {
  const d = new Date(ts * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
const row = (m) => {
  const kind = MEDIA[m.type] ?? OTHER[m.type]
  return { at: when(m.ts), from: m.from_me ? 'me' : nameOf(m.sender) || m.sender_name || phone(m.sender) || 'unknown', ...(kind ? { kind } : {}), text: m.text ?? '' }
}
const asMatch = (jid, label) => ({ jid, name: nameOf(jid) ?? label ?? null, phone: phone(jid), group: Boolean(isJidGroup(jid)) })
const needSocket = () => {
  if (!sock || state !== 'open') throw new Error('WhatsApp is not connected right now. It reconnects by itself; try again in a minute.')
}

/** Who they mean: a phone number, or part of a name. One clear match, several to choose from, or none. */
async function resolve(who) {
  const to = String(who ?? '').trim()
  if (!to) throw new Error('Say who.')
  if (/^(me|myself|note to self)$/i.test(to) && me) return { match: asMatch(me.jid) }
  const digits = to.replace(/[\s\-().]/g, '').replace(/^00/, '+')
  if (/^\+?\d{6,15}$/.test(digits)) {
    const n = digits.replace('+', '')
    // A number they've written to before, with or without its country code.
    const known = db.prepare("SELECT jid FROM contacts WHERE jid LIKE ? UNION SELECT jid FROM chats WHERE jid LIKE ?").all(...Array(2).fill(`${digits.startsWith('+') ? '' : '%'}${n}@s.whatsapp.net`))
    if (known.length === 1) return { match: asMatch(known[0].jid) }
    if (known.length) return { candidates: known.slice(0, 8).map((r) => asMatch(r.jid)) }
    if (!digits.startsWith('+')) return { none: `No chat with that number. Give it with its country code, starting with +.` }
    needSocket()
    const [r] = (await sock.onWhatsApp(n)) ?? []
    return r?.exists ? { match: asMatch(canonical(r.jid)) } : { none: `+${n} is not on WhatsApp.` }
  }
  const needle = to.toLowerCase()
  const score = (l) => (l === needle ? 3 : l.startsWith(needle) ? 2 : l.includes(needle) ? 1 : 0)
  const best = new Map()
  for (const r of db.prepare(`SELECT jid, name AS label, 1 AS saved FROM contacts WHERE name IS NOT NULL
      UNION ALL SELECT jid, notify, 0 FROM contacts WHERE notify IS NOT NULL
      UNION ALL SELECT jid, name, 1 FROM chats WHERE is_group = 1 AND name IS NOT NULL`).all()) {
    const s = score(r.label.toLowerCase())
    if (s && (best.get(r.jid)?.s ?? 0) < s * 2 + r.saved) best.set(r.jid, { s: s * 2 + r.saved, label: r.label })
  }
  const ranked = [...best].sort((a, b) => b[1].s - a[1].s)
  if (!ranked.length) return { none: `No contact or group called "${to}".` }
  const top = ranked.filter((r) => r[1].s === ranked[0][1].s)
  // Two people called Sara are two people: never pick one.
  if (top.length === 1 && (ranked.length === 1 || top[0][1].s >= 6)) return { match: asMatch(top[0][0], top[0][1].label) }
  return { candidates: ranked.slice(0, 8).map(([jid, r]) => asMatch(jid, r.label)) }
}
const clamp = (n, lo, hi, d) => Math.min(hi, Math.max(lo, Math.round(Number(n) || d)))
const last = db.prepare('SELECT * FROM messages WHERE chat = ? ORDER BY ts DESC LIMIT 1')

const ops = {
  status: () => ({ state, me, chats: db.prepare('SELECT COUNT(*) n FROM chats WHERE last_ts IS NOT NULL').get().n, messages: db.prepare('SELECT COUNT(*) n FROM messages').get().n }),
  link,
  resolve: ({ who }) => resolve(who),
  chats({ words, limit }) {
    const w = String(words ?? '').toLowerCase()
    const out = []
    for (const c of db.prepare('SELECT * FROM chats WHERE last_ts IS NOT NULL ORDER BY last_ts DESC').all()) {
      const m = asMatch(c.jid)
      if (w && !`${m.name ?? ''} ${m.phone ?? ''}`.toLowerCase().includes(w)) continue
      const l = last.get(c.jid)
      out.push({ name: m.name ?? m.phone ?? 'unknown', phone: m.phone, group: m.group, last: l ? row(l) : null })
      if (out.length >= clamp(limit, 1, 50, 15)) break
    }
    return { chats: out }
  },
  async read({ who, limit }) {
    const r = await resolve(who)
    if (!r.match) return r
    const rows = db.prepare('SELECT * FROM messages WHERE chat = ? ORDER BY ts DESC LIMIT ?').all(r.match.jid, clamp(limit, 1, 100, 20))
    return { chat: r.match.name ?? r.match.phone, messages: rows.reverse().map(row) }
  },
  recent({ hours, limit }) {
    const since = Math.floor(Date.now() / 1000) - clamp(hours, 1, 24 * 14, 24) * 3600
    const rows = db.prepare('SELECT * FROM messages WHERE ts >= ? AND from_me = 0 ORDER BY ts DESC LIMIT ?').all(since, clamp(limit, 1, 100, 40))
    return { messages: rows.reverse().map((m) => ({ chat: nameOf(m.chat) ?? phone(m.chat) ?? 'unknown', ...row(m) })) }
  },
  async find({ words, who, limit }) {
    const w = String(words ?? '').trim()
    if (!w) throw new Error('Say which words to look for.')
    const r = who ? await resolve(who) : null
    if (r && !r.match) return r
    const rows = db.prepare(`SELECT * FROM messages WHERE text LIKE ? ESCAPE '\\' ${r ? 'AND chat = ?' : ''} ORDER BY ts DESC LIMIT ?`)
      .all(`%${w.replace(/[\\%_]/g, '\\$&')}%`, ...(r ? [r.match.jid] : []), clamp(limit, 1, 50, 20))
    return { messages: rows.reverse().map((m) => ({ chat: nameOf(m.chat) ?? phone(m.chat) ?? 'unknown', ...row(m) })) }
  },
  async files({ who, limit }) {
    const r = await resolve(who)
    if (!r.match) return r
    needSocket()
    const rows = db.prepare(`SELECT * FROM messages WHERE chat = ? AND raw IS NOT NULL ORDER BY ts DESC LIMIT ?`).all(r.match.jid, clamp(limit, 1, 10, 1))
    const files = []
    const failed = []
    fs.mkdirSync(FILES, { recursive: true, mode: 0o700 })
    for (const m of rows.reverse()) {
      const msg = JSON.parse(m.raw, BufferJSON.reviver)
      const content = normalizeMessageContent(msg.message)
      const media = content[getContentType(content)] ?? {}
      try {
        const data = await B.downloadMediaMessage(msg, 'buffer', {}, { logger: quiet, reuploadRequest: sock.updateMediaMessage })
        const ext = path.extname(media.fileName ?? '') || `.${(media.mimetype ?? 'application/bin').split(';')[0].split('/')[1].replace('jpeg', 'jpg').replace('quicktime', 'mov')}`
        const base = path.basename(media.fileName ?? '', path.extname(media.fileName ?? '')).replace(/[^\p{L}\p{N} ._-]/gu, '_').slice(0, 80) || MEDIA[m.type].replace(' ', '-')
        const file = path.join(FILES, `${base}-${m.id.replace(/\W/g, '').slice(-8)}${ext.replace(/[^\w.]/g, '')}`)
        fs.writeFileSync(file, data, { mode: 0o600 })
        files.push({ ...row(m), path: file })
      } catch (e) {
        log('file:', e.message)
        failed.push({ ...row(m), error: "WhatsApp doesn't have this file any more, or the phone is offline." })
      }
    }
    return { chat: r.match.name ?? r.match.phone, files, ...(failed.length ? { failed } : {}) }
  },
  knows: ({ jid }) => ({ written: Boolean(db.prepare('SELECT 1 FROM messages WHERE chat = ? AND from_me = 1 LIMIT 1').get(jid)), messages: db.prepare('SELECT COUNT(*) n FROM messages WHERE chat = ?').get(jid).n }),
  async send({ jid, text }) {
    needSocket()
    const sent = await sock.sendMessage(String(jid), { text: String(text) })
    record(sent)
    log('sent', String(text).length, 'characters')
    return { id: sent?.key?.id ?? null }
  },
  async leave() {
    stopped = true
    if (sock && state === 'open') await Promise.race([sock.logout(), new Promise((r) => setTimeout(r, 8000))]).catch((e) => log('leave:', e.message))
    sock?.end?.(undefined)
    db.close()
    setTimeout(() => process.exit(0), 50)
    return { left: true }
  },
}

process.on('message', async ({ id, op, args }) => {
  try {
    if (!Object.hasOwn(ops, op)) throw new Error(`Unknown: ${op}`)
    tell({ id, ok: true, result: await ops[op](args ?? {}) })
  } catch (e) {
    log(op, 'failed:', e.message)
    tell({ id, ok: false, error: e.message })
  }
})
const quit = () => {
  stopped = true
  sock?.end?.(undefined)
  process.exit(0)
}
process.on('disconnect', quit) // the bridge is gone
process.on('SIGTERM', quit)
process.on('unhandledRejection', (e) => log('unhandled:', e?.message ?? e))
tell({ event: 'ready' })
connect().catch(failed)
