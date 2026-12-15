import { randomBytes } from 'node:crypto'
import logger from '@adonisjs/core/services/logger'
import env from '#start/env'
import hub from '#services/event_hub'
import { explain, explainWithin, generic, plainNow, wantsLine, type Plain, type PlainRequest } from '#services/plain_words'
import { userName } from '#services/user_name'
import { notify } from '#services/push'
import { called } from '#services/shown_names'
import { fullAction } from '#services/denials'

/**
 * Permission prompts answered from the Voice app. A Claude Code `PermissionRequest` hook
 * (bin/permission-hook.mjs) hands the prompt to the bridge and waits; the app shows it with
 * Allow / Deny / Always allow (or the options of an AskUserQuestion) and his tap answers it.
 * Only his tap answers: nothing here decides by itself. Unanswered asks expire, and the hook
 * then lets the session show its normal prompt.
 */
export interface AskQuestion {
  question: string
  header?: string
  options: Array<{ label: string; description?: string }>
  multiSelect?: boolean
}

/** What the app shows. */
export interface Ask {
  id: string
  session: string
  cwd: string | null
  tool: string
  kind: 'permission' | 'question'
  /** One line: the command, file or address it wants to use. */
  summary: string
  /** More of it (the full command, the start of a file), for the card's details. */
  detail: string
  /** What it would do, in plain words in the person's language; null until it's written (a few seconds). */
  plain?: Plain | null
  /** The card's one line: the plain words, or just what kind of thing it is. Not for questions and computer use. */
  line?: string
  questions?: AskQuestion[]
  /** Claude Code suggested a rule for "Always allow" (e.g. allow this command from now on). */
  canAlways: boolean
  at: number
  expiresAt: number
  /** No countdown: it waits at the Mac until answered there or here (a computer-use request). */
  untimed?: boolean
  /** Auto mode stopped it already (services/stopped_card.ts): a question, not something that is waiting. */
  stopped?: boolean
}

export interface AskAnswer {
  decision: 'allow' | 'deny' | 'always'
  /** AskUserQuestion: question text → chosen option label(s), comma-joined for multi-select. */
  answers?: Record<string, string>
}

type Pending = Ask & {
  /** On the phone yet: a new card waits for its plain words first (`sayPlainly`). */
  shown: boolean
  input: Record<string, any>
  suggestions: unknown[]
  answer?: AskAnswer
  waiters: Array<() => void>
  timer: NodeJS.Timeout
  /** Asks no hook waits on: the bridge acts on his tap itself (createDirectAsk). */
  onAnswer?: (answer: AskAnswer) => void
}

const pending = new Map<string, Pending>()
const waitMs = () => (env.get('PERMISSION_WAIT_SECONDS') ?? 300) * 1000
// The hook says how long it may wait (its Claude Code timeout less a margin): between 1 and 30 minutes.
const clampWait = (seconds?: number) => (seconds && Number.isFinite(seconds) ? Math.min(1800, Math.max(60, seconds)) * 1000 : waitMs())
const publicAsk = ({ input, suggestions, answer, waiters, timer, onAnswer, shown, ...ask }: Pending): Ask => ask

/**
 * How long a new card waits for its plain words before it shows (15 Dec 2026, Menawer by voice: a tester "just gets
 * pop-ups and doesn't understand what's being asked, so he's afraid to tap Allow"). On Windows the words take 5–10 s,
 * and the card used to show at once with only "Wants to run a command on the computer": a tester tapped "Always allow"
 * 6 s before her explanation came. The session waits for the answer anyway, so a few seconds more cost nothing.
 */
const holdMs = () => Number(process.env.PERMISSION_HOLD_MS) || 12_000 // tests shorten it
const oneLine = (s: unknown, n = 160) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

function describe(tool: string, ti: Record<string, any>) {
  if (tool === 'Bash') return { summary: oneLine(ti.command), detail: fullAction(tool, ti) }
  if (tool === 'Write') return { summary: `Write ${ti.file_path}`, detail: String(ti.content ?? '').slice(0, 1500) }
  if (tool === 'Edit' || tool === 'MultiEdit') return { summary: `Edit ${ti.file_path}`, detail: String(ti.new_string ?? JSON.stringify(ti.edits ?? '')).slice(0, 1500) }
  if (tool === 'WebFetch') return { summary: `Fetch ${ti.url}`, detail: oneLine(ti.prompt, 500) }
  const args = JSON.stringify(ti)
  return { summary: oneLine(`${tool} ${args}`), detail: args.slice(0, 2000) }
}

