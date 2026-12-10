import { ShieldCheck, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from './lib/api'
import { nameParts } from './lib/agents'
import type { Denial, PermissionRules } from './lib/types'

/**
 * Permissions: what auto mode blocked in his sessions lately ("Recently denied"), with "Allow from
 * now on" (adds a plain-language rule he reads and confirms first), and his rules.
 */
export function PermissionsButton({ version }: { version: number }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button className="gear" onClick={() => setOpen(true)} aria-label="Permissions" title="Permissions">
        <ShieldCheck size={21} strokeWidth={1.8} aria-hidden />
      </button>
      {open && <PermissionsSheet version={version} onClose={() => setOpen(false)} />}
    </>
  )
}

function PermissionsSheet({ version, onClose }: { version: number; onClose: () => void }) {
  const [tab, setTab] = useState<'denied' | 'rules'>('denied')
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="sheet-wrap" onClick={onClose}>
      <section className="sheet perms" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Permissions">
        <header>
          <h2>Permissions</h2>
          <button className="sheet-x" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <div className="perm-tabs" role="tablist">
          <button role="tab" aria-selected={tab === 'denied'} className={tab === 'denied' ? 'on' : ''} onClick={() => setTab('denied')}>
            Recently denied
          </button>
          <button role="tab" aria-selected={tab === 'rules'} className={tab === 'rules' ? 'on' : ''} onClick={() => setTab('rules')}>
            Rules
          </button>
        </div>
        {tab === 'denied' ? <Denied version={version} /> : <Rules />}
      </section>
    </div>
  )
}

function Denied({ version }: { version: number }) {
  const [list, setList] = useState<Denial[] | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<{ id: string; rule: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const load = () => api.denials().then((r) => setList(r.denials), (e) => setError((e as Error).message))
  useEffect(() => {
    load()
  }, [version])

  const confirm = async () => {
    if (!editing) return
    setBusy(true)
    setError('')
    try {
      await api.allowDenial(editing.id, editing.rule)
      setDone(editing.id)
      setEditing(null)
      load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (list === null) return <p className="muted">{error || 'Loading…'}</p>
  if (!list.length) return <p className="muted">Nothing was blocked in the last day.</p>
  return (
    <>
      <p className="muted">What auto mode blocked in your sessions in the last day. "Allow from now on" adds a rule to your auto-mode settings, then asks the session to try again.</p>
      {error && <p className="error-text">{error}</p>}
      <ul className="denials">
        {list.map((d) => {
          const { project, color, role } = nameParts(d.session)
          const isEditing = editing?.id === d.id
          return (
            <li key={d.id} className={d.allowed ? 'allowed' : ''}>
              <div className="denial-top">
                {project && (
                  <span className="mascot-badge" style={color ? { background: color } : undefined}>
                    {project}
                  </span>
                )}
                <b>{role}</b>
                <span className="muted">{ago(d.at)}</span>
              </div>
              <div className="denial-what">
                <span className="ask-tool">{d.tool}</span>
                <code dir="auto">{d.action}</code>
              </div>
              <div className="denial-why">
                <span className={`reason ${d.rule.kind}`}>{d.reason}</span>
                {d.rule.kind === 'hard' && <span className="muted"> · can never be allowed</span>}
                {d.rule.kind === 'server' && <span className="muted"> · Anthropic's check; a rule may not change it</span>}
              </div>
              {d.rule.text && (
                <details>
                  <summary>The rule it hit</summary>
                  <p className="rule-text">{d.rule.text}</p>
                </details>
              )}
              {d.allowed || done === d.id ? (
                <p className="allowed-note">Allowed from now on. The session was asked to try again.</p>
              ) : isEditing ? (
                <div className="allow-form">
                  <label className="muted" htmlFor={`rule-${d.id}`}>
                    The rule that will be added (edit it to be as narrow as you want):
                  </label>
                  <textarea id={`rule-${d.id}`} rows={4} value={editing.rule} onChange={(e) => setEditing({ ...editing, rule: e.target.value })} dir="auto" />
                  <div className="ask-buttons">
                    <button onClick={() => setEditing(null)} disabled={busy}>
                      Cancel
                    </button>
                    <button className="ask-allow" onClick={confirm} disabled={busy || editing.rule.trim().length < 20}>
                      Add rule and retry
                    </button>
                  </div>
                </div>
              ) : (
                d.rule.kind !== 'hard' && (
                  <button className="allow-later" onClick={() => setEditing({ id: d.id, rule: d.draft })}>
                    Allow from now on…
                  </button>
                )
              )}
            </li>
          )
        })}
      </ul>
    </>
  )
}

function Rules() {
  const [rules, setRules] = useState<PermissionRules | null>(null)
  const [error, setError] = useState('')
  const load = () => api.rules().then(setRules, (e) => setError((e as Error).message))
  useEffect(() => {
    load()
  }, [])
  const remove = async (rule: string) => {
    if (!window.confirm(`Remove this auto-mode allow rule?\n\n${rule}`)) return
    await api.removeAutoRule(rule).catch((e) => setError((e as Error).message))
    load()
  }
  if (!rules) return <p className="muted">{error || 'Loading…'}</p>
  return (
    <>
      {error && <p className="error-text">{error}</p>}
      <h3>Auto mode: allowed</h3>
      {rules.autoAllow.length ? (
        <ul className="rule-list">
          {rules.autoAllow.map((r) => (
            <li key={r}>
              <span dir="auto">{r}</span>
              <button className="queue-del" onClick={() => remove(r)} aria-label="Remove rule" title="Remove">
                <Trash2 size={15} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No allow rules of your own.</p>
      )}

      <h3>Permission rules</h3>
      {rules.scopes.length ? (
        rules.scopes.map((s) => (
          <div key={s.file} className="scope">
            <b>{s.scope}</b>
            {(['allow', 'ask', 'deny'] as const).map((k) =>
              s[k].length ? (
                <p key={k}>
                  <span className={`kind ${k}`}>{k}</span> {s[k].map((r) => <code key={r}>{r}</code>)}
                </p>
              ) : null
            )}
          </div>
        ))
      ) : (
        <p className="muted">No permission rules.</p>
      )}

      <details>
        <summary>What auto mode blocks ({rules.softDeny.length} categories, plus {rules.hardDeny.length} never allowed)</summary>
        <ul className="rule-list plain">
          {rules.hardDeny.map((r) => (
            <li key={r.label}>
              <b>{r.label}</b> · never allowed
            </li>
          ))}
          {rules.softDeny.map((r) => (
            <li key={r.label} title={r.text}>
              {r.label}
            </li>
          ))}
        </ul>
      </details>
    </>
  )
}

function ago(at: number) {
  const m = Math.round((Date.now() - at) / 60000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`
}
