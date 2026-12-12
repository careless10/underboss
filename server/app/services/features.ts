import fs from 'node:fs'
import path from 'node:path'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import { connectorsOn } from '#services/connectors'
import { projectRoot } from '#services/paths'
import { isOwner } from '#services/profile'
import { remindersEnabled } from '#services/reminders'

/**
 * What Underboss can do, in one place (Menawer by voice, 2026-12-12: the helper should know the features "from one
 * always up-to-date place"). The list is coordinator/features.json: it ships in the plugin, so a computer that updates
 * itself gets the new list with the new features, and the helper reads it at its next start, right after the update.
 * bin/publish-plugin.mjs refuses a version the list wasn't checked for.
 */
export interface Feature {
  id: string
  name: string
  what: string
  how: string
  phones?: string
  state?: string
  since?: string
  for?: 'customers' | 'owner'
}
export interface FeatureList {
  checkedFor: string
  features: Feature[]
  not: string[]
}

const read = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function featureList(file = path.join(projectRoot(), 'coordinator', 'features.json')): FeatureList | null {
  const l = read(file)
  if (!Array.isArray(l?.features)) {
    logger.warn({ file }, 'features: no readable list')
    return null
  }
  return { checkedFor: String(l.checkedFor ?? ''), features: l.features, not: Array.isArray(l.not) ? l.not : [] }
}

/** The plugin version this computer runs (the setup writes it); '' on a bridge set up by hand. */
export const installedVersion = () => String(read(path.join(projectRoot(), '..', 'config.json'))?.pluginVersion ?? '')

/** How a switch stands right now, in words the helper can repeat; '' when there's nothing to add, null when this computer doesn't have it at all. */
const STATES: Record<string, () => string | null> = {
  reminders: () => (remindersEnabled() ? '' : 'Switched off on this computer.'),
  connectors: () => (connectorsOn() ? '' : 'Switched off on this computer.'),
  credit: () => (env.get('VOICE_RELAY_TOKEN') ? '' : 'This computer uses its own Google and OpenAI keys, so there is no credit to run out here.'),
  version: () => (installedVersion() ? `This computer has version ${installedVersion()}.` : ''),
}
/** Add-ons say how they stand themselves (services/whatsapp.ts), so this file needn't know them. */
export const featureState = (id: string, state: () => string | null) => void (STATES[id] = state)

/** The "What Underboss can do" part of the helper's instructions. Written for anyone: no name, no he or she. */
export function featureNotes(list = featureList(), owner = isOwner()): string {
  if (!list) return ''
  const mine = list.features.filter((f) => (!f.for || f.for === (owner ? 'owner' : 'customers')) && !(f.state && STATES[f.state]?.() === null))
  const line = (f: Feature) => {
    const state = f.state ? (STATES[f.state]?.() ?? '') : ''
    return `- **${f.name}:** ${[f.what, `How: ${f.how}`, f.phones, state].filter(Boolean).join(' ')}`
  }
  const fresh = mine.filter((f) => f.since === list.checkedFor).map((f) => f.name)
  return [
    '## What Underboss can do',
    '',
    'Answer "what can you do?", "can it …?" and "how do I …?" about Underboss from this list only, never from memory: it is updated with every version. Name two or three things that fit this person, one short sentence each, then offer more. If something isn\'t here, say Underboss can\'t do it yet. If a screen isn\'t where this list says, their app may be older: the version and a button to check are at the bottom of the menu.',
    '',
    ...mine.map(line),
    '',
    `**Not possible:** ${list.not.join(' ')}`,
    ...(fresh.length ? ['', `**New in this version:** ${fresh.join(', ')}. Mention it only when they ask what's new.`] : []),
  ].join('\n')
}
