import fs from 'node:fs'
import path from 'node:path'
import env from '#start/env'
import { projectRoot } from '#services/paths'

/**
 * Who this bridge's person is, in three short facts: what to call them, the languages they speak, their background
 * (Menawer, 2026-12-12, after a friend spoke English and was answered in Russian-accented English, then Arabic).
 *
 * Everything here was written for Menawer: the listening, the replies, the voice and the phone's hello were all fixed
 * to Kuwaiti Arabic and English. Now one saved setting decides for everyone else: the first time they use Underboss,
 * the coordinator asks three short questions (`aboutThem`) and saves the answers with tools/profile.mjs to
 * storage/profile.json; what is heard (OpenAI, Gemini), written (coordinator, quick line) and spoken (Gemini's accent,
 * the phone's hello) all read it from here. Re-read when the file changes, so "I also speak French" applies at once.
 *
 * Menawer's own bridge (no VOICE_USER_NAME) has no profile and keeps every word as it was: `isOwner()`.
 */
export type Profile = { name: string; languages: string[]; background: string; savedAt: number; skipped?: boolean }

export const isOwner = () => !env.get('VOICE_USER_NAME')?.trim()

const file = () => process.env.PROFILE_FILE || path.join(projectRoot(), 'storage', 'profile.json')
let cached: { key: string; profile: Profile | null } | null = null

/** Their saved answers; null on his own bridge, and before the first-time questions were answered (or declined). */
export function profile(): Profile | null {
  if (isOwner()) return null
  const f = file()
  let key = f
  try {
    key += `|${fs.statSync(f).mtimeMs}`
  } catch {
    cached = null
    return null
  }
  if (cached?.key === key) return cached.profile
  let p: Profile | null = null
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'))
    p = {
      name: typeof j.name === 'string' ? j.name : '',
      languages: Array.isArray(j.languages) ? j.languages.filter(isLanguage) : [],
      background: typeof j.background === 'string' ? j.background.slice(0, 200) : '',
      savedAt: Number(j.savedAt) || 0,
      ...(j.skipped ? { skipped: true } : {}),
    }
  } catch {}
  cached = { key, profile: p }
  return p
}

/** The first-time questions still have to be asked (never on his own bridge). */
export const needsInterview = () => !isOwner() && !profile()

/** A change the coordinator's instructions must pick up: its process compares this with the one it started with. */
export const profileStamp = () => (isOwner() ? 'owner' : String(profile()?.savedAt ?? 'none'))

const isLanguage = (c: unknown): c is string => {
  if (typeof c !== 'string' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(c)) return false
  try {
    return Boolean(new Intl.Locale(c).language)
  } catch {
    return false
  }
}

/** The languages they speak, main one first ('en-US', 'ar-KW'); empty while unknown. */
export const languages = () => profile()?.languages ?? []
const base = (code: string) => code.split('-')[0]
export const speaks = (language: string) => languages().some((l) => base(l) === language)

const ARABIC: Record<string, string> = {
  KW: 'Kuwaiti', SA: 'Saudi', AE: 'Emirati', QA: 'Qatari', BH: 'Bahraini', OM: 'Omani', YE: 'Yemeni', IQ: 'Iraqi',
  EG: 'Egyptian', LB: 'Lebanese', SY: 'Syrian', JO: 'Jordanian', PS: 'Palestinian', SD: 'Sudanese', LY: 'Libyan',
  TN: 'Tunisian', DZ: 'Algerian', MA: 'Moroccan',
}
const ENGLISH: Record<string, string> = { US: 'American', GB: 'British', AU: 'Australian', CA: 'Canadian', IE: 'Irish', IN: 'Indian', NZ: 'New Zealand', ZA: 'South African' }
const region = (code: string) => code.match(/-([A-Z]{2})$/)?.[1] ?? ''
const names = new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'standard' })

