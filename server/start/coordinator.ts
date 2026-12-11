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
import { startResolvingSecrets } from '#services/secrets'
import '#services/push' // notifies the installed app about session updates
import '#services/chat_history' // keeps Chat's last messages on disk for new devices and restarts

startResolvingSecrets()

if (env.get('COORDINATOR_AUTOSTART') !== false) {
  coordinator.start()
}

app.terminating(async () => {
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

// A plugin install keeps itself up to date (services/auto_update.ts); does nothing on a bridge set up by hand.
setTimeout(() => {
  import('#services/auto_update').then((m) => m.watchForUpdates()).catch(() => {})
}, 5000).unref()
