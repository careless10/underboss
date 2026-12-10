import { useEffect, useState } from 'react'

export interface Settings {
  mode: 'live' | 'liveg' | 'tap' | 'chat' // Live: full-duplex call. Tap: record → spoken reply. Chat: type → text reply, silent.
  liveVoice: string // '' = server default
  liveGVoice: string // Live G (Gemini) voice, '' = server default
  chatTarget: string // Chat mode "To:" — '' = everyone (general), else a session name
  voice: string // '' = server default
  speed: number
  speakUpdates: boolean // read out messages that sessions send back later
  autoSend: boolean // send automatically after a pause instead of a second tap
  handsFree: boolean // listen again automatically after each reply
  keepAwake: boolean // hold a screen wake lock while the app is open
}

const DEFAULTS: Settings = {
  mode: 'liveg',
  liveVoice: '',
  liveGVoice: '',
  chatTarget: '',
  voice: '',
  speed: 1,
  speakUpdates: true,
  autoSend: true,
  handsFree: false,
  keepAwake: false,
}

const KEY = 'vb_settings_v1'

function load(): Settings {
  try {
    const saved = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
    // OpenAI Live was switched off (2026-10-09); Live G is the live voice now.
    if (saved.mode === 'live') saved.mode = 'liveg'
    return saved
  } catch {
    return DEFAULTS
  }
}

export function useSettings() {
  const [settings, setSettings] = useState<Settings>(load)
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(settings))
    } catch {}
  }, [settings])
  const update = (patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch }))
  return [settings, update] as const
}

export function uuid(): string {
  if (crypto.randomUUID) return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
