import hub, { type HubEvent } from '#services/event_hub'
import { chatHistory } from '#services/chat_history'
import { presenceMode } from '#services/presence'

/**
 * "Show me" (Menawer, 2026-12-10: pictures where he already is, full screen only when he asks). The coordinator runs
 * `tools/phone.mjs show [from <session>] [n]`; the bridge finds the latest reply that carried pictures (from that
 * session, if named) in Chat's history and publishes `pictures.show`, which the phone opens full screen when Voice is
 * in front. Nothing opens by itself when pictures arrive: they show in the Chat message and as a card on Live.
 */

type MediaItem = { id: string; name: string; kind: 'image' | 'video' }
export type PictureSet = { id: string; from: string | null; media: MediaItem[] }

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9؀-ۿ]+/g, '')

/** The newest reply with pictures, from `from` when given (names match loosely: "meqnas ui" = meqnas-ui). */
export function latestPictures(events: HubEvent[], from = ''): PictureSet | null {
  const want = norm(from)
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type !== 'turn.completed' || !e.media?.length) continue
    if (want) {
      const have = norm(e.target ?? '')
      if (!have || !(have.includes(want) || want.includes(have))) continue
    }
    return { id: e.id, from: e.target, media: e.media }
  }
  return null
}

/** Opens a set on the phone (picture `index`, counted from 1). Null when there is nothing to show. */
export function showPictures(from = '', index = 1, events: HubEvent[] = chatHistory()) {
  const set = latestPictures(events, from)
  if (!set) return null
  const at = Math.min(Math.max(1, Math.floor(index) || 1), set.media.length) - 1
  hub.publish({ type: 'pictures.show', id: set.id, from: set.from, media: set.media, index: at }, { replay: false })
  return { pictures: set.media.length, from: set.from, showing: at + 1, appOpen: presenceMode() === 'phone' }
}
