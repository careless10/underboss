#!/usr/bin/env node
// Build the web app and the server for production, on macOS or Windows (bin/build.sh does the
// same on a Mac). Output: server/build, run with `node bin/start.mjs`.
import { execSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// A build asked for by the running bridge (an automatic update on a Mac) inherits its NODE_ENV=production, and then
// npm leaves out the build tools: "tsc: command not found" on three testers' Macs, 2026-12-14. So the setting is
// dropped here, and the tools are asked for by name in case npm itself is set to leave them out.
const { NODE_ENV: _, ...env } = process.env
const sh = (cmd, dir) => execSync(cmd, { cwd: path.join(root, dir), stdio: 'inherit', env })

console.log('› web: install + build into server/public')
sh('npm ci --include=dev --no-audit --no-fund', 'web')
sh('npm run build', 'web')
console.log('› server: install + compile into server/build')
sh('npm ci --include=dev --no-audit --no-fund', 'server')
sh('node ace build', 'server')
sh('npm ci --omit=dev --no-audit --no-fund', path.join('server', 'build'))
console.log('✓ built. Start with: node bin/start.mjs')
