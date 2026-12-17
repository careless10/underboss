import hub from '#services/event_hub'
import {
  alreadySaid,
  geminiTranscribesHandsFree,
  quickLine,
  quickLineAvailable,
  quickLineFromText,
  QUICK_WAIT_MS,
  recentContext,
  type QuickLine,
} from '#services/quick_line'
import { endedNote, endingOf, endingsEnabled, ENDING_WAIT_MS, lineOrFarewell, mightEnd } from '#services/ending'
import { armCallback, callBackPromise } from '#services/push'
import { setVoiceLeaving } from '#services/presence'
import fs from 'node:fs/promises'
import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import coordinator, { isTurnId } from '#services/coordinator'
import { cleanTranscript, transcribe, transcriptionPrompt, SpeechError } from '#services/speech'
import { noCreditWords } from '#services/profile'
import { sessionVocabulary } from '#services/sessions'
import { directSession } from '#services/liveg'
import { attachedLines, findAttachment } from '#services/attachments'
import { keepNote, keptNote, noteAudio, noteLook, noteToWav, noteWasSent } from '#services/voice_note'
import { addSegment, joinTurn, SegmentError } from '#services/turn_segments'
import { MIN_SPEECH_MS, speechInWav } from '#services/speech_vad'
import {
  finishTurn,
  livePiecesEnabled,
  loudestDb,
  plausibleFor,
  plausibleText,
  startPiece,
  trimSilence,
  type Transcriber,
} from '#services/live_transcription'
import { readReplyRef, withReply } from '#services/reply_ref'
import {
  finishLiveTurn,
  liveTurnActive,
  type FastChoice,
  type Pick,
  type VoicedLine,
} from '#services/live_stt'

/** Marks a Fake real-time turn whose answer is read later (VOICE_COORDINATOR.md says what to do with it). */
export const READ_LATER = '[Fake real-time, read later]'

/** Shown under a voice note that couldn't be written down (the reason itself is in the log). */
const NOT_HEARD = "Couldn't turn this into words just now. Try again in a minute."

// Voice uploads being transcribed, so a retried upload doesn't transcribe twice.
// A Fake real-time piece or last recording (16 kHz WAV), with the live session names as spelling hints;
// the quiet around his speech is cut first (trailing silence comes back as invented sentences).
// Nothing louder than −55 dBFS: no speech, and sent alone, silence comes back as the prompt or a
// made-up command (tested 2026-11-27: "Welcome to the session, Agent. Deploy the branch…").
async function noSpeech(wav: Buffer) {
  let silent = false
  try {
    silent = loudestDb(wav) < -55
  } catch {}
  if (silent) return true
  // No human voice in it (Silero VAD, services/speech_vad.ts): background alone comes back as an
  // invented sentence ("You are ChatGPT, a large language model…", 2026-11-28 17:51).
  const vad = await speechInWav(wav)
  if (vad && vad.speechMs < MIN_SPEECH_MS) {
    logger.info(
      { speechMs: vad.speechMs, seconds: vad.seconds },
      'transcription: skipped, no speech in the recording'
    )
    return true
  }
  return false
}
const wavTranscriber =
  (vocab: string[]): Transcriber =>
  async (wav, context) => {
    if (await noSpeech(wav)) return { text: '', empty: true }
    const r = await transcribe(trimSilence(wav), 'speech.wav', 'audio/wav', vocab, context)
    // More words than the sound in it could hold: the transcriber made them up (2026-11-27 19:33).
    const p = r.empty ? null : plausibleText(r.text, wav)
    if (p && !p.ok) {
      logger.warn(
        { words: p.words, letters: p.letters, voicedMs: p.voicedMs },
        'transcription: dropped, far too many words for the sound recorded'
      )
      return { text: '', empty: true }
    }
    return r
  }
/**
 * A voice note from Chat (or Tap): m4a, minutes long, with pauses. On a Mac it's unpacked for the same checks as above,
 * and sent on without the silence around his words when there's a second or more of it. Where it can't be unpacked,
 * `heardMs` (how long the phone heard him) decides whether that many words can be his.
 */
