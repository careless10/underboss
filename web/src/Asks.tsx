import { useEffect, useState } from 'react'
import { api } from './lib/api'
import { nameParts } from './lib/agents'
import { plainLine } from './lib/requests'
import type { Ask } from './lib/types'

/**
 * Permission prompts and questions from his sessions, as cards over the voice screen: Allow /
 * Deny / Always allow, or the question's options. His tap is the answer the session gets; a card
 * that isn't answered in time goes away and the session asks in its terminal as usual.
 */
export function Asks({ asks, onAnswered }: { asks: Ask[]; onAnswered: (id: string) => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!asks.length) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [asks.length])
  const live = asks.filter((a) => a.expiresAt > now)
  if (!live.length) return null
  return (
    <div className="asks" role="region" aria-label="Waiting for your answer">
      {live.map((a) => (
        <AskCard key={a.id} ask={a} now={now} onAnswered={() => onAnswered(a.id)} />
      ))}
    </div>
  )
}

function AskCard({ ask, now, onAnswered }: { ask: Ask; now: number; onAnswered: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const { project, color, role } = nameParts(ask.session)
  const left = Math.max(0, Math.round((ask.expiresAt - now) / 1000))

  const send = async (decision: 'allow' | 'deny' | 'always', answers?: Record<string, string>) => {
    setBusy(true)
    setError('')
    try {
      await api.answerPermission(ask.id, decision, answers)
      onAnswered()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  const questions = ask.questions ?? []
  const choose = (q: string, label: string, multi: boolean) => {
    const cur = picked[q] ?? []
    const next = multi ? (cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]) : [label]
    const all = { ...picked, [q]: next }
    setPicked(all)
    // One single-choice question: the tap is the answer.
    if (!multi && questions.length === 1) send('allow', { [q]: label })
  }
  const ready = questions.length > 0 && questions.every((q) => (picked[q.question] ?? []).length > 0)

  return (
    <section className={`ask-card${busy ? ' busy' : ''}`}>
      <header>
        {project && (
          <span className="mascot-badge" style={color ? { background: color } : undefined}>
            {project}
          </span>
        )}
        <b>{role}</b>
        <span className="ask-what">{ask.kind === 'question' ? 'asks you' : 'needs your OK'}</span>
        <span className="ask-left" title="Then it asks in its terminal">
          {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
        </span>
      </header>

      {ask.kind === 'permission' ? (
        <>
          <p className="plain-line" dir="auto">{ask.line ?? (ask.tool === 'Computer use' ? ask.summary : plainLine(ask.tool))}</p>
          {ask.plain?.risk && <p className="plain-risk" dir="auto">{ask.plain.risk}</p>}
          <details className="plain-details">
            <summary>Details</summary>
            <pre className="ask-detail" dir="ltr">{ask.detail || ask.summary}</pre>
          </details>
          <div className="ask-buttons">
            <button className="ask-deny" disabled={busy} onClick={() => send('deny')}>
              Deny
            </button>
            {ask.canAlways && (
              <button className="ask-always" disabled={busy} onClick={() => send('always')} title="Allow, and don't ask again for this">
                Always allow
              </button>
            )}
            <button className="ask-allow" disabled={busy} onClick={() => send('allow')}>
              Allow
            </button>
          </div>
        </>
      ) : (
        <>
          {questions.map((q) => (
            <div key={q.question} className="ask-question">
              <p dir="auto">{q.question}</p>
              <div className="ask-options">
                {q.options.map((o) => (
                  <button
                    key={o.label}
                    className={(picked[q.question] ?? []).includes(o.label) ? 'on' : ''}
                    disabled={busy}
                    onClick={() => choose(q.question, o.label, Boolean(q.multiSelect))}
                    title={o.description}
                    dir="auto"
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
          <div className="ask-buttons">
            <button className="ask-deny" disabled={busy} onClick={() => send('deny')}>
              Skip
            </button>
            {(questions.length > 1 || questions.some((q) => q.multiSelect)) && (
              <button
                className="ask-allow"
                disabled={busy || !ready}
                onClick={() => send('allow', Object.fromEntries(Object.entries(picked).map(([q, l]) => [q, l.join(', ')])))}
              >
                Send
              </button>
            )}
          </div>
        </>
      )}
      {error && <p className="error-text">{error}</p>}
    </section>
  )
}
