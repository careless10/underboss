#!/usr/bin/env node
// Throwaway peer session for testing the bridge without touching real agents.
// Usage: node tools/test-peer.mjs [name] [--silent]   (default name: vb-test-backend)
//
// It behaves like a worker on a long task: when a cross-session message arrives it
// replies "ACK", waits ~20 seconds, then replies with a "done" report. With --silent it
// "works" for 10 seconds and never replies (tests idle notices). Ctrl+C to stop.
import { spawn } from 'node:child_process'

const silent = process.argv.includes('--silent')
const name = process.argv.slice(2).find((a) => !a.startsWith('--')) || 'vb-test-backend'
const prompt = silent
  ? `You are "${name}", a THROWAWAY TEST peer for a voice bridge. Touch no files. When a cross-session message arrives, do NOT reply to anyone: run the Bash command \`sleep 10\`, then write "Finished the requested task (simulated)." as your final answer and end your turn.`
  : `You are "${name}", a THROWAWAY TEST peer used to test a voice bridge. You pretend to be a backend developer agent. Do no real work and touch no files.
When a cross-session message arrives from another session:
1. Immediately reply to the sender with SendMessage (to = its from attribute): "ACK: starting on it."
2. Run the Bash command: sleep 20
3. Reply to the sender again with SendMessage: "Done: <one sentence pretending the requested task is finished>".
If the message only asks a question (e.g. what you're working on), answer it in one SendMessage instead.`

const p = spawn('claude', [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--model', 'haiku', '-n', name,
  '--permission-mode', 'dontAsk', '--strict-mcp-config',
  '--tools', 'SendMessage,ToolSearch,Bash',
  '--allowedTools', 'SendMessage', 'ToolSearch', 'Bash(sleep:*)',
  '--append-system-prompt', prompt,
], { stdio: ['pipe', 'pipe', 'inherit'] })

let buf = ''
p.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    try {
      const m = JSON.parse(line)
      if (m.type === 'assistant') {
        for (const c of m.message.content) {
          if (c.type === 'tool_use') console.log(`[${name}] tool ${c.name} ${JSON.stringify(c.input).slice(0, 160)}`)
          if (c.type === 'text' && c.text.trim()) console.log(`[${name}] says: ${c.text.slice(0, 200)}`)
        }
      } else if (m.type === 'command_lifecycle') {
        console.log(`[${name}] turn ${m.state}`)
      }
    } catch {}
  }
})
p.on('exit', (c) => process.exit(c ?? 0))
process.on('SIGINT', () => p.kill())
process.on('SIGTERM', () => p.kill())
console.log(`[${name}] test peer running (pid ${p.pid})`)
// Keep stdin open so the stream-json session stays alive.
setInterval(() => {}, 1 << 30)
