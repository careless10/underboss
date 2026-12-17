/*
|--------------------------------------------------------------------------
| Routes file
|--------------------------------------------------------------------------
|
| The routes file is used for defining the HTTP routes.
|
*/

import env from '#start/env'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import router from '@adonisjs/core/services/router'
import app from '@adonisjs/core/services/app'
import { middleware } from '#start/kernel'
import { projectRoot } from '#services/paths'
import { notify, ring } from '#services/push'
import { isHidden } from '#services/hidden'
import { startCompact } from '#services/compact_flow'
import { isSessionName } from '#services/session_name'
import type { HttpContext } from '@adonisjs/core/http'

const AuthController = () => import('#controllers/auth_controller')
const TurnsController = () => import('#controllers/turns_controller')
const EventsController = () => import('#controllers/events_controller')
const SpeechController = () => import('#controllers/speech_controller')
const LiveController = () => import('#controllers/live_controller')
const MediaController = () => import('#controllers/media_controller')
const QueueController = () => import('#controllers/queue_controller')
const PushController = () => import('#controllers/push_controller')
const RingController = () => import('#controllers/ring_controller')
const NotesController = () => import('#controllers/notes_controller')
const AliasesController = () => import('#controllers/aliases_controller')
const PermissionsController = () => import('#controllers/permissions_controller')
const DenialsController = () => import('#controllers/denials_controller')
const RemindersController = () => import('#controllers/reminders_controller')
const AttachmentsController = () => import('#controllers/attachments_controller')

