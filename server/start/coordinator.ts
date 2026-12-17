/*
|--------------------------------------------------------------------------
| Voice coordinator lifecycle
|--------------------------------------------------------------------------
|
| Starts the long-lived Claude coordinator with the HTTP server and stops it
| on shutdown. Preloaded for the "web" environment only (not ace commands).
|
*/

import app from '@adonisjs/core/services/app'
import env from '#start/env'
import coordinator from '#services/coordinator'
import { phoneOpen } from '#services/liveg'
import { startResolvingSecrets } from '#services/secrets'
import { listSessions } from '#services/sessions'
import restaurants from '#services/restaurants'
import codexAddon from '#services/codex_addon'
import whatsapp from '#services/whatsapp'
import { wireNewSessions } from '#services/new_session'
import { afterRename } from '#services/shown_names'
import '#services/push' // notifies the installed app about session updates
import '#services/chat_history' // keeps Chat's last messages on disk for new devices and restarts
import '#services/unheard' // keeps which recent replies he didn't hear

startResolvingSecrets()

if (env.get('COORDINATOR_AUTOSTART') !== false) {
  coordinator.start()
}

// The WhatsApp add-on, when this person turned it on (services/whatsapp.ts; never on Menawer's own bridge).
whatsapp.wire({
  spokeAfter: (at) => coordinator.spokeAfter(at),
  refresh: (note) => coordinator.refresh(note),
  sessions: () => listSessions(10_000, true),
})
if (env.get('COORDINATOR_AUTOSTART') !== false) setTimeout(() => void whatsapp.start().catch(() => {}), 4000).unref()

// New sessions, only for the person (services/new_session.ts).
wireNewSessions({ personAsking: () => coordinator.personAsking, note: (t) => coordinator.note(t), renamed: afterRename })

// Free tables at restaurants (services/restaurants.ts).
restaurants.wire({
  spokeAfter: (at) => coordinator.spokeAfter(at),
  note: (text) => coordinator.note(text),
  open: (url, title) => Boolean(phoneOpen({ action: 'link', url, title })),
})

// Codex agents next to the Claude sessions (services/codex_agents.ts): their answers come back as bridge notes.
import('#services/codex_agents')
  .then((m) => m.codexAgents.wire({ note: (t) => coordinator.note(t), personAsking: () => coordinator.personAsking }))
  .catch(() => {})

// The line under each working robot (services/doing.ts): from the lists the phone last asked for, so nothing runs
// while nobody looks.
import('#services/doing')
  .then(async (m) => {
    const hub = (await import('#services/event_hub')).default
    const { lastSessions } = await import('#services/sessions')
    const { codexAgents } = await import('#services/codex_agents')
    m.doingWatch.wire({
      working: () => m.workingOf(lastSessions(60_000) ?? [], codexAgents.on ? (codexAgents.cached(60_000) ?? []) : []),
      publish: (doing) => hub.publish({ type: 'agents.doing', doing }, { replay: false }),
    })
  })
  .catch(() => {})

// Codex, the optional add-on (services/codex_addon.ts).
codexAddon.wire({
  spokeAfter: (at) => coordinator.spokeAfter(at),
  personAsking: () => coordinator.personAsking,
  note: (text) => coordinator.note(text),
})

app.terminating(async () => {
  restaurants.stop()
  whatsapp.stop()
  await coordinator.stop()
})

// Smart Turn v3: is it available here, and warm it up. Imported after startup on purpose, never as
// its own preload (see services/smart_turn_status.ts: one broke the boot on 2026-11-23).
setTimeout(() => {
  import('#services/smart_turn_status').then((m) => m.announceSmartTurn()).catch(() => {})
}, 3000).unref()

// Computer-use access requests (and other prompts left waiting at the Mac) brought to the app
// (services/computer_access.ts). Started here, not as a preload of its own.
setTimeout(() => {
  import('#services/computer_access').then((m) => m.watchComputerAccess()).catch(() => {})
}, 5000).unref()

// Chats of the Claude app that Underboss woke go back to the app once they're quiet (services/woken_chats.ts).
setTimeout(() => {
  import('#services/woken_chats').then((m) => m.watchWokenChats()).catch(() => {})
}, 5000).unref()

// Other people's copies: do they have email or calendar servers of their own (services/connectors.ts)? Once a day.
setTimeout(() => void coordinator.lookForOwn().catch(() => {}), 60_000).unref()

// A plugin install keeps itself up to date (services/auto_update.ts) and reachable from the phone
// (services/address_watch.ts); both do nothing on a bridge set up by hand.
setTimeout(() => {
  import('#services/auto_update').then((m) => m.watchForUpdates()).catch(() => {})
  import('#services/address_watch').then((m) => m.watchAddress()).catch(() => {})
  import('#services/check_in').then((m) => m.startCheckIns()).catch(() => {}) // once an hour: which version runs here
  import('#services/asked_update').then((m) => m.watchAsked({ personAsking: () => coordinator.personAsking, note: (t) => coordinator.note(t) })).catch(() => {})
}, 5000).unref()

// Claude's 5-hour and weekly limits, with a warning at 80% and 95% (services/claude_limits.ts).
setTimeout(() => {
  Promise.all([import('#services/claude_limits'), import('#services/push'), import('#services/auto_update')])
    .then(([m, push, use]) => {
      m.wireLimits({ notify: (p) => push.notify(p, { always: true }) })
      m.watchLimits(use.someoneThere)
    })
    .catch(() => {})
}, 6000).unref()

// Stuck on Claude's usage limit: the helper is restarted at the reset Claude reports, or as soon as a new sign-in has
// room, and one notification says it works again (services/limit_recovery.ts; Menawer by voice, 16 Dec 2026).
import('#services/limit_recovery')
  .then(async (m) => {
    const push = await import('#services/push')
    m.wireRecovery({ restart: (why) => coordinator.restartForLimit(why), notify: (p) => push.notify(p, { always: true }) })
  })
  .catch(() => {})

// "Report a problem" from someone's phone reaches him through his own bridge (services/report_watch.ts).
setTimeout(() => {
  Promise.all([import('#services/report_watch'), import('#services/push')])
    .then(([m, push]) => m.watchReports({ notify: (p) => push.notify(p, { always: true }), tell: (text) => coordinator.note(text) }))
    .catch(() => {})
}, 6000).unref()
