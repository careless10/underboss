import { ShieldCheck, Trash2 } from 'lucide-react'
import { Fragment, useEffect, useState } from 'react'
import { api } from './lib/api'
import { nameParts } from './lib/agents'
import { pastText, plainLine } from './lib/requests'
import type { Denial, PermissionRules } from './lib/types'

/**
 * Permissions: what auto mode blocked in his sessions lately ("Recently denied"), with "Allow from now on", and his
 * rules. One plain line each; the command and the rule's exact words are behind Details (as in the phone app).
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
        {tab === 'denied' ? <Denied version={version} /> : <Rules version={version} />}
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
      <p className="muted">What your sessions wanted to do in the last day and Claude stopped, to be safe. If you allow one, the session tries again.</p>
      {error && <p className="error-text">{error}</p>}
      <ul className="denials">
        {[...list.filter((d) => !d.old), ...list.filter((d) => d.old)].map((d, i, all) => {
          const { project, color, role } = nameParts(d.session)
          const isEditing = editing?.id === d.id
          const allowed = d.allowed || done === d.id
          return (
            <Fragment key={d.id}>
              {d.old && !all[i - 1]?.old && (
                <li className="denials-earlier">
                  <b>Earlier</b>
                  <span className="muted">The session may not need these any more.</span>
                </li>
              )}
              <li className={allowed ? 'allowed' : ''}>
                <div className="denial-top">
                  {project && (
                    <span className="mascot-badge" style={color ? { background: color } : undefined}>
                      {project}
                    </span>
                  )}
                  <b>{role}</b>
                  <span className="muted">{pastText(d.at)}</span>
                </div>
                <p className="plain-line" dir="auto">
                  {d.line ?? plainLine(d.tool)}
                </p>
                {d.plain?.risk && !allowed && (
                  <p className="plain-risk" dir="auto">
                    {d.plain.risk}
                  </p>
                )}
                {allowed ? (
                  <p className="allowed-note">Allowed from now on. The session was asked to try again.</p>
                ) : isEditing ? (
                  <div className="ask-buttons">
                    <button onClick={() => setEditing(null)} disabled={busy}>
                      Cancel
                    </button>
                    <button className="ask-allow" onClick={confirm} disabled={busy || editing.rule.trim().length < 20}>
                      Allow and try again
                    </button>
                  </div>
                ) : d.rule.kind === 'hard' ? (
                  <p className="muted">Claude never allows this kind of thing.</p>
                ) : (
                  <>
                    {d.rule.kind === 'server' && <p className="muted">Claude may still refuse it after you allow it.</p>}
                    <button className="allow-later" onClick={() => setEditing({ id: d.id, rule: d.draft })}>
                      Allow from now on…
                    </button>
                  </>
                )}
                <details className="plain-details">
                  <summary>Details</summary>
                  <p className="muted">
                    {d.session} · {d.reason} · {d.tool}
                  </p>
                  <pre className="ask-detail" dir="ltr">
                    {d.full ?? d.action}
                  </pre>
                  {isEditing && !allowed && (
                    <div className="allow-form">
                      <label className="muted" htmlFor={`rule-${d.id}`}>
                        The exact rule Claude will follow (you can change it):
                      </label>
                      <textarea id={`rule-${d.id}`} rows={4} value={editing.rule} onChange={(e) => setEditing({ ...editing, rule: e.target.value })} dir="auto" />
                    </div>
                  )}
                </details>
              </li>
            </Fragment>
          )
        })}
      </ul>
    </>
  )
}

function Rules({ version }: { version: number }) {
  const [rules, setRules] = useState<PermissionRules | null>(null)
  const [error, setError] = useState('')
  const load = () => api.rules().then(setRules, (e) => setError((e as Error).message))
  useEffect(() => {
    load()
  }, [version])
  const remove = async (rule: string, what: string) => {
    if (!window.confirm(`Stop allowing this?\n\n${what}`)) return
    await api.removeAutoRule(rule).catch((e) => setError((e as Error).message))
    load()
  }
  if (!rules) return <p className="muted">{error || 'Loading…'}</p>
  return (
    <>
      {error && <p className="error-text">{error}</p>}
      <h3>Allowed from now on</h3>
      {rules.autoAllow.length ? (
        <ul className="rule-list">
          {(rules.autoAllowed ?? rules.autoAllow.map((rule) => ({ rule, session: null, plain: null, on: null }))).map((r) => (
            <li key={r.rule}>
              {r.plain ? (
                <div className="rule-plain">
                  <small className="muted">{[r.session, r.on].filter(Boolean).join(' · ')}</small>
                  <p dir="auto">{r.plain.does}</p>
                  <details className="plain-details">
                    <summary>Details</summary>
                    <pre className="ask-detail" dir="ltr">
                      {r.rule}
                    </pre>
                  </details>
                </div>
              ) : (
                <span dir="auto">{r.rule}</span>
              )}
              <button className="queue-del" onClick={() => remove(r.rule, r.plain?.does ?? r.rule)} aria-label="Stop allowing this" title="Remove">
                <Trash2 size={15} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing yet. What you allow from the app appears here.</p>
      )}

      <details>
        <summary>Rules written in settings files</summary>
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
      </details>

      <details>
        <summary>What Claude stops by itself</summary>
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