router
  .group(() => {
    router.post('pair', [AuthController, 'pair'])
    router.post('logout', [AuthController, 'logout'])
    router.get('me', [AuthController, 'me'])

    router
      .group(() => {
        router.get('status', [SpeechController, 'status'])
        // Settings › Restart server (Menawer, 2026-11-30: the coordinator stayed stuck on a usage-limit
        // error after the limit had reset, and only restarting it on the Mac fixed it). One button for
        // both: it answers, stops the coordinator cleanly, and exits; launchd's KeepAlive starts the
        // bridge again (~10 s), which starts the coordinator, resuming the same conversation.
        router.post('server/restart', async ({ response }) => {
          const { default: logger } = await import('@adonisjs/core/services/logger')
          logger.warn('server: restart asked from the app (bridge and coordinator)')
          setTimeout(async () => {
            try {
              const { default: coordinator } = await import('#services/coordinator')
              await Promise.race([coordinator.stop(), new Promise((r) => setTimeout(r, 4000))])
            } catch {}
            process.exit(0)
          }, 300)
          return response.accepted({ ok: true, backInS: 15 })
        })
        router.get('sessions', [SpeechController, 'sessions'])
        router.post('sessions/:name/mode', [SpeechController, 'mode'])
        router.post('sessions/:name/compact', [SpeechController, 'compact'])
        router.post('sessions/:name/hidden', [SpeechController, 'hide'])
        router.get('events', [EventsController, 'stream'])
        router.post('turns', [TurnsController, 'store'])
        router.post('turns/:id/segment', [TurnsController, 'segment']) // Smart Turn pieces (services/turn_segments.ts)
        router.get('turns/:id', [TurnsController, 'show'])
        router.get('turns/:id/audio', [TurnsController, 'audio']) // a voice note from Chat, to play it again
        // Fake real-time and Tap: was this reply read aloud to the end, or cut off? (services/spoken.ts) `heard`, with a cut:
        // it counts as heard. 'again': a cut that counted doesn't any more, it will be read once more.
        router.post('turns/:id/spoken', async ({ params, request, response }) => {
          const { markSpoken } = await import('#services/spoken')
          const status = request.input('status')
          const via = request.input('via') === 'tap' ? 'tap' : 'fake-real-time'
          if (typeof params.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(params.id)) return response.badRequest({ error: 'id must be a UUID' })
          if (status !== 'read' && status !== 'cut' && status !== 'again') return response.badRequest({ error: "status must be 'read', 'cut' or 'again'" })
          const heard = request.input('heard')
          return { status: markSpoken(params.id, status, via, typeof heard === 'boolean' ? heard : undefined) }
        })
        // The smart queue after a break (services/reading.ts): the news Voice would read one by one, in a sentence or two.
        router.post('reading/catch-up', async ({ request, response }) => {
          const { catchUpNote } = await import('#services/reading')
          const { default: coordinator } = await import('#services/coordinator')
          const ids = request.input('ids')
          if (!Array.isArray(ids) || ids.length > 40 || !ids.every((x) => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x))) return response.badRequest({ error: 'ids must be up to 40 turn ids' })
          const note = catchUpNote(ids)
          if (!note) return { asked: false }
          coordinator.note(note)
          return { asked: true }
        })
        router.post('interrupt', [TurnsController, 'interrupt'])
        router.post('tts', [SpeechController, 'tts'])
        // Pre-recorded quick replies were removed on 2026-12-04 (Menawer: the written line + voice is better;
        // archive/quick-clips-2026-12-04.tar.gz). Builds up to 102 still ask for the list at the start of each
        // run: "none" makes them send no clips key, so they get the written line too.
        router.get('quick-clips', async () => ({ enabled: false }))
        router.post('tts/stream', [SpeechController, 'ttsStream']) // one Gemini request, streamed (services/tts_stream.ts)
        router.get('speak/:seq', [SpeechController, 'speak']).where('seq', /^\d+$/)
        router.get('live', [LiveController, 'status'])
        router.post('live/session', [LiveController, 'start'])
        router.post('live/close', [LiveController, 'close'])
        router.get('live/transcript', [LiveController, 'transcript'])
        router.post('direct', [LiveController, 'direct'])
        router.post('live/log', [LiveController, 'log'])
        router.post('liveg/ticket', [LiveController, 'ticket'])
        router.post('attachments', [AttachmentsController, 'store'])
        router.get('media', [MediaController, 'index'])
        router.delete('media/:id', [MediaController, 'destroy']).where('id', /^[0-9a-f]{32}$/)
        router.get('queue', [QueueController, 'index'])
        router.post('queue/read-all', [QueueController, 'readAll'])
        router.delete('queue', [QueueController, 'clear'])
        router.post('queue/:id/read', [QueueController, 'read']).where('id', /^[0-9a-f]{16}$/)
        router.delete('queue/:id', [QueueController, 'destroy']).where('id', /^[0-9a-f]{16}$/)
        router.get('notes', [NotesController, 'index'])
        router.post('notes', [NotesController, 'save'])
        router.post('notes/delete', [NotesController, 'destroy'])
        router.get('notes/image/:file', [NotesController, 'image'])
        router.get('reminders', [RemindersController, 'index'])
        // Session updates for Fake real-time, asked every few seconds while it runs: the event stream can
        // die unnoticed with the phone locked, and updates had only that path (2026-11-23: two of
        // fannan-orchestrator's replies reached Chat later but were never spoken). Answers to his own
        // turns already had their poll (GET /api/turns/:id). since = a time from an earlier `now`.
        router.get('updates', async ({ request }) => {
          const now = Date.now()
          const since = Number(request.input('since'))
          if (!Number.isFinite(since) || since <= 0) return { now, events: [], spoken: [] }
          // Also directions, links and browser steps for it (phone_actions.ts); older apps ignore those and `spoken`.
          // From Chat history too, so a bridge restart loses nothing; `spoken`: ids already read aloud (session_updates.ts).
          const { sessionUpdatesSince } = await import('#services/session_updates')
          return { now, ...sessionUpdatesSince(since) }
        })
        // The in-app browser's answer to a browser step sent while Fake real-time runs (phone_actions.ts).
        router.post('phone/browser-result', async ({ request, response }) => {
          const id = String(request.input('id') ?? '')
          if (!/^p[0-9a-f]{12}$/.test(id)) return response.badRequest({ error: 'Bad id' })
          const { browserResult } = await import('#services/phone_actions')
          return { ok: browserResult(id, String(request.input('result') ?? '')) }
        })
        // A paid Dhai Voice account's balance (docs/relay-billing-plan.md 7.1): { relay: false } on a bridge with its own keys.
        router.get('account', async ({ request }) => {
          const { accountSummary } = await import('#services/relay')
          return accountSummary(undefined, request.input('fresh') === '1')
        })
        // The ☰ menu's "Console" and Live's "Check balance" (2026-12-12): a one-time link to this person's page on underbossai.com.
        router.post('underboss/console', async ({ response }) => {
          const { consoleLink } = await import('#services/underboss_invites')
          const r = await consoleLink()
          return response.status(r.status).send(r.body)
        })
        // Settings › WhatsApp (other people's copies; services/whatsapp.ts). The page asks for this every 2 s while something moves.
        router.get('whatsapp', async () => {
          const { default: whatsapp } = await import('#services/whatsapp')
          const v = whatsapp.view()
          return { ...v, existing: v.available && !v.session ? (await whatsapp.existing()).map((s) => s.name) : [] }
        })
        // Returns at once: the first time takes a minute or two, longer than a request through the tunnel may.
        router.post('whatsapp/connect', async ({ request, response }) => {
          const { default: whatsapp } = await import('#services/whatsapp')
          try {
            if (request.input('agreed') !== true) throw new Error('Read the note about WhatsApp first.')
            whatsapp.check(request.input('number'))
          } catch (e) {
            return response.badRequest({ error: (e as Error).message })
          }
          void whatsapp.connect(request.input('number'), { agreed: true }).catch(() => {}) // shown by the next GET
          return { ...whatsapp.view(), existing: [] }
        })
        router.post('whatsapp/use', async ({ request, response }) => {
          const { default: whatsapp } = await import('#services/whatsapp')
          return whatsapp.use(String(request.input('session') ?? '')).catch((e) => response.badRequest({ error: e.message }))
        })
        router.post('whatsapp/disconnect', async () => {
          const { default: whatsapp } = await import('#services/whatsapp')
          return { ...(await whatsapp.disconnect({ agreed: true })), existing: [] }
        })
        // The credit added to this person, for Balance (16 Dec 2026; services/underboss_invites.ts). Credit is added on
        // the website only: no codes, nothing to buy in the app.
        router.get('underboss/topups', async ({ response }) => {
          const { myTopups } = await import('#services/underboss_invites')
          const r = await myTopups()
          return response.status(r.status).send(r.body)
        })
        // Underboss invites from the Live screen's ☰ menu (2026-12-11): through this computer's own Underboss link
        // (its member token, or the owner's admin key on Menawer's Mac), so the app needs no site sign-in
        // (services/underboss_invites.ts). Older apps never ask.
        router.get('underboss/invites', async ({ response }) => {
          const { invitesState } = await import('#services/underboss_invites')
          const r = await invitesState()
          return response.status(r.status).send(r.body)
        })
        router.post('underboss/invites', async ({ request, response }) => {
          const { newInvite } = await import('#services/underboss_invites')
          const r = await newInvite(request.input('for'))
          return response.status(r.status).send(r.body)
        })
        router
          .post('underboss/invites/:code/revoke', async ({ params, response }) => {
            const { cancelInvite } = await import('#services/underboss_invites')
            const r = await cancelInvite(String(params.code))
            return response.status(r.status).send(r.body)
          })
          .where('code', /^[A-Za-z0-9-]{6,8}$/)
        // The Calendar tab: his Google calendars' events, `from` a date (default today) for `days` (services/calendar.ts).
        router.get('calendar', async ({ request }) => {
          const { calendarRange, listEvents } = await import('#services/calendar')
          const { isOwner } = await import('#services/profile')
          // Other people's calendars are in their Claude account (services/connectors.ts), which only Claude can open: the tab
          // shows their reminders, and they ask for the rest.
          if (!isOwner()) return { events: [], accounts: [], failed: [], ask: true }
          const { from, days } = calendarRange({ from: request.input('from'), days: request.input('days') })
          return listEvents(from, days)
        })
        router.delete('reminders/:id', [RemindersController, 'destroy']).where('id', /^[0-9a-f-]{36}$/)
        router.post('reminders/:id/scheduled', [RemindersController, 'scheduled']).where('id', /^[0-9a-f-]{36}$/)
        // What sessions are called on the screens, and another name for one (services/shown_names.ts, new_session.ts).
        router.get('names', async () => ({ names: (await import('#services/shown_names')).shownNames() }))
        // Respawn: restart a background session with all its history (16 Dec 2026; services/new_session.ts).
        router.post('sessions/respawn', async ({ request, response }) => {
          const name = String(request.input('name') ?? '')
          if (isHidden(name)) return response.conflict({ error: 'This session is hidden. Show it again in Sessions first.' })
          const { respawnSession } = await import('#services/new_session')
          try {
            const r = await respawnSession({ name, app: true })
            if ('notFound' in r) return response.notFound({ error: 'This session is not there any more.' })
            if ('respawned' in r && !r.respawned && !('queued' in r)) return response.conflict({ error: r.hint })
            return { ok: true, queued: 'queued' in r && Boolean(r.queued), name: 'name' in r ? r.name : undefined }
          } catch (e) {
            return response.conflict({ error: (e as Error).message })
          }
        })
        router.post('sessions/rename', async ({ request, response }) => {
          const { renameSession } = await import('#services/new_session')
          try {
            const r = await renameSession({ from: String(request.input('name') ?? ''), to: String(request.input('to') ?? ''), app: true })
            if ('taken' in r) return response.conflict({ error: 'Another session already has this name.' })
            if ('several' in r) return response.conflict({ error: 'More than one session has this name. Ask Underboss to rename it and say which folder.' })
            if ('notFound' in r) return response.notFound({ error: 'This session is not there any more.' })
            await (await import('#services/shown_names')).afterRename(r)
            return { ok: true, name: 'name' in r ? r.name : undefined }
          } catch (e) {
            return response.conflict({ error: (e as Error).message })
          }
        })
        router.get('aliases', [AliasesController, 'index'])
        router.post('aliases', [AliasesController, 'save'])
        router.post('aliases/delete', [AliasesController, 'destroy'])
        router.get('permissions', [PermissionsController, 'index'])
        router.post('permissions/:id', [PermissionsController, 'answer']).where('id', /^[0-9a-f]{16}$/)
        router.get('denials', [DenialsController, 'index'])
        router.post('denials/:id/allow', [DenialsController, 'allow']).where('id', /^[0-9a-f]{16}$/)
        router.get('rules', [DenialsController, 'rules'])
        router.post('rules/automode/remove', [DenialsController, 'removeAuto'])
        router.get('push', [PushController, 'show'])
        router.post('push/subscribe', [PushController, 'subscribe'])
        router.post('push/unsubscribe', [PushController, 'unsubscribe'])
        router.post('push/test', [PushController, 'test'])
        router.get('push/native', [PushController, 'nativeInfo'])
        router.post('push/native', [PushController, 'native'])
        router.post('push/test-call', [PushController, 'testCall'])
        router.get('push/prefs', [PushController, 'prefs'])
        router.post('push/prefs', [PushController, 'setPrefs'])
        router.post('presence', [PushController, 'presence'])
        // Android's line for rings and notifications, without Google (services/ring_line.ts).
        router.get('ring/line', [RingController, 'line'])
        router.post('ring/state', [RingController, 'state'])
        router.post('ring/off', [RingController, 'off'])
        // Fake real-time running on the phone (build 83+, every 30 s while on): it says updates itself, so no ring or notification (presence.ts).
        router.post('handsfree', async ({ request }) => {
          const { setHandsFree } = await import('#services/presence')
          // build 94+ also says it opens directions, links and browser steps (phone_actions.ts)
          setHandsFree(Boolean(request.input('on')), Date.now(), request.input('actions') === true)
          const { handsFreeBeat } = await import('#services/voice_usage')
          handsFreeBeat(Boolean(request.input('on')))
          return { ok: true }
        })
        // The app's Voice Usage page (2026-12-11): minutes talked per day, Voice and Pro, counted on this computer
        // (services/voice_usage.ts). The time left comes from /api/account as before.
        router.get('usage', async ({ request }) => {
          const { usageDays, usageSince } = await import('#services/voice_usage')
          const n = Math.min(120, Math.max(1, Number(request.input('days')) || 28))
          return { days: usageDays(n), since: usageSince() }
        })
        // Claude's 5-hour and weekly limits (services/claude_limits.ts). What is known comes at once; `fresh=1` waits for
        // Claude's own answer (about 7 s) unless the last one is under a minute old.
        router.get('claude-limits', async ({ request }) => {
          const { askLimits, currentLimits } = await import('#services/claude_limits')
          if (request.input('fresh')) return askLimits(60_000)
          const now = currentLimits()
          // Never asked yet (just updated): the app hears it by the `claude.limits` event.
          if (now.available === null) void askLimits().catch(() => {})
          return now
        })
        // The phone's debug sheet (Live screen, bug button, 2026-12-02): the bridge's last minutes of log,
        // newest first, and what it's doing now (services/debug_log.ts).
        router.get('debug/recent', async ({ request }) => {
          const { recentLines } = await import('#services/debug_log')
          const { default: coordinator } = await import('#services/coordinator')
          const { handsFreeActive, presenceMode } = await import('#services/presence')
          const minutes = Math.min(60, Math.max(1, Number(request.input('minutes')) || 10))
          const limit = Math.min(500, Math.max(10, Number(request.input('limit')) || 200))
          const c = coordinator.status
          const { installedVersion } = await import('#services/features')
          // version, platform: for "Report a problem" in the app (mobile/src/lib/problemReport.ts)
          const now = { at: Date.now(), coordinator: { status: c.status, busy: c.busy, queued: c.queued }, presence: presenceMode(), handsFree: handsFreeActive(), version: installedVersion(), platform: `${process.platform}-${process.arch}` }
          try {
            return { now, lines: await recentLines(minutes, limit) }
          } catch (error) {
            return { now, lines: [], error: `Couldn't read the log: ${(error as Error).message}` }
          }
        })
      })
      .use(middleware.auth())
  })
  .prefix('/api')

