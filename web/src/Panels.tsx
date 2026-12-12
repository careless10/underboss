import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api } from './lib/api'
import type { Settings } from './lib/settings'
import { disablePush, enablePush, pushState, type PushState } from './lib/push'
import { isNativeApp, nativeTokens, onNative, toNative } from './lib/native'
import type { Note, SessionSummary, Status, TurnState } from './lib/types'
import type { Entry } from './App'
import { mediaUrl, saveMedia, type ViewerItem } from './Media'

export type PanelName = 'transcript' | 'notes' | 'sessions' | 'type' | 'media' | 'settings' | null

interface Props {
  panel: PanelName
  onClose: () => void
  entries: Entry[]
  stateLabel: Partial<Record<TurnState, string>>
  focus: string | null
  onPickSession: (s: SessionSummary) => void
  onSendText: (text: string) => void
  settings: Settings
  updateSettings: (patch: Partial<Settings>) => void
  status: Status | null
  onTestVoice: () => void
  onSignOut: () => void
  onOpenMedia: (items: ViewerItem[], index: number) => void
  mediaVersion: number
}

const TITLES = { transcript: 'Transcript', notes: 'Notes', sessions: 'Sessions', type: 'Type a command', media: 'Media', settings: 'Settings' }

export function Panels(props: Props) {
  if (!props.panel) return null
  return (
    <div className="sheet-backdrop" onClick={props.onClose}>
      <section className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={TITLES[props.panel]}>
        <header className="sheet-head">
          <h2>{TITLES[props.panel]}</h2>
          <button className="close" onClick={props.onClose} aria-label="Close">
            ✕
          </button>
        </header>
        <div className="sheet-body">
          {props.panel === 'transcript' && <Transcript {...props} />}
          {props.panel === 'notes' && <Notes />}
          {props.panel === 'sessions' && <Sessions {...props} />}
          {props.panel === 'type' && <TypeBox {...props} />}
          {props.panel === 'media' && <MediaList {...props} />}
          {props.panel === 'settings' && <SettingsForm {...props} />}
        </div>
      </section>
    </div>
  )
}

function Transcript({ entries, stateLabel }: Props) {
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' }) // returns a Promise in new browsers: not a cleanup
  }, [entries.length])
  if (!entries.length) return <p className="muted">Nothing yet. Tap the button and speak.</p>
  return (
    <div className="transcript">
      {entries.map((e) => (
        <div key={e.key} className={`line ${e.kind}`}>
          <div className="who">
            {e.kind === 'you' ? 'You' : e.kind === 'update' ? `Update${e.target ? ` · ${e.target}` : ''}` : e.kind === 'delivery' ? 'Delivery' : e.kind === 'error' ? 'Error' : 'Claude'}
            {e.state && stateLabel[e.state] && <span className={`badge s-${e.state}`}>{stateLabel[e.state]}</span>}
            <time>{new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
          </div>
          <div className="text" dir="auto">
            {e.text}
          </div>
        </div>
      ))}
      <div ref={end} />
    </div>
  )
}

