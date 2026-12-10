// Copied from mobile/src/lib/agents.ts (same rules on the web); keep the two in step.
/** An agent the call is working with, shown as a mascot around the orb. */
export type AgentPose = 'idle' | 'working' | 'done' | 'needs'
export type Animal = 'muscle' | 'fixer' | 'runner' | 'boss' | 'consigliere'
export type Agent = {
  name: string
  animal: Animal
  pose: AgentPose
  at: number
  slot?: number
  /** The latest thing said: your message to it ("You: …") or its reply. */
  note?: string
  /** From the session list: working right now. */
  busy?: boolean
  /** From the session list: its model ("Opus 5.5"), how full its context is (0–100) and its permission mode. */
  modelName?: string | null
  contextPct?: number | null
  mode?: string | null
  /** A compact from the Voice app in progress (the robot shows it and is locked). */
  compacting?: 'queued' | 'bracing' | 'compacting' | null
}

export const MAX_AGENTS = 8 // spread around the orb; past 8 the least recently active wait off screen
const MAX_TRACKED = 12 // agents remembered from events, before picking the active ones
export const ACTIVE_MS = 10 * 60_000 // an agent you talked to stays this long after its last news
export const DONE_MS = 8_000 // a finished agent cheers this long, then goes back to idle

// Each project has its own mafia robot, lit in its colour; anything else is the secretary's consigliere.
const BY_PROJECT: [RegExp, Animal][] = [
  [/^fannan/i, 'muscle'],
  [/^meqnas/i, 'fixer'],
  [/^sho6sho6/i, 'runner'],
]
export const animalFor = (name: string): Animal => BY_PROJECT.find(([re]) => re.test(name))?.[1] ?? 'consigliere'

// Project badge colours (the call screen palette); other projects get a neutral badge.
const PROJECT_COLOR: Record<string, string> = {
  fannan: '#B69CFF',
  meqnas: '#86B97E',
  sho6sho6: '#FFB77D',
}
const PROJECT_LABEL: Record<string, string> = {
  fannan: 'Fannan',
  meqnas: 'Meqnas',
  sho6sho6: 'sho6sho6',
}

/** "fannan-developer" → project Fannan (its colour), role "developer". A name with no dash has no project. */
export function nameParts(name: string): {
  project: string | null
  color: string | null
  role: string
} {
  const m = name.match(/^([^-_ ]+)[-_ ](.+)$/)
  if (!m) return { project: null, color: null, role: name }
  const key = m[1].toLowerCase()
  return {
    project: PROJECT_LABEL[key] ?? m[1][0].toUpperCase() + m[1].slice(1),
    color: PROJECT_COLOR[key] ?? null,
    role: m[2].replace(/[-_]/g, ' '),
  }
}

export const POSE_LABEL: Record<AgentPose, string> = {
  idle: 'idle',
  working: 'working',
  done: 'done',
  needs: 'needs you',
}

/**
 * Moves one agent to a pose. An agent keeps its place in the list (its slot around the orb); a new
 * one takes a free place, or the place of the agent that's been quiet longest.
 */
export function setAgentPose(list: Agent[], name: string, pose: AgentPose, at = Date.now(), note?: string): Agent[] {
  const i = list.findIndex((a) => a.name === name)
  const next: Agent = { name, animal: animalFor(name), pose, at, note: note ?? list[i]?.note }
  if (i >= 0) return list.map((a, j) => (j === i ? next : a))
  if (list.length < MAX_TRACKED) return [...list, next]
  const oldest = list.reduce((o, a, j) => (a.at < list[o].at ? j : o), 0)
  return list.map((a, j) => (j === oldest ? next : a))
}

/** What to draw now: a "done" older than DONE_MS shows as idle. */
export const shownPose = (a: Agent, now: number): AgentPose => (a.pose === 'done' && now - a.at > DONE_MS ? 'idle' : a.pose)

/** A running Claude session as the bridge lists it (`claude agents`). */
export type LiveSession = {
  name: string
  live: boolean
  status: string | null
  modelName?: string | null
  contextPct?: number | null
  mode?: string | null
  compacting?: 'queued' | 'bracing' | 'compacting' | null
}

/**
 * Who to show right now: agents you've talked to recently, or that are busy or waiting on you,
 * but only while their session is running (a stopped or closed session never shows). Busy
 * sessions you haven't talked to show too, working. `sessions` is null until the first list
 * arrives (or if it can't be read); then only the recent-talk rule applies.
 */
export function activeAgents(tracked: Agent[], sessions: LiveSession[] | null, now: number): Agent[] {
  const byName = new Map((sessions ?? []).map((s) => [s.name, s]))
  const out: Agent[] = []
  for (const a of tracked) {
    const s = byName.get(a.name)
    if (sessions && !s?.live) continue
    const busy = s?.status === 'busy'
    if (!busy && a.pose !== 'needs' && now - a.at > ACTIVE_MS) continue
    const info = { busy, modelName: s?.modelName, contextPct: s?.contextPct, mode: s?.mode, compacting: s?.compacting }
    out.push(busy && shownPose(a, now) === 'idle' ? { ...a, ...info, pose: 'working' } : { ...a, ...info })
  }
  for (const s of sessions ?? [])
    if (s.live && s.status === 'busy' && !out.some((a) => a.name === s.name))
      out.push({
        name: s.name,
        animal: animalFor(s.name),
        pose: 'working',
        at: 0,
        modelName: s.modelName,
        contextPct: s.contextPct,
        mode: s.mode,
        compacting: s.compacting,
      }) // at 0: after the agents you talked to
  // the agents you talked to most recently come first
  return out.sort((a, b) => b.at - a.at).slice(0, MAX_AGENTS)
}

/** Keeps each agent in the slot it already had, so the others never move; newcomers take a free one. */
export function assignSlots(prev: Agent[], next: Agent[]): Agent[] {
  const kept = new Map(prev.map((a) => [a.name, a.slot]))
  const used = new Set<number>()
  const withSlots = next.map((a) => {
    const slot = kept.get(a.name)
    if (slot !== undefined && !used.has(slot)) {
      used.add(slot)
      return { ...a, slot }
    }
    return a
  })
  return withSlots.map((a) => {
    if (a.slot !== undefined && kept.get(a.name) === a.slot) return a
    let slot = 0
    while (used.has(slot)) slot++
    used.add(slot)
    return { ...a, slot }
  })
}
