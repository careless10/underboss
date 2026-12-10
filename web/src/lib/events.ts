import type { HubEvent } from './types'

export type ConnState = 'connecting' | 'open' | 'down'

interface Handlers {
  /** `away`: it happened while the app was closed or hidden (before this page load). */
  onEvent: (e: HubEvent, replayed: boolean, away: boolean) => void
  onState: (s: ConnState) => void
  onReset: () => void
  onUnauthorized: () => void
}

/**
 * Follows /api/events and survives the phone sleeping, switching networks, or the
 * bridge restarting. The last event id is kept here, not just inside EventSource,
 * so a fresh connection after the page was suspended still resumes where it left off.
 * It is also saved in localStorage, so the installed app picks up what it missed after
 * iOS closed it (e.g. when opened from a notification).
 */
const LAST_ID = 'vb.lastEventId'
const LAST_SEEN = 'vb.lastSeenAt'
const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(k) ?? ''
    } catch {
      return ''
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(k, v)
    } catch {}
  },
}

// Read once at page load, before anything updates it below.
const LOADED_AT = Date.now()
const SEEN_BEFORE = Number(store.get(LAST_SEEN)) || LOADED_AT

/** Remember when the app was last on screen; updates after that count as missed. */
export function markSeen() {
  store.set(LAST_SEEN, String(Date.now()))
}

export class EventStream {
  #es: EventSource | null = null
  #lastId = store.get(LAST_ID)

  #retry = 0
  #timer: number | undefined
  #closed = false
  #handlers: Handlers
  // Events at or below this seq were already on screen before a reconnect.
  #seenSeq = 0

  constructor(handlers: Handlers) {
    this.#handlers = handlers
    document.addEventListener('visibilitychange', this.#onVisible)
    window.addEventListener('online', this.#onVisible)
  }

  start() {
    this.#closed = false
    this.#connect()
  }

  close() {
    this.#closed = true
    clearTimeout(this.#timer)
    this.#es?.close()
    this.#es = null
    document.removeEventListener('visibilitychange', this.#onVisible)
    window.removeEventListener('online', this.#onVisible)
  }

  #onVisible = () => {
    if (document.visibilityState !== 'visible' || this.#closed) return
    if (!this.#es || this.#es.readyState === EventSource.CLOSED) {
      this.#retry = 0
      this.#connect()
    }
  }

  #connect() {
    clearTimeout(this.#timer)
    this.#es?.close()
    this.#handlers.onState('connecting')
    const url = this.#lastId ? `/api/events?last=${encodeURIComponent(this.#lastId)}` : '/api/events'
    const es = new EventSource(url, { withCredentials: true })
    this.#es = es

    es.addEventListener('hello', (msg) => {
      const hello = JSON.parse((msg as MessageEvent).data)
      // No event yet (or a new bridge epoch): start counting from where this stream begins.
      if (hello.position && (!this.#lastId || hello.reset || !this.#lastId.startsWith(`${hello.epoch}-`))) {
        this.#lastId = hello.position
        store.set(LAST_ID, hello.position)
      }
      if (hello.reset) {
        this.#seenSeq = 0
        this.#handlers.onReset()
      }
      this.#retry = 0
      this.#handlers.onState('open')
    })
    es.addEventListener('hub', (msg) => {
      const m = msg as MessageEvent
      const event = JSON.parse(m.data) as HubEvent
      // Chat's saved history (seq 0) is for the phone app, which files it by turn id; this older
      // app would show it twice.
      if (event.seq === 0) return
      this.#lastId = m.lastEventId
      store.set(LAST_ID, m.lastEventId)
      const replayed = event.seq <= this.#seenSeq
      this.#seenSeq = Math.max(this.#seenSeq, event.seq)
      this.#handlers.onEvent(event, replayed, event.at < LOADED_AT && event.at > SEEN_BEFORE)
    })
    es.onerror = async () => {
      if (es.readyState !== EventSource.CLOSED) {
        this.#handlers.onState('connecting') // the browser is retrying on its own
        return
      }
      this.#handlers.onState('down')
      // A closed stream can mean the cookie expired: check before retrying forever.
      try {
        const me = await fetch('/api/me', { credentials: 'same-origin' }).then((r) => r.json())
        if (!me.authenticated) return this.#handlers.onUnauthorized()
      } catch {}
      if (this.#closed) return
      const delay = Math.min(30_000, 1000 * 2 ** this.#retry++)
      this.#timer = window.setTimeout(() => this.#connect(), delay)
    }
  }
}
