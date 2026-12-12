import fs from 'node:fs'
import path from 'node:path'
import { projectRoot } from '#services/paths'
import { isOwner } from '#services/profile'

/**
 * His Kuwaiti words, said his way (Menawer, 2026-12-03: «وصّلته» with a strong ص, «طرّشته» with a strong ر, never
 * «انطرشت»). The list lives in coordinator/SPOKEN_WORDS.md so he can add words; it's swapped in all text read aloud
 * (gemini_tts.ts sayNamesRight) and given as a rule to the Real-time voice, the coordinator and the quick line.
 */
export type SpokenWord = { from: string; to: string }

/** `- «from» → «to»` lines; anything else in the file is notes. */
export function parseSpokenWords(md: string): SpokenWord[] {
  const out: SpokenWord[] = []
  for (const m of md.matchAll(/^\s*-\s*«([^»]+)»\s*(?:→|->)\s*«([^»]+)»/gm)) {
    const from = m[1].trim()
    const to = m[2].trim()
    if (from && to && from !== to) out.push({ from, to })
  }
  return out.sort((a, b) => b.from.length - a.from.length)
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Each word swapped where it stands alone (or after و/ف); a word already written his way is left alone. */
export function applySpokenWords(text: string, words: SpokenWord[]) {
  return words.reduce((t, w) => t.replace(new RegExp(`(?<![\\p{L}\\p{M}])([وف]?)${escape(w.from)}(?![\\p{L}\\p{M}])`, 'gu'), `$1${w.to}`), text)
}

const file = () => process.env.SPOKEN_WORDS_FILE || path.join(projectRoot(), 'coordinator', 'SPOKEN_WORDS.md')
let cached: { mtimeMs: number; words: SpokenWord[] } | null = null

/** The list, re-read when the file changes. */
export function spokenWords(): SpokenWord[] {
  if (!isOwner()) return [] // his Kuwaiti words, not a friend's
  try {
    const { mtimeMs } = fs.statSync(file())
    if (cached?.mtimeMs !== mtimeMs) cached = { mtimeMs, words: parseSpokenWords(fs.readFileSync(file(), 'utf8')) }
    return cached.words
  } catch {
    return []
  }
}

/** The rule for a prompt: "«وصّلته» (not «وصلته»), …"; empty when the list is. */
export function spokenWordsRule() {
  const words = spokenWords()
  if (!words.length) return ''
  return `Words he wants said his way (the shadda ّ is a strong letter; write and say exactly these): ${words.map((w) => `«${w.to}» (not «${w.from}»)`).join(', ')}.`
}
