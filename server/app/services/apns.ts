import crypto from 'node:crypto'
import fs from 'node:fs'
import http2 from 'node:http2'
import os from 'node:os'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'

/**
 * Apple Push Notification service for the native Voice app (com.uniqarn.voice): regular
 * alerts, and VoIP pushes that ring the phone through CallKit. Token-based auth with an
 * APNs key (.p8) kept outside the repo; TestFlight builds use the production gateway.
 */

const TEAM = env.get('APNS_TEAM_ID') || 'UGD2KR8J45'
const TOPIC = env.get('APNS_TOPIC') || 'com.uniqarn.voice'
const HOST = env.get('APNS_SANDBOX') ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com'

let jwt: { token: string; at: number } | null = null

export function apnsConfigured() {
  return Boolean(env.get('APNS_KEY_ID') && keyPath() && fs.existsSync(keyPath()!))
}

function keyPath() {
  return env.get('APNS_KEY_PATH')?.replace(/^~/, os.homedir())
}

function token() {
  // Apple accepts a provider token for up to an hour; refresh after 40 minutes.
  if (jwt && Date.now() - jwt.at < 40 * 60_000) return jwt.token
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const head = b64({ alg: 'ES256', kid: env.get('APNS_KEY_ID') })
  const body = b64({ iss: TEAM, iat: Math.floor(Date.now() / 1000) })
  const sig = crypto
    .sign('sha256', Buffer.from(`${head}.${body}`), { key: fs.readFileSync(keyPath()!), dsaEncoding: 'ieee-p1363' })
    .toString('base64url')
  jwt = { token: `${head}.${body}.${sig}`, at: Date.now() }
  return jwt.token
}

export type ApnsResult = { ok: true } | { ok: false; status: number; reason: string }

export function sendApns(
  deviceToken: string,
  payload: Record<string, unknown>,
  kind: 'alert' | 'voip'
): Promise<ApnsResult> {
  return new Promise((resolve) => {
    if (!apnsConfigured()) return resolve({ ok: false, status: 0, reason: 'APNs is not configured' })
    const client = http2.connect(HOST)
    client.on('error', (err) => resolve({ ok: false, status: 0, reason: err.message }))
    const req = client.request({
      ':method': 'POST',
      ':path': `/3/device/${deviceToken}`,
      'authorization': `bearer ${token()}`,
      'apns-topic': kind === 'voip' ? `${TOPIC}.voip` : TOPIC,
      'apns-push-type': kind === 'voip' ? 'voip' : 'alert',
      'apns-priority': '10',
      'apns-expiration': kind === 'voip' ? '0' : String(Math.floor(Date.now() / 1000) + 3600),
    })
    let status = 0
    let data = ''
    req.on('response', (h) => (status = Number(h[':status'])))
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      client.close()
      if (status === 200) return resolve({ ok: true })
      let reason = data
      try {
        reason = JSON.parse(data).reason ?? data
      } catch {}
      logger.warn({ status, reason, kind }, 'apns: send failed')
      resolve({ ok: false, status, reason })
    })
    req.on('error', (err) => resolve({ ok: false, status: 0, reason: err.message }))
    req.end(JSON.stringify(payload))
  })
}