// `pairing`: bin/pair.mjs makes 5-letter codes only for a bridge that answers 'short' (services/pairing.ts).
router.get('/healthz', () => ({ ok: true, pairing: 'short' }))

// Media files: signed in, or a signed link (video players don't send the cookie). See MediaController.
router.get('/api/media/:id', [MediaController, 'show']).where('id', /^[0-9a-f]{32}$/)
// A streamed answer's MP3: the random id comes only from the signed-in POST /api/tts/stream; the phone's player can't send the cookie.
router.get('/api/tts/stream/:id', [SpeechController, 'ttsStreamPlay']).where('id', /^[0-9a-f]{32}$/)

// Local-only endpoints, for scripts on this computer (`node bin/ring.mjs "message"`, the
// blocked-action hook): the request must come from loopback without the tunnel's forwarding
// headers, and carry the token in storage/local-token (readable by the Mac's user alone).
const onThisComputer = (request: HttpContext['request']) =>
  !(request.header('cf-connecting-ip') || request.header('x-forwarded-for')) && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.request.socket.remoteAddress ?? '')
function sameToken(given: unknown, token: string) {
  const g = Buffer.from(String(given ?? ''))
  return token.length >= 32 && g.length === Buffer.byteLength(token) && crypto.timingSafeEqual(g, Buffer.from(token))
}
function isLocal(request: HttpContext['request']) {
  let token = ''
  try {
    token = fs.readFileSync(path.join(projectRoot(), 'storage', 'local-token'), 'utf8').trim()
  } catch {}
  return onThisComputer(request) && sameToken(request.header('x-local-token'), token)
}
router.post('/local/ring', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const text = String(request.input('text') ?? '').slice(0, 1500) || 'Test call from your bridge.'
  return { rang: await ring(text, env.get('COORDINATOR_NAME') || 'voice-coordinator') }
})
// Speech in the Live call's voice for clips made on this Mac (the phone's waiting and ready words,
// mobile/scripts/render-words.mjs): Gemini TTS with the bridge's own key, so scripts never handle it.
// Body: { text, voice?, style? }; `style` is the delivery, never spoken (geminiStyledSpeech).
router.post('/local/tts', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const text = String(request.input('text') ?? '').trim()
  if (!text || text.length > 200) return response.badRequest({ error: 'Give 1–200 characters of text' })
  const [{ geminiSpeech, geminiStyledSpeech }, { LIVEG_VOICES }, { default: env }] = await Promise.all([import('#services/gemini_tts'), import('#services/liveg'), import('#start/env')])
  const asked = String(request.input('voice') ?? '')
  const voice = (LIVEG_VOICES as readonly string[]).includes(asked) ? asked : env.get('LIVEG_VOICE') || 'Charon'
  try {
    // `style` (unspoken delivery) or inline <tags> go through Gemini's Interactions API; plain words as before.
    const style = String(request.input('style') ?? '').trim()
    const wav = style || /<[a-z -]+>/i.test(text) ? await geminiStyledSpeech(text, voice, style || undefined) : await geminiSpeech(text, voice)
    response.header('Content-Type', 'audio/wav')
    return response.send(wav)
  } catch (error) {
    return response.status(502).send({ error: (error as Error).message })
  }
})
// "Call me when it's done / if anyone needs me" outside a Live call (Fake real-time, Tap, Chat):
// tools/callback.mjs (the coordinator) arms the same call-back a Live call's "call me back" does.
// Body: { action: 'arm' | 'cancel' | 'status', hours? }.
router.post('/local/callback', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { armCallback, callbackStatus, cancelCallback } = await import('#services/push')
  const action = String(request.input('action') ?? 'status')
  if (action === 'arm') {
    const hours = Math.min(24, Math.max(1, Number(request.input('hours')) || 8))
    armCallback(hours, 'coordinator')
  } else if (action === 'cancel') cancelCallback()
  else if (action !== 'status') return response.badRequest({ error: 'action: arm, cancel or status' })
  return callbackStatus()
})
// Reminders and alarms outside a Live call (Fake real-time, Tap, Chat): tools/reminder.mjs (the
// coordinator) sets, lists and cancels the same reminders and iPhone alarms as the Live voice.
// Body: { action: 'set' | 'list' | 'cancel', time?: 'YYYY-MM-DD HH:MM', in_minutes?, text?, number? }.
router.post('/local/reminders', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { reminderCommand, remindersEnabled } = await import('#services/reminders')
  if (!remindersEnabled()) return response.conflict({ ok: false, error: 'Reminders are switched off on this computer.' })
  const r = reminderCommand(request.only(['action', 'time', 'in_minutes', 'text', 'number']))
  const { reachNote } = await import('#services/push')
  const say = r.body.set ? reachNote() : null
  return response.status(r.status).send(say ? { ...r.body, say } : r.body)
})
// Compact a session by voice: tools/compact.mjs (the coordinator) → the same flow as the robot card.
router.post('/local/compact', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const name = String(request.input('name') ?? '').trim()
  if (!isSessionName(name)) return response.badRequest({ error: 'Not a session name' })
  if (isHidden(name)) return response.conflict({ error: `${name} is hidden in the Underboss app; show it again in the Sessions tab first.` })
  const r = await startCompact(name, 'voice')
  return r.ok ? { ok: true, queued: r.queued } : response.conflict({ error: r.error })
})
// Codex agents (services/codex_agents.ts; the coordinator's `node tools/codex-agents.mjs`): list them, read what one said last,
// send one his words, or open a new one.
router.post('/local/codex-agents', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { codexAgents } = await import('#services/codex_agents')
  if (!codexAgents.on) return response.notFound({ error: 'Codex agents are not on for this computer.' })
  try {
    if (request.input('op') === 'list') {
      const all = await codexAgents.list(true)
      const day = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 10) : null)
      return {
        agents: all.filter((x) => x.live).map(({ name, open, activity, project }) => ({ name, open, working: activity === 'working', project })),
        others: all.filter((x) => !x.live).map(({ name, project, restingSince }) => ({ name, project, lastUsed: day(restingSince) })),
      }
    }
    if (request.input('op') === 'last') return await codexAgents.last(String(request.input('name') ?? ''), Number(request.input('count') ?? 1) || 1, Number(request.input('chars') ?? 3000) || 3000)
    if (request.input('op') === 'send') return await codexAgents.send({ name: String(request.input('name') ?? ''), text: String(request.input('text') ?? ''), write: request.input('write') === true })
    if (request.input('op') === 'new')
      return await codexAgents.start({
        name: String(request.input('name') ?? ''),
        text: String(request.input('text') ?? ''),
        folder: request.input('folder') ? String(request.input('folder')) : undefined,
        write: request.input('write') === true,
        create: request.input('create') === true,
        protectedOk: request.input('protectedOk') === true,
      })
    return response.badRequest({ error: 'op is list, last, send or new' })
  } catch (e) {
    return response.conflict({ error: (e as Error).message })
  }
})
// A plain notification (no call): `{ title, body }`.
router.post('/local/notify', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const title = String(request.input('title') ?? 'Underboss').slice(0, 120)
  const body = String(request.input('body') ?? '').slice(0, 500)
  const always = request.input('always') === true // something he must know, also with notifications off (credit running out)
  return { sent: await notify({ title, body, tag: always ? 'must-know' : 'blocked' }, { always }) }
})