/** A language as a person says it: "English", "Kuwaiti Arabic", "Portuguese (Brazil)". */
export function languageName(code: string): string {
  if (base(code) === 'en') return 'English'
  if (base(code) === 'ar') return ARABIC[region(code)] ? `${ARABIC[region(code)]} Arabic` : 'Arabic'
  return names.of(code) ?? code
}
const listed = (words: string[]) => (words.length < 2 ? (words[0] ?? '') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`)
/** "English and Kuwaiti Arabic"; '' while unknown. */
export const languageNames = () => listed(languages().map(languageName))

// ---- Which language some words are in ----------------------------------------------------------------------------

const SCRIPTS: [RegExp, string[]][] = [
  [/\p{Script=Arabic}+/gu, ['ar', 'fa', 'ur', 'ps', 'ku', 'ckb', 'sd', 'ug']],
  [/\p{Script=Cyrillic}+/gu, ['ru', 'uk', 'bg', 'sr', 'be', 'mk', 'kk', 'ky', 'mn', 'tg']],
  [/\p{Script=Devanagari}+/gu, ['hi', 'mr', 'ne']],
  [/[\p{Script=Hiragana}\p{Script=Katakana}]+/gu, ['ja']],
  [/\p{Script=Han}+/gu, ['zh', 'yue', 'ja']],
  [/\p{Script=Hangul}+/gu, ['ko']],
  [/\p{Script=Bengali}+/gu, ['bn']],
  [/\p{Script=Tamil}+/gu, ['ta']],
  [/\p{Script=Telugu}+/gu, ['te']],
  [/\p{Script=Malayalam}+/gu, ['ml']],
  [/\p{Script=Thai}+/gu, ['th']],
  [/\p{Script=Hebrew}+/gu, ['he']],
  [/\p{Script=Greek}+/gu, ['el']],
]
const OTHER_SCRIPTS = new Set(SCRIPTS.flatMap(([, l]) => l))

/**
 * The language of some words, as one of theirs ('ar-KW'), going by the letters: English terms inside an Arabic sentence
 * don't make it English (two words of another script are enough). null when the letters can't tell: two of their
 * languages share them (English and French), or there are no letters.
 */
export function languageOf(text: string, spoken = languages()): string | null {
  for (const [re, codes] of SCRIPTS) {
    const found = text.match(re) ?? []
    if (!found.length || (found.length < 2 && (found[0]?.length ?? 0) < 3 && /[A-Za-z]{2}/.test(text))) continue
    if (found.length < 2 && (text.match(/[A-Za-z]+/g)?.length ?? 0) > 1) continue
    return spoken.find((l) => codes.includes(base(l))) ?? codes[0]
  }
  if (!/\p{Script=Latin}/u.test(text)) return null
  const latin = spoken.filter((l) => !OTHER_SCRIPTS.has(base(l)))
  return latin.length === 1 ? latin[0] : spoken.length ? null : 'en-US'
}

// ---- Listening ---------------------------------------------------------------------------------------------------

/** For OpenAI's live transcription (two-letter codes); undefined = any language. His own bridge: Arabic and English. */
export function listeningLanguages(): string[] | undefined {
  if (isOwner()) return ['ar', 'en']
  const l = [...new Set(languages().map((c) => ({ fil: 'tl', yue: 'zh', ckb: 'ku' })[base(c)] ?? base(c)))]
  return l.length ? l : undefined
}

/** For Gemini Live's transcription ('en-US'); empty = any. LIVEG_LANGS in server/.env wins. */
export function liveLanguages(): string[] {
  const set = env.get('LIVEG_LANGS')
  if (set !== undefined) return set.split(',').map((l) => l.trim()).filter(Boolean)
  return isOwner() ? ['ar-KW', 'en-US'] : languages()
}

/** What the transcription is told about the speaker. */
export function speakerNote(): string {
  if (isOwner()) return 'The speaker mixes Kuwaiti Arabic and English and uses technical terms:'
  const n = languageNames()
  return n ? `The speaker speaks ${n}${languages().length > 1 ? ', sometimes mixed in one sentence,' : ''} and uses technical terms:` : 'The speaker uses technical terms:'
}

// ---- Speaking ----------------------------------------------------------------------------------------------------

const here = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/** How a language sounds, as the voice's unspoken style: without it the voice guessed an accent from the words. */
export function accent(code: string | null): string {
  const tone = 'relaxed and conversational'
  if (!code) return `Speaks like a native speaker of the language the words are written in, with no foreign accent, ${tone}.`
  const b = base(code)
  if (b === 'en') return `Speaks English with a natural ${ENGLISH[region(code)] ?? 'American'} accent, ${tone}.`
  if (b === 'ar') {
    const a = ARABIC[region(code)] ?? (here() === 'Asia/Kuwait' ? 'Kuwaiti' : '')
    return a ? `Speaks ${a} Arabic with a natural ${a} accent, ${tone}.` : `Speaks Arabic naturally, in the dialect the words are written in, ${tone}.`
  }
  return `Speaks ${languageName(code)} like a native speaker, ${tone}.`
}

/** The style for an answer read to them, from its own words. Only for other people's bridges. */
export const voiceStyle = (text: string) => accent(languageOf(text))

// ---- The phone's own words ---------------------------------------------------------------------------------------

const SAYS: Record<string, { hello: string[]; again: string }> = {
  en: { hello: ['Hi, how can I help?', "Hey, I'm here.", 'Hi, what do you need?', 'Hello, go ahead.'], again: "I didn't catch that. Could you say it again?" },
  gulf: { hello: ['هلا، آمر؟', 'يا هلا، تفضل', 'أهلين، سم', 'هلا، شلون أقدر أساعدك؟'], again: 'ما وصلني كلامك، عيده لو سمحت.' },
  ar: { hello: ['أهلاً، كيف أقدر أساعدك؟', 'أهلين، تفضل.'], again: 'ما وصلني كلامك، ممكن تعيده؟' },
  eg: { hello: ['أهلاً، أقدر أساعدك في إيه؟', 'أهلاً، اتفضل.'], again: 'ما سمعتش كويس، ممكن تقول تاني؟' },
  fr: { hello: ['Salut, comment je peux aider ?', "Bonjour, je t'écoute."], again: "Je n'ai pas bien entendu. Tu peux répéter ?" },
  es: { hello: ['Hola, ¿en qué te ayudo?', 'Hola, dime.'], again: 'No te he oído bien. ¿Puedes repetirlo?' },
  de: { hello: ['Hallo, wie kann ich helfen?', 'Hi, ich höre.'], again: 'Das habe ich nicht verstanden. Kannst du es noch mal sagen?' },
  it: { hello: ['Ciao, come posso aiutarti?', 'Ciao, dimmi pure.'], again: 'Non ho sentito bene. Puoi ripetere?' },
  pt: { hello: ['Olá, como posso ajudar?', 'Oi, pode falar.'], again: 'Não ouvi bem. Pode repetir?' },
  tr: { hello: ['Merhaba, nasıl yardımcı olabilirim?', 'Merhaba, dinliyorum.'], again: 'Tam duyamadım. Tekrar söyler misin?' },
  ru: { hello: ['Привет, чем помочь?', 'Привет, слушаю.'], again: 'Я не расслышал. Можешь повторить?' },
  hi: { hello: ['नमस्ते, मैं कैसे मदद करूँ?', 'नमस्ते, बताइए।'], again: 'ठीक से सुनाई नहीं दिया। फिर से कहेंगे?' },
  ur: { hello: ['السلام علیکم، میں کیسے مدد کروں؟', 'جی، بتائیے۔'], again: 'ٹھیک سے سنائی نہیں دیا۔ دوبارہ کہیں گے؟' },
}
const GULF = ['KW', 'SA', 'AE', 'QA', 'BH', 'OM']
/** Which of these a language uses. */
const wordsFor = (code: string) => {
  const b = base(code)
  return b === 'ar' ? (GULF.includes(region(code)) ? 'gulf' : region(code) === 'EG' ? 'eg' : 'ar') : b
}

/**
 * Why he can't be heard when it isn't his words: [our service is out of credit, their own credit is]. "Say it again" would
 * be wrong then (Menawer, 2026-12-13: Voice asked him to repeat himself for an hour while OpenAI's credit was empty).
 */
const CANT_HEAR: Record<string, [string, string]> = {
  en: ["My voice service isn't working right now. It's on our side, nothing you did. You can still type to me in Chat.", "Your voice credit has run out, so I can't hear you. You can still type to me in Chat."],
  gulf: ['خدمة الصوت عندنا واقفة الحين، مو منك. تقدر تكتب لي في الدردشة.', 'رصيد الصوت خلص، فما أقدر أسمعك. تقدر تكتب لي في الدردشة.'],
  ar: ['خدمة الصوت عندنا متوقفة حالياً، المشكلة ليست منك. يمكنك أن تكتب لي في الدردشة.', 'انتهى رصيد الصوت، فلا أستطيع سماعك. يمكنك أن تكتب لي في الدردشة.'],
  eg: ['خدمة الصوت عندنا واقفة دلوقتي، المشكلة مش منك. ممكن تكتب لي في الشات.', 'رصيد الصوت خلص، فمش قادر أسمعك. ممكن تكتب لي في الشات.'],
  fr: ["Mon service vocal ne marche pas pour le moment. Ça vient de chez nous, pas de toi. Tu peux m'écrire dans le Chat.", "Ton crédit vocal est épuisé, je ne peux pas t'entendre. Tu peux m'écrire dans le Chat."],
  es: ['Mi servicio de voz no funciona ahora mismo. Es cosa nuestra, no tuya. Puedes escribirme en el Chat.', 'Se te ha acabado el crédito de voz y no puedo oírte. Puedes escribirme en el Chat.'],
  de: ['Mein Sprachdienst funktioniert gerade nicht. Das liegt an uns, nicht an dir. Du kannst mir im Chat schreiben.', 'Dein Sprachguthaben ist aufgebraucht, ich kann dich nicht hören. Du kannst mir im Chat schreiben.'],
  it: ['Il mio servizio vocale non funziona in questo momento. Dipende da noi, non da te. Puoi scrivermi nella Chat.', 'Il tuo credito vocale è finito e non posso sentirti. Puoi scrivermi nella Chat.'],
  pt: ['Meu serviço de voz não está funcionando agora. O problema é nosso, não seu. Você pode me escrever no Chat.', 'Seu crédito de voz acabou e não consigo ouvir você. Você pode me escrever no Chat.'],
  tr: ["Ses hizmetim şu anda çalışmıyor. Sorun bizde, sende değil. Bana Sohbet'ten yazabilirsin.", "Ses kredin bitti, seni duyamıyorum. Bana Sohbet'ten yazabilirsin."],
  ru: ['Голосовой сервис сейчас не работает. Это у нас, не у тебя. Можешь написать мне в чате.', 'Голосовой баланс закончился, я тебя не слышу. Можешь написать мне в чате.'],
  hi: ['मेरी आवाज़ सेवा अभी काम नहीं कर रही। समस्या हमारी तरफ़ से है, आपकी नहीं। आप मुझे चैट में लिख सकते हैं।', 'आपका वॉइस क्रेडिट ख़त्म हो गया है, इसलिए मैं आपको सुन नहीं पा रहा। आप मुझे चैट में लिख सकते हैं।'],
  ur: ['میری آواز کی سروس ابھی کام نہیں کر رہی۔ مسئلہ ہماری طرف سے ہے، آپ کی نہیں۔ آپ مجھے چیٹ میں لکھ سکتے ہیں۔', 'آپ کا وائس کریڈٹ ختم ہو گیا ہے، اس لیے میں آپ کو سن نہیں سکتا۔ آپ مجھے چیٹ میں لکھ سکتے ہیں۔'],
}
export type NoCredit = 'service' | 'own'
/** What the phone says aloud (`say`) and what the app writes (`error`) when credit is the reason. On his own bridge the service's credit is his OpenAI account. */
export function noCreditWords(whose: NoCredit): { say: string; error: string } {
  const i = whose === 'service' ? 0 : 1
  if (isOwner())
    return whose === 'service'
      ? { say: 'رصيد OpenAI خلص، فما أقدر أسمعك. زيد الرصيد وأرجع أسمعك بروحي.', error: "OpenAI credit has run out, so Voice can't hear you. Add credit at platform.openai.com, under Settings › Billing." }
      : { say: CANT_HEAR.gulf[1], error: CANT_HEAR.en[1] }
  return { say: (CANT_HEAR[wordsFor(languages()[0] ?? 'en-US')] ?? CANT_HEAR.en)[i], error: CANT_HEAR.en[i] }
}

/** The first hello, before the questions were answered: it asks the first one. */
export const FIRST_HELLO = "Hi, I'm Underboss. Before we start, can I ask you a few quick questions? First, what should I call you?"

/**
 * What the phone says by itself in a Voice conversation: its hello, and "say that again". In their main language;
 * `key` changes with it, so the phone makes the recordings again. null on his own bridge (the app has his).
 */
export function phoneWords(): { key: string; hello: string[]; again: string; languages: string } | null {
  if (isOwner()) return null
  const main = languages()[0] ?? 'en-US'
  const says = SAYS[wordsFor(main)] ?? SAYS.en
  return { key: main, hello: needsInterview() ? [FIRST_HELLO] : says.hello, again: says.again, languages: languageNames() }
}

// ---- What the prompts say ----------------------------------------------------------------------------------------

/** `__LANGUAGE__` in the coordinator's instructions (the customer copy; bin/publish-plugin.mjs puts it there). */
export function writingRule(): string {
  const l = languages()
  const tail = 'Session updates and late answers follow the same rule, even though sessions write in English, so a reply never switches language on them. Keep technical terms and session names as they are.'
  if (!l.length) return `- **Language: reply in the language of their latest message**, English when that isn't clear. Never in a language they haven't used. ${tail}`
  if (l.length === 1) return `- **Language: always reply in ${languageName(l[0])}**, never in another language. ${tail}`
  return (
    `- **Language: they speak ${languageNames()}.** Reply in the one their latest message is mostly in (a few terms from another language don't count), and never in any other. ` +
    (speaks('ar') ? `Arabic the way it is spoken (${languageName(l.find((c) => base(c) === 'ar')!)}), not stiff Standard Arabic. ` : '') +
    'Live requests arrive in English text: a tag such as `[speaking Arabic]` says what they really spoke. ' +
    tail
  )
}

