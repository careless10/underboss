import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import app from '@adonisjs/core/services/app'
import env from '#start/env'
import { OWNER, userName } from '#services/user_name'

/**
 * Spelling hints for speech-to-text (project and session names…), plus phrase replacements.
 *
 * Source of truth is Menawer's Superwhisper vocabulary. The project keeps a copy in
 * coordinator/vocabulary.json, because a launchd service is often not allowed to read
 * ~/Documents (macOS privacy). When Superwhisper's file is readable, its words are
 * merged in, so new words added there show up here without a restart.
 */
export interface Replacement {
  original: string
  with: string
}

interface Vocabulary {
  terms: string[]
  replacements: Replacement[]
}

let cache: { key: string; vocab: Vocabulary } | null = null

function projectFile() {
  let dir = app.makePath()
  for (let i = 0; i < 4; i++) {
    const f = path.join(dir, 'coordinator', 'vocabulary.json')
    if (fs.existsSync(f)) return f
    dir = path.dirname(dir)
  }
  return null
}

export function superwhisperFile(name = userName(), configured = env.get('SUPERWHISPER_SETTINGS')) {
  if (configured === '') return null
  // Tests never read his Documents: the test runner's Node has no macOS permission there, and the synchronous read
  // then waits on the privacy prompt forever (the whole suite hung on 2026-12-10). The project copy is enough.
  if (configured === undefined && process.env.NODE_ENV === 'test') return null
  // On anyone else's computer, only when they ask for it: reading Documents brings up macOS's permission window, and the
  // read waits on it, so the bridge froze on the first recording until its watchdog restarted it (seen 2026-12-12).
  if (configured === undefined && name !== OWNER) return null
  return (configured || '~/Documents/superwhisper/settings/settings.json').replace(/^~/, os.homedir())
}

function read(file: string | null): { mtime: number; data: any } | null {
  if (!file) return null
  try {
    return { mtime: fs.statSync(file).mtimeMs, data: JSON.parse(fs.readFileSync(file, 'utf8')) }
  } catch {
    return null // missing, unreadable (macOS privacy) or invalid: fall back to the project copy
  }
}

export function loadVocabulary(): Vocabulary {
  const own = read(projectFile())
  const sw = read(superwhisperFile())
  const key = `${own?.mtime}|${sw?.mtime}`
  if (cache?.key === key) return cache.vocab

  const seen = new Set<string>()
  const terms: string[] = []
  // Project spellings first, so their capitalisation wins over Superwhisper's lowercase.
  for (const t of [...(own?.data.terms ?? []), ...(sw?.data.vocabulary ?? [])]) {
    const k = String(t).trim().toLowerCase()
    if (k && !seen.has(k)) {
      seen.add(k)
      terms.push(String(t).trim())
    }
  }
  const replacements: Replacement[] = []
  for (const r of [...(own?.data.replacements ?? []), ...(sw?.data.replacements ?? [])]) {
    if (r?.original && r?.with && !replacements.some((x) => x.original.toLowerCase() === r.original.toLowerCase())) {
      replacements.push({ original: String(r.original), with: String(r.with) })
    }
  }
  cache = { key, vocab: { terms, replacements } }
  return cache.vocab
}

/** Apply phrase replacements (case-insensitive, whole words), like Superwhisper does. */
export function applyReplacements(text: string, replacements: Replacement[]) {
  let out = text
  for (const r of replacements) {
    const escaped = r.original.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'giu'), r.with)
  }
  return out
}
