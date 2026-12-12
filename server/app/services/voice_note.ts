import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import logger from '@adonisjs/core/services/logger'
import { projectRoot } from '#services/paths'

const run = promisify(execFile)

/**
 * A phone's m4a recording as 16 kHz WAV, so it gets the checks a WAV gets: is there a voice in it, and silence cut off.
 * Only a Mac can unpack it (its own afconvert); elsewhere null, and the phone's own measure of how long it heard him
 * (`heardMs`) has to do. These working copies go at once; the note itself is kept below.
 *
 * Why (2026-12-12): 56 s of silence sent as a voice note came back from the transcriber as a made-up message about a
 * broken API, and went to Claude as his words.
 */
export async function noteToWav(buf: Buffer): Promise<Buffer | null> {
  if (process.platform !== 'darwin') return null
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'note-'))
  try {
    const [from, to] = [path.join(dir, 'in.m4a'), path.join(dir, 'out.wav')]
    await fs.writeFile(from, buf)
    await run('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', from, to], { timeout: 15_000 })
    return await fs.readFile(to)
  } catch {
    return null
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/**
 * Voice notes sent in Chat stay voice notes (Menawer, 2026-12-12: "I can listen to them again… and it must not be
 * transcribed more than once"). The recording is kept here with its words, under the turn's id: any of the person's
 * phones can play it (GET /api/turns/:id/audio; the phone that sent it has its own copy), and a note that is sent again
 * after a broken connection uses the words already written. Only these are kept, never what is said in a conversation.
 */
export type NoteLook = { secs: number; /** How loud it was from start to end, one digit (0-9) per bar. */ wave: string }
type Kept = NoteLook & { text: string; at: number; /** Already given to the coordinator: the same note is never acted on twice. */ sent?: boolean }

/** The newest ones stay: more than Chat shows (it keeps 60 messages, a phone 50). */
export const NOTES_KEEP = 100
const notesDir = () => process.env.VOICE_NOTES_DIR || path.join(projectRoot(), 'storage', 'voice-notes') // tests use their own
const fileOf = (id: string, ext: 'm4a' | 'json') => path.join(notesDir(), `${id}.${ext}`)

/** What the phone says about a note: its length in seconds and its bars. Null when it isn't one (Tap, a conversation, older apps). */
export function noteLook(secs: unknown, wave: unknown): NoteLook | null {
  const n = Math.round(Number(secs))
  if (!secs || !Number.isFinite(n) || n < 1 || n > 3600) return null
  return { secs: n, wave: typeof wave === 'string' && /^\d{1,64}$/.test(wave) ? wave : '' }
}

/** A note sent before, by its turn id. Ids are checked (UUID) by the caller. */
export function keptNote(id: string): Kept | null {
  try {
    const k = JSON.parse(readFileSync(fileOf(id, 'json'), 'utf8'))
    return typeof k.text === 'string' && k.text ? k : null
  } catch {
    return null
  }
}

/** Its recording, or null when it's gone. */
export const noteAudio = (id: string) => (existsSync(fileOf(id, 'm4a')) ? fileOf(id, 'm4a') : null)

/** Never throws: a full disk must not stop the message itself. */
export async function keepNote(id: string, recording: Buffer, note: Omit<Kept, 'at'>) {
  try {
    await fs.mkdir(notesDir(), { recursive: true, mode: 0o700 })
    await fs.writeFile(fileOf(id, 'm4a'), recording, { mode: 0o600 })
    await fs.writeFile(fileOf(id, 'json'), JSON.stringify({ ...note, at: Date.now() }), { mode: 0o600 })
    const names = (await fs.readdir(notesDir())).filter((n) => n.endsWith('.json'))
    if (names.length <= NOTES_KEEP) return
    const dated = await Promise.all(names.map(async (n) => ({ id: n.slice(0, -5), at: (await fs.stat(path.join(notesDir(), n))).mtimeMs })))
    for (const old of dated.sort((a, b) => b.at - a.at).slice(NOTES_KEEP))
      await Promise.all((['m4a', 'json'] as const).map((ext) => fs.rm(fileOf(old.id, ext), { force: true })))
  } catch (error) {
    logger.warn({ err: (error as Error).message }, 'voice note: recording not kept')
  }
}

export async function noteWasSent(id: string) {
  const k = keptNote(id)
  if (k && !k.sent) await fs.writeFile(fileOf(id, 'json'), JSON.stringify({ ...k, sent: true }), { mode: 0o600 }).catch(() => {})
}
