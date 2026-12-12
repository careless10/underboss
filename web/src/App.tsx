import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { api, ApiError } from './lib/api'
import { EventStream, type ConnState } from './lib/events'
import { EARCONS, MicError, Player, primeAudioContext, Recording } from './lib/audio'
import { useSettings, uuid } from './lib/settings'
import type { Ask, HubEvent, MediaItem, QueueCounts, SessionSummary, Status, TurnState } from './lib/types'
import { MediaButton, MediaViewer, mediaUrl, type ViewerItem } from './Media'
import { startPresence } from './lib/push'
import { isNativeApp, nativeCallActive, nativeCaps, nativeReady, onNative, toNative } from './lib/native'
import { MicOff, Phone, Settings as SettingsIcon, Unlink } from 'lucide-react'
import { Orb, type OrbMode } from './Orb'
import { activeAgents, assignSlots, setAgentPose, type Agent, type LiveSession } from './lib/agents'
import { Mascots } from './Mascots'
import { Bell } from './Bell'
import { Asks } from './Asks'
import { PermissionsButton } from './Permissions'
import { useLive } from './lib/useLive'
import { useLiveG } from './lib/useLiveG'
import { diag } from './lib/diag'
import Login, { pairingFromUrl } from './Login'
import { Panels, type PanelName } from './Panels'

export type Phase = 'idle' | 'listening' | 'transcribing' | 'working' | 'speaking'

export interface Entry {
  key: string
  kind: 'you' | 'claude' | 'update' | 'delivery' | 'error'
  text: string
  state?: TurnState
  target?: string | null
  media?: MediaItem[]
  links?: Array<{ url: string; title: string }>
  at: number
}

const PHASE_LABEL: Record<Phase, string> = {
  idle: 'Tap to talk',
  listening: 'Listening…',
  transcribing: 'Transcribing…',
  working: 'Working…',
  speaking: 'Speaking…',
}

const STATE_LABEL: Partial<Record<TurnState, string>> = {
  sent: 'Sent, waiting for reply',
  ack: 'Acknowledged, not finished',
  done: 'Finished',
  blocked: 'Needs you',
  question: 'Question',
  error: 'Problem',
}

export default function App() {
  const [auth, setAuth] = useState<'checking' | 'out' | 'in'>('checking')
  useEffect(() => {
    api
      .me()
      .then((r) => setAuth(r.authenticated ? 'in' : 'out'))
      .catch(() => setAuth('out'))
  }, [])

  if (auth === 'checking') return <div className="splash" />
  // A pairing QR code opens /pair: offer the Voice app even if this browser is signed in.
  if (auth === 'out' || pairingFromUrl()) return <Login onDone={() => setAuth('in')} />
  return <VoiceApp onSignedOut={() => setAuth('out')} />
}

