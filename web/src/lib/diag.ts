/**
 * Phone-side diagnostics for Live calls: sent to the bridge log (POST /api/live/log) so
 * call drops can be explained afterwards. Uses sendBeacon when the page is going away.
 */
let sessionId: string | undefined

export function setDiagSession(id: string | undefined) {
  sessionId = id
}

export function diag(event: string, detail: Record<string, unknown> = {}) {
  const body = JSON.stringify({
    sessionId,
    event,
    detail: { ...detail, visibility: document.visibilityState, online: navigator.onLine, t: new Date().toISOString() },
  })
  try {
    fetch('/api/live/log', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', 'X-Voice-Bridge': '1' },
      body,
    }).catch(() => {})
  } catch {}
}
