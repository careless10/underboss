import { useEffect, useState, type FormEvent } from 'react'
import { api, ApiError } from './lib/api'

/** A QR code from `node bin/pair.mjs` opens https://<bridge>/pair#<code>. The code stays in the
 *  fragment, so it never reaches the server's logs. */
export function pairingFromUrl(): string | null {
  if (location.pathname !== '/pair') return null
  const code = decodeURIComponent(location.hash.replace(/^#(c=)?/, ''))
  // 5-letter codes since 2026-12-11 (20 letters before). The 16+ check here made a camera-scanned QR fall through to
  // the plain sign-in form (Menawer, 2026-12-12: his iPhone camera opened a "Voice Bridge" page).
  return /^[a-z0-9]{5,}$/i.test(code.replace(/[^a-z0-9]/gi, '')) ? code : null
}

/** Where someone without the app gets it (underbossai.com; Menawer, 2026-12-12: the page the computer's QR opens is
 *  where people pick iPhone or Android). Android is the APK itself (no Google Play); iPhone is TestFlight. */
const IPHONE_APP = 'https://underbossai.com/app/iphone'
const ANDROID_APK = 'https://underbossai.com/underboss.apk'
const isAndroid = () => /Android/i.test(navigator.userAgent)
const Hat = () => (
  <svg viewBox="180 350 664 310" aria-hidden>
    <path fill="#c9a46e" d="M304 545 331 425C340 385 365 366 400 366 444 366 472 400 512 400 552 400 580 366 624 366 659 366 684 385 693 425L720 545Z" />
    <path fill="#7a5634" d="M304 545H720L729 585H295Z" />
    <rect x="195" y="605" width="634" height="38" rx="19" fill="#c9a46e" />
  </svg>
)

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

  const query = `pair?o=${encodeURIComponent(location.origin)}&c=${encodeURIComponent(code.trim())}`
  // Android: an intent link opens the app, or goes to the get-the-app page when it isn't installed. iPhone: the
  // app's own link (Safari asks "Open in Underboss?"); when the app is installed, iOS usually opens it straight
  // from the QR (universal link) and this page never shows.
  // Not installed on Android: Chrome comes back to this page with ?noapp, which then offers the download.
  const noApp = new URLSearchParams(location.search).has('noapp')
  const back = `${location.origin}/pair?noapp=1${location.hash}`
  const appLink = isAndroid()
    ? `intent://${query}#Intent;scheme=${scheme};S.browser_fallback_url=${encodeURIComponent(back)};end`
    : `${scheme}://${query}`
  // From a QR on Android, go straight in (the fallback covers "not installed"). Not on iPhone: Safari shows an
  // error box for a link no installed app takes.
  useEffect(() => {
    if (fromQr && isAndroid() && !noApp) location.href = appLink
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const ready = code.replace(/[^a-z0-9]/gi, '').length >= 5 // 5-letter codes since 2026-12-11

  return (
    <form className="login" onSubmit={submit}>
      <div className="login-mark login-hat" aria-hidden>
        <Hat />
      </div>
      <h1>Underboss</h1>
      {fromQr ? (
        <>
          <p>{noApp ? "Underboss isn't on this phone yet. Get it here:" : 'Open the Underboss app to connect this phone.'}</p>
          {noApp ? null : (
            <a className="button-link" href={appLink}>
              Open Underboss
            </a>
          )}
          {noApp ? null : <p className="login-hint">No app yet? Get it for your phone:</p>}
          <div className="login-choice">
            {(isAndroid() ? ['android', 'iphone'] : ['iphone', 'android']).map((p, i) => (
              <a key={p} className={`button-link${noApp && i === 0 ? '' : ' secondary'}`} href={p === 'android' ? ANDROID_APK : IPHONE_APP}>
                {p === 'android' ? 'Android' : 'iPhone'}
              </a>
            ))}
          </div>
          <p className="login-hint">
            Android downloads the app here (not from Google Play): open the file and allow the install. iPhone gets it from Apple's TestFlight. Then open Underboss and tap <b>Scan QR code</b>.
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