function VoiceApp({ onSignedOut }: { onSignedOut: () => void }) {
  const [settings, updateSettings] = useSettings()
  const [phase, setPhaseState] = useState<Phase>('idle')
  const [conn, setConn] = useState<ConnState>('connecting')
  const [status, setStatus] = useState<Status | null>(null)
  const [coordinator, setCoordinator] = useState('starting')
  const [focus, setFocus] = useState<string | null>(null)
  const [subtitle, setSubtitle] = useState('')
  const [notice, setNotice] = useState<{ text: string; kind: 'error' | 'info' } | null>(null)
  const [entries, setEntries] = useState<Entry[]>([])
  const [panel, setPanel] = useState<PanelName>(null)
  // The robots around the call button (as in the iPhone app): who the call is working with.
  // A delivery puts that agent to work; its reply says done or needs you.
  const [tracked, setTracked] = useState<Agent[]>([])
  const [sessions, setSessions] = useState<LiveSession[] | null>(null)
  const [agents, setAgents] = useState<Agent[]>([])
  const asked = useRef(new Map<string, string>()) // request id → what he asked (the robot's note)
  // "Talk to this agent": his requests go straight to that session until he stops it or the call ends.
  const [direct, setDirectState] = useState<string | null>(null)
  const chooseDirect = (session: string | null) => {
    const before = direct
    setDirectState(session)
    api.setDirect(session).catch(() => setDirectState(before))
  }
  // The notifications bell (Smart Queue) counts; `queueVersion` reloads an open list.
  const [queue, setQueue] = useState<QueueCounts>({ urgent: 0, normal: 0, low: 0 })
  // Permission prompts and questions from sessions, waiting for his tap.
  const [asks, setAsks] = useState<Ask[]>([])
  const [denialsVersion, setDenialsVersion] = useState(0) // a new denial reloads an open Permissions sheet
  const dropAsk = useCallback((id: string) => setAsks((l) => l.filter((a) => a.id !== id)), [])
  const [queueVersion, setQueueVersion] = useState(0)
  const [waitingOn, setWaitingOn] = useState<string[]>([])
  // Pictures and videos sessions sent; viewed in a pop-up that never interrupts a call.
  const [media, setMedia] = useState<ViewerItem[]>([])
  const [viewer, setViewer] = useState<number | null>(null)
  const [viewerList, setViewerList] = useState<ViewerItem[] | null>(null) // from the Media tab
  const [mediaVersion, setMediaVersion] = useState(0)
  const [seenMedia, setSeenMedia] = useState<string | null>(null)
  // Session updates that arrived while the app was closed (e.g. opened from a notification).
  const [unheard, setUnheard] = useState<Array<{ seq: number; text: string }>>([])
  // The native app is running a call itself (answered from the iPhone call screen).
  const [nativeCall, setNativeCall] = useState<{ muted: boolean } | null>(null)
  // Live status lines under the call button: what the assistant is doing right now (quiet, no sound).
  const [feed, setFeed] = useState<Array<{ key: string; text: string }>>([])
  // Links from the latest reply, shown on the call screen until the next call.
  const [callLinks, setCallLinks] = useState<Array<{ url: string; title: string }>>([])
  const pushFeed = useCallback((key: string, text: string) => {
    setFeed((f) => [...f.filter((x) => x.key !== key), { key, text }].slice(-3))
  }, [])
  // What the native call is doing, for the big button: speaking, captions, call time.
  const [nativeLive, setNativeLive] = useState<{
    speaking: boolean
    caption: { role: 'user' | 'assistant'; text: string } | null
    startedAt: number
  }>({ speaking: false, caption: null, startedAt: 0 })
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!nativeCall) return
    const t = setInterval(() => setTick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [Boolean(nativeCall)])
  // Native app: calls on the loudspeaker or the earpiece (switchable mid-call, remembered).
  const [speakerOn, setSpeakerOn] = useState(() => {
    try {
      return localStorage.getItem('callSpeaker') !== 'false'
    } catch {
      return true
    }
  })
  useEffect(() => {
    if (isNativeApp()) toNative({ type: 'speaker', on: speakerOn })
  }, [speakerOn])
  useEffect(startPresence, [])
  // Native app: answering an incoming call (CallKit) starts a Live call that says the news.
  useEffect(() => {
    if (!isNativeApp()) return
    onNative({
      onAnswer: ({ text }) => {
        updateSettings({ mode: 'liveg' })
        liveGStart.current(text ? [text] : [], false)
      },
      onEnd: () => liveGEnd.current(),
      onNativeCall: (active, muted) => {
        setNativeCall((was) => {
          if (active && !was) setNativeLive({ speaking: false, caption: null, startedAt: Date.now() })
          return active ? { muted } : null
        })
      },
      onNativeEvent: (e) => {
        if (e.type === 'speaking') setNativeLive((l) => ({ ...l, speaking: e.on === 'true' }))
        else if (e.type === 'caption' && e.text) {
          const role = e.role === 'user' ? 'user' : 'assistant'
          setNativeLive((l) => ({
            ...l,
            caption: l.caption?.role === role ? { role, text: l.caption.text + e.text } : { role, text: e.text! },
          }))
        } else if (e.type === 'turn_complete') setNativeLive((l) => ({ ...l, caption: null }))
      },
    })
    nativeReady()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // The app runs calls natively too; it needs the chosen Gemini voice.
  useEffect(() => {
    if (isNativeApp()) toNative({ type: 'settings', liveGVoice: settings.liveGVoice })
  }, [settings.liveGVoice])
  const live = useLive({
    voice: settings.liveVoice,
    onLine: (kind, text) => log({ kind, text }),
    onNotice: (text, kind) => setNotice({ text, kind }),
  })
  const liveG = useLiveG({
    voice: settings.liveGVoice,
    onLine: (kind, text) => log({ kind, text }),
    onNotice: (text, kind) => setNotice({ text, kind }),
    onBlocked: (missed) => setUnheard((u) => [...u, ...missed.map((text) => ({ seq: -1, text }))].slice(-5)),
  })
  const [voiceLists, setVoiceLists] = useState<{ live: string[]; liveg: string[] }>({ live: [], liveg: [] })
  useEffect(() => {
    api.liveInfo().then((r) => setVoiceLists({ live: r.voices, liveg: (r as any).gVoices ?? [] }), () => {})
  }, [])
  const liveOnHub = useRef(live.onHub)
  liveOnHub.current = live.onHub
  const liveGOnHub = useRef(liveG.onHub)
  liveGOnHub.current = liveG.onHub
  // In the iPhone app, Live calls run natively (CallKit): they keep listening with the app in
  // the background or the phone locked, which a web page can't.
  const startLiveG = (recap: string[] = [], callback = false) => {
    if (isNativeApp() && nativeCaps.outgoing === 'true') toNative({ type: 'startCall', recap })
    else liveG.start(recap, callback)
  }
  const liveGStart = useRef(startLiveG)
  liveGStart.current = startLiveG
  const liveGEnd = useRef(liveG.end)
  liveGEnd.current = liveG.end
  // Tell the native app when a Live call ends, so its CallKit call screen closes too.
  const wasInCall = useRef(false)
  // A fresh call starts with an empty status strip.
  const callOn = liveG.state !== 'off' || Boolean(nativeCall)
  useEffect(() => {
    if (callOn) {
      setFeed([])
      setCallLinks([])
    }
  }, [callOn])
  useEffect(() => {
    if (liveG.state !== 'off') wasInCall.current = true
    else if (wasInCall.current) {
      wasInCall.current = false
      toNative({ type: 'callEnded' })
    }
  }, [liveG.state])

  const phaseRef = useRef<Phase>('idle')
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const recording = useRef<Recording | null>(null)
  const player = useRef<Player | null>(null)
  const earcons = useRef<Player | null>(null)
  const pending = useRef(new Set<string>()) // our turns awaiting an answer
  const speakQueue = useRef<Array<{ seq: number | null; text: string; peer: boolean }>>([])
  const levelEl = useRef<HTMLDivElement>(null)

  const setPhase = useCallback((p: Phase) => {
    phaseRef.current = p
    setPhaseState(p)
  }, [])

  const settle = useCallback(() => {
    // Back to rest: "working" while anything is outstanding, otherwise idle.
    if (phaseRef.current === 'listening' || phaseRef.current === 'transcribing') return
    setPhase(pending.current.size ? 'working' : 'idle')
  }, [setPhase])

  const log = useCallback((e: Omit<Entry, 'at' | 'key'> & { key?: string }) => {
    setEntries((list) => {
      const entry = { ...e, key: e.key ?? uuid(), at: Date.now() }
      const i = list.findIndex((x) => x.key === entry.key)
      const next = i >= 0 ? list.map((x, j) => (j === i ? entry : x)) : [...list, entry]
      return next.slice(-150)
    })
  }, [])

  const beep = useCallback((name: keyof typeof EARCONS) => earcons.current?.play(EARCONS[name]), [])

  useEffect(() => {
    player.current = new Player()
    earcons.current = new Player()
    api.status().then((s) => {
      setStatus(s)
      setCoordinator(s.coordinator.status)
    }, () => {})
  }, [])

  // ---------------------------------------------------------------- speaking
  const startListeningRef = useRef<() => void>(() => {})

  const pumpSpeech = useCallback(async () => {
    const p = phaseRef.current
    if (p === 'listening' || p === 'transcribing' || p === 'speaking') return
    if (document.visibilityState !== 'visible') return // iOS won't play while hidden
    const next = speakQueue.current.shift()
    if (!next) {
      settle()
      return
    }
    setPhase('speaking')
    setSubtitle(next.text)
    const s = settingsRef.current
    const voice = s.voice || status?.speech.defaultVoice || 'marin'
    if (next.peer) await beep('update')
    let src: string
    if (next.seq !== null) {
      src = api.speakUrl(next.seq, voice, s.speed)
    } else {
      try {
        src = URL.createObjectURL(await api.tts(next.text, voice, s.speed))
      } catch {
        src = ''
      }
    }
    const result = src ? await player.current!.play(src) : 'error'
    if (src.startsWith('blob:')) URL.revokeObjectURL(src)
    // iOS refuses audio that no tap unlocked (e.g. after a Live G call): offer a Hear button instead.
    if (result === 'error' && next.seq !== null) setUnheard((u) => [...u, { seq: next.seq!, text: next.text }].slice(-5))
    else if (result === 'error') setNotice({ text: 'Could not play the spoken reply.', kind: 'error' })
    if (phaseRef.current === 'speaking') setPhase(pending.current.size ? 'working' : 'idle')
    if (result === 'stopped') return
    if (speakQueue.current.length) return void pumpSpeech()
    if (settingsRef.current.handsFree && phaseRef.current !== 'listening') {
      setTimeout(() => startListeningRef.current(), 350)
    }
  }, [beep, settle, setPhase, status])

  const speak = useCallback(
    (seq: number | null, text: string, peer: boolean) => {
      if (!text.trim()) return
      speakQueue.current.push({ seq, text, peer })
      // Replies wait their turn and play one at a time; only a very long backlog is trimmed.
      if (speakQueue.current.length > 10) speakQueue.current = speakQueue.current.slice(-10)
      pumpSpeech()
    },
    [pumpSpeech]
  )

  const stopSpeaking = useCallback(() => {
    speakQueue.current = []
    player.current?.stop()
    if (phaseRef.current === 'speaking') setPhase(pending.current.size ? 'working' : 'idle')
  }, [setPhase])

  // ---------------------------------------------------------------- events
  const onEvent = useCallback(
    (e: HubEvent, replayed: boolean, away = false) => {
      liveOnHub.current(e)
      liveGOnHub.current(e)
      if (!replayed) {
        const who = (n: string | null | undefined) => (n ? n.replace(/-/g, ' ') : 'Assistant')
        const LABEL: Record<string, string> = { done: 'done', blocked: 'needs you', question: 'has a question', error: 'problem', answer: 'answered', sent: 'sent', ack: 'started' }
        if (e.type === 'turn.started' && e.origin === 'user') pushFeed(e.id, 'Working on it…')
        else if (e.type === 'activity') pushFeed(e.id, e.label)
        else if (e.type === 'delivery' && e.status === 'delivered') pushFeed(`${e.id}:${e.to}`, `Sent to ${who(e.to)}`)
        else if (e.type === 'turn.completed') pushFeed(e.id, `${who(e.target)} · ${LABEL[e.state] ?? e.state}`)
        else if (e.type === 'turn.failed') pushFeed(e.id, 'A request failed')
      }
      if (e.type === 'turn.queued') {
        asked.current.set(e.id, e.text)
        if (asked.current.size > 100) asked.current.delete(asked.current.keys().next().value!)
      }
      if (Date.now() - e.at < 6 * 3600_000) {
        if (e.type === 'delivery' && e.status === 'delivered') setTracked((l) => setAgentPose(l, e.to, 'working', e.at, asked.current.has(e.id) ? `You: ${asked.current.get(e.id)}` : undefined))
        else if (e.type === 'turn.completed' && e.target) setTracked((l) => setAgentPose(l, e.target!, ['blocked', 'question', 'error'].includes(e.state) ? 'needs' : 'done', e.at, e.text || undefined))
      }
      switch (e.type) {
        case 'queue':
          setQueue({ urgent: e.urgent, normal: e.normal, low: e.low })
          setQueueVersion((v) => v + 1)
          return
        case 'permission.asked':
          setAsks((l) => (l.some((a) => a.id === e.ask.id) ? l : [...l, e.ask]))
          return
        case 'permission.resolved':
          setAsks((l) => l.filter((a) => a.id !== e.id))
          return
        case 'permission.plain':
          setAsks((l) => l.map((a) => (a.id === e.id ? { ...a, plain: e.plain, line: e.line } : a)))
          return
        case 'denial.plain':
        case 'denial':
          setDenialsVersion((v) => v + 1)
          return
        case 'direct':
          // Said by voice ("let me talk to …") or picked on another device: show it here too.
          if (!replayed) setDirectState(e.session)
          return
        case 'coordinator':
          setCoordinator(e.status)
          return
        case 'turn.queued':
          // Live requests already appear as captions; don't log them twice.
          if (e.source !== 'live') log({ key: e.id, kind: 'you', text: e.text })
          return
        case 'activity':
          if (pending.current.has(e.id)) setSubtitle(e.label)
          return
        case 'delivery':
          if (e.status === 'delivered') {
            log({ key: `${e.id}:${e.to}`, kind: 'delivery', text: `Delivered to ${e.to}, not yet read` })
            if (pending.current.has(e.id)) setSubtitle(`Delivered to ${e.to}`)
            setWaitingOn((w) => (w.includes(e.to) ? w : [...w, e.to]))
          } else if (e.status === 'failed') {
            log({ key: `${e.id}:${e.to}`, kind: 'error', text: `Could not deliver to ${e.to}` })
          }
          return
        case 'turn.completed': {
          const ours = pending.current.delete(e.id)
          if (e.target) setFocus(e.target)
          if (e.target && (e.state === 'done' || e.state === 'blocked' || e.state === 'error')) {
            setWaitingOn((w) => w.filter((x) => x !== e.target))
          }
          if (e.media?.length) {
            const add = e.media.map((m) => ({ ...m, from: e.target, at: e.at }))
            setMediaVersion((v) => v + 1)
            setMedia((list) => {
              const ids = new Set(list.map((x) => x.id))
              return [...list, ...add.filter((x) => !ids.has(x.id))].slice(-30)
            })
          }
          if (e.links?.length) setCallLinks(e.links)
          if ((e.text || e.media?.length || e.links?.length) && !((live.activeRef.current || liveG.activeRef.current) && e.origin === 'user' && !e.media?.length && !e.links?.length)) {
            log({ kind: e.origin === 'peer' ? 'update' : 'claude', text: e.text, state: e.state, target: e.target, media: e.media, links: e.links })
          }
          if (away && e.origin === 'peer' && e.text) setUnheard((u) => [...u, { seq: e.seq, text: e.text }].slice(-5))
          // In a Live call the bridge hands results to the live voice instead.
          const willSpeak =
            !replayed &&
            !away &&
            !(live.activeRef.current || liveG.activeRef.current) &&
            settingsRef.current.mode !== 'chat' &&
            Boolean(e.text) &&
            (e.origin === 'user' || settingsRef.current.speakUpdates)
          // Live mode: call him back so the reply comes in the call's voice and language, not
          // the Tap voice. Browsers only allow that after he has tapped the page; else offer Hear.
          if (willSpeak && (e as { ringing?: boolean }).ringing) {
            // The bridge is ringing the phone with this (he asked to be called back).
            if (ours) settle()
          } else if (willSpeak && nativeCallActive) {
            // The app is on a native call: the bridge speaks it there.
            if (ours) settle()
          } else if (willSpeak && settingsRef.current.mode === 'liveg') {
            const canCall = document.visibilityState === 'visible' && (navigator as any).userActivation?.hasBeenActive !== false
            if (canCall) liveGStart.current([e.text], true)
            else setUnheard((u) => [...u, { seq: e.seq, text: e.text }].slice(-5))
            if (ours) settle()
          } else if (willSpeak) speak(e.seq, e.text, e.origin === 'peer')
          else if (ours) settle()
          return
        }
        case 'turn.failed':
          if (pending.current.delete(e.id)) {
            log({ kind: 'error', text: e.error })
            setNotice({ text: e.error, kind: 'error' })
            beep('error')
            settle()
          }
          return
      }
    },
    [beep, log, settle, speak]
  )

  useEffect(() => {
    const stream = new EventStream({
      onEvent,
      onState: setConn,
      onReset: () => setNotice({ text: 'The bridge restarted. Pending requests may need repeating.', kind: 'info' }),
      onUnauthorized: onSignedOut,
    })
    stream.start()
    return () => stream.close()
  }, [onEvent, onSignedOut])

  // While the event stream is down, poll our pending turns so answers still arrive.
  useEffect(() => {
    if (conn === 'open') return
    const t = setInterval(async () => {
      for (const id of [...pending.current]) {
        try {
          const turn = await api.turn(id)
          if (turn.status === 'completed' && turn.result) {
            pending.current.delete(id)
            log({ kind: 'claude', text: turn.result.text, state: turn.result.state, target: turn.result.target })
            if (turn.result.target) setFocus(turn.result.target)
            speak(null, turn.result.text, false)
          } else if (turn.status === 'failed') {
            pending.current.delete(id)
            log({ kind: 'error', text: turn.error ?? 'Failed' })
            settle()
          }
        } catch (error) {
          if (error instanceof ApiError && error.status === 401) onSignedOut()
        }
      }
    }, 4000)
    return () => clearInterval(t)
  }, [conn, log, onSignedOut, settle, speak])

  // Speak anything that queued up while the phone was locked, once it's visible again.
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') pumpSpeech()
      else if (phaseRef.current === 'listening') {
        // iOS suspends the mic in the background; drop the half-recorded utterance.
        recording.current?.cancel()
        recording.current = null
        setPhase(pending.current.size ? 'working' : 'idle')
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [pumpSpeech, setPhase])

  // Optional screen wake lock (Safari 16.4+), re-acquired when the page comes back.
  useEffect(() => {
    // Live calls hold their own lock (requested on the start tap), see useLive.
    if (!settings.keepAwake || settings.mode === 'live' || settings.mode === 'liveg') return
    if (!('wakeLock' in navigator)) {
      diag('wakelock.unsupported')
      return
    }
    let lock: WakeLockSentinel | null = null
    const acquire = async () => {
      try {
        if (document.visibilityState === 'visible') {
          lock = await navigator.wakeLock.request('screen')
          diag('wakelock.acquired')
          lock.addEventListener('release', () => diag('wakelock.released', { visibility: document.visibilityState }))
        }
      } catch (error) {
        diag('wakelock.failed', { error: String((error as Error)?.message ?? error) })
      }
    }
    acquire()
    document.addEventListener('visibilitychange', acquire)
    return () => {
      document.removeEventListener('visibilitychange', acquire)
      lock?.release().catch(() => {})
    }
  }, [settings.keepAwake, settings.mode])

  // ---------------------------------------------------------------- talking
  const submit = useCallback(
    async (send: (id: string) => Promise<{ turn: { text: string } }>, previewText: string) => {
      const id = uuid()
      pending.current.add(id)
      log({ key: id, kind: 'you', text: previewText })
      try {
        const { turn } = await send(id)
        log({ key: id, kind: 'you', text: turn.text })
        setSubtitle(turn.text)
        if (phaseRef.current === 'transcribing') setPhase('working')
      } catch (error) {
        pending.current.delete(id)
        setEntries((list) => list.filter((x) => x.key !== id))
        if (error instanceof ApiError && error.body?.error === 'no_speech') {
          setNotice({ text: "I didn't catch that. Tap and try again.", kind: 'info' })
          beep('error')
        } else if (error instanceof ApiError && error.status === 401) {
          onSignedOut()
        } else {
          setNotice({ text: (error as Error).message || 'Could not reach the bridge.', kind: 'error' })
          beep('error')
        }
        settle()
        if (settingsRef.current.handsFree) setTimeout(() => startListeningRef.current(), 600)
      }
    },
    [beep, log, onSignedOut, settle, setPhase]
  )

  const finishListening = useCallback(async () => {
    const rec = recording.current
    if (!rec) return
    recording.current = null
    setPhase('transcribing')
    const result = await rec.stop()
    if (levelEl.current) levelEl.current.style.transform = 'scale(1)'
    if (!result.heardSpeech || result.durationMs < 500 || result.blob.size < 1000) {
      setNotice({ text: "I didn't hear anything.", kind: 'info' })
      settle()
      if (settingsRef.current.handsFree) setTimeout(() => startListeningRef.current(), 400)
      else pumpSpeech()
      return
    }
    setSubtitle('')
    await submit((id) => api.sendAudio(id, result.blob), '…')
    pumpSpeech()
  }, [pumpSpeech, settle, setPhase, submit])

  const startListening = useCallback(async () => {
    if (recording.current) return
    stopSpeaking()
    setNotice(null)
    setPhase('listening')
    setSubtitle(focus ? `Talking about ${focus}` : '')
    await beep('listen')
    const s = settingsRef.current
    const rec = new Recording({
      autoStopSilenceMs: s.autoSend || s.handsFree ? 1400 : 0,
      maxMs: 60_000,
      onLevel: (level) => {
        if (levelEl.current) levelEl.current.style.transform = `scale(${1 + Math.min(level * 9, 0.6)})`
      },
      onAutoStop: () => finishListening(),
    })
    recording.current = rec
    try {
      await rec.start()
    } catch (error) {
      recording.current = null
      const kind = error instanceof MicError ? error.kind : 'unknown'
      setNotice({
        kind: 'error',
        text:
          kind === 'denied'
            ? 'Microphone blocked. In Safari tap aA › Website Settings › Microphone › Allow, then reload. You can still type.'
            : (error as Error).message,
      })
      beep('error')
      setPhase(pending.current.size ? 'working' : 'idle')
      return
    }
    // Hands-free: nothing said for a while → stop listening (closes the mic).
    if (s.handsFree) {
      setTimeout(() => {
        if (recording.current === rec && !rec.heardSpeech) {
          rec.cancel()
          recording.current = null
          setNotice({ text: 'Stopped listening. Tap to talk.', kind: 'info' })
          setPhase(pending.current.size ? 'working' : 'idle')
        }
      }, 15_000)
    }
  }, [beep, finishListening, focus, setPhase, stopSpeaking])
  startListeningRef.current = startListening

  const onMainTap = () => {
    // Inside the tap: unlock audio output and analysis for iOS.
    player.current?.unlock()
    earcons.current?.unlock()
    primeAudioContext()
    switch (phaseRef.current) {
      case 'listening':
        return void finishListening()
      case 'transcribing':
        return
      case 'speaking':
        stopSpeaking()
        return void startListening()
      default:
        return void startListening()
    }
  }

  const sendText = (text: string) => {
    if (settingsRef.current.mode !== 'chat') {
      player.current?.unlock()
      earcons.current?.unlock()
    }
    stopSpeaking()
    setPhase('working')
    submit((id) => api.sendText(id, text), text)
  }

  const cancelWork = async () => {
    try {
      await api.interrupt()
    } catch {}
  }

  const openMedia = (id?: string) => {
    if (!media.length) return
    const i = id ? media.findIndex((m) => m.id === id) : media.length - 1
    setViewerList(null)
    setViewer(i < 0 ? media.length - 1 : i)
    setSeenMedia(media[media.length - 1].id)
  }
  const mediaButton = media.length ? (
    <MediaButton count={media.length} fresh={media[media.length - 1].id !== seenMedia} onOpen={() => openMedia()} />
  ) : null

  const connLabel =
    conn === 'open' ? (coordinator === 'ready' ? 'Connected' : `Claude ${coordinator}`) : conn === 'connecting' ? 'Reconnecting…' : 'Offline'

  // The web version is the voice screen only (Live with Gemini); the older Tap and Chat modes stay
  // in the code for now but can't be picked here.
  useEffect(() => {
    if (settings.mode !== 'liveg') updateSettings({ mode: 'liveg' })
  }, [settings.mode, updateSettings])
  // The bell's counts and any waiting prompts right away (later changes come as events).
  useEffect(() => {
    api.queue().then((r) => setQueue(r.counts), () => {})
    api.permissions().then((r) => setAsks(r.asks), () => {})
  }, [])
  // Which sessions are running (and busy), so only active robots show; every 15 s while visible.
  useEffect(() => {
    let stop = false
    const load = () => {
      if (document.visibilityState !== 'visible') return
      api.sessions().then((r) => !stop && setSessions(r.sessions), () => {})
    }
    load()
    const id = setInterval(load, 15_000)
    document.addEventListener('visibilitychange', load)
    return () => {
      stop = true
      clearInterval(id)
      document.removeEventListener('visibilitychange', load)
    }
  }, [])
  // Re-pick the robots when anything changes, and every few seconds as talk gets old.
  useEffect(() => {
    const pick = () => setAgents((prev) => assignSlots(prev, activeAgents(tracked, sessions, Date.now())))
    pick()
    const id = setInterval(pick, 5_000)
    return () => clearInterval(id)
  }, [tracked, sessions])
  // The bridge forgets the picked agent at hang-up; so does the page.
  const geminiOn = liveG.state !== 'off'
  const wasOnCall = useRef(geminiOn)
  useEffect(() => {
    if (wasOnCall.current && !geminiOn) setDirectState(null)
    wasOnCall.current = geminiOn
  }, [geminiOn])

  return (
    <div className={`app phase-${phase}`}>
      <header className="top">
        <span className={`dot ${conn === 'open' && coordinator === 'ready' ? 'ok' : conn === 'down' ? 'bad' : 'warn'}`} />
        <span className="conn">{connLabel}</span>
        <Bell counts={queue} version={queueVersion} />
        <PermissionsButton version={denialsVersion} />
        <button className="gear" onClick={() => setPanel(panel === 'settings' ? null : 'settings')} aria-label="Settings" title="Settings">
          <SettingsIcon size={21} strokeWidth={1.8} aria-hidden />
        </button>
      </header>
      <Asks asks={asks} onAnswered={dropAsk} />

      {unheard.length > 0 && (
        <div className="away">
          <span>
            {unheard.length === 1 ? 'A reply' : `${unheard.length} replies`} waiting to be heard
          </span>
          <button
            onClick={() => {
              // In Live mode the call's own voice reads them (same voice and language as the call).
              if (settingsRef.current.mode === 'liveg' && liveG.state === 'off') {
                player.current?.stop()
                setNotice(null)
                startLiveG(unheard.map((u) => u.text))
              } else {
                player.current?.unlock()
                for (const u of unheard) speak(u.seq >= 0 ? u.seq : null, u.text, true)
              }
              setUnheard([])
            }}
          >
            Hear
          </button>
          <button className="away-x" aria-label="Dismiss" onClick={() => setUnheard([])}>
            ×
          </button>
        </div>
      )}

      {settings.mode === 'chat' ? (
        <ChatStage
          entries={entries}
          stateLabel={STATE_LABEL}
          busy={phase === 'working'}
          subtitle={subtitle}
          waitingOn={waitingOn}
          focus={focus}
          notice={notice}
          onDismiss={() => setNotice(null)}
          onSend={sendText}
          onCancel={cancelWork}
          target={settings.chatTarget}
          onTarget={(t) => updateSettings({ chatTarget: t })}
          onViewMedia={openMedia}
        />
      ) : settings.mode === 'liveg' ? (
        <LiveStage
          live={
            nativeCall
              ? {
                  // The app runs this call natively; the button mirrors it and controls it.
                  ...liveG,
                  state: 'live',
                  speaking: nativeLive.speaking,
                  muted: nativeCall.muted,
                  caption: nativeLive.caption,
                  seconds: nativeLive.startedAt ? Math.floor((Date.now() - nativeLive.startedAt) / 1000) : 0,
                  working: null,
                  end: () => toNative({ type: 'nativeEnd' }),
                  toggleMute: () => toNative({ type: 'nativeMute', muted: !nativeCall.muted }),
                }
              : liveG
          }
          around={<Mascots agents={agents} direct={direct} onDirect={chooseDirect} />}
          direct={direct}
          onClearDirect={() => chooseDirect(null)}
          picker={{
            label: 'Voice',
            value: settings.liveGVoice,
            fallback: 'Charon',
            options: voiceLists.liveg,
            onChange: (v) => updateSettings({ liveGVoice: v }),
          }}
          waitingOn={waitingOn}
          notice={notice}
          mediaButton={mediaButton}
          offline={conn === 'open' ? null : conn === 'connecting' ? 'Reconnecting…' : 'Disconnected'}
          feed={feed.map((f) => f.text)}
          links={callLinks}
          speakerButton={
            isNativeApp() ? (
              <button
                className={`pill icon-pill ${speakerOn ? 'on' : ''}`}
                aria-pressed={speakerOn}
                aria-label={speakerOn ? 'Speaker (tap for phone)' : 'Phone (tap for speaker)'}
                title={speakerOn ? 'Speaker' : 'Phone'}
                onClick={() => {
                  const on = !speakerOn
                  setSpeakerOn(on)
                  try {
                    localStorage.setItem('callSpeaker', String(on))
                  } catch {}
                }}
              >
                {speakerOn ? (
                  <svg viewBox="0 0 24 24" aria-hidden>
                    <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor" />
                    <path d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" aria-hidden>
                    <path d="M6.6 10.8a15.2 15.2 0 0 0 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1A17 17 0 0 1 3 4c0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1l-2.3 2.2z" fill="currentColor" />
                  </svg>
                )}
              </button>
            ) : null
          }
          onDismiss={() => setNotice(null)}
          onStart={() => {
            player.current?.stop()
            setNotice(null)
            startLiveG()
          }}
        />
      ) : settings.mode === 'live' ? (
        <LiveStage
          live={live}
          picker={{
            label: 'OpenAI voice',
            value: settings.liveVoice,
            fallback: 'marin',
            options: voiceLists.live,
            onChange: (v) => updateSettings({ liveVoice: v }),
          }}
          waitingOn={waitingOn}
          notice={notice}
          mediaButton={mediaButton}
          onDismiss={() => setNotice(null)}
          onStart={() => {
            player.current?.stop()
            setNotice(null)
            live.start()
          }}
        />
      ) : (
      <main className="stage">
        <button
          className="mic"
          onClick={onMainTap}
          aria-label={phase === 'listening' ? 'Stop and send' : phase === 'speaking' ? 'Interrupt and talk' : 'Start talking'}
        >
          <div className="mic-level" ref={levelEl} />
          <div className="mic-core">
            <MicGlyph phase={phase} />
          </div>
        </button>

        <div className="phase-label" aria-live="polite">
          {PHASE_LABEL[phase]}
        </div>
        <div className="subtitle" dir="auto">
          {subtitle}
        </div>

        <div className="actions">
          {phase === 'speaking' && (
            <button className="pill" onClick={stopSpeaking}>
              Stop
            </button>
          )}
          {phase === 'working' && (
            <button className="pill" onClick={cancelWork}>
              Cancel
            </button>
          )}
          {phase === 'idle' && (
            <VoicePicker
              label="Voice"
              value={settings.voice}
              fallback={status?.speech.defaultVoice ?? 'marin'}
              options={status?.speech.voices ?? []}
              onChange={(v) => updateSettings({ voice: v })}
            />
          )}
          {phase === 'listening' && (
            <button
              className="pill"
              onClick={() => {
                recording.current?.cancel()
                recording.current = null
                setPhase(pending.current.size ? 'working' : 'idle')
              }}
            >
              Discard
            </button>
          )}
          {mediaButton}
        </div>

        {waitingOn.length > 0 && (
          <div className="waiting" dir="auto">
            Waiting on {waitingOn.join(', ')}
          </div>
        )}
        {notice && (
          <div className={`notice ${notice.kind}`} onClick={() => setNotice(null)} role="status">
            {notice.text}
          </div>
        )}
      </main>
      )}


      {viewer !== null && (viewerList ?? media).length > 0 && (
        <MediaViewer
          items={viewerList ?? media}
          start={viewer}
          onClose={() => {
            setViewer(null)
            setViewerList(null)
          }}
        />
      )}

      <Panels
        panel={panel}
        onClose={() => setPanel(null)}
        entries={entries}
        stateLabel={STATE_LABEL}
        focus={focus}
        onPickSession={(s: SessionSummary) => {
          setPanel(null)
          sendText(`Switch to the ${s.name} session.`)
        }}
        onSendText={(t) => {
          setPanel(null)
          sendText(t)
        }}
        settings={settings}
        updateSettings={updateSettings}
        status={status}
        onTestVoice={async () => {
          player.current?.unlock()
          const voice = settings.voice || status?.speech.defaultVoice || 'marin'
          speak(null, `This is the ${voice} voice. هذا صوت ${voice}.`, false)
        }}
        mediaVersion={mediaVersion}
        onOpenMedia={(items, i) => {
          setViewerList(items)
          setViewer(i)
        }}
        onSignOut={async () => {
          await api.logout().catch(() => {})
          onSignedOut()
        }}
      />
    </div>
  )
}

function formatTime(sec: number) {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

function ChatStage({
  entries,
  stateLabel,
  busy,
  subtitle,
  waitingOn,
  focus,
  notice,
  onDismiss,
  onSend,
  onCancel,
  target,
  onTarget,
  onViewMedia,
}: {
  target: string
  onTarget: (t: string) => void
  onViewMedia: (id: string) => void
  entries: Entry[]
  stateLabel: Partial<Record<TurnState, string>>
  busy: boolean
  subtitle: string
  waitingOn: string[]
  focus: string | null
  notice: { text: string; kind: 'error' | 'info' } | null
  onDismiss: () => void
  onSend: (text: string) => void
  onCancel: () => void
}) {
  const [text, setText] = useState('')
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const end = useRef<HTMLDivElement>(null)
  const loadSessions = useCallback(() => {
    api.sessions().then((r) => setSessions(r.sessions), () => {})
  }, [])
  useEffect(loadSessions, [loadSessions])
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [entries.length, busy])
  const sendMessage = (t: string) => {
    if (!t.trim() || busy) return
    onSend(target ? `[target: ${target}] ${t.trim()}` : t.trim())
  }
  const send = (e?: React.FormEvent) => {
    e?.preventDefault()
    const t = text.trim()
    if (!t) return
    sendMessage(t)
    setText('')
  }
  const short = target.replace(/-/g, ' ')
  const chips = target
    ? [
        `What does ${short} need from me?`,
        `What is ${short} working on?`,
        `Read me ${short}'s last response`,
        'Tell it to continue',
      ]
    : [
        'Who needs my input?',
        'What do the orchestrators need from me?',
        'Any updates?',
        "What's everyone working on?",
        'Which agents are running?',
      ]
  const live = sessions.filter((s) => s.live)
  const closed = sessions.filter((s) => !s.live)
  const messages = entries
  return (
    <main className="chat">
      <div className="chat-scroll">
        {!messages.length && (
          <p className="chat-empty">
            Type to your agents: "Which sessions need my input?", "Tell fannan developer to continue". Replies and
            session updates appear here, and nothing is spoken.
          </p>
        )}
        {messages.map((e) => (
          <div key={e.key} className={`bubble ${e.kind}`}>
            {e.kind !== 'you' && (
              <div className="bubble-meta">
                {e.kind === 'update' ? `Update${e.target ? ` · ${e.target}` : ''}` : e.kind === 'delivery' ? 'Delivery' : e.kind === 'error' ? 'Error' : 'Claude'}
                {e.state && stateLabel[e.state] && <span className={`badge s-${e.state}`}>{stateLabel[e.state]}</span>}
              </div>
            )}
            {e.kind === 'you' && /^\[target: [^\]]+\] /.test(e.text) && (
              <div className="bubble-to">→ {e.text.match(/^\[target: ([^\]]+)\]/)![1]}</div>
            )}
            <div className="bubble-text" dir="auto">
              {e.kind === 'you' ? e.text.replace(/^\[target: [^\]]+\] /, '') : e.text}
            </div>
            {e.media?.length ? (
              <div className="bubble-media">
                {e.media.map((m) => (
                  <button key={m.id} onClick={() => onViewMedia(m.id)} aria-label={`View ${m.name}`}>
                    {m.kind === 'video' ? <span className="viewer-vid">▶</span> : <img src={mediaUrl(m.id)} alt={m.name} loading="lazy" />}
                  </button>
                ))}
              </div>
            ) : null}
            {e.links?.length ? <LinkButtons links={e.links} /> : null}
            <time>{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
          </div>
        ))}
        {busy && (
          <div className="bubble claude typing">
            <div className="bubble-text">{subtitle && subtitle !== text ? `${subtitle}…` : 'Working…'}</div>
          </div>
        )}
        <div ref={end} />
      </div>
      {(waitingOn.length > 0 || notice) && (
        <div className="chat-status">
          {waitingOn.length > 0 && <span dir="auto">Waiting on {waitingOn.join(', ')}</span>}
          {notice && (
            <span className={`notice ${notice.kind}`} onClick={onDismiss} role="status">
              {notice.text}
            </span>
          )}
        </div>
      )}
      <div className="chat-tools">
        <label className="to">
          <span>To</span>
          <select
            value={target}
            onFocus={loadSessions}
            onChange={(e) => onTarget(e.target.value)}
            aria-label="Who to talk to"
          >
            <option value="">Everyone (general)</option>
            {target && !sessions.some((s) => s.name === target) && <option value={target}>{target}</option>}
            {live.length > 0 && (
              <optgroup label="Running">
                {live.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                    {s.status ? ` · ${s.status}` : ''}
                  </option>
                ))}
              </optgroup>
            )}
            {closed.length > 0 && (
              <optgroup label="Closed">
                {closed.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        <div className="chips" role="list">
          {chips.map((c) => (
            <button key={c} type="button" className="chip" disabled={busy} onClick={() => sendMessage(c)} dir="auto">
              {c}
            </button>
          ))}
        </div>
      </div>
      <form className="composer" onSubmit={send}>
        <textarea
          dir="auto"
          rows={1}
          value={text}
          placeholder={target ? `Message ${target}` : focus ? `Message (focus: ${focus})` : 'Message your agents'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) {
              e.preventDefault()
              send()
            }
          }}
        />
        {busy ? (
          <button type="button" className="secondary" onClick={onCancel} aria-label="Cancel request">
            Stop
          </button>
        ) : (
          <button type="submit" disabled={!text.trim()} aria-label="Send">
            Send
          </button>
        )}
      </form>
    </main>
  )
}

