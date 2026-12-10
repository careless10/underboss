import { useCallback, useEffect, useRef, useState } from 'react'
import { LiveCall, createLiveMedia, releaseLiveMedia, type LiveMedia, type LiveState } from './live'
import { MicError } from './audio'
import type { HubEvent } from './types'
import { diag } from './diag'

export type LiveUiState = 'off' | 'reconnecting' | LiveState

interface Options {
  voice: string
  onLine: (role: 'you' | 'claude', text: string) => void
  onNotice: (text: string, kind: 'error' | 'info') => void
}

const ENDED_REASONS: Record<string, string> = {
  idle: 'Live ended after a few quiet minutes, to save cost.',
  max_duration: 'Live ended: maximum call length reached.',
  connection_lost: 'Live connection dropped.',
  mic_denied: 'Microphone blocked. In Safari tap aA › Website Settings › Microphone › Allow.',
  replaced: 'Live was started on another device.',
}

/**
 * Full-duplex Live mode state for the UI. Captions are grouped into lines by speaker,
 * and "working" tracks requests the voice handed to the coordinator (hub events with
 * source "live").
 */
export function useLive({ voice, onLine, onNotice }: Options) {
  const [state, setState] = useState<LiveUiState>('off')
  const [speaking, setSpeaking] = useState(false)
  const [muted, setMuted] = useState(false)
  const [caption, setCaption] = useState<{ role: 'user' | 'assistant'; text: string } | null>(null)
  const [working, setWorking] = useState<string | null>(null)
  const [seconds, setSeconds] = useState(0)

  const call = useRef<LiveCall | null>(null)
  const media = useRef<LiveMedia | null>(null)
  const conversation = useRef(false) // true from the start tap until he hangs up / page closes
  const mutedRef = useRef(false)
  const line = useRef<{ role: 'user' | 'assistant'; text: string } | null>(null)
  const liveTurns = useRef(new Set<string>())
  const startedAt = useRef(0)
  const activeRef = useRef(false)
  const cb = useRef({ onLine, onNotice })
  cb.current = { onLine, onNotice }

  // Keep the screen awake during a call. Safari only grants this from a tap (verified in
  // the call logs: automatic requests got "Permission was denied"), so the first request
  // happens synchronously inside the tap that starts the call.
  const wake = useRef<WakeLockSentinel | null>(null)
  const requestWake = (why: string) => {
    if (!('wakeLock' in navigator) || wake.current || document.visibilityState !== 'visible') return
    navigator.wakeLock.request('screen').then(
      (lock) => {
        if (!activeRef.current) return void lock.release().catch(() => {})
        wake.current = lock
        diag('wakelock.acquired', { why })
        lock.addEventListener('release', () => {
          wake.current = null
          diag('wakelock.released', { visibility: document.visibilityState })
        })
      },
      (error) => diag('wakelock.failed', { why, error: String((error as Error)?.message ?? error) })
    )
  }
  const releaseWake = () => {
    wake.current?.release().catch(() => {})
    wake.current = null
  }

  const flushLine = () => {
    const l = line.current
    if (l && l.text.trim()) cb.current.onLine(l.role === 'user' ? 'you' : 'claude', l.text.trim())
    line.current = null
  }

  /** End the whole conversation (not just one connection). */
  const finishConversation = (reason?: string) => {
    flushLine()
    conversation.current = false
    call.current = null
    activeRef.current = false
    releaseWake()
    if (media.current) releaseLiveMedia(media.current)
    media.current = null
    setState('off')
    setSpeaking(false)
    setWorking(null)
    liveTurns.current.clear()
    if (reason && ENDED_REASONS[reason]) cb.current.onNotice(ENDED_REASONS[reason], reason === 'idle' ? 'info' : 'error')
  }

  /** One connection of the conversation; on a drop it schedules the next one. */
  const connect = useCallback(
    async (attempt: number) => {
      if (!conversation.current || !media.current) return
      const c = new LiveCall(
        {
          onState: (s, reason) => {
            if (call.current !== c) return
            if (s === 'ended') return finishConversation(reason)
            if (s === 'live') {
              if (!startedAt.current) startedAt.current = Date.now()
              attempt = 0
            }
            setState(s)
          },
          onCaption: (role, delta) => {
            if (line.current && line.current.role !== role) flushLine()
            line.current = { role, text: (line.current?.text ?? '') + delta }
            setCaption({ ...line.current })
          },
          onSpeaking: setSpeaking,
          onDrop: (reason) => {
            if (call.current !== c || !conversation.current) return
            flushLine()
            scheduleReconnect(attempt + 1, reason)
          },
        },
        media.current,
        mutedRef.current
      )
      call.current = c
      try {
        await c.start(voice)
      } catch (error) {
        if (call.current !== c || !conversation.current) return
        const denied = error instanceof MicError || (error as DOMException)?.name === 'NotAllowedError'
        if (denied) return finishConversation('mic_denied')
        // Network or server down: keep the conversation and try again.
        c.dispose()
        scheduleReconnect(attempt + 1, String((error as Error)?.message ?? error))
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [voice]
  )

  const retryTimer = useRef<number | undefined>(undefined)
  const scheduleReconnect = (attempt: number, reason: string) => {
    if (!conversation.current) return
    setState('reconnecting')
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4))
    diag('call.reconnecting', { attempt, delayMs: delay, reason })
    clearTimeout(retryTimer.current)
    const go = () => {
      if (!conversation.current) return
      if (!navigator.onLine) {
        // Wait for the network to come back, then connect right away.
        window.addEventListener('online', () => connect(attempt), { once: true })
        return
      }
      connect(attempt)
    }
    retryTimer.current = window.setTimeout(go, delay)
  }

  const start = useCallback(async () => {
    if (conversation.current) return
    conversation.current = true
    activeRef.current = true
    requestWake('call_start_tap') // must stay before any await: needs the tap
    media.current = createLiveMedia() // also inside the tap: unlocks audio on iOS
    mutedRef.current = false
    startedAt.current = 0
    setMuted(false)
    setCaption(null)
    setWorking(null)
    connect(0)
  }, [connect])

  const end = useCallback(() => {
    clearTimeout(retryTimer.current)
    if (call.current && state !== 'reconnecting') return call.current.end('user_tap')
    // Mid-reconnect there's no live connection to close politely.
    fetch('/api/live/close', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'X-Voice-Bridge': '1' },
      body: JSON.stringify({ why: 'user_tap_while_reconnecting' }),
    }).catch(() => {})
    call.current?.dispose()
    finishConversation()
  }, [state])

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current
    mutedRef.current = next
    call.current?.setMuted(next)
    setMuted(next)
  }, [])

  /** Fed every hub event by the app; tracks the coordinator work Live is waiting on. */
  const onHub = useCallback((e: HubEvent) => {
    if (
      e.type === 'live' &&
      e.status === 'closed' &&
      e.reason === 'sideband_lost' &&
      conversation.current &&
      e.sessionId &&
      call.current?.sessionId === e.sessionId
    ) {
      diag('call.dropped', { reason: 'bridge_lost_call' })
      call.current.dispose()
      scheduleReconnect(1, 'bridge_lost_call')
      return
    }
    if (e.type === 'turn.queued' && e.source === 'live') {
      liveTurns.current.add(e.id)
      setWorking('Asking Claude…')
    } else if (e.type === 'activity' && liveTurns.current.has(e.id)) {
      setWorking(e.label)
    } else if (e.type === 'delivery' && liveTurns.current.has(e.id) && e.status === 'delivered') {
      setWorking(`Delivered to ${e.to}`)
    } else if ((e.type === 'turn.completed' || e.type === 'turn.failed') && liveTurns.current.delete(e.id)) {
      if (!liveTurns.current.size) setWorking(null)
    }
  }, [])

  // Call timer (keeps counting through reconnects).
  useEffect(() => {
    if (state !== 'live' && state !== 'reconnecting') return
    const t = setInterval(() => setSeconds(Math.round((Date.now() - startedAt.current) / 1000)), 1000)
    return () => clearInterval(t)
  }, [state])

  // A hidden or locked screen no longer hangs up: the logs showed Live audio keeps working
  // then, and calls were being cut mid-sentence. Silence is handled by the bridge's idle
  // timer (a few quiet minutes, never while a request is running) and the max-length cap.
  // Closing the page still ends the call.
  useEffect(() => {
    const onVis = () => {
      if (!call.current) return
      diag('page.visibility', { state: document.visibilityState })
      if (document.visibilityState === 'visible') requestWake('visible_again')
    }
    const onHide = () => {
      clearTimeout(retryTimer.current)
      if (conversation.current) call.current?.end('page_closed')
      conversation.current = false
    }
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pagehide', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('pagehide', onHide)
    }
  }, [])

  return { state, speaking, muted, caption, working, seconds, activeRef, start, end, toggleMute, onHub }
}
