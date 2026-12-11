import { useEffect, useState, type FormEvent } from 'react'
import { api, ApiError } from './lib/api'

/** A QR code from `node bin/pair.mjs` opens https://<bridge>/pair#<code>. The code stays in the
 *  fragment, so it never reaches the server's logs. */
export function pairingFromUrl(): string | null {
  if (location.pathname !== '/pair') return null
  const code = decodeURIComponent(location.hash.replace(/^#(c=)?/, ''))
  return /[a-z0-9]{16,}/i.test(code.replace(/[^a-z0-9]/gi, '')) ? code : null
}

/**
 * Sign in with a one-time pairing code from `node bin/pair.mjs` on the computer. Opened from the
 * QR code, it offers the Voice app first (voice://pair, which signs the app in), and this
 * browser second.
 */
export default function Login({ onDone }: { onDone: () => void }) {
  const fromQr = pairingFromUrl()
  const [code, setCode] = useState(fromQr ?? '')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // The app this bridge pairs with: voice:// normally, voicedev:// on the Voice Dev test bridge,
  // so this page never signs the real app in to the test bridge. Older bridges have no route: voice.
  const [scheme, setScheme] = useState('voice')
  useEffect(() => {
    fetch('/api/app-link', { headers: { 'X-Voice-Bridge': '1' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => j && /^[a-z][a-z0-9]*$/.test(j.scheme) && setScheme(j.scheme))
      .catch(() => {})
  }, [])

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    setError('')
    try {
      await api.pair(code.trim())
      history.replaceState(null, '', '/') // drop the used code from the address bar and history
      onDone()
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not reach the bridge.')
    } finally {
      setBusy(false)
    }
  }

  const appLink = `${scheme}://pair?o=${encodeURIComponent(location.origin)}&c=${encodeURIComponent(code.trim())}`
  const ready = code.replace(/[^a-z0-9]/gi, '').length >= 5 // 5-letter codes since 2026-12-11

  return (
    <form className="login" onSubmit={submit}>
      <div className="login-mark" aria-hidden>
        <svg viewBox="0 0 24 24">
          <rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" />
          <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" />
        </svg>
      </div>
      <h1>Voice Bridge</h1>
      {fromQr ? (
        <>
          <p>Connect the Voice app on this phone to {location.host}.</p>
          <a className="button-link" href={appLink}>
            Open in Voice
          </a>
          <button type="submit" className="secondary" disabled={busy}>
            {busy ? 'Pairing…' : 'Sign in this browser instead'}
          </button>
          <p className="login-hint">
            No app yet? Ask the friend who invited you for the Voice test invite. The code works once, for 10 minutes.
          </p>
        </>
      ) : (
        <>
          <p>
            On your computer, ask Claude: <b>“Show my Underboss code.”</b> Then type the code it shows.
          </p>
          <input
            type="text"
            name="one-time-code"
            autoComplete="one-time-code"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="ABCDE"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoFocus
          />
          <button type="submit" disabled={busy || !ready}>
            {busy ? 'Pairing…' : 'Sign in'}
          </button>
        </>
      )}
      {error && <div className="login-error">{error}</div>}
    </form>
  )
}