async function transcribeNote(buf: Buffer, name: string, type: string, vocab: string[], heardMs: number | null) {
  const wav = await noteToWav(buf)
  if (wav && (await noSpeech(wav))) return { text: '', empty: true }
  const cut = wav ? trimSilence(wav) : null
  const trimmed = wav && cut && wav.length - cut.length > 32_000 && cut.length < 8_000_000 // 1 s; a long one stays small as m4a
  const r = trimmed
    ? await transcribe(cut, 'speech.wav', 'audio/wav', vocab)
    : await transcribe(buf, name, type, vocab)
  if (r.empty) return r
  const p = wav ? plausibleText(r.text, wav) : heardMs === null ? null : plausibleFor(r.text, heardMs)
  if (p && !p.ok) {
    logger.warn(
      { words: p.words, letters: p.letters, voicedMs: p.voicedMs, unpacked: Boolean(wav) },
      'transcription: voice note dropped, far too many words for the sound recorded'
    )
    return { text: '', empty: true }
  }
  return r
}
const isWav = (name: string, type: string) => /wav/i.test(type) || /\.wav$/i.test(name)
/** The line OpenAI wrote from his transcript, to the phone (turn.quick, not replayed: it's only worth saying now) and the log. */
function sendQuickLine(
  id: string,
  job: Promise<VoicedLine | null>,
  current: string,
  early = false,
  wanted = true // false: quick lines are off, only a goodbye was looked for
) {
  const t0 = Date.now()
  void job.then((q) => {
    if (!q && !wanted) return
    logger.info(
      {
        turn: id.slice(0, 8),
        engine: 'openai',
        early: early || undefined, // picked by the live stream when his pause started
        ms: q?.ms ?? null,
        afterTranscriptMs: Date.now() - t0,
        lang: q?.lang,
        named: q?.named || undefined,
        heard: q?.heard || undefined, // his words it took for a session's name
        focus: q?.focus || undefined, // the session in focus it was given
        direct: q?.direct || undefined, // he was talking straight to that session (direct mode)
        quick: q?.quick,
        end: q?.end, // his words ended the conversation: the line is the farewell (services/ending.ts)
        // fast quick replies (quick_fast.ts): whose voice it got (draft, pause, final), kept from before, how long it waited
        voice: q?.audio ? q.voiceFrom : q?.voiceFrom ? 'none' : undefined,
        cached: q?.cached,
        voiceWaitMs: q?.voiceWaitMs,
        text: current.slice(0, 240),
      },
      q ? 'quick line' : 'quick line: none (OpenAI failed or was too slow)'
    )
    if (q?.quick && q.transcript)
      hub.publish(
        {
          type: 'turn.quick',
          id,
          text: q.quick,
          lang: q.lang,
          ms: q.ms,
          ...(q.audio ? { audio: q.audio } : {}), // its voice, made here (the phone plays it instead of asking)
          ...(q.end ? { end: q.end } : {}), // the phone says it and stops
        },
        { replay: false }
      )
  })
}
/**
 * Fake real-time's whole recording → his words and the quick line from one Gemini call (Menawer, 2026-12-03: "my voice
 * should go only to Gemini"; services/quick_line.ts). OpenAI transcribes only if Gemini fails or takes over 5 s.
 */
async function geminiTurn(id: string, wav: Buffer, vocab: string[]): Promise<Heard> {
  if (await noSpeech(wav)) return { text: '', empty: true }
  const q = await quickLine(wav, vocab, recentContext(directSession()))
  if (q) {
    const r = cleanTranscript(q.transcript, transcriptionPrompt(vocab))
    const p = r.empty ? null : plausibleText(r.text, wav) // more words than the sound could hold: made up
    const empty = r.empty || (p !== null && !p.ok)
    logger.info(
      {
        turn: id.slice(0, 8),
        ms: q.ms,
        lang: q.lang,
        named: q.named || undefined,
        quick: q.quick,
        text: r.text.slice(0, 240),
        empty,
      },
      'transcription: gemini'
    )
    return { text: r.text, empty, quick: q }
  }
  const t0 = Date.now()
  const r = await wavTranscriber(vocab)(wav, '')
  logger.warn(
    { turn: id.slice(0, 8), openaiMs: Date.now() - t0 },
    'transcription: Gemini failed or too slow, OpenAI used'
  )
  return { ...r, quick: null }
}
/** A transcribed turn; `quick` (Gemini's turns): the line from the same call, null when OpenAI stood in. `pick`: the
 * quick reply the live stream already picked on these words when his pause started (services/live_stt.ts). */
