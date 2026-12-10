import type { Ask, Denial, MediaListItem, Note, PermissionRules, QueueCounts, QueueItem, SessionSummary, Status, TurnRecord } from './types'

export class ApiError extends Error {
  readonly status: number
  readonly body: any
  constructor(message: string, status: number, body: any = null) {
    super(message)
    this.status = status
    this.body = body
  }
}

// Every write carries this header; the server refuses writes without it (CSRF guard).
const H = { 'X-Voice-Bridge': '1' }

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init, headers: { ...H, ...init.headers } })
  const body = res.headers.get('content-type')?.includes('json') ? await res.json() : null
  if (!res.ok) throw new ApiError(body?.error ?? res.statusText, res.status, body)
  return body as T
}

const json = (data: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
})

export const api = {
  me: () => call<{ authenticated: boolean }>('/api/me'),
  pair: (code: string) => call<{ ok: true }>('/api/pair', json({ code })),
  logout: () => call<{ ok: true }>('/api/logout', { method: 'POST' }),
  status: () => call<Status>('/api/status'),
  sessions: (all = false) => call<{ sessions: SessionSummary[] }>(`/api/sessions${all ? '?all=1' : ''}`),
  saveAlias: (alias: string, session: string) => call<{ alias: { alias: string; session: string } }>('/api/aliases', json({ alias, session })),
  deleteAlias: (alias: string) => call<{ ok: true }>('/api/aliases/delete', json({ alias })),
  /** Talk straight to one session (picked on its mascot); `null` goes back to the coordinator. */
  setDirect: (session: string | null) => call<{ session: string | null }>('/api/direct', json({ session })),
  queue: () => call<{ items: QueueItem[]; counts: QueueCounts }>('/api/queue'),
  /** Permission prompts waiting for his answer, and answering one. */
  permissions: () => call<{ asks: Ask[] }>('/api/permissions'),
  /** What auto mode blocked lately; "allow from now on"; his rules. */
  denials: () => call<{ denials: Denial[] }>('/api/denials'),
  allowDenial: (id: string, rule: string) => call<{ ok: true }>(`/api/denials/${id}/allow`, json({ rule })),
  rules: () => call<PermissionRules>('/api/rules'),
  removeAutoRule: (rule: string) => call<{ ok: true }>('/api/rules/automode/remove', json({ rule })),
  answerPermission: (id: string, decision: 'allow' | 'deny' | 'always', answers?: Record<string, string>) =>
    call<{ ok: true }>(`/api/permissions/${id}`, json({ decision, answers })),
  queueRead: (id: string) => call<{ ok: true }>(`/api/queue/${id}/read`, { method: 'POST' }),
  queueReadAll: () => call<{ ok: true }>('/api/queue/read-all', { method: 'POST' }),
  queueDelete: (id: string) => call<{ ok: true }>(`/api/queue/${id}`, { method: 'DELETE' }),
  liveInfo: () => call<{ live: { id: string; seconds: number } | null; voices: string[] }>('/api/live'),
  turn: (id: string) => call<TurnRecord>(`/api/turns/${id}`),
  interrupt: () => call<{ interrupted: boolean }>('/api/interrupt', { method: 'POST' }),
  mediaList: () => call<{ media: MediaListItem[] }>('/api/media'),
  notes: () => call<{ notes: Note[] }>('/api/notes'),
  saveNote: (name: string, value: string, previous?: string, image?: File | null) => {
    if (image === undefined || image === null) return call<{ note: Note }>('/api/notes', json({ name, value, previous, removeImage: image === null }))
    const form = new FormData()
    form.append('name', name)
    form.append('value', value)
    if (previous) form.append('previous', previous)
    form.append('image', image)
    return call<{ note: Note }>('/api/notes', { method: 'POST', body: form })
  },
  noteImageUrl: (file: string) => `/api/notes/image/${encodeURIComponent(file)}`,
  deleteNote: (name: string) => call<{ ok: true }>('/api/notes/delete', json({ name })),
  push: (endpoint?: string) =>
    call<{ publicKey: string; subscribed: boolean }>(`/api/push${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ''}`),
  pushSubscribe: (subscription: PushSubscriptionJSON) => call<{ ok: true }>('/api/push/subscribe', json({ subscription })),
  pushUnsubscribe: (endpoint: string) => call<{ ok: true }>('/api/push/unsubscribe', json({ endpoint })),
  pushTest: () => call<{ sent: number }>('/api/push/test', { method: 'POST' }),
  pushNative: (apns?: string, voip?: string) => call<{ ok: true; canRing: boolean }>('/api/push/native', json({ apns, voip })),
  testCall: () => call<{ rang: number }>('/api/push/test-call', { method: 'POST' }),

  /** Typed command. Idempotent on id. */
  sendText: (id: string, text: string) =>
    withRetry(() => call<{ duplicate: boolean; turn: TurnRecord }>('/api/turns', json({ id, text }))),

  /** Spoken command: the server transcribes, then queues it. Idempotent on id. */
  sendAudio: (id: string, audio: Blob) => {
    const ext = audio.type.includes('webm') ? 'webm' : audio.type.includes('ogg') ? 'ogg' : 'm4a'
    return withRetry(() => {
      const form = new FormData()
      form.append('id', id)
      form.append('audio', audio, `speech.${ext}`)
      return call<{ duplicate: boolean; turn: TurnRecord }>('/api/turns', { method: 'POST', body: form })
    })
  },

  speakUrl: (seq: number, voice: string, speed: number) =>
    `/api/speak/${seq}?voice=${encodeURIComponent(voice)}&speed=${speed}`,

  tts: async (text: string, voice: string, speed: number) => {
    const res = await fetch('/api/tts', {
      ...json({ text, voice, speed }),
      credentials: 'same-origin',
      headers: { ...H, 'Content-Type': 'application/json' },
    })
    if (!res.ok) throw new ApiError('Speech failed', res.status)
    return res.blob()
  },
}

/**
 * Retries network failures and 5xx with the same request (same turn id), so a flaky
 * connection never produces a duplicate command; the server dedupes on id.
 */
async function withRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      if (!navigator.onLine) await waitOnline(15_000)
      return await fn()
    } catch (error) {
      lastError = error
      const retriable = !(error instanceof ApiError) || error.status >= 500 || error.status === 0
      if (!retriable || i === attempts - 1) throw error
      await new Promise((r) => setTimeout(r, 800 * 2 ** i))
    }
  }
  throw lastError
}

function waitOnline(timeout: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      window.removeEventListener('online', done)
      resolve()
    }
    window.addEventListener('online', done)
    setTimeout(done, timeout)
  })
}
