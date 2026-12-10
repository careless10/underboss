import { useEffect, useState } from 'react'
import { nameParts, POSE_LABEL, shownPose, type Agent, type AgentPose } from './lib/agents'

/**
 * The agents the call is working with, as little robots around the call button (the iPhone app's
 * mascots, for the web). Tapping one opens its card: what it's doing, and "Talk to this agent",
 * which sends his requests straight to that session until he stops it or the call ends.
 */
export function Mascots({ agents, direct, onDirect }: { agents: Agent[]; direct: string | null; onDirect: (session: string | null) => void }) {
  const [now, setNow] = useState(() => Date.now())
  const [open, setOpen] = useState<string | null>(null)
  // Keep "done" cheers settling back to idle, and "2 min ago" fresh.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 2000)
    return () => clearInterval(id)
  }, [])
  const card = agents.find((a) => a.name === open)
  const order = [...agents].sort((a, b) => (a.slot ?? 0) - (b.slot ?? 0))
  const spots = positions(order.length)
  const small = order.length > 4
  const size = windowSize(order.length)
  const col = Math.max(76, size + 36) // the label column

  return (
    <>
      <div className="mascots" aria-label="Agents">
        {order.map((a, i) => {
          const pose = shownPose(a, now)
          const { project, color, role } = nameParts(a.name)
          const { x, y } = spots[i]
          return (
            <button
              key={a.name}
              className={`mascot pose-${pose}${a.name === direct ? ' direct' : ''}${small ? ' small' : ''}`}
              style={{ left: `calc(50% + ${x - col / 2}px)`, top: `calc(50% + ${y - size / 2}px)`, width: col, animationDelay: `${(a.slot ?? i) * -0.45}s` }}
              onClick={() => setOpen(a.name)}
              aria-label={`${a.name}, ${POSE_LABEL[pose]}${a.name === direct ? ', talking to it directly' : ''}. Show details`}
            >
              <span className="mascot-window" style={{ width: size, height: size }}>
                <img src={imageFor(a, pose)} alt="" draggable={false} />
              </span>
              {project && (
                <span className="mascot-badge" style={color ? { background: color } : undefined}>
                  {project}
                </span>
              )}
              <span className="mascot-role">{role}</span>
              {!small && <span className="mascot-pose">{POSE_LABEL[pose]}</span>}
            </button>
          )
        })}
      </div>
      {card && (
        <MascotCard
          agent={card}
          pose={shownPose(card, now)}
          now={now}
          selected={card.name === direct}
          onDirect={(s) => {
            onDirect(s)
            setOpen(null)
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  )
}

function MascotCard({
  agent,
  pose,
  now,
  selected,
  onDirect,
  onClose,
}: {
  agent: Agent
  pose: AgentPose
  now: number
  selected: boolean
  onDirect: (session: string | null) => void
  onClose: () => void
}) {
  const { project, color, role } = nameParts(agent.name)
  const status = [POSE_LABEL[pose], agent.busy ? 'busy' : agent.busy === false ? 'idle' : null].filter(Boolean).join(' · ')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="mascot-card-wrap" onClick={onClose} role="dialog" aria-label={agent.name}>
      <div className="mascot-card" onClick={(e) => e.stopPropagation()}>
        <span className={`mascot-window big pose-${pose}${selected ? ' direct' : ''}`}>
          <img src={imageFor(agent, pose)} alt="" draggable={false} />
        </span>
        <div className="mascot-card-name">
          {project && (
            <span className="mascot-badge" style={color ? { background: color } : undefined}>
              {project}
            </span>
          )}
          <b>{role}</b>
        </div>
        <div className={`mascot-card-status${pose === 'needs' ? ' needs' : ''}`}>
          {status}
          {agent.at ? ` · ${ago(agent.at, now)}` : ''}
        </div>
        {agent.note && (
          <p className="mascot-card-note" dir="auto">
            {agent.note.length > 220 ? `${agent.note.slice(0, 220)}…` : agent.note}
          </p>
        )}
        <button className={`mascot-talk${selected ? ' on' : ''}`} onClick={() => onDirect(selected ? null : agent.name)}>
          {selected ? 'Stop talking to it' : 'Talk to this agent'}
        </button>
      </div>
    </div>
  )
}

const imageFor = (a: Agent, pose: AgentPose) => `/mascots/robot-${a.animal}-${pose}.png`

// Where the robots sit around the orb, in points from the stage's centre, and how big their
// windows are: the iPhone app's numbers (mobile/src/components/AgentMascots.tsx).
const CORNERS = [
  { x: -118, y: -104 },
  { x: 118, y: -104 },
  { x: -118, y: 100 },
  { x: 118, y: 100 },
]
const RX = 150
const RY_TOP = 150
const RY_BOTTOM = 120
function positions(n: number): Array<{ x: number; y: number }> {
  if (n <= 4) return CORNERS.slice(0, n)
  const step = (2 * Math.PI) / n
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + step / 2 + i * step // symmetric, starting just right of the top
    const s = Math.sin(a)
    return { x: RX * Math.cos(a), y: (s < 0 ? RY_TOP : RY_BOTTOM) * s }
  })
}
const windowSize = (n: number) => (n <= 4 ? 60 : n <= 6 ? 52 : 46)

function ago(at: number, now: number) {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`
}

