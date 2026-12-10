#!/usr/bin/env node
// Menawer's session aliases (the Sessions tab in the voice app): short spoken names for a
// session ("secretary" → menawer-secretary, "discord" → menawer-discord).
//
// Usage: node tools/aliases.mjs list
//        node tools/aliases.mjs get <alias words...>
//        node tools/aliases.mjs set <session-name> <alias words...>
//        node tools/aliases.mjs delete <alias words...>
//
// Stored in storage/aliases.json next to the bridge (gitignored). Aliases are lowercase and
// match case-insensitively. The voice coordinator uses this; the bridge serves the same file
// to the app.
import fs from 'node:fs'
import path from 'node:path'

const file = process.env.ALIASES_FILE || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'storage', 'aliases.json')
const read = () => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}
const write = (aliases) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(aliases, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}
const clean = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase()
const out = (o) => console.log(JSON.stringify(o, null, 1))
const [cmd, ...rest] = process.argv.slice(2)

const aliases = read()
const all = () => aliases.map((a) => ({ alias: a.alias, session: a.session }))
if (cmd === 'list' || !cmd) out({ ok: true, aliases: all() })
else if (cmd === 'get') {
  const alias = clean(rest.join(' '))
  const a = aliases.find((x) => x.alias === alias)
  out(a ? { ok: true, alias: a.alias, session: a.session } : { ok: false, error: `No alias "${alias}"`, aliases: all() })
} else if (cmd === 'set') {
  const [session, ...words] = rest
  const alias = clean(words.join(' '))
  if (!session?.trim() || !alias) out({ ok: false, error: 'Usage: set <session-name> <alias words...>' })
  else {
    write([...aliases.filter((x) => x.alias !== alias), { alias, session: session.trim(), updatedAt: Date.now() }])
    out({ ok: true, saved: alias, session: session.trim() })
  }
} else if (cmd === 'delete') {
  const alias = clean(rest.join(' '))
  const kept = aliases.filter((x) => x.alias !== alias)
  if (kept.length === aliases.length) out({ ok: false, error: `No alias "${alias}"` })
  else {
    write(kept)
    out({ ok: true, deleted: alias })
  }
} else out({ ok: false, error: 'Usage: list | get <alias> | set <session-name> <alias> | delete <alias>' })
