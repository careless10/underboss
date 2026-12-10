import { useCallback, useEffect, useRef, useState } from 'react'
import { LiveGCall, createLiveGMedia, releaseLiveGMedia, type LiveGMedia } from './liveg'
import { diag } from './diag'
import type { HubEvent } from './types'

/**
 * Live G (Gemini Live) state for the UI, shaped like useLive so the same call screen can
 * render it. Reconnects on drops; the bridge resumes the same Gemini conversation.
 */
export function useLiveG({
  voice,
  onLine,
  onNotice,
  onBlocked,
}: {
  voice: string
  onLine: (role: 'you' | 'claude', text: string) => void
  onNotice: (text: string, kind: 'error' | 'info') => void
  /** An automatic call-back couldn't start audio (no tap yet): hand the replies back. */
  onBlocked?: (missed: string[]) => void
}) {
  const [state, setState] = useState<'off' | 'connecting' | 'live' | 'closing' | 'reconnecting'>('off')
  const [speaking, setSpeaking] = useState(false)
  const [muted, setMuted] = useState(false)
  const [caption, setCaption] = useState<{ role: 'user' | 'assistant'; text: string } | null>(null)
  const [working, setWorking] = useState<string | null>(null)
  const [seconds, setSeconds] = useState(0)

  const call = useRef<LiveGCall | null>(null)
  const media = useRef<LiveGMedia | null>(null)
  const conversation = useRef(false)
  const activeRef = useRef(false)
  const mutedRef = useRef(false)
  const startedAt = useRef(0)
  const line = useRef<{ role: 'user' | 'assistant'; text: string } | null>(null)
  const retry = useRef<number | undefined>(undefined)
  const wake = useRef<WakeLockSentinel | null>(null)
  const recap = useRef<string[]>([])
  const cb = useRef({ onLine, onNotice, onBlocked })
  cb.current = { onLine, onNotice, onBlocked }

  const flushLine = () => {
    const l = line.current
    if (l?.text.trim()) cb.current.onLine(l.role === 'user' ? 'you' : 'claude', l.text.trim())
    line.current = null
  }

  const finish = (reason?: string) => {
    flushLine()
    clearTimeout(retry.current)
    conversation.current = false
    activeRef.current = false
    call.current = null
    wake.current?.release().catch(() => {})
    wake.current = null
    if (media.current) releaseLiveGMedia(media.current)
    media.current = null
    setState('off')
    setSpeaking(false)
    setWorking(null)
    if (reason === 'idle') cb.current.onNotice('The call ended after a few quiet minutes, to save cost.', 'info')
    else if (reason === 'user_asked') cb.current.onNotice("Call ended. I'll call you back when there's news.", 'info')
    else if (reason === 'no_key') cb.current.onNotice('The bridge has no Gemini key.', 'error')
    else if (reason === 'mic_denied') cb.current.onNotice('Microphone blocked. In Safari tap aA › Website Settings › Microphone › Allow.', 'error')
  }

  const connect = useCallback(
    async (attempt: number) => {
      if (!conversation.current || !media.current) return
      const c = new LiveGCall(
        {
          onState: (s, reason) => {
            if (call.current !== c) return
            if (s === 'ended') return finish(reason)
            if (s === 'live') {
              attempt = 0
              if (!startedAt.current) startedAt.current = Date.now()
            }
            setState(s)
          },
          onCaption: (role, delta) => {
            if (line.current && line.current.role !== role) flushLine()
            line.current = { role, text: (line.current?.text ?? '') + delta }
            setCaption({ ...line.current })
          },
          onSpeaking: setSpeaking,
          onWorking: setWorking,
          onAudioBlocked: () => {
            cb.current.onNotice('The sound stopped. Tap anywhere to turn it back on.', 'info')
            const wake = () => media.current?.ctx.resume().catch(() => {})
            window.addEventListener('pointerdown', wake, { once: true })
          },
          onDrop: () => {
            if (call.current !== c || !conversation.current) return
            flushLine()
            schedule(attempt + 1)
          },
        },
        media.current,
        mutedRef.current
      )
      call.current = c
      try {
        const items = recap.current
        recap.current = []
        await c.start(voice, items)
      } catch (error) {
        if (call.current !== c || !conversation.current) return
        if ((error as DOMException)?.name === 'NotAllowedError') return finish('mic_denied')
        c.dispose()
        schedule(attempt + 1)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [voice]
  )

  const schedule = (attempt: number) => {
    if (!conversation.current) return
    setState('reconnecting')
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(attempt - 1, 4))
    diag('liveg.reconnecting', { attempt, delayMs: delay })
    clearTimeout(retry.current)
    retry.current = window.setTimeout(() => {
      if (!conversation.current) return
      if (!navigator.onLine) return window.addEventListener('online', () => connect(attempt), { once: true })
      connect(attempt)
    }, delay)
  }

  const start = useCallback((missed: string[] = [], auto = false) => {
    if (conversation.current) return
    recap.current = missed
    conversation.current = true
    activeRef.current = true
    media.current = createLiveGMedia() // inside the tap: unlocks audio on iOS
    if ('wakeLock' in navigator) {
      navigator.wakeLock.request('screen').then(
        (l) => (wake.current = l),
        () => {}
      )
    }
    // Started without a tap (automatic call-back): iOS may keep audio locked. Give up quickly
    // and let the app show its Hear button rather than ringing silently.
    if (auto) {
      const ctx = media.current.ctx
      setTimeout(() => {
        if (ctx.state === 'running' || !conversation.current) return
        call.current?.dispose()
        finish()
        cb.current.onBlocked?.(missed)
      }, 1200)
    }
    mutedRef.current = false
    startedAt.current = 0
    setMuted(false)
    setCaption(null)
    setWorking(null)
    connect(0)
  }, [connect])

  const end = useCallback(() => {
    clearTimeout(retry.current)
    if (call.current && state !== 'reconnecting') {
      setState('closing')
      return call.current.end()
    }
    call.current?.dispose()
    finish()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state])

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current
    mutedRef.current = next
    call.current?.setMuted(next)
    setMuted(next)
  }, [])

  // Working labels from the coordinator (Live G turns use source "live" too).
  const turns = useRef(new Set<string>())
  const onHub = useCallback((e: HubEvent) => {
    if (!activeRef.current) return
    if (e.type === 'turn.queued' && e.source === 'live') {
      turns.current.add(e.id)
      setWorking('Asking Claude…')
    } else if (e.type === 'activity' && turns.current.has(e.id)) setWorking(e.label)
    else if (e.type === 'delivery' && turns.current.has(e.id) && e.status === 'delivered') setWorking(`Delivered to ${e.to}`)
    else if ((e.type === 'turn.completed' || e.type === 'turn.failed') && turns.current.delete(e.id)) {
      if (!turns.current.size) setWorking(null)
    }
  }, [])

  useEffect(() => {
    if (state !== 'live' && state !== 'reconnecting') return
    const t = setInterval(() => setSeconds(Math.round((Date.now() - startedAt.current) / 1000)), 1000)
    return () => clearInterval(t)
  }, [state])

  useEffect(() => {
    const onHide = () => {
      if (conversation.current) diag('liveg.end_pagehide')
      if (conversation.current) call.current?.end()
      conversation.current = false
    }
    const onVis = () => {
      if (document.visibilityState === 'visible' && conversation.current) {
        media.current?.ctx.resume().catch(() => {})
        if (!wake.current && 'wakeLock' in navigator) navigator.wakeLock.request('screen').then((l) => (wake.current = l), () => {})
      }
    }
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  return { state, speaking, muted, caption, working, seconds, activeRef, start, end, toggleMute, onHub }
}