// Permission prompts answered from the Voice app (bin/permission-hook.mjs, a PermissionRequest
// hook): the hook hands the prompt over, then checks back until he answers in the app.
router.post('/local/permission', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { createAsk } = await import('#services/permissions')
  const input = request.input('input')
  if (!input || typeof input !== 'object') return response.badRequest({ error: 'input (the hook input) is required' })
  const ask = createAsk(input, String(request.input('session') ?? ''), Number(request.input('waitSeconds')) || undefined)
  return { id: ask.id, expiresAt: ask.expiresAt }
})
router.get('/local/permission/:id', async ({ params, request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { waitForAnswer } = await import('#services/permissions')
  const wait = Math.min(30, Math.max(0, Number(request.input('wait') ?? 25))) * 1000
  const r = await waitForAnswer(String(params.id), wait)
  return typeof r === 'string' ? { status: r } : { status: 'answered', ...r }
}).where('id', /^[0-9a-f]{16}$/)
router.post('/local/permission/:id/cancel', async ({ params, request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { finish } = await import('#services/permissions')
  finish(String(params.id), 'cancelled')
  return { ok: true }
}).where('id', /^[0-9a-f]{16}$/)

// Auto mode blocked something (bin/notify-blocked.mjs, the PermissionDenied hook): "Recently denied".
router.post('/local/denied', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { recordLiveDenial } = await import('#services/denials')
  const { tellDenied } = await import('#services/denied_notice')
  const input = request.input('input')
  const id = input && typeof input === 'object' ? recordLiveDenial(input) : null
  // `notified`: the bridge sends the notification itself, in plain words (older ones left it to the hook).
  if (id) void tellDenied(id)
  return { ok: true, notified: Boolean(id) }
})

// A browser step on his phone (`node bin/phone-browser.mjs open digitalocean.com`): sessions use it
// for web requests he made by voice. On a Live call it goes over the call; otherwise to the phone
// running Fake real-time (phone_actions.ts). 409 when neither is open.
router.post('/local/browser', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const action = String(request.input('action') ?? '')
  if (!['open', 'read', 'click', 'scroll', 'back', 'close'].includes(action)) return response.badRequest({ error: 'Unknown action' })
  const { phoneBrowser } = await import('#services/liveg')
  const pending = phoneBrowser({ action, url: request.input('url'), target: request.input('target'), direction: request.input('direction') })
  if (!pending) return response.conflict({ error: 'Neither a call nor Fake real-time is running in the Underboss iPhone app, so the phone browser is not reachable.' })
  return { result: await pending }
})