type Heard = {
  text: string
  empty: boolean
  quick?: QuickLine | null
  published?: boolean
  pick?: Promise<Pick> | null
  /** Fast quick replies (live_stt.ts LiveTurn.choose): the line that goes and its voice. */
  fast?: ((final: Promise<Pick>) => FastChoice) | null
}

/** The live stream can't stand in for the recording: the phone uploads it (409 need_audio). */
class NeedAudio extends Error {}

/**
 * A turn the phone streamed (live=1, no recording): OpenAI's text from the stream, with today's checks. No text with a
 * voice in the audio, or anything missing: the recording is asked for and transcribed as before.
 */
async function liveHeard(id: string, samples: number): Promise<Heard> {
  const live = await finishLiveTurn(id, samples)
  if (!live) throw new NeedAudio('no live text')
  const r = cleanTranscript(live.raw, transcriptionPrompt(live.vocab))
  if (r.empty) {
    if (await noSpeech(live.wav)) return { text: '', empty: true }
    throw new NeedAudio('no live text for a voice')
  }
  const p = plausibleText(r.text, live.wav) // more words than the sound could hold: made up (2026-11-27 19:33)
  if (!p.ok) {
    logger.warn(
      { turn: id.slice(0, 8), words: p.words, letters: p.letters, voicedMs: p.voicedMs },
      'live stt: dropped, far too many words for the sound recorded'
    )
    return { text: '', empty: true }
  }
  return { text: r.text, empty: false, pick: live.pick, fast: live.fast }
}
const inflight = new Map<string, Promise<Heard>>()