/** What the call screen needs; both Live (OpenAI) and Live G (Gemini) provide it. */
interface LiveLike {
  state: string
  speaking: boolean
  muted: boolean
  caption: { role: 'user' | 'assistant'; text: string } | null
  working: string | null
  seconds: number
  end: () => void
  toggleMute: () => void
}

interface VoicePickerProps {
  label: string
  value: string
  fallback: string
  options: readonly string[]
  onChange: (v: string) => void
}

/** Per-mode voice choice, shown on the mode's own screen (not during a call). */
function VoicePicker({ label, value, fallback, options, onChange }: VoicePickerProps) {
  return (
    <label className="voice-picker">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label}>
        <option value="">Default ({fallback})</option>
        {options.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    </label>
  )
}

function LiveStage({
  live,
  picker,
  waitingOn,
  notice,
  mediaButton,
  speakerButton,
  offline,
  feed,
  links,
  onDismiss,
  onStart,
  around,
  direct,
  onClearDirect,
}: {
  /** The robots around the call button. */
  around?: ReactNode
  /** The session he's talking to directly, shown as a chip under the label. */
  direct?: string | null
  onClearDirect?: () => void
  live: LiveLike
  picker: VoicePickerProps
  mediaButton: ReactNode
  speakerButton?: ReactNode
  waitingOn: string[]
  notice: { text: string; kind: 'error' | 'info' } | null
  onDismiss: () => void
  onStart: () => void
  /** Not connected to the bridge: the button can't start a call and says why. */
  offline?: string | null
  /** Latest status lines, shown quietly at the bottom during a call. */
  feed?: string[]
  /** Tappable links from the latest reply. */
  links?: Array<{ url: string; title: string }>
}) {
  const inCall = live.state !== 'off'
  const startTapAt = useRef(0)
  const blocked = !inCall && Boolean(offline)
  const label = blocked
    ? offline!
    : live.state === 'connecting'
      ? 'Connecting…'
      : live.state === 'reconnecting'
        ? 'Reconnecting…'
      : live.state === 'closing'
        ? 'Ending…'
        : !inCall
          ? 'Start a conversation'
          : live.muted
            ? 'Muted'
            : live.speaking
              ? 'Speaking…'
              : live.working
                ? 'Working…'
                : 'Listening…'
  const dark = useDark()
  const orbMode: OrbMode = blocked ? 'offline' : !inCall ? 'idle' : live.muted ? 'muted' : live.speaking ? 'speaking' : live.state === 'live' ? 'listening' : 'idle'
  const look = !inCall ? 'idle' : live.speaking ? 'speaking' : live.working ? 'working' : live.state === 'live' && !live.muted ? 'listening' : 'working'
  return (
    <main className={`stage live phase-${look}${blocked ? ' offline' : ''}`}>
      <div className="orb-stage">
        <Orb mode={orbMode} dark={dark} />
        {around}
        <button
          className="orb-hit"
          disabled={blocked}
          onClick={() => {
            if (!inCall) {
              startTapAt.current = Date.now()
              return onStart()
            }
            // A second (or ghost) tap right after starting must not hang up the call.
            const sinceStart = Date.now() - startTapAt.current
            if (sinceStart < 2000) return diag('live.end_tap_ignored', { sinceStart, state: live.state })
            diag('live.end_tap', { sinceStart, state: live.state })
            live.end()
          }}
          aria-label={inCall ? 'End conversation' : 'Start conversation'}
        >
          {/* upright in every state (a tilted handset reads as "hung up"); a broken link when offline */}
          {live.muted && inCall ? <MicOff size={38} aria-hidden /> : blocked ? <Unlink size={38} aria-hidden style={{ rotate: '-25deg' }} /> : <Phone size={38} fill="currentColor" aria-hidden />}
        </button>
      </div>

      <div className="phase-label" aria-live="polite">
        {label}
      </div>
      {direct && (
        <button className="direct-chip" onClick={onClearDirect} aria-label={`Talking to ${direct.replace(/-/g, ' ')}. Tap to go back to the coordinator`}>
          Talking to {direct.replace(/-/g, ' ')} <span aria-hidden>×</span>
        </button>
      )}
      <div className="subtitle" dir="auto">
        {live.state === 'reconnecting'
          ? 'The line dropped. Keeping the conversation and reconnecting; nothing is lost.'
          : live.working ?? (live.caption ? live.caption.text.slice(-160) : inCall ? 'Just talk. Interrupt any time.' : 'Talks and listens like a call. Tap to end.')}
      </div>

      <div className="actions">
        {inCall && (
          <button className={`pill ${live.muted ? 'on' : ''}`} onClick={live.toggleMute}>
            {live.muted ? 'Unmute' : 'Mute'}
          </button>
        )}
        {mediaButton}
        {inCall && live.state === 'live' && <span className="timer">{formatTime(live.seconds)}</span>}
        {speakerButton}
        {!inCall && <VoicePicker {...picker} />}
      </div>

      {inCall && feed && feed.length > 0 && (
        <ul className="feed" aria-live="polite">
          {feed.map((line, i) => (
            <li key={`${i}-${line}`} dir="auto" className={i === feed.length - 1 ? 'latest' : ''}>
              {line}
            </li>
          ))}
        </ul>
      )}

      {links && links.length > 0 && <LinkButtons links={links} />}

      {waitingOn.length > 0 && (
        <div className="waiting" dir="auto">
          Waiting on {waitingOn.join(', ')}
        </div>
      )}
      {notice && (
        <div className={`notice ${notice.kind}`} onClick={onDismiss} role="status">
          {notice.text}
        </div>
      )}
    </main>
  )
}

