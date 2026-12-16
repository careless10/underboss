/*
|--------------------------------------------------------------------------
| Environment variables service
|--------------------------------------------------------------------------
|
| The `Env.create` method creates an instance of the Env service. The
| service validates the environment variables and also cast values
| to JavaScript data types.
|
*/

import { Env } from '@adonisjs/core/env'

export default await Env.create(new URL('../', import.meta.url), {
  NODE_ENV: Env.schema.enum(['development', 'production', 'test'] as const),
  PORT: Env.schema.number(),
  APP_KEY: Env.schema.string(),
  HOST: Env.schema.string({ format: 'host' }),
  LOG_LEVEL: Env.schema.string(),

  /*
  |----------------------------------------------------------
  | Access
  |----------------------------------------------------------
  */
  // Public origin the phone uses, e.g. https://voice.example.com. Mutating requests
  // must come from this origin. Leave empty in local development.
  PUBLIC_ORIGIN: Env.schema.string.optional(),
  // How long a paired phone or browser stays signed in (default 365 days).
  AUTH_SESSION_DAYS: Env.schema.number.optional(),
  // Used by deploy/Caddyfile via bin/install-launchd.sh --caddy (not by the server).
  VOICE_DOMAIN: Env.schema.string.optional(),
  ACME_EMAIL: Env.schema.string.optional(),

  /*
  |----------------------------------------------------------
  | OpenAI speech
  |----------------------------------------------------------
  */
  // Read from the process env (an op:// reference resolved by bin/start.sh), or from
  // OPENAI_KEY_FILE as a fallback.
  OPENAI_API_KEY: Env.schema.string.optional(),
  // A paid Dhai Voice account (docs/relay-billing-plan.md): Gemini and OpenAI go through this relay
  // with this token instead of the bridge's own keys. Both unset = as before. Written by bin/set-relay.mjs.
  VOICE_RELAY_URL: Env.schema.string.optional(),
  VOICE_RELAY_TOKEN: Env.schema.string.optional(),
  OPENAI_KEY_FILE: Env.schema.string.optional(),
  OPENAI_STT_MODEL: Env.schema.string.optional(),
  // '0' turns off live transcription of Fake real-time pieces (services/live_transcription.ts)
  STT_LIVE_PIECES: Env.schema.string.optional(),
  // '1' lets Smart Turn's "finished" end a Fake real-time turn early (off since 2026-11-27: his pause setting decides)
  SMART_TURN_ENDS_TURN: Env.schema.string.optional(),
  // Optional ISO-639-1 hint ("ar" or "en"). Empty = auto-detect, best for mixed speech.
  OPENAI_STT_LANGUAGE: Env.schema.string.optional(),
  OPENAI_STT_PROMPT: Env.schema.string.optional(),
  // Superwhisper settings.json whose "vocabulary"/"replacements" are merged into the
  // transcription hints. Default ~/Documents/superwhisper/settings/settings.json; empty = off.
  SUPERWHISPER_SETTINGS: Env.schema.string.optional(),
  OPENAI_TTS_MODEL: Env.schema.string.optional(),
  // Tap mode / hands-free answers: Gemini's voice (default) or OpenAI's (app build 61+; older builds always get OpenAI).
  TAP_TTS: Env.schema.enum.optional(['gemini', 'openai'] as const),
  GEMINI_TTS_MODEL: Env.schema.string.optional(),
  // The quick reply in Fake real-time (services/quick_line.ts): 'off' turns it off; the model defaults to gemini-3.5-flash-lite.
  QUICK_LINE: Env.schema.enum.optional(['on', 'off'] as const),
  QUICK_LINE_MODEL: Env.schema.string.optional(),
  PLAIN_WORDS_MODEL: Env.schema.string.optional(),
  // Fast quick replies (services/quick_fast.ts, 2026-12-09): 'off' = no drafts and no voice made here (the phone makes
  // it, as before); QUICK_DRAFT=off keeps the voice made at his pause and the kept copies, without drafting while he talks.
  QUICK_FAST: Env.schema.enum.optional(['on', 'off'] as const),
  QUICK_DRAFT: Env.schema.enum.optional(['on', 'off'] as const),
  // "مع السلامة" / "call me back" end a Voice conversation (services/ending.ts): 'off' = only a tap, quiet or the call screen ends it.
  VOICE_ENDINGS: Env.schema.enum.optional(['on', 'off'] as const),
  ENDING_MODEL: Env.schema.string.optional(),
  ENDING_EFFORT: Env.schema.string.optional(),
  // Fake real-time transcription: Gemini's quick-line call (default) or OpenAI ('openai'); services/quick_line.ts.
  HANDSFREE_STT: Env.schema.enum.optional(['gemini', 'openai'] as const),
  OPENAI_TTS_VOICE: Env.schema.string.optional(),
  OPENAI_TTS_SPEED: Env.schema.number.optional(),
  OPENAI_TTS_INSTRUCTIONS: Env.schema.string.optional(),

  /*
  |----------------------------------------------------------
  | Live mode (gpt-live-1, full-duplex voice)
  |----------------------------------------------------------
  */
  LIVE_MODEL: Env.schema.string.optional(),
  LIVE_VOICE: Env.schema.string.optional(),
  // Hang up after this many minutes without speech (Live bills per second while open).
  LIVE_IDLE_MINUTES: Env.schema.number.optional(),
  LIVE_MAX_MINUTES: Env.schema.number.optional(),

  /*
  |----------------------------------------------------------
  | Live G (Gemini Live, trial alongside Live)
  |----------------------------------------------------------
  */
  // An op:// reference resolved by bin/start.sh.
  GEMINI_API_KEY: Env.schema.string.optional(),
  LIVEG_MODEL: Env.schema.string.optional(),
  LIVEG_VOICE: Env.schema.string.optional(),
  // How long a pause (ms) ends his turn in Live G. Higher = fewer cut-offs, slower replies.
  LIVEG_START_SENSITIVITY: Env.schema.enum.optional(['START_SENSITIVITY_LOW', 'START_SENSITIVITY_HIGH'] as const),
  LIVEG_PREFIX_MS: Env.schema.number.optional(),
  LIVEG_SILENCE_MS: Env.schema.number.optional(),
  LIVEG_PROACTIVE: Env.schema.string.optional(),
  LIVEG_LANGS: Env.schema.string.optional(),
  LIVEG_VOCAB: Env.schema.string.optional(),
  LIVEG_SMART_TRANSCRIPT: Env.schema.string.optional(),
  LIVEG_SPEECH_ONLY_TURNS: Env.schema.string.optional(),
  LIVEG_CTX_TRIGGER: Env.schema.number.optional(),
  LIVEG_CTX_TARGET: Env.schema.number.optional(),
  LIVEG_REMINDERS: Env.schema.string.optional(),
  LIVEG_QUIET: Env.schema.string.optional(),
  LIVEG_PASS_ON_GRACE_MS: Env.schema.number.optional(),
  CALLBACK_HOURS: Env.schema.number.optional(),
  // How long a permission prompt waits for an answer from the Voice app before the session shows its normal prompt.
  PERMISSION_WAIT_SECONDS: Env.schema.number.optional(),

  /*
  |----------------------------------------------------------
  | Claude coordinator
  |----------------------------------------------------------
  */
  CLAUDE_BIN: Env.schema.string.optional(),
  // OpenAI Live (gpt-live) calls; off by default since Live G replaced it.
  LIVE_OPENAI_ENABLED: Env.schema.boolean.optional(),
  // Repeat alert for "needs you" notifications he hasn't opened (0 = off).
  PUSH_REMINDER_MINUTES: Env.schema.number.optional(),
  // APNs for the native Voice app (alerts + VoIP calls). The .p8 key stays outside the repo.
  APNS_KEY_ID: Env.schema.string.optional(),
  APNS_KEY_PATH: Env.schema.string.optional(),
  APNS_TEAM_ID: Env.schema.string.optional(),
  APNS_TOPIC: Env.schema.string.optional(),
  APNS_SANDBOX: Env.schema.boolean.optional(),
  PUSH_REMINDER_TIMES: Env.schema.number.optional(),
  // No phone notifications while the keyboard or mouse here was used this many seconds ago or less (0 = always notify).
  AT_COMPUTER_IDLE_SECONDS: Env.schema.number.optional(),
  COORDINATOR_NAME: Env.schema.string.optional(),
  // A friend's first name, for the prompts written about this bridge's person (services/user_name.ts). Unset on Menawer's own.
  VOICE_USER_NAME: Env.schema.string.optional(),
  // The WhatsApp add-on (services/whatsapp.ts), other people's copies only: 'off' hides it. And its session's model.
  WHATSAPP_ADDON: Env.schema.string.optional(),
  // Codex, an optional add-on on other people's copies (services/codex_addon.ts): 'off' hides it.
  CODEX_ADDON: Env.schema.string.optional(),
  // Free tables at restaurants in Kuwait (services/restaurants.ts): 'off' hides it.
  RESTAURANTS: Env.schema.enum.optional(['on', 'off'] as const),
  WHATSAPP_MODEL: Env.schema.string.optional(),
  // The app this bridge pairs with: voicedev on the Voice Dev test bridge (the web sign-in page's link).
  APP_SCHEME: Env.schema.string.optional(),
  COORDINATOR_MODEL: Env.schema.string.optional(),
  COORDINATOR_EFFORT: Env.schema.enum.optional(['low', 'medium', 'high', 'xhigh', 'max'] as const),
  // Working directory for the coordinator process (defaults to ../coordinator).
  COORDINATOR_CWD: Env.schema.string.optional(),
  // Set to false to skip starting the coordinator (UI/speech work without Claude).
  COORDINATOR_AUTOSTART: Env.schema.boolean.optional(),
  // Restart the coordinator if a request gets no output for this long (ms, 0 = off).
  COORDINATOR_STALL_MS: Env.schema.number.optional(),
  // Coordinator compaction: past COMPACT_TOKENS after QUIET_MINUTES with no call (0 = never); past MAX_TOKENS at the first gap.
  COORDINATOR_COMPACT_TOKENS: Env.schema.number.optional(),
  COORDINATOR_COMPACT_MAX_TOKENS: Env.schema.number.optional(),
  COORDINATOR_COMPACT_QUIET_MINUTES: Env.schema.number.optional(),
  // Append the raw stream-json traffic to storage/coordinator-trace.ndjson (debugging).
  COORDINATOR_TRACE: Env.schema.boolean.optional(),
})