export default class TurnsController {
  /**
   * POST /api/turns
   * JSON  { id, text, attachments? } typed command; `attachments`: ids from POST /api/attachments
   * Form  id + audio (one recording)  spoken command: transcribed, then queued
   *       + segments=N (Fake real-time with Smart Turn): `audio` is the last piece, the N earlier
   *         ones came through POST /api/turns/:id/segment; they're joined first (409 + `missing` if not all arrived)
   *       + note=<seconds>, wave=<bars> (a voice note in Chat): its recording and words are kept, so it can be played again
   *         and is transcribed only once, however often it's sent
   * Replies 202 at once; the answer arrives on /api/events. Safe to retry with the same id.
   */
  async store({ request, response }: HttpContext) {
    const id = request.input('id')
    if (!isTurnId(id)) return response.badRequest({ error: 'id must be a UUID' })

    const existing = coordinator.getTurn(id)
    if (existing) return response.ok({ duplicate: true, turn: existing })

    const audio = request.file('audio', { size: '12mb' })
    // Live transcription (services/live_stt.ts): the phone streamed this turn and sends no recording.
    const liveOnly = !audio && request.input('live') === '1'
    let text: string
    let source: 'voice' | 'text'
    let saidLine: string | null = null // the quick line, if it came in time for the coordinator
    let ended: QuickLine | null = null // the farewell, when his words ended the conversation
    const note = audio ? noteLook(request.input('note'), request.input('wave')) : null
    const kept = note ? keptNote(id) : null
    // Sent before the bridge last restarted (so it isn't among the turns above): the phone only missed the answer.
    if (kept?.sent) {
      if (audio?.tmpPath) await fs.rm(audio.tmpPath, { force: true })
      return response.ok({ duplicate: true })
    }

    if (audio || liveOnly) {
      source = 'voice'
      if (audio && (!audio.isValid || !audio.tmpPath)) {
        return response.badRequest({ error: audio.errors[0]?.message ?? 'Invalid audio upload' })
      }
      const mime = audio ? `${audio.type ?? 'audio'}/${audio.subtype ?? 'mp4'}` : ''
      if (audio && !/^(audio|video)\//.test(mime))
        return response.badRequest({ error: 'Not an audio file' })

      // The live attempt has its own key: an upload of the same turn (the phone's fallback) never waits on it.
      const key = audio ? id : `live:${id}`
      let job = inflight.get(key)
      // The quick-reply trial (app setting; services/quick_line.ts): Flash-Lite on the same recording, next to the usual transcription.
      let quickJob: Promise<QuickLine | null> | null = null
      const wantQuick = request.input('quick') === '1' && quickLineAvailable()
      // The app can stop on a goodbye or "call me back" (from 2026-12-13; services/ending.ts).
      const wantEnds = request.input('ends') === '1' && endingsEnabled()
      try {
        if (!job && kept) job = Promise.resolve({ text: kept.text, empty: false }) // its words are already written
        if (!job && !audio) {
          job = liveHeard(id, Number(request.input('samples') ?? 0))
          inflight.set(key, job)
        }
        if (!job && audio?.tmpPath) {
          // Read into memory and delete the temp file right away: only voice notes are kept (keepNote, once they have words).
          const buf: Buffer<ArrayBufferLike> = await fs.readFile(audio.tmpPath)
          await fs.rm(audio.tmpPath, { force: true })
          const name = audio.clientName || `speech.${audio.extname || 'm4a'}`
          const type = mime
          const pieces = Number(request.input('segments') ?? 0)
          const heard = request.input('heard_ms') // voice notes, from the app of 2026-12-12 on
          const heardMs = heard !== undefined && Number.isFinite(Number(heard)) ? Number(heard) : null
          if ((pieces > 0 || isWav(name, type)) && geminiTranscribesHandsFree()) {
            const whole = pieces > 0 ? joinTurn(id, pieces, buf) : buf // throws 409 with the missing pieces
            job = sessionVocabulary().then((vocab) => geminiTurn(id, whole, vocab))
          } else if (pieces > 0) {
            const last = buf
            const whole = joinTurn(id, pieces, buf) // throws 409 with the missing pieces
            // The pieces have been transcribing while he talked (live_transcription.ts): only the
            // last recording is left. Any piece missing or failed: the whole turn, as before.
            job = sessionVocabulary().then(async (vocab) => {
              const t0 = Date.now()
              const live = livePiecesEnabled()
                ? await finishTurn(id, pieces, last, wavTranscriber(vocab))
                : null
              if (live) {
                logger.info(
                  {
                    turn: id.slice(0, 8),
                    pieces: live.pieces,
                    skippedLast: live.skippedLast,
                    dropped: live.dropped,
                    lastDb: live.lastDb,
                    speechDb: live.speechDb,
                    lastVoicedMs: live.lastVoicedMs,
                    waitMs: Date.now() - t0,
                  },
                  'transcription: live pieces'
                )
                return live
              }
              const r = await wavTranscriber(vocab)(whole, '')
              logger.info(
                {
                  turn: id.slice(0, 8),
                  pieces: pieces + 1,
                  waitMs: Date.now() - t0,
                  live: livePiecesEnabled(),
                },
                'transcription: whole turn'
              )
              return r
            })
          } else {
            job = sessionVocabulary().then((vocab) =>
              isWav(name, type)
                ? wavTranscriber(vocab)(buf, '')
                : transcribeNote(buf, name, type, vocab, heardMs)
            )
            if (note)
              job = job.then(async (r) => {
                if (!r.empty) await keepNote(id, buf, { ...note, text: r.text })
                return r
              })
          }
          inflight.set(key, job)
        }
        if (!job) throw new NeedAudio('no recording')
        const result = await job
        if (result.empty) {
          return response.unprocessableEntity({ error: 'no_speech', text: result.text })
        }
        text = result.text
        if (result.quick !== undefined) {
          // Gemini's turn: the line came with his words (said once, even if the upload is retried)
          const bye =
            wantEnds && !result.published
              ? await endingOf(result.text, recentContext(directSession()).lines)
              : null
          const q: QuickLine | null = bye
            ? { transcript: result.text, named: '', quick: bye.line, lang: bye.lang, ms: bye.ms, end: bye.end }
            : wantQuick
              ? result.quick
              : null
          if (q?.quick && !result.published) {
            result.published = true
            hub.publish(
              { type: 'turn.quick', id, text: q.quick, lang: q.lang, ms: q.ms, ...(q.end ? { end: q.end } : {}) },
              { replay: false }
            )
          }
          if (q?.end) ended = q
          else if (q?.quick) saidLine = q.quick
        } else if ((wantQuick || (wantEnds && mightEnd(result.text))) && !result.published) {
          // OpenAI's turn: the line is written by an OpenAI text model from the transcript (quickLineFromText), once
          result.published = true
          const words = result.text
          const line = () =>
            wantQuick
              ? sessionVocabulary().then((vocab) =>
                  quickLineFromText(words, vocab, recentContext(directSession()))
                )
              : Promise.resolve(null)
          const final =
            result.pick ??
            (wantEnds
              ? lineOrFarewell(words, line(), recentContext(directSession()).lines)
              : line())
          // Fast quick replies: a voiced draft that says the same may go instead, and the voice comes with it.
          const chosen = result.fast ? result.fast(final) : null
          quickJob = chosen ? chosen.line : final
          sendQuickLine(id, chosen ? chosen.voiced : final, result.text, Boolean(result.pick), wantQuick) // to the phone as soon as it's ready
          const q = await Promise.race([
            quickJob,
            new Promise<null>((r) =>
              // words that may end it: the helper must know, so its turn waits for that answer
              setTimeout(() => r(null), wantEnds && mightEnd(words) ? ENDING_WAIT_MS : QUICK_WAIT_MS)
            ),
          ])
          if (q?.end) ended = q
          else if (q?.quick && q.transcript) saidLine = q.quick
        }
      } catch (error) {
        inflight.delete(key) // a resend of this turn tries again (a failure isn't kept for 60 s)
        if (error instanceof NeedAudio) {
          logger.info({ turn: id.slice(0, 8), why: error.message }, 'live stt: recording asked for')
          return response.conflict({ error: 'need_audio', needAudio: true })
        }
        if (error instanceof SegmentError) {
          return response
            .status(error.status)
            .send({ error: error.message, missing: error.missing })
        }
        const status = error instanceof SpeechError ? error.status : 500
        logger.error({ err: error }, 'transcription failed')
        // Out of credit: the app says that aloud (`say`) instead of asking for the words again; Chat shows `error`.
        if (error instanceof SpeechError && error.noCredit)
          return response.status(status).send({ ...noCreditWords(error.noCredit), why: 'no_credit' })
        return response.status(status).send({ error: NOT_HEARD })
      } finally {
        if (audio?.tmpPath) await fs.rm(audio.tmpPath, { force: true }).catch(() => {})
        setTimeout(() => inflight.delete(key), 60_000).unref()
      }
    } else {
      source = 'text'
      text = String(request.input('text') ?? '').trim()
      // Files he attached in Chat: the coordinator gets each one's absolute path on this Mac.
      const ids = request.input('attachments')
      const files = (Array.isArray(ids) ? ids.slice(0, 5) : []).map((x) =>
        findAttachment(String(x))
      )
      if (files.some((f) => !f))
        return response.badRequest({
          error: 'An attached file is no longer on the computer. Attach it again.',
        })
      if (!text && !files.length) return response.badRequest({ error: 'Say or type something' })
      if (text.length > 4000) return response.badRequest({ error: 'Too long' })
      if (files.length)
        text = `${text || '(He sent the attached file without a message.)'}\n\n${attachedLines(files as NonNullable<(typeof files)[number]>[])}`
    }

    // A session picked on a mascot card gets typed requests too, unless he chose one with "To:".
    const direct = directSession()
    if (direct && !text.startsWith('[target:')) text = `[direct: ${direct}] ${text}`
    // Long-press → Reply, or a choice button: the message his words answer (typed text only).
    const replyTo = source === 'text' ? readReplyRef(request.input('replyTo')) : null
    // Fake real-time that keeps listening while Claude works (app build 95+, 2026-12-02): the answer
    // is read at his next pause, maybe after he has moved on, so the coordinator names its topic first.
    // Chat shows his words without the tag.
    const shown = text
    text = withReply(text, replyTo)
    if (source === 'voice' && request.input('background') === '1') text = `${READ_LATER} ${text}`
    if (saidLine) text = `${text}\n${alreadySaid(saidLine)}`
    if (source === 'voice' && !note) setVoiceLeaving(Boolean(ended?.end)) // he talks on: an answer is read out by the phone again
    if (ended?.end) {
      // "Call me back": set now; it rings only once Voice has stopped (push.ts), so talking on costs nothing.
      if (ended.end === 'call_back' && callBackPromise() === 'call') armCallback(undefined, 'voice mode')
      text = `${text}\n${endedNote({ end: ended.end, line: ended.quick }, callBackPromise())}`
    }

    try {
      const { turn, duplicate } = coordinator.submit(id, text, source, shown, note || replyTo ? { ...(note ? { note } : {}), ...(replyTo ? { replyTo } : {}) } : undefined)
      if (note) await noteWasSent(id)
      return response.accepted({ duplicate, turn })
    } catch (error) {
      return response.serviceUnavailable({ error: (error as Error).message })
    }
  }

  /**
   * POST /api/turns/:id/segment  Form index + audio (16 kHz WAV): one piece of a Fake real-time
   * turn, cut at a short pause. Answers whether Smart Turn v3 thinks he has finished
   * ({ complete, probability, ms, seconds }; complete is null when the model isn't installed).
   * Nothing is written to disk and no audio is logged.
   */
  async segment({ params, request, response }: HttpContext) {
    if (!isTurnId(params.id)) return response.badRequest({ error: 'id must be a UUID' })
    if (coordinator.getTurn(params.id))
      return response.conflict({ error: 'That turn was already sent' })
    const audio = request.file('audio', { size: '4mb' })
    if (!audio || !audio.isValid || !audio.tmpPath)
      return response.badRequest({ error: audio?.errors[0]?.message ?? 'No audio' })
    const buf = await fs.readFile(audio.tmpPath)
    await fs.rm(audio.tmpPath, { force: true }).catch(() => {})
    try {
      const index = Number(request.input('index'))
      const checked = await addSegment(params.id, index, buf)
      // Menawer, 2026-11-27: only his pause setting ends a turn, never Smart Turn's "finished" (it
      // cut him off). No verdict (complete: null) makes every app build stop asking for this turn
      // and wait his pause (build 87 would add 1.5–3 s on top of it for a "not finished").
      // The model still runs and its score is logged; SMART_TURN_ENDS_TURN=1 brings the early end back.
      const endsTurn = env.get('SMART_TURN_ENDS_TURN') === '1'
      const r = endsTurn ? checked : { ...checked, complete: null }
      logger.info(
        { turn: params.id.slice(0, 8), index, ...checked, endsTurn },
        'smart turn: checked'
      )
      // Transcribe this piece now, while he goes on talking (a repeated upload is ignored).
      // Registered at once, so a turn sent right after this piece finds it; the names load inside.
      // Pieces go to OpenAI while he talks only when Gemini doesn't transcribe Fake real-time (HANDSFREE_STT=openai).
      // A turn the phone streams live (services/live_stt.ts) is transcribed there: its pieces only go to Smart Turn.
      if (livePiecesEnabled() && !geminiTranscribesHandsFree() && !liveTurnActive(params.id))
        startPiece(params.id, index, buf, async (wav, context) =>
          wavTranscriber(await sessionVocabulary())(wav, context)
        )
      return r
    } catch (error) {
      if (error instanceof SegmentError)
        return response.status(error.status).send({ error: error.message })
      logger.error({ err: error }, 'smart turn: check failed')
      return response.status(500).send({ error: 'Smart Turn check failed' })
    }
  }

  /** GET /api/turns/:id, a polling fallback when the event stream is down. */
  async show({ params, response }: HttpContext) {
    const turn = isTurnId(params.id) ? coordinator.getTurn(params.id) : undefined
    if (!turn) return response.notFound({ error: 'Unknown turn' })
    return turn
  }

  /** GET /api/turns/:id/audio: the recording of a voice note sent in Chat, to play it again (services/voice_note.ts). */
  async audio({ params, response }: HttpContext) {
    const file = isTurnId(params.id) ? noteAudio(params.id) : null
    if (!file) return response.notFound({ error: 'This recording is no longer on your computer.' })
    response.type('audio/mp4')
    return response.download(file)
  }

  /** POST /api/interrupt: ask Claude to stop the turn it's working on. */
  async interrupt() {
    return { interrupted: coordinator.interrupt() }
  }
}
