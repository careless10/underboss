import env from '#start/env'
import { isOwner, profile, speaks } from '#services/profile'

/**
 * Whose bridge this is, for the instructions and messages the bridge writes about its person.
 *
 * The prompts (coordinator/*.md, the quick-line prompt, the Live call's notes and tool descriptions) were
 * written for Menawer: "Menawer talks to you from his phone". His own bridge has no VOICE_USER_NAME, so all of
 * it stays exactly as written. On a friend's computer (2026-12-11; bin/join.mjs writes the name from their
 * Underboss invite, bin/localize.mjs from the computer's own user name) "Menawer" and the he/him/his that mean
 * him become their first name, so their voice never calls them Menawer and nobody's pronouns are guessed:
 * "Sara talks to you from Sara's phone".
 *
 * The name is swapped everywhere (also in the "From Menawer by voice" header sessions get). Pronouns are kept
 * where they aren't about the person or must match: the bridge's own `[markers]` (`[he is speaking Arabic]`,
 * `[already said to him: «…»]`), "quoted examples" of what the person says ("tell him" = a session) and «Arabic».
 */
export const OWNER = 'Menawer'

/** Their first name for prompts, or OWNER when the bridge has none (his own). */
export function userName(): string {
  if (isOwner()) return OWNER
  // What they asked to be called (services/profile.ts), up to three words ("Bu Khaled"), then the invite's first name.
  const asked = (profile()?.name ?? '').split(/\s+/).slice(0, 3).map(cleanUserName).filter(Boolean).join(' ')
  return asked || cleanUserName(env.get('VOICE_USER_NAME')) || 'the user'
}

/** The first word, letters only (any script), at most 30 characters, Latin capitalised; '' when nothing is left. */
export function cleanUserName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const first = raw.normalize('NFC').trim().split(/\s+/)[0] ?? ''
  const name = first.replace(/[^\p{L}\p{M}'’-]/gu, '').replace(/^['’-]+|['’-]+$/g, '').slice(0, 30)
  if (!/\p{L}/u.test(name)) return ''
  return /^[a-z]/.test(name) ? name[0].toUpperCase() + name.slice(1) : name
}

const KEPT = /(`\[[^`\n]*`|"[^"\n]*"|“[^”\n]*”|«[^»\n]*»)/

/** `text` with Menawer's name and pronouns swapped for this bridge's person (unchanged on his own bridge). */
export function personalize(text: string, name = userName()): string {
  if (!text || name === OWNER) return text
  return withoutArabic(text)
    .replace(/\bMenawer\b/g, (_m, at: number, all: string) => (startsSentence(all, at) ? capital(name) : name))
    .split(KEPT)
    .map((part, i) => (i % 2 ? part : pronouns(part, name)))
    .join('')
}

const AR = /[\u0600-\u06FF]/
const GAP = '\u0000'
/**
 * The prompts are full of Menawer's Kuwaiti examples ("take me to…", "ودني…"). For someone who doesn't speak Arabic they
 * only pull the voice towards it (a friend who spoke English was answered in Arabic, 2026-12-12), so they're left out,
 * each with the slash, comma or "or" that joined it to the English one beside it.
 */
export function withoutArabic(text: string, keep = speaks('ar')): string {
  if (keep || !AR.test(text)) return text
  return text
    .split('\n')
    .map((l) => {
      if (!AR.test(l)) return l
      return l
        .replace(/"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/g, (q) => (AR.test(q) ? GAP : q))
        .replace(/[\u0600-\u06FF]+(?:[\s،؟]+[\u0600-\u06FF]+)*/g, GAP)
        .replace(new RegExp(`${GAP}(?:\\s*(?:[،,/=→]|\\bor\\b)?\\s*${GAP})+`, 'g'), GAP)
        .replace(new RegExp(`\\s*(?:/|,|،|=|→|\\bor\\b)\\s*${GAP}`, 'g'), '')
        .replace(new RegExp(`${GAP}\\s*(?:/|,|،|=|→|\\bor\\b)\\s*`, 'g'), '')
        .replace(new RegExp(`\\s*\\((?:e\\.g\\.\\s*)?${GAP}\\)`, 'g'), '')
        .replace(new RegExp(`\\s*${GAP}`, 'g'), '')
        .replace(/\(\s+/g, '(')
        .replace(/\s+([,.;:)])/g, '$1')
    })
    .join('\n')
}

/** The same for every `description` in a tool declaration (the Live call's tools). */
export function personalizeDescriptions<T>(value: T, name = userName()): T {
  if (name === OWNER) return value
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk)
    if (!v || typeof v !== 'object') return v
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, k === 'description' && typeof x === 'string' ? personalize(x, name) : walk(x)])
    )
  }
  return walk(value) as T
}

const capital = (word: string) => (/^[a-z]/.test(word) ? word[0].toUpperCase() + word.slice(1) : word)
/** Nothing but a sentence end, a line start or a list/heading mark before `at` (for "the user"). */
const startsSentence = (all: string, at: number) => /(^|[.!?:]\s|\n)[\s*#>(-]*$/.test(all.slice(Math.max(0, at - 12), at))
/** "He" at the start of a sentence stays capitalised when the name isn't ("the user"). */
const fit = (match: string, word: string) => (/^[A-Z]/.test(match) ? capital(word) : word)

function pronouns(s: string, name: string): string {
  const own = `${name}'s`
  return s
    .replace(/\b[Hh]e['’]ll\b/g, (m) => fit(m, `${name} will`))
    .replace(/\b[Hh]e['’]d\b/g, (m) => fit(m, `${name} would`))
    .replace(/\b[Hh]e['’]s\b/g, (m) => fit(m, own))
    .replace(/\b[Hh]imself\b/g, (m) => fit(m, 'themselves'))
    .replace(/\b[Hh]is\b/g, (m) => fit(m, own))
    .replace(/\b[Hh]im\b/g, (m) => fit(m, name))
    .replace(/\b[Hh]e\b/g, (m) => fit(m, name))
}
