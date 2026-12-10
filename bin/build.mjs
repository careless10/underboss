#!/usr/bin/env node
// Build the web app and the server for production, on macOS or Windows (bin/build.sh does the
// same on a Mac). Output: server/build, run with `node bin/start.mjs`.
import { execSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sh = (cmd, dir) => execSync(cmd, { cwd: path.join(root, dir), stdio: 'inherit' })

console.log('› web: install + build into server/public')
sh('npm ci --no-audit --no-fund', 'web')
sh('npm run build', 'web')
console.log('› server: install + compile into server/build')
sh('npm ci --no-audit --no-fund', 'server')
sh('node ace build', 'server')
sh('npm ci --omit=dev --no-audit --no-fund', path.join('server', 'build'))
console.log('✓ built. Start with: node bin/start.mjs')
