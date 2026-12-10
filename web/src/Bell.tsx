import { Bell as BellIcon, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from './lib/api'
import type { QueueCounts, QueueItem } from './lib/types'

/**
 * The notifications bell (the iPhone app's Smart Queue): updates sessions sent, kept 24 h until
 * read. The quiet counter shows urgent in orange and normal in grey; tapping opens the list.
 */
export function Bell({ counts, version }: { counts: QueueCounts; version: number }) {
  const [open, setOpen] = useState(false)
  const unread = counts.urgent + counts.normal
  return (
    <>
      <button className="bell" onClick={() => setOpen(true)} aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} title="Notifications">
        {counts.urgent > 0 && <span className="bell-count urgent">{counts.urgent}</span>}
        {counts.normal > 0 && <span className="bell-count">{counts.normal}</span>}
        <BellIcon size={21} strokeWidth={1.8} aria-hidden />
      </button>
      {open && <Sheet version={version} onClose={() => setOpen(false)} />}
    </>
  )
}

function Sheet({ version, onClose }: { version: number; onClose: () => void }) {
  const [items, setItems] = useState<QueueItem[] | null>(null)
  const [error, setError] = useState('')
  const load = () => api.queue().then((r) => setItems(r.items), (e) => setError((e as Error).message))
  useEffect(() => {
    load()
  }, [version])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const act = (p: Promise<unknown>) => p.then(load, (e) => setError((e as Error).message))
  const unread = items?.filter((i) => !i.read).length ?? 0
  return (
    <div className="sheet-wrap" onClick={onClose}>
      <section className="sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Notifications">
        <header>
          <h2>Notifications</h2>
          {unread > 0 && (
            <button className="secondary small" onClick={() => window.confirm('Mark all as read?') && act(api.queueReadAll())}>
              Mark all read
            </button>
          )}
          <button className="sheet-x" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        {error && <p className="error-text">{error}</p>}
        {items === null ? (
          <p className="muted">Loading…</p>
        ) : !items.length ? (
          <p className="muted">Nothing new. Updates from your sessions show up here for a day.</p>
        ) : (
          <ul className="queue">
            {items.map((i) => (
              <li key={i.id} className={`${i.read ? 'read' : ''} ${i.priority}`} onClick={() => !i.read && act(api.queueRead(i.id))}>
                <div className="queue-top">
                  <b>{i.from ? i.from.replace(/-/g, ' ') : 'Assistant'}</b>
                  <span className="muted">{time(i.at)}</span>
                  <button
                    className="queue-del"
                    aria-label="Delete"
                    onClick={(e) => {
                      e.stopPropagation()
                      act(api.queueDelete(i.id))
                    }}
                  >
                    <Trash2 size={15} aria-hidden />
                  </button>
                </div>
                <p dir="auto">{i.text}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
