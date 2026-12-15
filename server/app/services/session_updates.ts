import hub, { type HubEvent } from '#services/event_hub'
import { chatHistory } from '#services/chat_history'
import { spokenStatus } from '#services/spoken'

/** At most this many events per answer (the newest). */
export const UPDATES_MAX = 20

type Completed = Extract<HubEvent, { type: 'turn.completed' }>
type Wanted = Completed | Extract<HubEvent, { type: 'phone.action' }> | Extract<HubEvent, { type: 'turn.settled' }>
const isPeer = (e: HubEvent): e is Completed => e.type === 'turn.completed' && e.origin === 'peer'
// turn.settled: the smart queue's "don't read this one" (services/reading.ts), so a phone whose stream died hears of it too.
const isWanted = (e: HubEvent): e is Wanted => isPeer(e) || e.type === 'phone.action' || e.type === 'turn.settled'
const key = (e: Wanted) => `${e.type}:${e.id}`

/**
 * What GET /api/updates answers Fake real-time's poll with: session updates (a session's own
 * turn.completed, origin 'peer') and phone actions since `since` (the bridge's clock), oldest first.
 *
 * Also from the saved Chat history, not only the hub's in-memory window (Menawer, 2026-12-11: "some
 * messages aren't being read aloud"; at 23:03:25 a Meqnas update came 5 s before a bridge restart, the
 * hub's window was emptied and the phone's next poll found nothing). And `spoken`: which of them were
 * already read aloud (turn.spoken: in this bridge's memory, or kept in Chat history across a restart),
 * so a phone replaying what it missed after its run restarted skips those.
 */
export function sessionUpdatesSince(since: number, live: HubEvent[] = hub.since(0), kept: HubEvent[] = chatHistory()) {
  const byId = new Map<string, Wanted>()
  for (const e of kept) if ((isPeer(e) || e.type === 'turn.settled') && e.at >= since) byId.set(key(e), e)
  for (const e of live) if (isWanted(e) && e.at >= since) byId.set(key(e), e) // the hub's own copy wins
  const events = [...byId.values()].sort((a, b) => a.at - b.at).slice(-UPDATES_MAX)
  const read = new Set<string>()
  for (const e of [...kept, ...live]) if (e.type === 'turn.spoken') read.add(e.id)
  const spoken = events.filter(isPeer).filter((e) => read.has(e.id) || spokenStatus(e.id) !== null).map((e) => e.id)
  return { events, spoken }
}