// For the Voice page's status (bin/setup-page.mjs): is the coordinator up, and has a phone signed in.
router.get('/local/status', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { pairedInfo } = await import('#services/pairing')
  const { default: coordinator } = await import('#services/coordinator')
  const { quiet } = await import('#services/auto_update')
  const { chatCheck } = await import('#services/chat_names')
  const c = coordinator.status
  return { coordinator: { status: c.status, busy: c.busy }, paired: pairedInfo(), origin: env.get('PUBLIC_ORIGIN') ?? '', quiet: quiet(), chats: chatCheck() }
})

// Other people's copies: what they have for email and calendar, connectors or servers of their own (`node tools/connectors.mjs`).
router.post('/local/connectors', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { default: coordinator } = await import('#services/coordinator')
  const use = request.input('use')
  return (await coordinator.connectors(typeof use === 'string' && use.trim() ? use.trim().slice(0, 100) : undefined)) ?? response.status(503).send({ error: "Claude didn't say which accounts are connected. Try again in a minute." })
})

// The WhatsApp add-on, other people's copies (services/whatsapp.ts): the coordinator's command (`node tools/whatsapp.mjs`).
router.post('/local/whatsapp', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { default: whatsapp } = await import('#services/whatsapp')
  if (!whatsapp.available) return response.notFound({ error: "WhatsApp isn't available on this computer." })
  const value = String(request.input('value') ?? '').trim().slice(0, 200)
  try {
    switch (request.input('op')) {
      case 'status':
        return whatsapp.view()
      case 'connect':
        return await whatsapp.connect(value, { fresh: request.input('fresh') === true })
      case 'use':
        return await whatsapp.use(value)
      case 'drafts':
        return { drafts: whatsapp.drafts() }
      case 'send':
        return await whatsapp.send(value)
      case 'cancel':
        return whatsapp.cancel(value)
      case 'disconnect':
        return await whatsapp.disconnect()
      case 'remove': // Underboss is being uninstalled (plugin/scripts/voice.mjs); the coordinator's command has no such word
        return await whatsapp.disconnect({ agreed: true })
      default:
        return response.badRequest({ error: 'Unknown op' })
    }
  } catch (e) {
    return response.status(409).send({ error: (e as Error).message })
  }
})
// Its session's own door (tools/whatsapp/mcp.mjs): reading and preparing only, with a token that opens nothing else.
router.post('/local/whatsapp/chats', async ({ request, response }) => {
  const { default: whatsapp } = await import('#services/whatsapp')
  if (!whatsapp.available || !onThisComputer(request) || !sameToken(request.header('x-whatsapp-token'), whatsapp.token)) return response.forbidden({ error: 'Local only' })
  const args = request.input('args')
  return whatsapp.session(String(request.input('op') ?? ''), args && typeof args === 'object' ? args : {}).catch((e) => response.status(409).send({ error: e.message }))
})