/** `__LANGUAGE__` in the Live call's instructions. */
export function speakingRule(): string {
  const l = languages()
  if (!l.length)
    return 'Language: English until they speak another language, then that one, and stay in it until they switch. Speak each like a native speaker, English with a natural American accent; never mix in a word or an accent from another language. Keep technical terms and session names in English.'
  const how = l.map((c) => (base(c) === 'ar' ? `${languageName(c)}: the everyday spoken kind, never Standard Arabic or another dialect.` : accent(c).replace(/^Speaks /, '').replace(/^./, (x) => x.toUpperCase()))).join(' ')
  if (l.length === 1) return `Language: **only ${languageName(l[0])}**, never another language or accent, not even one word. ${how} Keep technical terms and session names in English.`
  return `Language: **only ${languageNames()}**, never another language or accent, not even one word. ${languageName(l[0])} by default; answer in the one they are speaking and switch back when they do. ${how} Keep technical terms and session names in English.`
}

/**
 * `__ABOUT__` in the coordinator's instructions: the three facts, or the first-time questions. Menawer: "it shouldn't be
 * too much, so it doesn't bombard the voice coordinator".
 */
export function aboutThem(tool: string): string {
  const p = profile()
  const change = `When they tell you to call them something else, that they speak another language, or correct a fact here, save it (only what changed) with \`node ${tool} save …\` as below and say so in a few words.`
  const how =
    `\`node ${tool} save --name "<what to call them>" --languages <codes> --background "<under 12 words>"\` (Bash). ` +
    'Codes are language-COUNTRY, the one they use most first: `en-US`, `ar-KW`, `hi-IN`, `pt-BR`. For Arabic take the country from what they said or how they write; ' +
    `their computer is set to ${here() || 'an unknown time zone'}.`
  // Cut off half-way (the call dropped after the name): only what's still missing is asked.
  const left = [!p?.name && '**what to call them**', !p?.languages.length && '**which languages they speak or understand**', !p?.background && '**what they do** (their background, only to know how technical to be)'].filter(Boolean) as string[]
  if (left.length && !p?.skipped)
    return [
      '## First meeting',
      '',
      p
        ? `You asked this person a few short questions when you first met${p.name ? ` (call them ${p.name})` : ''}${p.languages.length ? `; they speak ${languageNames()}` : ''}. Still to ask, one at a time, if you haven't in this conversation: ${listed(left)}.`
        : `You don't know this person yet, so before anything else you ask three short questions, one at a time: ${listed(left)}. Their app opens by saying: "${FIRST_HELLO}" So their first words are usually the answer to the first one; if they only said hello or yes, ask it.`,
      '- Use `state=question target=none`. One short sentence per question, warm, no lists. If one answer covers several, skip those. Never ask anything else about them, and never ask one twice.',
      `- Save each answer as you get it (only what you learned): ${how}`,
      '- After the last one use their name, say in one sentence that you can now check on their Claude chats, pass on messages and set reminders, and ask what they need first.',
      "- If they ask for something instead of answering, do that first, then ask the next question at the end of your reply. If they don't want the questions, or ignored one twice, run " + `\`node ${tool} skip\` and don't bring it up again.`,
      "- A session's update during this is passed on as usual.",
    ].join('\n')
  const facts = [p?.name && `Call them ${p.name}.`, p?.languages.length && `They speak ${languageNames()}.`, p?.background && `Background: ${p.background.replace(/\.$/, '')}.`].filter(Boolean)
  return `## Who you talk to\n\n${facts.length ? `${facts.join(' ')} ` : ''}Match how technical you are to that. ${change} ${how}`
}
