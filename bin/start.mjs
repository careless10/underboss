#!/usr/bin/env node
// Run the production build (macOS or Windows; bin/start.sh is the Mac launchd version).
// Settings come from server/.env.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const build = path.join(root, 'server', 'build')
if (!fs.existsSync(path.join(build, 'bin', 'server.js'))) {
  console.error('Not built yet: run node bin/build.mjs')
  process.exit(1)
}
const child = spawn(process.execPath, ['bin/server.js'], {
  cwd: build,
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production', ENV_PATH: path.join(root, 'server') + path.sep },
})
child.on('exit', (code) => process.exit(code ?? 1))
