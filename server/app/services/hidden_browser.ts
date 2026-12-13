import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import logger from '@adonisjs/core/services/logger'
import { projectRoot } from '#services/paths'

/**
 * Looks at a public web page in a hidden browser on this computer, for pages that only fill in inside one
 * (restaurants.ts: HyperWait's free tables; Menawer by voice, 2026-12-13: "check the free times first, in the
 * background"). No extension, no window, nothing of the person's: its own empty profile in storage/browser, never
 * signed in anywhere.
 *
 * It can only read. It never clicks, and every request that isn't a plain read (GET, HEAD, OPTIONS) is refused before
 * it leaves, so a page can't send a booking, a message or a form from here, whatever happens on it.
 *
 * Chrome is driven over its own pipe, not a port: no other program can reach it, and it ends when the bridge does.
 */
const IDLE_MS = 5 * 60_000
const READS = new Set(['GET', 'HEAD', 'OPTIONS'])
// Not needed for reading: less to load, here and for them.
const SKIP = new Set(['Image', 'Font', 'Media'])

/** Chrome, or another browser built on it (Windows always has Edge). Null: none on this computer. */
export function findBrowser(platform = process.platform, env = process.env, exists: (p: string) => boolean = fs.existsSync): string | null {
  if (env.HIDDEN_BROWSER) return exists(env.HIDDEN_BROWSER) ? env.HIDDEN_BROWSER : null
  const mac = ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'].flatMap((a) => ['/Applications', `${env.HOME}/Applications`].map((d) => `${d}/${a}.app/Contents/MacOS/${a}`))
  const win = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'].flatMap((a) =>
    [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean).map((d) => `${d}\\${a}`)
  )
  const linux = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge']
  return (platform === 'darwin' ? mac : platform === 'win32' ? win : linux).find(exists) ?? null
}

type Event = { method: string; params: any; sessionId?: string }
class Browser {
  #proc: ChildProcess
  #id = 0
  #waits = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  #listeners = new Set<(e: Event) => void>()
  over = false

  constructor(bin: string, profile: string) {
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 })
    this.#proc = spawn(
      bin,
      [
        '--headless=new',
        '--remote-debugging-pipe',
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--mute-audio',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        '--disable-component-update',
        '--use-mock-keychain',
        '--password-store=basic',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true }
    )
    const end = (why: string) => {
      if (this.over) return
      this.over = true
      for (const w of this.#waits.values()) w.reject(new Error(`The hidden browser ended (${why}).`))
      this.#waits.clear()
    }
    this.#proc.once('error', (e) => end(e.message))
    this.#proc.once('exit', (code) => end(`code ${code}`))
    ;(this.#proc.stdio[3] as Writable).on('error', () => {})
    let rest = ''
    const out = this.#proc.stdio[4] as Readable
    out.setEncoding('utf8')
    out.on('error', () => {})
    out.on('data', (chunk: string) => {
      const parts = (rest + chunk).split('\0')
      rest = parts.pop()!
      for (const p of parts) {
        const m = JSON.parse(p)
        if (!m.id) for (const l of [...this.#listeners]) l(m)
        else {
          const w = this.#waits.get(m.id)
          this.#waits.delete(m.id)
          if (m.error) w?.reject(new Error(m.error.message))
          else w?.resolve(m.result)
        }
      }
    })
  }
  get pid() {
    return this.#proc.pid
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    if (this.over) return Promise.reject(new Error('The hidden browser ended.'))
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      this.#waits.set(id, { resolve, reject })
      ;(this.#proc.stdio[3] as Writable).write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0')
    })
  }
  on(l: (e: Event) => void) {
    this.#listeners.add(l)
    return () => void this.#listeners.delete(l)
  }
  close() {
    this.send('Browser.close').catch(() => {})
    setTimeout(() => this.over || this.#proc.kill('SIGKILL'), 3000).unref()
  }
}

let browser: Browser | null = null
let idle: NodeJS.Timeout | undefined
let chain: Promise<unknown> = Promise.resolve()

export function closeHiddenBrowser() {
  clearTimeout(idle)
  browser?.close()
  browser = null
}
export const hiddenBrowserPid = () => (browser && !browser.over ? browser.pid : undefined)

export interface Answer {
  url: string
  json: any
}
/**
 * Opens `url` and gives back the JSON answers its page received from addresses `want` picks, as soon as `enough` says so
 * (or with what came by `timeoutMs`). One page at a time.
 */
export function watchPage(o: { url: string; want: (url: string) => boolean; enough: (got: Answer[]) => boolean; timeoutMs?: number }): Promise<Answer[]> {
  const next = chain.then(() => look(o))
  chain = next.catch(() => {})
  return next
}

async function look({ url, want, enough, timeoutMs = 45_000 }: Parameters<typeof watchPage>[0]): Promise<Answer[]> {
  clearTimeout(idle)
  if (!browser || browser.over) {
    const bin = findBrowser()
    if (!bin) throw new Error('No Chrome or Edge on this computer.')
    browser = new Browser(bin, process.env.HIDDEN_BROWSER_DIR || path.join(projectRoot(), 'storage', 'browser'))
  }
  const b = browser
  const got: Answer[] = []
  const pending = new Map<string, string>()
  let targetId = ''
  let off = () => {}
  try {
    return await new Promise<Answer[]>((resolve, reject) => {
      const timer = setTimeout(() => (got.length ? resolve(got) : reject(new Error("The page didn't answer in time."))), timeoutMs)
      const fail = (e: Error) => {
        clearTimeout(timer)
        reject(e)
      }
      ;(async () => {
        targetId = (await b.send('Target.createTarget', { url: 'about:blank' })).targetId
        const { sessionId: s } = await b.send('Target.attachToTarget', { targetId, flatten: true })
        off = b.on((e) => {
          if (e.sessionId !== s) return
          const p = e.params
          if (e.method === 'Fetch.requestPaused') {
            const ok = READS.has(p.request.method) && !SKIP.has(p.resourceType)
            b.send(ok ? 'Fetch.continueRequest' : 'Fetch.failRequest', { requestId: p.requestId, ...(ok ? {} : { errorReason: 'BlockedByClient' }) }, s).catch(() => {})
          } else if (e.method === 'Network.responseReceived' && p.response.status === 200 && want(p.response.url)) pending.set(p.requestId, p.response.url)
          else if (e.method === 'Network.loadingFinished' && pending.has(p.requestId)) {
            const from = pending.get(p.requestId)!
            pending.delete(p.requestId)
            b.send('Network.getResponseBody', { requestId: p.requestId }, s)
              .then((r) => {
                got.push({ url: from, json: JSON.parse(r.base64Encoded ? Buffer.from(r.body, 'base64').toString() : r.body) })
                if (!enough(got)) return
                clearTimeout(timer)
                resolve(got)
              })
              .catch(() => {})
          }
        })
        await b.send('Network.enable', {}, s)
        await b.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, s)
        const nav = await b.send('Page.navigate', { url }, s)
        if (nav.errorText) throw new Error(`The page didn't open (${nav.errorText}).`)
      })().catch(fail)
    })
  } finally {
    off()
    if (targetId && !b.over) b.send('Target.closeTarget', { targetId }).catch(() => {})
    idle = setTimeout(closeHiddenBrowser, IDLE_MS).unref()
    logger.info({ host: new URL(url).host, answers: got.length }, 'hidden browser: looked at a page')
  }
}
