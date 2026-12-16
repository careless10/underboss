import { randomUUID } from 'node:crypto'
import env from '#start/env'
import { secret } from '#services/secrets'
import hub from '#services/event_hub'

/**
 * Where this bridge's Gemini and OpenAI calls go (docs/relay-billing-plan.md, section 7.1).
 *
 * Default, with VOICE_RELAY_URL and VOICE_RELAY_TOKEN unset: straight to Google and OpenAI with
 * the bridge's own keys, exactly as before. Menawer's own bridge stays that way.
 *
 * With both set (a paid Dhai Voice account, saved by bin/set-relay.mjs): the same requests go to
 * the relay, which holds the keys and meters every reply. Only the host and the auth header
 * change; paths and bodies are the ones Google and OpenAI take. The relay is the only place money
 * is counted: nothing here is trusted for billing, it only shows the balance.
 */
const GOOGLE_HTTP = 'https://generativelanguage.googleapis.com'
const GOOGLE_WS = 'wss://generativelanguage.googleapis.com'
const OPENAI_HTTP = 'https://api.openai.com/v1'
const OPENAI_WS = 'wss://api.openai.com/v1'

export type GeminiUpstream = { http: string; ws: string; headers: Record<string, string>; viaRelay: boolean }
export type OpenaiUpstream = { http: string; ws: string; headers: Record<string, string>; viaRelay: boolean }