// The helper opens a new Claude session for the person (services/new_session.ts; `node tools/new-session.mjs`).
router.post('/local/new-session', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { findFolders, knownFolders, newSessionsOn, openSession, renameSession, usualPlace } = await import('#services/new_session')
  if (!newSessionsOn()) return response.notFound({ error: 'Opening sessions is switched off on this computer.' })
  const text = (k: string) => String(request.input(k) ?? '')
  if (request.input('op') === 'folders') {
    const known = knownFolders()
    return { folders: findFolders(text('words'), known), newOnesGoIn: usualPlace() }
  }
  if (request.input('op') === 'rename') {
    try {
      const r = await renameSession({ from: text('from'), to: text('to') })
      await (await import('#services/shown_names')).afterRename(r)
      return r
    } catch (e) {
      return response.status(409).send({ error: (e as Error).message })
    }
  }
  if (request.input('op') === 'respawn') {
    if (isHidden(text('name'))) return response.conflict({ error: `${text('name')} is hidden in the Underboss app; show it again in Sessions first.` })
    const { respawnSession } = await import('#services/new_session')
    return respawnSession({ name: text('name') }).catch((e) => response.status(409).send({ error: (e as Error).message }))
  }
  return openSession({ name: text('name'), folder: text('folder'), create: request.input('create') === true, protectedOk: request.input('protectedOk') === true, task: text('task') }).catch((e) => response.status(409).send({ error: e.message }))
})

