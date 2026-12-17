import type { Ask } from '#services/permissions'
import type { Plain } from '#services/plain_words'
import type { VoiceLine } from '#services/transcript'
import { EventEmitter } from 'node:events'

/** The Chat message his message answers (long-press, Reply; or a choice button): its id, a quote and who sent it. */
export type ReplyRef = { id: string; text: string; from: string | null }

/**
 * Everything the phone needs to know arrives as an event on one replayable stream.
 * Each event gets a sequence number; a reconnecting client sends the last one it saw
 * (SSE Last-Event-ID) and receives what it missed, so updates that arrive while the
 * phone is locked or offline are not lost (as long as the bridge keeps running).
 */
export type TurnSource = 'voice' | 'text' | 'live'
export type TurnState = 'answer' | 'question' | 'sent' | 'ack' | 'done' | 'blocked' | 'error' | 'info'

/** A request allowed from the app: Chat shows `text` as one line, and this behind Details (services/allow_flow.ts). */
export type Allowed = { session: string; refusedAt: number; tool: string; request: string; rule: string; risk?: string }

export type HubEventBody =
  | { type: 'coordinator'; status: 'starting' | 'ready' | 'restarting' | 'down'; detail?: string }
  /** How full the coordinator's context is: tokens now, and where the bridge compacts it. */
  | { type: 'coordinator.context'; tokens: number; limit: number; compacting: boolean }
  /** What each working session is doing now, in a few words (services/doing.ts); sent when a line changes, never replayed. */
  | { type: 'agents.doing'; doing: Record<string, string> }
  /** `note`: a voice note sent in Chat, shown and played as one (services/voice_note.ts); `text` is its words. */
  | { type: 'turn.queued'; id: string; text: string; source: TurnSource; note?: { secs: number; wave: string }; allowed?: Allowed; replyTo?: ReplyRef }
  | {
      type: 'live'
      status: 'connecting' | 'started' | 'closed'
      sessionId?: string
      reason?: string
      seconds?: number
    }
  | { type: 'turn.started'; id: string; origin: 'user' | 'peer' }
  | { type: 'activity'; id: string; label: string }
  /**
   * What the coordinator did for a turn, for the label on Chat's bubble (Menawer, 2026-12-06): a reminder set or
   * cancelled, a calendar event added, changed or removed, a Codex hand-off. `when`: the time it is for, as given.
   */
  | { type: 'turn.tag'; id: string; kind: 'reminder' | 'calendar' | 'codex'; action?: string; title?: string; when?: string }
  // What the phone says by itself, when the person's languages change (services/profile.ts)
  | { type: 'says'; says: { key: string; hello: string[]; again: string; languages: string } | null }
  | {
      type: 'delivery'
      id: string
      to: string
      status: 'sending' | 'delivered' | 'failed'
      detail?: string
    }
  | {
      type: 'turn.completed'
      id: string
      origin: 'user' | 'peer'
      state: TurnState
      target: string | null
      text: string
      media?: Array<{ id: string; name: string; kind: 'image' | 'video' }>
      links?: Array<{ url: string; title: string }>
      /** Options a session asked him to pick from (`[[choices: …]]`): buttons on the phone. */
      choices?: string[]
      /** Replies not read aloud yet that this one settles (services/reading.ts). Always there from bridges with the smart queue: the phone then follows its rules. */
      settles?: string[]
    }
  /** A reply Voice hadn't read yet, settled by reply `by` (answered, or said again in it): not read, marked in Chat. */
  | { type: 'turn.settled'; id: string; by: string }
  /**
   * "Show me": the phone opens these pictures full screen if Voice is in front (services/pictures.ts,
   * the coordinator's tools/phone.mjs show). Not replayed; older apps ignore it.
   */
  | { type: 'pictures.show'; id: string; from: string | null; media: Array<{ id: string; name: string; kind: 'image' | 'video' }>; index: number }
  | { type: 'turn.failed'; id: string; error: string }
  /** The quick-reply trial's line for his turn (services/quick_line.ts), said by the phone at once; not replayed. */
  /** `end`: his words end the conversation (services/ending.ts): the line is the farewell, the phone stops after it. Only to phones that sent `ends`. */
  | { type: 'turn.quick'; id: string; text: string; lang: string; ms: number; clip?: string; end?: 'goodbye' | 'call_back' }
  /**
   * A reply read aloud to him to the end ('read') or cut off ('cut'); services/spoken.ts. `twice`: cut off a second time, so
   * it counts as heard. `heard`, on a cut: whether it counts as heard (the 3-second rule); missing from apps that don't say.
   */
  | { type: 'turn.spoken'; id: string; status: 'read' | 'cut'; via: 'fake-real-time' | 'tap' | 'real-time'; twice?: boolean; heard?: boolean }
  // Smart Queue: unread counts changed (docs/smart-queue-plan.md)
  | { type: 'queue'; urgent: number; normal: number; low: number }
  /** The session his requests go straight to ("Talk to this agent" / "let me talk to …"); null = the coordinator. */
  | { type: 'direct'; session: string | null }
  /** What sessions are called on the screens, when it changed (services/shown_names.ts). */
  | { type: 'names'; names: Record<string, { name: string; was?: string }> }
  /** A session's permission prompt (or question) waiting for his answer in the Voice app. */
  | { type: 'permission.asked'; ask: Ask }
  /** Answered (decision), or no answer came (null). */
  | { type: 'permission.resolved'; id: string; decision: 'allow' | 'deny' | 'always' | null }
  /** Auto mode blocked something (the PermissionDenied hook): the app's "Recently denied" reloads. */
  | { type: 'denial'; id: string }
  /** Its plain words are ready (services/plain_words.ts), or a rule's (`rules`): an open Permissions page reloads. */
  | { type: 'denial.plain'; id: string }
  /** A waiting card's plain words are ready. */
  | { type: 'permission.plain'; id: string; plain: Plain; line: string }
  /** A compact from the Voice app moved on (the robot shows it and is locked until done or failed). */
  | { type: 'session.compact'; name: string; step: 'queued' | 'bracing' | 'compacting' | 'done' | 'failed'; detail?: string }
  /** A line of the call transcript (what Gemini heard, what the voice said, what it asked Claude). */
  | { type: 'voice.line'; line: VoiceLine }
  /** His reminders changed (set, cancelled, done): the phone re-syncs its alarms. */
  | { type: 'reminders'; pending: number }
  /** A paid relay's balance changed (docs/relay-billing-plan.md 7.1): micro-dollars, for the app's "call time left". */
  | { type: 'account.balance'; micro: number }
  | { type: 'claude.limits'; available: boolean | null; at: number | null; limits: { kind: string; percent: number; resetsAt: number | null; scope: string | null }[] }
  /**
   * Directions, a link or a browser step for the phone running Fake real-time (no Live call to carry
   * it; services/phone_actions.ts). Only that device acts on it, once per id.
   */
  | {
      type: 'phone.action'
      id: string
      action: 'maps' | 'link' | 'browser'
      url?: string
      title?: string
      destination?: string
      step?: { action: string; url?: string; target?: string; direction?: 'up' | 'down' }
    }

export type HubEvent = HubEventBody & { seq: number; at: number }

const MAX_EVENTS = 500

class EventHub extends EventEmitter {
  #seq = 0
  #events: HubEvent[] = []
  // Changes on every bridge restart, so clients know an old Last-Event-ID can't be replayed.
  readonly epoch = Date.now().toString(36)

  /**
   * `replay: false` sends it to connected clients only, without keeping it for reconnects: for
   * chatty events the app reloads anyway (call transcript lines), so they never push the
   * updates that matter out of the replay window.
   */
  publish(body: HubEventBody, { replay = true }: { replay?: boolean } = {}): HubEvent {
    const event = { ...body, seq: ++this.#seq, at: Date.now() } as HubEvent
    if (replay) {
      this.#events.push(event)
      if (this.#events.length > MAX_EVENTS) this.#events.shift()
    }
    this.emit('event', event)
    return event
  }

  since(seq: number): HubEvent[] {
    return this.#events.filter((e) => e.seq > seq)
  }

  get(seq: number): HubEvent | undefined {
    return this.#events.find((e) => e.seq === seq)
  }

  get lastSeq() {
    return this.#seq
  }
}

const hub = new EventHub()
hub.setMaxListeners(50)
export default hub