/** The relay this bridge is linked to, or null (the default). */
export function relayConfig(): { url: string; token: string } | null {
  const url = (env.get('VOICE_RELAY_URL') ?? '').trim().replace(/\/+$/, '')
  const token = (env.get('VOICE_RELAY_TOKEN') ?? '').trim()
  if (!url || !token) return null
  if (!/^https?:\/\//.test(url)) return null
  return { url, token }
}

/** Gemini (Live socket and HTTP): undefined when neither a relay nor a key is configured. */
export function geminiUpstream(): GeminiUpstream | undefined {
  const relay = relayConfig()
  if (relay) {
    return {
      http: `${relay.url}/gemini`,
      ws: `${relay.url.replace(/^http/, 'ws')}/gemini`,
      headers: { Authorization: `Bearer ${relay.token}` },
      viaRelay: true,
    }
  }
  const key = secret('GEMINI_API_KEY')
  if (!key) return undefined
  return { http: GOOGLE_HTTP, ws: GOOGLE_WS, headers: { 'x-goog-api-key': key }, viaRelay: false }
}

/** OpenAI (transcription, live transcription, the quick-reply picker, its voice). `ownKey` is speech.ts's openaiKey(), only asked for without a relay. */
export function openaiUpstream(ownKey: () => string): OpenaiUpstream {
  const relay = relayConfig()
  if (relay)
    return {
      http: `${relay.url}/openai/v1`,
      ws: `${relay.url.replace(/^http/, 'ws')}/openai/v1`,
      headers: { Authorization: `Bearer ${relay.token}` },
      viaRelay: true,
    }
  return { http: OPENAI_HTTP, ws: OPENAI_WS, headers: { Authorization: `Bearer ${ownKey()}` }, viaRelay: false }
}

/** Extra headers for one metered HTTP request: the relay charges a retry with the same key once. */
export function requestHeaders(viaRelay: boolean): Record<string, string> {
  return viaRelay ? { 'Idempotency-Key': randomUUID() } : {}
}

// The balance as the relay last reported it (Live messages and the X-Voice-Balance-Micro header).
// Shown in the app only; never used to decide anything about money.
let balance: { micro: number; at: number } | null = null
const listeners = new Set<(b: { micro: number; at: number }) => void>()

export function noteBalance(micro: unknown) {
  const n = typeof micro === 'string' ? Number(micro) : micro
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return
  const changed = balance?.micro !== n
  balance = { micro: n, at: Date.now() }
  for (const l of listeners) l(balance)
  if (changed) hub.publish({ type: 'account.balance', micro: n }, { replay: false }) // the app refreshes on reconnect anyway
}
/** From a relay HTTP response. */
export function noteBalanceHeader(headers: Headers) {
  const v = headers.get('x-voice-balance-micro')
  if (v !== null) noteBalance(v)
}
export function onBalance(listener: (b: { micro: number; at: number }) => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

let fetchedAt = 0
let lastAccount: Record<string, unknown> | null = null
let prices: { voice: number; pro: number; at: number } | null = null

/**
 * What a minute costs in each mode, in micro-dollars, from the relay's public price list (`/v1/pricing`: KWD per
 * minute for 'turn_by_turn' = Voice and 'realtime' = Pro, margin included). Asked at most once an hour, so a new
 * rate table (e.g. Gemini TTS going up on 2027-01-01) shows here without a bridge change.
 */
async function perMinute(url: string, fetcher: typeof fetch) {
  if (prices && Date.now() - prices.at < 3_600_000) return prices
  try {
    const res = await fetcher(`${url}/v1/pricing`, { signal: AbortSignal.timeout(5000) })
    if (res.ok) {
      const b = (await res.json()) as { usdPerKwd?: number; examples?: { mode: string; kwdPerMinute: number }[] }
      const kwd = (mode: string) => Number(b.examples?.find((e) => e.mode === mode)?.kwdPerMinute)
      const usd = Number(b.usdPerKwd)
      if (usd > 0 && kwd('turn_by_turn') > 0 && kwd('realtime') > 0) {
        prices = { voice: kwd('turn_by_turn') * usd * 1e6, pro: kwd('realtime') * usd * 1e6, at: Date.now() }
      }
    }
  } catch {}
  return prices
}
/**
 * GET /api/account: `{ relay: false }` on a bridge with its own keys; otherwise the relay's account summary,
 * asked at most once a minute, plus the last balance seen and `minutes: {voice, pro}`: about how long that lasts
 * in each mode (the app's ☰ menu shows it as time, never as money: Menawer 2026-12-11, "the app is free, only voice
 * costs, so the balance must be visible"; App Review: no prices or buying in the app).
 * `fresh` (the app's "No credit left", 2026-12-12): asks again after 3 s instead of a minute, for credit that was
 * just added or just ran out.
 */
export async function accountSummary(fetcher: typeof fetch = fetch, fresh = false): Promise<Record<string, unknown>> {
  const relay = relayConfig()
  if (!relay) return { relay: false }
  if (Date.now() - fetchedAt > (fresh ? 3_000 : 60_000)) {
    fetchedAt = Date.now()
    try {
      const res = await fetcher(`${relay.url}/v1/account`, { headers: { Authorization: `Bearer ${relay.token}` }, signal: AbortSignal.timeout(8000) })
      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>
        lastAccount = body
        if (body.availableMicro !== undefined) noteBalance(body.availableMicro) // what's left after open calls' holds
      } else lastAccount = { error: `relay answered ${res.status}` }
    } catch {
      lastAccount = { error: 'relay not reachable' }
    }
  }
  const left = typeof lastAccount?.availableMicro === 'number' ? (lastAccount.availableMicro as number) : (balance?.micro ?? null)
  const rate = left === null ? null : await perMinute(relay.url, fetcher)
  const minutes = left !== null && rate ? { voice: Math.floor(Math.max(0, left) / rate.voice), pro: Math.floor(Math.max(0, left) / rate.pro) } : null
  // In dinars too, at the rate top-ups go in (0.308 KD a dollar, underboss/src/credit.ts), to three places like the fils.
  const kwd = left !== null ? (Math.max(0, left) / 1e6) * 0.308 : null
  return { relay: true, ...(lastAccount ?? {}), balanceMicro: balance?.micro ?? null, balanceAt: balance?.at ?? null, minutes, kwd: kwd === null ? null : kwd.toFixed(3) }
}

/** For tests: forget cached state. */
export function resetRelayState() {
  balance = null
  fetchedAt = 0
  lastAccount = null
  prices = null
}

/**
 * The relay's own close codes on a Live call (section 1.3) → the call's end reason and what he's
 * told. Google's codes never land here. Nothing in these texts offers or points to buying (App
 * Review 3.1.3(f)): the app is a free companion.
 */
export const RELAY_CLOSE: Record<number, { reason: string; text: string | null }> = {
  4402: { reason: 'out_of_balance', text: "You're out of call time." },
  4403: { reason: 'relay_refused', text: 'Your Underboss account refused the call: it may be signed out or suspended.' },
  4429: { reason: 'relay_limit', text: "You've reached today's call limit." },
  4503: { reason: 'voice_degraded', text: 'Real-time voice is unavailable for now. Fake real-time still works.' },
  // ended without telling him: a newer call on the same account took over, or the relay refused
  // this bridge's call setup (a bridge bug: reconnecting would only be refused again)
  4409: { reason: 'replaced_by_newer_call', text: null },
  1008: { reason: 'relay_setup_refused', text: null },
}
