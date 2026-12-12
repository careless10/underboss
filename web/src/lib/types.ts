// Mirrors server/app/services/event_hub.ts
export interface MediaItem {
  id: string
  name: string
  kind: 'image' | 'video'
}

export interface Note {
  name: string
  value: string
  image?: string
  updatedAt: number
}

export interface MediaListItem extends MediaItem {
  from: string | null
  at: number
}

export type TurnState = 'answer' | 'question' | 'sent' | 'ack' | 'done' | 'blocked' | 'error' | 'info'

export type HubEvent = { seq: number; at: number } & (
  | { type: 'coordinator'; status: 'starting' | 'ready' | 'restarting' | 'down'; detail?: string }
  | { type: 'turn.queued'; id: string; text: string; source: 'voice' | 'text' | 'live' }
  | { type: 'live'; status: 'connecting' | 'started' | 'closed'; sessionId?: string; reason?: string; seconds?: number }
  | { type: 'turn.started'; id: string; origin: 'user' | 'peer' }
  | { type: 'activity'; id: string; label: string }
  | { type: 'delivery'; id: string; to: string; status: 'sending' | 'delivered' | 'failed'; detail?: string }
  | {
      type: 'turn.completed'
      id: string
      origin: 'user' | 'peer'
      state: TurnState
      target: string | null
      text: string
      media?: MediaItem[]
      /** Tappable https links from the reply (never spoken). */
      links?: Array<{ url: string; title: string }>
    }
  | { type: 'turn.failed'; id: string; error: string }
  | { type: 'queue'; urgent: number; normal: number; low: number }
  /** Who his requests go straight to (picked on a robot or by voice: "let me talk to …"). */
  | { type: 'direct'; session: string | null }
  | { type: 'permission.asked'; ask: Ask }
  | { type: 'permission.resolved'; id: string; decision: 'allow' | 'deny' | 'always' | null }
  | { type: 'denial'; id: string }
  | { type: 'denial.plain'; id: string }
  | { type: 'permission.plain'; id: string; plain: Plain; line: string }
)

/** What a request does, in plain words in his language. Mirrors server/app/services/plain_words.ts */
export interface Plain {
  does: string
  risk: string
}

/** Something auto mode blocked in a session. Mirrors server/app/services/denials.ts */
export interface Denial {
  id: string
  session: string
  sessionId: string
  cwd: string | null
  tool: string
  action: string
  full?: string
  plain?: Plain | null
  line?: string
  old?: boolean
  reason: string
  rule: { kind: 'soft' | 'hard' | 'server' | 'unknown'; text: string | null }
  at: number
  allowed: boolean
  draft: string
}

export interface PermissionRules {
  autoAllow: string[]
  autoAllowed?: Array<{ rule: string; session: string | null; plain: Plain | null; on: string | null }>
  scopes: Array<{ scope: string; file: string; allow: string[]; deny: string[]; ask: string[] }>
  softDeny: Array<{ label: string; text: string }>
  hardDeny: Array<{ label: string; text: string }>
}

/** A session's permission prompt (or question) waiting for his answer. Mirrors server/app/services/permissions.ts */
export interface Ask {
  id: string
  session: string
  cwd: string | null
  tool: string
  kind: 'permission' | 'question'
  summary: string
  detail: string
  line?: string
  plain?: Plain | null
  questions?: Array<{ question: string; header?: string; options: Array<{ label: string; description?: string }>; multiSelect?: boolean }>
  canAlways: boolean
  at: number
  expiresAt: number
}

/** Smart Queue: an update a session sent, kept until he reads it (24 h). Mirrors server/app/services/queue.ts */
export interface QueueItem {
  id: string
  from: string | null
  text: string
  state: string
  priority: 'urgent' | 'normal' | 'low'
  at: number
  read: boolean
}
export type QueueCounts = { urgent: number; normal: number; low: number }

export interface TurnRecord {
  id: string
  text: string
  source: 'voice' | 'text' | 'live'
  status: 'queued' | 'running' | 'completed' | 'failed'
  result?: { state: TurnState; target: string | null; text: string }
  error?: string
}

export interface Status {
  coordinator: { status: string; busy: boolean; queued: number; name: string }
  speech: { sttModel: string; ttsModel: string; defaultVoice: string; defaultSpeed: number; voices: string[] }
}

export interface SessionSummary {
  name: string
  status: string | null
  state: string | null
  live: boolean
  project: string | null
  /** Spoken aliases for this session ("secretary"). */
  aliases?: string[]
}