// "Is there an update?" and "update" (services/asked_update.ts; the coordinator's command, `node tools/update.mjs`).
router.post('/local/update', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { startUpdate, updateState } = await import('#services/asked_update')
  if (request.input('op') === 'check') return updateState()
  return startUpdate().catch((e) => response.status(409).send({ error: e.message }))
})

// Free tables at restaurants (services/restaurants.ts; the coordinator's command, `node tools/restaurants.mjs`). It can't book.
router.post('/local/restaurants', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { default: restaurants } = await import('#services/restaurants')
  if (!restaurants.available) return response.notFound({ error: "Restaurant tables aren't available on this computer." })
  const text = (k: string) => String(request.input(k) ?? '').trim().slice(0, 80)
  try {
    switch (request.input('op')) {
      case 'list':
        return restaurants.view()
      case 'check':
        return await restaurants.check(text('id'), text('day'), text('time'), request.input('people'))
      case 'open':
        return restaurants.open(text('id'), text('time'), text('lang'))
      default:
        return response.badRequest({ error: 'Unknown op' })
    }
  } catch (e) {
    return response.status(409).send({ error: (e as Error).message })
  }
})

// Codex, the optional add-on (services/codex_addon.ts; the coordinator's command, `node tools/codex.mjs`).
router.post('/local/codex', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { default: codex } = await import('#services/codex_addon')
  if (!codex.available) return response.notFound({ error: "The Codex add-on isn't available on this computer." })
  const text = (k: string, n = 200) => String(request.input(k) ?? '').trim().slice(0, n)
  try {
    switch (request.input('op')) {
      case 'status':
        return await codex.status()
      case 'setup':
        return await codex.setup()
      case 'off':
        return codex.off()
      case 'list':
        return await codex.list(text('filter', 80))
      case 'send':
        return await codex.send(text('thread'), text('message', 20_000), request.input('write') === true)
      case 'go':
        return await codex.go(text('id', 20))
      default:
        return response.badRequest({ error: 'Unknown op' })
    }
  } catch (e) {
    return response.status(409).send({ error: (e as Error).message })
  }
})

// The smart queue (services/reading.ts): the helper's hook asks what Voice hasn't read yet.
router.get('/local/reading-note', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { readingNote } = await import('#services/reading')
  return { note: readingNote() }
})

