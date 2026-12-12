#!/usr/bin/env node
// Who this computer's person is: what to call them, the languages they speak, their background. Three short facts the
// voice coordinator saves after its first-time questions (2026-12-12); server/app/services/profile.ts reads them for
// everything that listens, writes or speaks. Menawer's own bridge doesn't use it.
//
// Usage: node tools/profile.mjs show
//        node tools/profile.mjs save [--name "Sara"] [--languages en-US,ar-KW] [--background "Teacher, new to coding"]
//        node tools/profile.mjs skip          they don't want the questions
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const file = process.env.PROFILE_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'storage', 'profile.json')
const out = (o) => console.log(JSON.stringify(o, null, 1))
const read = () => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}
const write = (p) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}
const line = (s, max) => String(s).replace(/[\r\n`<>[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
/** 'en_us' → 'en-US'; null for anything that isn't a language code. */
const code = (s) => {
  try {
    const l = new Intl.Locale(s.trim().replaceAll('_', '-'))
    if (!/^[a-z]{2,3}$/.test(l.language) || new Intl.DisplayNames(['en'], { type: 'language' }).of(l.language) === l.language) return null
    return l.region ? `${l.language}-${l.region}` : l.language
  } catch {
    return null
  }
}

const [cmd, ...rest] = process.argv.slice(2)
const USAGE = 'Usage: show | save [--name "…"] [--languages en-US,ar-KW] [--background "…"] | skip'
const now = read()
if (cmd === 'show' || !cmd) out({ ok: true, profile: now })
else if (cmd === 'skip') {
  write({ ...(now ?? {}), skipped: true, savedAt: Date.now() })
  out({ ok: true, skipped: true })
} else if (cmd === 'save') {
  const given = {}
  for (let i = 0; i < rest.length; i++) {
    const m = rest[i].match(/^--(name|languages|background)(?:=(.*))?$/s)
    if (!m) {
      out({ ok: false, error: `Unexpected "${rest[i]}". ${USAGE}` })
      process.exit(1)
    }
    // "--languages en-US ar-KW" and an unquoted "--name Abu Khalid" are fine too: everything up to the next option.
    const words = m[2] === undefined ? [] : [m[2]]
    while (rest[i + 1] !== undefined && !/^--(name|languages|background)\b/.test(rest[i + 1])) words.push(rest[++i])
    given[m[1]] = words.join(m[1] === 'languages' ? ',' : ' ')
  }
  const next = { ...(now ?? {}) }
  delete next.skipped
  if (given.name !== undefined) next.name = line(given.name, 40)
  if (given.background !== undefined) next.background = line(given.background, 160)
  if (given.languages !== undefined) {
    const asked = given.languages.split(/[\s,;]+/).filter(Boolean)
    const bad = asked.filter((l) => !code(l))
    if (bad.length || !asked.length) {
      out({ ok: false, error: `Not a language code: ${bad.join(', ') || '(none given)'}. Use codes like en-US, ar-KW, hi-IN.` })
      process.exit(1)
    }
    next.languages = [...new Set(asked.map(code))].slice(0, 6)
  }
  if (!Object.keys(given).length) {
    out({ ok: false, error: USAGE })
    process.exit(1)
  }
  next.savedAt = Date.now()
  write(next)
  out({ ok: true, saved: { name: next.name, languages: next.languages, background: next.background } })
} else {
  out({ ok: false, error: USAGE })
  process.exit(1)
}
