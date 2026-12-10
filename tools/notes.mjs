#!/usr/bin/env node
// Menawer's named notes (the Notes tab in the voice app): small pieces of data he refers to
// by name in a conversation ("the tracker link", "Sara's email").
//
// Usage: node tools/notes.mjs list
//        node tools/notes.mjs get <name>
//        node tools/notes.mjs set <name> <value...>
//        node tools/notes.mjs delete <name>
//
// Stored in storage/notes.json next to the bridge (gitignored). Names match case-insensitively.
// The voice coordinator uses this; the bridge serves the same file to the app.
import fs from 'node:fs'
import path from 'node:path'

const file = process.env.NOTES_FILE || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'storage', 'notes.json')
const read = () => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}
const write = (notes) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(notes, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
}
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase()
const [cmd, name, ...rest] = process.argv.slice(2)
const out = (o) => console.log(JSON.stringify(o, null, 1))

const notes = read()
if (cmd === 'list' || !cmd) out({ ok: true, notes: notes.map((n) => ({ name: n.name, value: n.value.slice(0, 200), ...(n.image ? { hasPicture: true } : {}), ...(n.file ? { hasFile: n.fileName ?? true } : {}) })) })
else if (cmd === 'get') {
  const n = name && notes.find((x) => same(x.name, name))
  const image = n?.image ? path.join(path.dirname(file), 'note-images', n.image) : undefined
  // an audio or video file he attached from his iPhone: its absolute path on this Mac
  const attached = n?.file ? path.join(path.dirname(file), 'note-files', n.file) : undefined
  out(n ? { ok: true, name: n.name, value: n.value, ...(image ? { image } : {}), ...(attached ? { file: attached, fileName: n.fileName } : {}) } : { ok: false, error: `No note named "${name}"`, names: notes.map((x) => x.name) })
} else if (cmd === 'set') {
  const value = rest.join(' ').trim()
  if (!name?.trim() || !value) out({ ok: false, error: 'Usage: set <name> <value>' })
  else {
    const old = notes.find((x) => same(x.name, name))
    const kept = notes.filter((x) => !same(x.name, name))
    write([...kept, { name: name.trim(), value, ...(old?.image ? { image: old.image } : {}), ...(old?.file ? { file: old.file, fileName: old.fileName } : {}), updatedAt: Date.now() }])
    out({ ok: true, saved: name.trim() })
  }
} else if (cmd === 'delete') {
  const kept = notes.filter((x) => !same(x.name, name ?? ''))
  if (kept.length === notes.length) out({ ok: false, error: `No note named "${name}"` })
  else {
    for (const x of notes) {
      if (!same(x.name, name)) continue
      if (x.image) fs.rmSync(path.join(path.dirname(file), 'note-images', x.image), { force: true })
      if (x.file) fs.rmSync(path.join(path.dirname(file), 'note-files', x.file), { force: true })
    }
    write(kept)
    out({ ok: true, deleted: name })
  }
} else out({ ok: false, error: 'Usage: list | get <name> | set <name> <value> | delete <name>' })
