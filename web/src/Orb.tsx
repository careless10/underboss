import { useEffect, useRef } from 'react'
import { voiceLevels } from './lib/liveg'

export type OrbMode = 'idle' | 'listening' | 'speaking' | 'muted' | 'offline'

// The iPhone app's BreathingOrb (mobile/src/components/BreathingOrb.tsx), drawn on a 2D canvas
// with the same sizes and timings: keep the two in step.
export const ORB_STAGE = 340 // canvas; the orb itself is 2 × R
const R = 66
const C = ORB_STAGE / 2
const POINTS = 120
const RIPPLES = 3
const RIPPLE_SPEED = 0.65
const LOBES = [
  [5, 9],
  [4, 7],
  [6, 11],
]
const RING_SPEED = 0.2

/**
 * The call button's look: a glowing orb that breathes when idle, sends thin, gently wavy lines
 * rippling out with his voice while listening, and soft rings out with the assistant's voice while
 * it speaks. Purely visual; the button on top of it takes the taps.
 */
export function Orb({ mode, dark }: { mode: OrbMode; dark: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const modeRef = useRef(mode)
  useEffect(() => {
    modeRef.current = mode
  }, [mode])

  useEffect(() => {
    const el = canvas.current
    const g = el?.getContext('2d')
    if (!el || !g) return
    // Sharp on Retina: draw at the screen's pixel density.
    const dpr = Math.min(3, window.devicePixelRatio || 1)
    el.width = ORB_STAGE * dpr
    el.height = ORB_STAGE * dpr
    const ink = (a: number) => (dark ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`)
    const solid = dark ? '#ffffff' : '#000000'
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let level = 0
    let raf = 0

    const circle = (r: number) => {
      g.beginPath()
      g.arc(C, C, Math.max(0, r), 0, Math.PI * 2)
    }
    const frame = (ms: number) => {
      const m = modeRef.current
      const t = still ? 0 : ms / 1000
      // Smooth the levels so it moves like a voice, not a meter: quick to rise, slow to fall.
      const target = m === 'listening' ? voiceLevels.mic : m === 'speaking' ? voiceLevels.out : 0
      level += (target - level) * (target > level ? 0.3 : 0.06)
      const breathe = 0.5 + 0.5 * Math.sin((t * 2 * Math.PI) / 4.5)
      const live = m === 'listening' || m === 'speaking'

      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      g.clearRect(0, 0, ORB_STAGE, ORB_STAGE)
      g.filter = 'none'
      g.globalAlpha = 1

      // wide, soft light around everything
      const glowR = R * (2.1 + 0.15 * breathe + 0.6 * level)
      const glow = g.createRadialGradient(C, C, 0, C, C, glowR)
      glow.addColorStop(0.3, ink(0.22))
      glow.addColorStop(0.55, ink(0.08))
      glow.addColorStop(0.8, ink(0.025))
      glow.addColorStop(1, ink(0))
      g.fillStyle = glow
      circle(glowR)
      g.fill()
      if (m === 'idle') {
        circle(R * (1.34 + 0.05 * breathe))
        g.strokeStyle = ink(0.16)
        g.lineWidth = 1
        g.stroke()
      }

      // listening: three ripples, each a soft glow pass under a crisp line
      if (m === 'listening') {
        for (let k = 0; k < RIPPLES; k++) {
          const p = (t * (RIPPLE_SPEED + 0.35 * level) + k / RIPPLES) % 1
          const base = R * (1.12 + 0.85 * p)
          const amp = (1.2 + 4.5 * level) * (0.5 + 0.5 * p)
          const ph = t * 4.2
          const [f1, f2] = LOBES[k % LOBES.length]
          g.beginPath()
          for (let i = 0; i <= POINTS; i++) {
            const a = (i / POINTS) * Math.PI * 2
            const r = base + amp * (Math.sin(a * f1 + ph + k) * 0.65 + Math.sin(a * f2 - ph * 1.4 + k * 2) * 0.35)
            const x = C + r * Math.cos(a)
            const y = C + r * Math.sin(a)
            if (i === 0) g.moveTo(x, y)
            else g.lineTo(x, y)
          }
          g.closePath()
          g.globalAlpha = Math.min(1, p * 6) * (1 - p) * (0.7 + 0.3 * level)
          g.filter = 'blur(4px)'
          g.strokeStyle = ink(0.35)
          g.lineWidth = 3
          g.stroke()
          g.filter = 'none'
          g.strokeStyle = ink(0.9)
          g.lineWidth = 1
          g.stroke()
        }
        g.globalAlpha = 1
      }

      // speaking: two soft rings, each fading as it drifts out
      if (m === 'speaking') {
        g.filter = 'blur(6px)'
        g.strokeStyle = ink(0.5)
        g.lineWidth = 6
        for (let k = 0; k < 2; k++) {
          const p = (t * RING_SPEED + k / 2) % 1
          g.globalAlpha = (1 - p) * (0.25 + 0.5 * level)
          circle(R * (1.1 + 0.55 * p + 0.1 * level))
          g.stroke()
        }
        g.filter = 'none'
        g.globalAlpha = 1
      }

      // bloom behind the orb
      const bloomR = R * (1.05 + 0.05 * breathe + 0.25 * level)
      g.fillStyle = solid
      g.globalAlpha = m === 'offline' ? 0.12 : m === 'muted' ? 0.35 : 0.55 + 0.15 * breathe + 0.3 * level
      g.filter = 'blur(26px)'
      circle(bloomR)
      g.fill()
      if (live) {
        g.globalAlpha = 0.35
        g.filter = 'blur(48px)'
        circle(bloomR)
        g.fill()
      }
      g.filter = 'none'

      // the orb
      const coreR = m === 'offline' ? R * 0.94 : R * (1 + 0.02 * breathe + (m === 'speaking' ? 0.08 : 0.05) * level)
      const fill = g.createRadialGradient(C - R * 0.28, C - R * 0.32, 0, C - R * 0.28, C - R * 0.32, R * 1.55)
      const stops = dark ? ['#ffffff', '#f4f4f4', '#dcdcdc'] : ['#3a3a3a', '#141414', '#000000']
      fill.addColorStop(0, stops[0])
      fill.addColorStop(0.55, stops[1])
      fill.addColorStop(1, stops[2])
      g.globalAlpha = m === 'offline' ? 0.35 : 1
      g.fillStyle = fill
      circle(coreR)
      g.fill()
      g.globalAlpha = 1

      if (!still) raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [dark])

  return <canvas ref={canvas} className="orb-canvas" style={{ width: ORB_STAGE, height: ORB_STAGE }} aria-hidden />
}