// The recent replies he didn't hear (`node tools/unheard.mjs read|count [--hours N]`, services/unheard.ts). `read`: the
// coordinator's answer to this turn reads them out, so once he has heard it they count as heard.
router.get('/local/unheard', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const { unheard, UNHEARD } = await import('#services/unheard')
  const { handsFreeActive } = await import('#services/presence')
  const { default: coordinator } = await import('#services/coordinator')
  const hours = Math.min(24, Math.max(0, Number(request.input('hours')) || 0))
  const now = Date.now()
  const live = handsFreeActive(now) || coordinator.inCall
  const r = unheard(now, { live, ...(hours ? { minutes: hours * 60 } : {}) }, request.input('read') === '1' ? coordinator.turnId : null)
  return {
    ok: true,
    hours: hours || UNHEARD.minutes / 60,
    replies: r.replies.map((x) => ({ from: x.from, minutesAgo: Math.round((now - x.at) / 60_000), why: x.mark === 'cut' ? 'cut off in its first seconds' : 'never read aloud', state: x.state, text: x.text.slice(0, 1500) })),
    older: r.older,
    aboutToBeRead: r.waiting,
  }
})

// Directions or a web page on his phone (`node tools/phone.mjs maps <place>` | `link <url> [title]`,
// the coordinator's tool for Fake real-time, Tap and Chat): over a Live call if one is open,
// else to the phone running Fake real-time. 409 when neither is open.
router.post('/local/phone', async ({ request, response }) => {
  if (!isLocal(request)) return response.forbidden({ error: 'Local only' })
  const action = String(request.input('action') ?? '')
  const { phoneOpen } = await import('#services/liveg')
  const { webUrl } = await import('#services/phone_actions')
  if (action === 'show') {
    // "Show me": the latest pictures (from a named session) open full screen on the phone if Voice is in front.
    const { showPictures } = await import('#services/pictures')
    const from = String(request.input('from') ?? '').trim().slice(0, 80)
    const shown = showPictures(from, Number(request.input('index') ?? 1))
    if (!shown) return response.notFound({ error: from ? `No pictures from ${from} in the recent Chat history.` : 'No pictures in the recent Chat history.' })
    return { ok: true, ...shown }
  }
  let via: 'call' | 'handsfree' | null
  if (action === 'maps') {
    const destination = String(request.input('destination') ?? '').trim().slice(0, 200)
    if (!destination) return response.badRequest({ error: 'Say where to.' })
    via = phoneOpen({ action: 'maps', destination })
  } else if (action === 'link') {
    const url = webUrl(request.input('url'))
    if (!url) return response.badRequest({ error: 'That is not a full web address (https://…). Never guess one.' })
    via = phoneOpen({ action: 'link', url, title: String(request.input('title') ?? '').trim().slice(0, 80) })
  } else return response.badRequest({ error: 'Unknown action' })
  if (!via) return response.conflict({ error: 'Neither a call nor Fake real-time is running in the Underboss iPhone app, so nothing can open on his phone.' })
  return { ok: true, via }
})

// Universal links: lets iOS open https://<bridge>/pair#<code> (the pairing QR code) straight in
// the Voice app instead of Safari. Served by every bridge, so friends' addresses work too. The
// test bridge for the "Voice Dev" app names that app instead (APNS_TOPIC=com.uniqarn.voice.dev), so
// its QR codes never open (and re-pair) the real app.
const appId = () =>
  `${env.get('APNS_TEAM_ID') || 'UGD2KR8J45'}.${env.get('APNS_TOPIC') || 'com.uniqarn.voice'}`
router.get('/.well-known/apple-app-site-association', ({ response }) => {
  response.header('Content-Type', 'application/json')
  return { applinks: { details: [{ appIDs: [appId()], components: [{ '/': '/pair*' }] }] } }
})
// The link scheme of the app this bridge pairs with, for the web sign-in page's "open in the app"
// link (web/src/Login.tsx): voice:// normally, voicedev:// on the Voice Dev test bridge.
router.get('/api/app-link', () => ({ scheme: env.get('APP_SCHEME') || 'voice' }))

// The phone app's web build (bin/build-mobile-web.sh) lives in ./public/app. Its files are served
// as static files; any other /app/ path is one of its screens, so it gets the app's page.
router.get('/app', ({ response }) => response.redirect('/app/'))
router.get('/app/*', async ({ response }) => {
  const index = app.publicPath('app/index.html')
  if (!fs.existsSync(index)) return response.notFound('The phone app is not built for the web yet. Run bin/build-mobile-web.sh.')
  response.header('Cache-Control', 'no-cache')
  return response.download(index)
})

// The React app is built into ./public by the web project; every other path serves it.
router.get('*', async ({ response }) => {
  const index = app.publicPath('index.html')
  if (!fs.existsSync(index)) {
    return response.notFound('The web app is not built yet. Run `npm run build` in ../web.')
  }
  response.header('Cache-Control', 'no-cache')
  return response.download(index)
})
