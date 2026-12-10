import { useEffect, useRef, useState } from 'react'
import type { MediaItem } from './lib/types'
import { isNativeApp, nativeCaps, toNative } from './lib/native'

export type ViewerItem = MediaItem & { from: string | null; at: number }

export const mediaUrl = (id: string) => `/api/media/${id}`

/** Sits next to Mute; only rendered when there is something to view. */
export function MediaButton({ count, fresh, onOpen }: { count: number; fresh: boolean; onOpen: () => void }) {
  return (
    <button className={`pill media-pill ${fresh ? 'fresh' : ''}`} onClick={onOpen} aria-label={`View ${count} picture${count === 1 ? '' : 's'}`}>
      <svg viewBox="0 0 24 24" aria-hidden>
        <rect x="3" y="5" width="18" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.8" fill="none" />
        <circle cx="9" cy="10" r="1.8" fill="currentColor" />
        <path d="M4 17l5-4.5 3.5 3 3-2.5L20 17" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinejoin="round" />
      </svg>
      {count > 1 && <span className="media-count">{count}</span>}
    </button>
  )
}

/**
 * Pop-up over the current screen. It never navigates or touches history, so a call keeps
 * running underneath. Videos start muted and inline so they don't take over call audio.
 */
export function MediaViewer({ items, start, onClose }: { items: ViewerItem[]; start: number; onClose: () => void }) {
  const [i, setI] = useState(Math.min(start, items.length - 1))
  const touch = useRef<number | null>(null)
  const item = items[i]

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowLeft') setI((n) => Math.max(0, n - 1))
      else if (e.key === 'ArrowRight') setI((n) => Math.min(items.length - 1, n + 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items.length, onClose])

  if (!item) return null
  return (
    <div
      className="viewer"
      role="dialog"
      aria-modal="true"
      aria-label={item.name}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onTouchStart={(e) => (touch.current = e.touches[0].clientX)}
      onTouchEnd={(e) => {
        if (touch.current === null) return
        const dx = e.changedTouches[0].clientX - touch.current
        touch.current = null
        if (dx > 60) setI((n) => Math.max(0, n - 1))
        else if (dx < -60) setI((n) => Math.min(items.length - 1, n + 1))
      }}
    >
      <div className="viewer-bar">
        <div className="viewer-title" dir="auto">
          <strong>{item.name}</strong>
          <span>
            {item.from ? `${item.from} · ` : ''}
            {new Date(item.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            {items.length > 1 ? ` · ${i + 1} of ${items.length}` : ''}
          </span>
        </div>
        <button className="viewer-save" onClick={() => saveMedia(item)} aria-label={`Save ${item.name}`}>
          Save
        </button>
        <button className="viewer-close" onClick={onClose} aria-label="Close">
          ×
        </button>
      </div>
      <div className="viewer-body" onClick={(e) => e.target === e.currentTarget && onClose()}>
        {item.kind === 'video' ? (
          <video key={item.id} src={mediaUrl(item.id)} controls playsInline muted preload="metadata" />
        ) : (
          <img key={item.id} src={mediaUrl(item.id)} alt={item.name} />
        )}
      </div>
      {items.length > 1 && (
        <div className="viewer-strip">
          {items.map((m, n) => (
            <button key={m.id} className={n === i ? 'on' : ''} onClick={() => setI(n)} aria-label={m.name}>
              {m.kind === 'video' ? <span className="viewer-vid">▶</span> : <img src={mediaUrl(m.id)} alt="" loading="lazy" />}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * Save a picture or video: the iPhone app opens the share sheet (Save Image / Save Video /
 * Save to Files); a browser uses its own share sheet when it has one, else a normal download.
 */
export async function saveMedia(item: { id: string; name: string }) {
  const url = mediaUrl(item.id)
  if (isNativeApp() && nativeCaps.saveMedia === 'true') {
    toNative({ type: 'saveMedia', url: new URL(url, location.origin).href, name: item.name })
    return
  }
  try {
    const blob = await (await fetch(url, { credentials: 'same-origin' })).blob()
    const file = new File([blob], item.name, { type: blob.type })
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] })
      return
    }
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = item.name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30_000)
  } catch {
    // Share sheet closed, or the download failed: fall back to opening the file itself.
    window.open(`${url}?download=1`, '_blank')
  }
}
