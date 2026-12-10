import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Worker } from 'node:worker_threads'

/**
 * Restarts the bridge when its main thread is stuck (2026-11-24 12:30–12:35: it was alive, used no
 * CPU and answered nothing for five minutes, blocked inside a synchronous fs.readFileSync whose
 * open() never returned; launchd only restarts a process that exits, so it stayed down until a
 * manual restart). A worker thread watches a heartbeat the main thread writes every second; after
 * STALL_S without one it logs what the main thread was reading (synchronous reads record their
 * path while they run) and kills the process, and launchd's KeepAlive starts it again in ~10 s.
 * Started from bin/server.ts only (not tests or ace commands). VOICE_STALL_WATCHDOG=0 turns it off.
 */
const STALL_S = 30
const PATH_BYTES = 1024

export function startStallWatchdog() {
  if (process.env.VOICE_STALL_WATCHDOG === '0') return
  const shared = new SharedArrayBuffer(8 + PATH_BYTES)
  const beat = new Int32Array(shared, 0, 2) // [seconds since start, length of the path being read]
  const pathBytes = new Uint8Array(shared, 8, PATH_BYTES)
  const t0 = Date.now()
  const tick = () => Atomics.store(beat, 0, Math.floor((Date.now() - t0) / 1000))
  tick()
  setInterval(tick, 1000).unref()

  // Synchronous reads say what they're reading while they run, so a stall can name the file.
  const encoder = new TextEncoder()
  const track = <F extends (...args: any[]) => any>(fn: F): F =>
    function (this: unknown, ...args: any[]) {
      const p = typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].pathname : String(args[0])
      const n = encoder.encodeInto(p, pathBytes).written
      Atomics.store(beat, 1, n)
      try {
        return fn.apply(this, args)
      } finally {
        Atomics.store(beat, 1, 0)
      }
    } as F
  fs.readFileSync = track(fs.readFileSync)
  fs.openSync = track(fs.openSync)
  syncBuiltinESMExports() // so `import { readFileSync } from 'node:fs'` gets the tracked one too

  const worker = new Worker(
    `
    const { workerData } = require('node:worker_threads')
    const beat = new Int32Array(workerData.shared, 0, 2)
    const pathBytes = new Uint8Array(workerData.shared, 8, ${PATH_BYTES})
    const t0 = workerData.t0
    setInterval(() => {
      const now = Math.floor((Date.now() - t0) / 1000)
      const stuck = now - Atomics.load(beat, 0)
      if (stuck < ${STALL_S}) return
      const n = Atomics.load(beat, 1)
      const reading = n ? new TextDecoder().decode(pathBytes.slice(0, n)) : null
      // straight to file descriptor 2: a worker's process.stderr is relayed through the main thread, which is the one stuck
      require('node:fs').writeSync(2, JSON.stringify({ level: 60, time: Date.now(), pid: process.pid, stuckS: stuck, reading, msg: 'stall watchdog: main thread stuck, restarting the bridge' }) + '\\n')
      process.kill(process.pid, 'SIGKILL')
    }, 5000)
    `,
    { eval: true, workerData: { shared, t0 } }
  )
  worker.unref()
}
