import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * A phone's m4a recording as 16 kHz WAV, so it gets the checks a WAV gets: is there a voice in it, and silence cut off.
 * Only a Mac can unpack it (its own afconvert); elsewhere null, and the phone's own measure of how long it heard him
 * (`heardMs`) has to do. The copies on disk go at once: no recordings are kept.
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