function Sessions({ focus, onPickSession }: Props) {
  const [list, setList] = useState<SessionSummary[] | null>(null)
  const [error, setError] = useState('')
  const [adding, setAdding] = useState<{ session: string; alias: string } | null>(null)
  const load = () => {
    setError('')
    api.sessions(true).then((r) => setList(r.sessions), (e) => setError(e.message))
  }
  useEffect(load, [])
  const addAlias = async (e: FormEvent) => {
    e.preventDefault()
    if (!adding?.alias.trim()) return
    try {
      await api.saveAlias(adding.alias, adding.session)
      setAdding(null)
      load()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  const removeAlias = async (alias: string) => {
    await api.deleteAlias(alias).catch((err) => setError((err as Error).message))
    load()
  }
  return (
    <>
      <p className="muted">
        All sessions on this Mac, running first. Tapping one sets it as the focus; nothing is sent to it. Add an alias
        to call a session by a short name, e.g. "secretary" for office-secretary.
      </p>
      {error && <p className="error-text">{error}</p>}
      {!list && !error && <p className="muted">Loading…</p>}
      <ul className="sessions">
        {list?.map((s) => (
          <li key={s.name}>
            <button className={s.name === focus ? 'on' : ''} onClick={() => onPickSession(s)}>
              <span className={`dot ${s.live ? (s.status === 'busy' ? 'warn' : 'ok') : 'off'}`} />
              <span className="name" dir="auto">
                {s.name}
              </span>
              <span className="meta">{s.live ? s.status ?? s.state : 'closed'}</span>
            </button>
            <div className="aliases">
              {s.aliases?.map((a) => (
                <span key={a} className="alias" dir="auto">
                  {a}
                  <button type="button" aria-label={`Remove alias ${a}`} onClick={() => removeAlias(a)}>
                    ×
                  </button>
                </span>
              ))}
              {adding?.session === s.name ? (
                <form className="alias-form" onSubmit={addAlias}>
                  <input
                    value={adding.alias}
                    onChange={(e) => setAdding({ ...adding, alias: e.target.value })}
                    placeholder="alias, e.g. secretary"
                    dir="auto"
                    autoFocus
                  />
                  <button type="submit" disabled={!adding.alias.trim()}>
                    Add
                  </button>
                  <button type="button" className="secondary" onClick={() => setAdding(null)}>
                    Cancel
                  </button>
                </form>
              ) : (
                <button type="button" className="alias-add" onClick={() => setAdding({ session: s.name, alias: '' })}>
                  + alias
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <button className="secondary" onClick={load}>
        Refresh
      </button>
    </>
  )
}

function TypeBox({ onSendText, focus }: Props) {
  const [text, setText] = useState('')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (text.trim()) onSendText(text.trim())
  }
  return (
    <form className="typebox" onSubmit={submit}>
      <textarea
        dir="auto"
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={focus ? `e.g. "Tell it to continue" (focus: ${focus})` : 'e.g. "Which sessions need my input?"'}
        autoFocus
      />
      <button type="submit" disabled={!text.trim()}>
        Send
      </button>
    </form>
  )
}

function SettingsForm({ settings, updateSettings, status, onTestVoice, onSignOut }: Props) {
  const toggle = (key: keyof Settings, label: string, hint: string) => (
    <label className="toggle">
      <span>
        <b>{label}</b>
        <small>{hint}</small>
      </span>
      <input type="checkbox" checked={Boolean(settings[key])} onChange={(e) => updateSettings({ [key]: e.target.checked })} />
    </label>
  )
  return (
    <div className="settings">
      <p className="muted">Voices are chosen on each mode's own screen (Live, Tap), under the big button.</p>
      <h3 className="group">Tap to talk</h3>
      <label className="field">
        <b>Speed · {settings.speed.toFixed(2)}×</b>
        <input
          type="range"
          min={0.8}
          max={1.5}
          step={0.05}
          value={settings.speed}
          onChange={(e) => updateSettings({ speed: Number(e.target.value) })}
        />
      </label>
      <button className="secondary" onClick={onTestVoice}>
        Test voice
      </button>

      {toggle('autoSend', 'Send when I pause', 'Stops listening after about 1.5 s of silence, so you only tap once.')}
      {toggle('speakUpdates', 'Read out session updates', 'Speaks replies that arrive later from sessions.')}
      {toggle('handsFree', 'Hands-free (experimental)', 'Listens again after each reply. Stops after 15 s of silence.')}
      {toggle('keepAwake', 'Keep screen on', 'iPhone stops listening and speaking when the screen locks.')}

      <Notifications />

      <div className="about">
        <p>
          Speech: {status?.speech.sttModel ?? '…'} → Claude → {status?.speech.ttsModel ?? '…'}. Only voice notes sent in Chat are kept, on this computer.
          The voice is an OpenAI preset, not the ChatGPT app voice.
        </p>
        <p>Tip: Share › Add to Home Screen for a full-screen app (needed for notifications on iPhone).</p>
      </div>
      <button className="danger" onClick={onSignOut}>
        Sign out
      </button>
    </div>
  )
}

const PUSH_HINT: Record<PushState, string> = {
  on: 'Session updates arrive as notifications while the app is closed or in the background.',
  off: 'Get a notification when a session replies, so you can hang up and wait.',
  denied: 'Notifications are blocked. Allow them in your device settings (iPhone: Settings › Notifications › Voice).',
  'needs-install': 'On iPhone, first add this page to the Home Screen (Share › Add to Home Screen), then open it from there.',
  unsupported: 'This browser can\'t receive notifications.',
}

/** Inside the native Voice app: APNs notifications and CallKit calls instead of web push. */
function NativeNotifications() {
  const [tokens, setTokens] = useState(nativeTokens())
  const [note, setNote] = useState('')
  useEffect(() => onNative({ onTokens: setTokens }), [])
  const on = Boolean(tokens?.apns)
  return (
    <div className="notify">
      <h3 className="group">Notifications and calls</h3>
      <p className="muted">
        {on
          ? 'Session updates arrive as notifications. When you say "call me when you need me", Voice rings you like a phone call.'
          : tokens?.permission === 'denied'
            ? 'Notifications are off for Voice. Turn them on in iPhone Settings › Notifications › Voice.'
            : 'Get notifications for session updates, and let Voice call you back.'}
      </p>
      <div className="row">
        {!on && (
          <button className="secondary" onClick={() => toNative({ type: 'enablePush' })}>
            Turn on notifications
          </button>
        )}
        {on && (
          <button
            className="secondary"
            onClick={async () => {
              const { sent } = await api.pushTest().catch(() => ({ sent: 0 }))
              setNote(sent ? 'Test sent.' : 'Nothing was sent.')
            }}
          >
            Send a test
          </button>
        )}
        {tokens?.voip && (
          <button
            className="secondary"
            onClick={async () => {
              const { rang } = await api.testCall().catch(() => ({ rang: 0 }))
              setNote(rang ? 'Calling you now. Lock the phone to see the call screen.' : 'The call could not be placed.')
            }}
          >
            Test a call
          </button>
        )}
      </div>
      {note && <p className="muted">{note}</p>}
    </div>
  )
}

function Notifications() {
  if (isNativeApp()) return <NativeNotifications />
  return <WebNotifications />
}

function WebNotifications() {
  const [state, setState] = useState<PushState | null>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  useEffect(() => {
    pushState().then(setState, () => setState('unsupported'))
  }, [])
  const run = async (fn: () => Promise<PushState>) => {
    setBusy(true)
    setNote('')
    try {
      setState(await fn())
    } catch (error) {
      setNote((error as Error).message || 'Could not change notifications.')
    } finally {
      setBusy(false)
    }
  }
  if (!state) return null
  return (
    <div className="notify">
      <h3 className="group">Notifications</h3>
      <p className="muted">{PUSH_HINT[state]}</p>
      {state === 'off' && (
        <button className="secondary" disabled={busy} onClick={() => run(enablePush)}>
          Turn on notifications
        </button>
      )}
      {state === 'on' && (
        <div className="row">
          <button
            className="secondary"
            disabled={busy}
            onClick={async () => {
              const { sent } = await api.pushTest().catch(() => ({ sent: 0 }))
              setNote(sent ? 'Test sent. Lock the phone or switch apps to see it.' : 'No device received it.')
            }}
          >
            Send a test
          </button>
          <button className="secondary" disabled={busy} onClick={() => run(disablePush)}>
            Turn off
          </button>
        </div>
      )}
      {note && <p className="muted">{note}</p>}
    </div>
  )
}

/** Images and videos sessions have sent, newest first. Tap one to open it full screen. */
function MediaList({ onOpenMedia, mediaVersion }: Props) {
  const [items, setItems] = useState<ViewerItem[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    api.mediaList().then(
      (r) => setItems(r.media),
      (e) => setError((e as Error).message || 'Could not load media.')
    )
  }, [mediaVersion])
  if (error) return <p className="muted">{error}</p>
  if (!items) return <p className="muted">Loading…</p>
  if (!items.length) return <p className="muted">No pictures or videos yet. When a session sends one, it shows up here.</p>
  return (
    <ul className="media-list">
      {items.map((m, i) => (
        <li key={m.id}>
          <button onClick={() => onOpenMedia(items, i)} aria-label={`Open ${m.name}`}>
            <span className="media-thumb">
              {m.kind === 'video' ? <span className="viewer-vid">▶</span> : <img src={mediaUrl(m.id)} alt="" loading="lazy" />}
            </span>
            <span className="media-meta">
              <b dir="auto">{m.name}</b>
              <small>
                {m.from ? `${m.from.replace(/-/g, ' ')} · ` : ''}
                {new Date(m.at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </small>
            </span>
          </button>
          <button className="media-save" onClick={() => saveMedia(m)} aria-label={`Save ${m.name}`} title="Save">
            <svg viewBox="0 0 24 24" aria-hidden>
              <path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 19h14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </li>
      ))}
    </ul>
  )
}

/**
 * Named notes he can refer to in a conversation ("send the tracker link to Sara"). The
 * coordinator reads them by name; it saves one only when he asks.
 */
function Notes() {
  const [notes, setNotes] = useState<Note[] | null>(null)
  const [editing, setEditing] = useState<{
    previous?: string
    name: string
    value: string
    image?: string // existing picture
    file?: File | null // new picture (null = remove)
  } | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  useEffect(() => {
    if (!editing?.file) return setPreview(null)
    const url = URL.createObjectURL(editing.file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [editing?.file])
  const [error, setError] = useState('')
  const load = () => api.notes().then((r) => setNotes(r.notes), (e) => setError((e as Error).message))
  useEffect(() => {
    load()
  }, [])
  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!editing) return
    try {
      await api.saveNote(editing.name, editing.value, editing.previous, editing.file)
      setEditing(null)
      setError('')
      load()
    } catch (err) {
      setError((err as Error).message)
    }
  }
  const remove = async (name: string) => {
    await api.deleteNote(name).catch(() => {})
    setEditing(null)
    load()
  }
  if (editing) {
    return (
      <form className="note-form" onSubmit={save}>
        <label className="field">
          <b>Name</b>
          <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. Tracker link" dir="auto" autoFocus />
        </label>
        <label className="field">
          <b>Content</b>
          <textarea value={editing.value} onChange={(e) => setEditing({ ...editing, value: e.target.value })} rows={5} placeholder="Text, a link, a number… (optional with a picture)" dir="auto" />
        </label>
        <div className="note-picture">
          {(preview || (editing.image && editing.file !== null)) && (
            <img src={preview ?? api.noteImageUrl(editing.image!)} alt="" />
          )}
          <div className="row">
            <label className="secondary file-btn">
              {preview || (editing.image && editing.file !== null) ? 'Change picture' : 'Add picture'}
              <input
                type="file"
                accept="image/*"
                onChange={(e) => {
                  const f = e.target.files?.[0]
                  if (f) setEditing({ ...editing, file: f })
                  e.target.value = ''
                }}
              />
            </label>
            {(preview || (editing.image && editing.file !== null)) && (
              <button type="button" className="secondary" onClick={() => setEditing({ ...editing, file: editing.image ? null : undefined })}>
                Remove picture
              </button>
            )}
          </div>
        </div>
        {error && <p className="notice error">{error}</p>}
        <div className="row">
          <button type="submit" disabled={!editing.name.trim() || (!editing.value.trim() && !preview && !(editing.image && editing.file !== null))}>
            Save
          </button>
          <button type="button" className="secondary" onClick={() => setEditing(null)}>
            Cancel
          </button>
          {editing.previous && (
            <button type="button" className="danger" onClick={() => remove(editing.previous!)}>
              Delete
            </button>
          )}
        </div>
      </form>
    )
  }
  return (
    <div className="notes">
      <p className="muted">Say a note's name in a conversation and Claude uses it, e.g. "send the tracker link to Sara". You can also say "save a note called …".</p>
      <button className="secondary" onClick={() => setEditing({ name: '', value: '' })}>
        + New note
      </button>
      {error && <p className="notice error">{error}</p>}
      {notes === null ? (
        <p className="muted">Loading…</p>
      ) : !notes.length ? (
        <p className="muted">No notes yet.</p>
      ) : (
        <ul className="note-list">
          {notes.map((n) => (
            <li key={n.name}>
              <button onClick={() => setEditing({ previous: n.name, name: n.name, value: n.value, image: n.image })}>
                {n.image && <img className="note-thumb" src={api.noteImageUrl(n.image)} alt="" loading="lazy" />}
                <span className="note-text">
                  <b dir="auto">{n.name}</b>
                  {n.value && <span dir="auto">{n.value.length > 140 ? `${n.value.slice(0, 140)}…` : n.value}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
