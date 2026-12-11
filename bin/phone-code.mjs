// Tells underbossai.com which sign-in code this computer is showing, so a phone where the code is typed (not scanned)
// finds this computer by itself: nobody types a computer name, and a fresh app knows no address at all (2026-12-12,
// a friend: the app sent the code to Menawer's Mac). Only a computer set up with an underbossai.com invite can: it has the
// account's token. Elsewhere (Menawer's own Mac, an older invite) the QR works, and typing needs the address.
import fs from 'node:fs'
import path from 'node:path'

const URL_ = `${(process.env.UNDERBOSS_URL || 'https://underbossai.com').replace(/\/+$/, '')}/api/me/phone-code`

/** The account's token as join.mjs keeps it (same places as server/app/services/underboss_invites.ts). */
function accountToken(root) {
  const files = [
    process.env.UNDERBOSS_TOKEN_FILE,
    process.env.VOICE_HOME && path.join(process.env.VOICE_HOME, 'underboss.token'),
    path.basename(root) === 'bridge' && path.join(path.dirname(root), 'underboss.token'), // ~/.voice/bridge → ~/.voice
    path.join(root, 'storage', 'underboss.token'),
  ]
  for (const f of files) {
    try {
      const t = f ? fs.readFileSync(f, 'utf8').trim() : ''
      if (t.startsWith('ub1_')) return t
    } catch {}
  }
  return ''
}

/** 'ok' (the code alone is enough on the phone), 'taken' (pick other letters), or 'off' (no account, or no answer). */
export async function showPhoneCode(root, code) {
  const token = accountToken(root)
  if (!token) return 'off'
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(URL_, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
        signal: AbortSignal.timeout(6000),
      })
      if (r.ok) return 'ok'
      return (await r.json().catch(() => ({}))).error === 'taken' ? 'taken' : 'off'
    } catch {}
  }
  return 'off'
}

/** The code was used or isn't on screen any more. */
export async function hidePhoneCode(root) {
  const token = accountToken(root)
  if (token) await fetch(URL_, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000) }).catch(() => {})
}