function MicGlyph({ phase }: { phase: Phase }) {
  if (phase === 'listening') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden>
        <rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" />
      </svg>
    )
  }
  if (phase === 'speaking') {
    return (
      <svg viewBox="0 0 24 24" aria-hidden>
        <path d="M4 9v6h4l5 4V5L8 9H4z" fill="currentColor" />
        <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" />
      </svg>
    )
  }
  if (phase === 'transcribing' || phase === 'working') {
    return (
      <svg viewBox="0 0 24 24" className="spin" aria-hidden>
        <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2.2" fill="none" strokeDasharray="36 60" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden>
      <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" />
    </svg>
  )
}

/** Links a reply named (flights, bookings…): open in Safari or the matching app. */
function LinkButtons({ links }: { links: Array<{ url: string; title: string }> }) {
  return (
    <div className="links">
      {links.map((l) => (
        <a key={l.url} href={l.url} target="_blank" rel="noopener noreferrer" dir="auto">
          {l.title} ↗
        </a>
      ))}
    </div>
  )
}

/** The page follows the system's light or dark setting, live. */
function useDark() {
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    const q = window.matchMedia('(prefers-color-scheme: dark)')
    const on = () => setDark(q.matches)
    q.addEventListener('change', on)
    return () => q.removeEventListener('change', on)
  }, [])
  return dark
}