/** A session is asking (the hook's input, plus the session's name). */
export function createAsk(input: Record<string, any>, session: string, waitSeconds?: number): Ask {
  const wait = clampWait(waitSeconds)
  const tool = String(input.tool_name ?? 'tool')
  const ti = (input.tool_input ?? {}) as Record<string, any>
  const isQuestion = tool === 'AskUserQuestion' && Array.isArray(ti.questions)
  const questions: AskQuestion[] | undefined = isQuestion
    ? ti.questions.slice(0, 4).map((q: any) => ({
        question: String(q.question ?? ''),
        header: q.header ? String(q.header) : undefined,
        multiSelect: Boolean(q.multiSelect),
        options: (Array.isArray(q.options) ? q.options : []).map((o: any) => ({ label: String(o.label ?? o), description: o.description ? String(o.description) : undefined })),
      }))
    : undefined
  const { summary, detail } = isQuestion ? { summary: oneLine(questions![0]?.question), detail: '' } : describe(tool, ti)
  const suggestions = Array.isArray(input.permission_suggestions) ? input.permission_suggestions : []
  const request: PlainRequest = { tool, text: fullAction(tool, ti), claims: typeof ti.description === 'string' ? ti.description : undefined }
  const plain = isQuestion ? null : plainNow(request)
  const id = randomBytes(8).toString('hex')
  const now = Date.now()
  const p: Pending = {
    id,
    session: oneLine(session, 80) || 'A session',
    cwd: input.cwd ? String(input.cwd) : null,
    tool,
    kind: isQuestion ? 'question' : 'permission',
    summary,
    detail,
    ...(isQuestion ? {} : { plain, line: wantsLine(plain ?? generic(request)) }),
    shown: isQuestion || plain !== null,
    questions,
    canAlways: !isQuestion && suggestions.length > 0,
    at: now,
    expiresAt: now + wait,
    input,
    suggestions,
    waiters: [],
    timer: setTimeout(() => finish(id, 'expired'), wait),
  }
  pending.set(id, p)
  logger.info({ id, session: p.session, tool, summary: summary.slice(0, 80), held: !p.shown }, 'permissions: asked')
  if (p.shown) hub.publish({ type: 'permission.asked', ask: publicAsk(p) })
  if (isQuestion) notify({ title: `${called(p.session)} has a question`, body: summary || tool, tag: `permission-${id}` }).catch(() => {})
  else void sayPlainly(p, request)
  return publicAsk(p)
}

/**
 * Shows a held card with its plain words (or, after the hold, with what kind of thing it is), then its notification.
 * Words that come later still reach the card: before 15 Dec a card whose words took over 8 s kept the vague line.
 */
async function sayPlainly(p: Pending, request: PlainRequest) {
  const live = () => pending.get(p.id) === p && !p.answer
  const started = Date.now()
  const plain = p.plain ?? (await explainWithin(request, holdMs()).catch(() => null))
  if (!live()) return // answered or gone meanwhile: nothing left to tell
  if (plain && !p.plain) {
    p.plain = plain
    p.line = wantsLine(plain)
  }
  if (!p.shown) {
    p.shown = true
    logger.info({ id: p.id, explained: Boolean(plain), heldMs: Date.now() - started }, 'permissions: shown')
    hub.publish({ type: 'permission.asked', ask: publicAsk(p) })
  }
  notify({ title: `${called(p.session)} needs your OK`, body: [p.line, plain?.risk].filter(Boolean).join('\n'), tag: `permission-${p.id}` }).catch(() => {})
  if (plain) return
  const late = await explain(request).catch(() => null)
  if (!late || !live()) return
  p.plain = late
  p.line = wantsLine(late)
  logger.info({ id: p.id, ms: Date.now() - started }, 'permissions: explained late')
  hub.publish({ type: 'permission.plain', id: p.id, plain: late, line: p.line })
}

/**
 * An ask no hook waits on: Claude Code shows it in a dialog of its own, and the bridge answers that dialog
 * itself when he taps (services/computer_access.ts: computer-use access requests). Allow / Deny only.
 */
