import fs from 'node:fs'
import path from 'node:path'
import app from '@adonisjs/core/services/app'

/** The voice-bridge folder (holds coordinator/ and tools/), from dev or a compiled build. */
export function projectRoot() {
  let dir = app.makePath()
  for (let i = 0; i < 4; i++) {
    if (fs.existsSync(path.join(dir, 'coordinator', 'VOICE_COORDINATOR.md'))) return dir
    dir = path.dirname(dir)
  }
  throw new Error('Cannot find coordinator/VOICE_COORDINATOR.md above ' + app.makePath())
}
