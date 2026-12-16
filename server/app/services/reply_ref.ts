import type { ReplyRef } from '#services/event_hub'

/**
 * Replying to a Chat message (16 Dec 2026, Menawer by voice: "reply to a specific message, like WhatsApp, so the
 * coordinator knows exactly what my answer refers to"; and a choice button "arrives as just 'My choice: X'"). The app
 * sends which message his words answer; the coordinator gets it as one line in front of his words, Chat keeps it on his
 * message (`turn.queued.replyTo`) for the quote above it.
 */
const QUOTE_MAX = 400

/** What the app sent, checked: an id, a quote (cut to 400 characters), and the session it came from (null = the helper or him). */
export function readReplyRef(raw: unknown): ReplyRef | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.slice(0, 100) : ''
  const text = typeof r.text === 'string' ? r.text.replace(/\s+/g, ' ').trim() : ''
  if (!id || !text) return null
  const from = typeof r.from === 'string' && r.from.trim() ? r.from.trim().slice(0, 100) : null
  return { id, text: text.length > QUOTE_MAX ? `${text.slice(0, QUOTE_MAX - 1)}…` : text, from }
}

/** The line the coordinator reads: which message his words answer. */
export function replyLine(r: ReplyRef): string {
  const who = r.from ? `${r.from}'s message` : 'this earlier message'
  return `[replying to ${who}: «${r.text.replace(/[«»]/g, '"')}»]`
}

/** His text with the reply line in front of his words, after a leading [target: …] or [direct: …] tag (those stay first). */
export function withReply(text: string, r: ReplyRef | null): string {
  if (!r) return text
  const m = /^(\[(?:target|direct): [^\]]*\]\s*)/.exec(text)
  return m ? `${m[1]}${replyLine(r)}\n${text.slice(m[1].length)}` : `${replyLine(r)}\n${text}`
}