export function createDirectAsk(o: {
  session: string
  cwd: string | null
  tool: string
  summary: string
  detail: string
  waitMs: number
  untimed?: boolean
  line?: string
  plain?: Plain | null
  stopped?: boolean
  notice: { title: string; body: string }
  onAnswer: (answer: AskAnswer) => void
}): Ask {
  const id = randomBytes(8).toString('hex')
  const now = Date.now()
  const p: Pending = {
    id,
    shown: true, // it says what it wants in words already
    session: oneLine(o.session, 80) || 'A session',
    cwd: o.cwd,
    tool: o.tool,
    kind: 'permission',
    summary: oneLine(o.summary, 240),
    detail: o.detail.slice(0, 2000),
    canAlways: false,
    at: now,
    expiresAt: now + o.waitMs,
    ...(o.untimed && { untimed: true }),
    ...(o.line && { line: o.line, plain: o.plain ?? null }),
    ...(o.stopped && { stopped: true }),
    input: {},
    suggestions: [],
    waiters: [],
    timer: setTimeout(() => finish(id, 'expired'), o.waitMs),
    onAnswer: o.onAnswer,
  }
  pending.set(id, p)
  logger.info({ id, session: p.session, tool: p.tool, summary: p.summary.slice(0, 80) }, 'permissions: asked')
  hub.publish({ type: 'permission.asked', ask: publicAsk(p) })
  notify({ title: o.notice.title, body: o.notice.body, tag: `permission-${id}` }).catch(() => {})
  return publicAsk(p)
}

/** Open asks; `shownOnly` for the phone (a held card isn't up yet), everything for the bridge's own checks. */
export const listAsks = (o: { shownOnly?: boolean } = {}): Ask[] =>
  [...pending.values()].filter((p) => !p.answer && (p.shown || !o.shownOnly)).map(publicAsk)

/** His tap. False when the ask is gone (answered elsewhere, expired, or the session gave up). */
export function answerAsk(id: string, answer: AskAnswer): boolean {
  const p = pending.get(id)
  if (!p || p.answer) return false
  if (p.kind === 'question' && answer.decision !== 'deny' && !answer.answers) return false
  p.answer = answer
  logger.info({ id, session: p.session, decision: answer.decision }, 'permissions: answered')
  hub.publish({ type: 'permission.resolved', id, decision: answer.decision })
  for (const w of p.waiters.splice(0)) w()
  if (p.onAnswer)
    try {
      p.onAnswer(answer)
    } catch (error) {
      logger.warn({ id, error: String(error) }, 'permissions: acting on the answer failed')
    }
  // The hook collects the answer on its next check; keep it a little while for that.
  clearTimeout(p.timer)
  p.timer = setTimeout(() => pending.delete(id), 60_000)
  return true
}

/** The hook gave up (its time ran out) or the ask expired: the session shows its normal prompt. */
const expiredLines = new Map<string, { line: string; at: number }>()
/** What a session's last unanswered card said, for a while after it ran out (the "waiting for you" notice). */
export function expiredLine(session: string): string | null {
  const e = expiredLines.get(session)
  return e && Date.now() - e.at < 30 * 60_000 ? e.line : null
}

export function finish(id: string, why: 'expired' | 'cancelled') {
  const p = pending.get(id)
  if (!p) return
  clearTimeout(p.timer)
  pending.delete(id)
  for (const w of p.waiters.splice(0)) w()
  if (!p.answer) {
    if (why === 'expired' && p.line && p.kind === 'permission') expiredLines.set(p.session, { line: p.line, at: Date.now() })
    logger.info({ id, session: p.session, why }, 'permissions: no answer')
    hub.publish({ type: 'permission.resolved', id, decision: null })
  }
}

/**
 * The hook waits here (up to `ms`) for his answer. 'pending' means ask again; 'gone' means stop
 * waiting and let the session prompt as usual; otherwise it's the hook's decision object.
 */
export async function waitForAnswer(id: string, ms: number): Promise<'pending' | 'gone' | { decision: Record<string, unknown> }> {
  const p = pending.get(id)
  if (!p) return 'gone'
  if (!p.answer)
    await new Promise<void>((resolve) => {
      const t = setTimeout(done, ms)
      function done() {
        clearTimeout(t)
        resolve()
      }
      p.waiters.push(done)
    })
  const now = pending.get(id)
  if (!now) return p.answer ? hookDecision(p) : 'gone'
  return now.answer ? hookDecision(now) : 'pending'
}

/** The `decision` object a PermissionRequest hook prints (code.claude.com/docs/en/hooks). */
function hookDecision(p: Pending): { decision: Record<string, unknown> } {
  const a = p.answer!
  if (a.decision === 'deny') return { decision: { behavior: 'deny', message: `${userName()} denied this from the Underboss app.` } }
  if (p.kind === 'question') return { decision: { behavior: 'allow', updatedInput: { ...(p.input.tool_input ?? {}), answers: a.answers } } }
  if (a.decision === 'always' && p.suggestions.length) return { decision: { behavior: 'allow', updatedPermissions: p.suggestions } }
  return { decision: { behavior: 'allow' } }
}
