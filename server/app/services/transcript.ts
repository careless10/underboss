import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import hub from '#services/event_hub'
import { projectRoot } from '#services/paths'

/**
 * The call transcript the Voice app shows ("what did Gemini hear me say?"): per call, what Gemini's
 * transcriber heard from him, what the voice said, and what it handed to Claude. Kept on disk for a
 * few days so it survives an app or bridge restart. Gemini's input transcript is a separate pass
 * over the same audio, so it's close to, not exactly, what the model understood.
 */
export interface VoiceLine {
  id: string
  /** Which call it belongs to (a dropped line that reconnects stays the same call). */
  call: string
  at: number
  /** you: what Gemini heard him say. voice: what it said. handoff: what it asked Claude. */
  role: 'you' | 'voice' | 'handoff'
  text: string
  /** The voice was cut off (he spoke over it) before it finished this. */
  interrupted?: boolean
}

const KEEP_MS = 3 * 24 * 3600_000
const MAX_LINES = 600
const MAX_TEXT = 2000
const file = () =>
  process.env.VOICE_TRANSCRIPT_FILE || path.join(projectRoot(), 'storage', 'voice-transcript.json')

let lines: VoiceLine[] | null = null
let saveTimer: NodeJS.Timeout | null = null

function load(): VoiceLine[] {
  if (lines) return lines
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'))
    lines = Array.isArray(raw) ? (raw as VoiceLine[]) : []
  } catch {
    lines = []
  }
  return lines
}

function prune(list: VoiceLine[], now = Date.now()) {
  const fresh = list.filter((l) => now - l.at < KEEP_MS)
  return fresh.length > MAX_LINES ? fresh.slice(-MAX_LINES) : fresh
}

/** Written shortly after the last change, so a burst of turns is one write. */
function save() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try {
      fs.mkdirSync(path.dirname(file()), { recursive: true })
      fs.writeFileSync(file(), JSON.stringify(lines ?? []), { mode: 0o600 })
    } catch {}
  }, 1000)
  saveTimer.unref?.()
}

/** Adds a line (blank text is skipped) and tells the open apps. */
export function addLine(
  call: string,
  role: VoiceLine['role'],
  text: string,
  extra: Pick<VoiceLine, 'interrupted'> = {}
): VoiceLine | null {
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
  if (!clean) return null
  const line: VoiceLine = {
    id: randomBytes(8).toString('hex'),
    call,
    at: Date.now(),
    role,
    text: clean,
    ...(extra.interrupted ? { interrupted: true } : {}),
  }
  lines = prune([...load(), line])
  save()
  hub.publish({ type: 'voice.line', line }, { replay: false })
  return line
}

/** The last few days of calls, oldest first. */
export function listLines(): VoiceLine[] {
  lines = prune(load())
  return lines
}

/** For tests: forget what's in memory (the file stays). */
export function resetTranscriptCache() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  lines = null
}
