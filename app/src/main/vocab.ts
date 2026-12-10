import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Meeting } from './store'

/**
 * The words a meeting's transcript is likely to get wrong: the names of the people in it and of their companies
 * (from their email addresses), which speech to text can mishear as a similar word.
 * Whisper gets them as its prompt, and the notes and answers are told how they are spelled.
 */
export type MeetingWords = { title: string; names: string[]; companies: string[]; /** the person's own list from Settings, spelled as they typed it */ jargon?: string[] }

/** mail providers: their address says nothing about anyone's company */
const PROVIDERS = new Set(['gmail', 'googlemail', 'outlook', 'hotmail', 'live', 'msn', 'yahoo', 'ymail', 'icloud', 'me', 'mac', 'aol', 'proton', 'protonmail', 'pm', 'gmx', 'yandex', 'mail', 'fastmail', 'hey', 'zoho', 'qq', '163', '126', 'comcast', 'att', 'verizon'])

/** the second-level labels under a country domain (co.uk, com.au) */
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'ac', 'gov', 'edu', 'ne', 'or', 'go', 'gob', 'nom'])

/** The company in a work address (person@company.example: Company); null for mail providers and names too short to be sure of */
export function companyOf(email: string): string | null {
  const host = email.split('@')[1]?.toLowerCase().trim()
  const labels = host?.split('.').filter(Boolean) ?? []
  if (labels.length < 2) return null
  const tld = labels.pop()!
  // co.uk, com.au: the second-level part is not the name
  if (tld.length === 2 && labels.length > 1 && SECOND_LEVEL.has(labels.at(-1)!)) labels.pop()
  const name = labels.at(-1)!
  const parts = name.split('-')
  if (PROVIDERS.has(name) || parts.some((p) => !/^[a-z][a-z0-9]+$/.test(p)) || name.length < 3) return null
  return parts.map((p) => p[0].toUpperCase() + p.slice(1)).join('-')
}

/** the person using Yogurt: their name, and their own addresses as the calendar shows them on invites */
let ownerName = () => ''
const ownEmails = new Set<string>()
export const setOwnerName = (f: () => string): void => { ownerName = f }
export function noteOwnEmail(email: string | null | undefined): void { if (email?.includes('@')) ownEmails.add(email.toLowerCase()) }
/** the person's jargon (Settings → Language), read each time so a change counts from the next line on */
let jargonOf = (): string[] => []
export const setJargon = (f: () => string[]): void => { jargonOf = f }
/** for tests */
export const forgetOwnEmails = (): void => ownEmails.clear()

const unique = (xs: string[]) => {
  const seen = new Set<string>()
  return xs.map((x) => x.trim()).filter((x) => x && !seen.has(x.toLowerCase()) && seen.add(x.toLowerCase()))
}

/** A title from the calendar or the person is kept; one made from the transcript may have the misheard word in it */
export function meetingWords(m: Pick<Meeting, 'title' | 'titleSource' | 'attendees'>, lines: ReadonlyArray<{ speaker?: string | null }> = []): MeetingWords {
  // the names the call app showed talking are people in it too, whether or not they were invited
  const heard = lines.map((l) => l.speaker ?? '').filter((s) => s && s !== 'me' && looksLikeName(s))
  const names = unique([...m.attendees.map((a) => a.name).filter((n) => !n.includes('@')), ownerName(), ...heard])
  const emails = [...m.attendees.map((a) => a.email ?? (a.name.includes('@') ? a.name : '')), ...ownEmails]
  const companies = unique(emails.filter(Boolean).map((e) => companyOf(e) ?? ''))
  const title = m.titleSource === 'calendar' || m.titleSource === 'user' ? m.title.trim() : ''
  const jargon = unique(jargonOf())
  return { title, names, companies, ...(jargon.length ? { jargon } : {}) }
}

const and = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)

/** whisper reads at most about 220 tokens of prompt */
const PROMPT_CHARS = 500

/**
 * Sentences give the speech model context that a bare word list does not. Empty when there is nothing to say.
 */
export function whisperPrompt(w: MeetingWords): string {
  let title = w.title.slice(0, 150).replace(/[.\s]+$/, '')
  let names = w.names.slice(0, 12)
  let companies = w.companies.slice(0, 4)
  // the person's own words are the surest: said once already in the people, not again; trimmed last
  const said = new Set([...names, ...companies].map((x) => x.toLowerCase()))
  let jargon = (w.jargon ?? []).filter((x) => !said.has(x.toLowerCase()))
  const build = () => {
    const who = names.length ? `With ${and(names)}${companies.length ? ` of ${and(companies)}` : ''}.` : companies.length ? `At ${and(companies)}.` : ''
    return [title && `${title}.`, who, jargon.length ? `We talk about ${and(jargon)}.` : ''].filter(Boolean).join(' ')
  }
  while (build().length > PROMPT_CHARS && names.length) names = names.slice(0, -1)
  while (build().length > PROMPT_CHARS && companies.length) companies = companies.slice(0, -1)
  if (build().length > PROMPT_CHARS) title = ''
  while (build().length > PROMPT_CHARS && jargon.length) jargon = jargon.slice(0, -1)
  return build()
}

/** a rule for the notes and answers; empty when there is nothing to spell */
export function spellingLine(w: MeetingWords): string {
  const words = unique([...(w.jargon ?? []), ...w.companies, ...w.names])
  return words.length ? `- Spelling: the transcript was typed by speech to text, which mishears names. These are spelled right: ${words.join(', ')}. Wherever the transcript has a word that sounds like one of them, write it as spelled here.` : ''
}

/** edits between two words, a swap of neighbours counting as one; anything over 2 is 3, found early */
function distance(a: string, b: string): number {
  let prev2: number[] = [], prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], prev2[j - 2] + 1)
    }
    if (Math.min(...row) > 2) return 3
    prev2 = prev
    prev = row
  }
  return Math.min(prev[b.length], 3)
}

/**
 * Where the word list is: the Mac's own; on Windows and Linux the same list (Webster's 2nd, public domain, fetched by
 * scripts/native.mjs into resources/dict) next to the app, then a Linux computer's own
 */
export function dictionaryFiles(platform: string, resourcesPath: string | undefined): string[] {
  if (platform === 'darwin') return ['/usr/share/dict/words']
  return [
    ...(resourcesPath ? [join(resourcesPath, 'dict', 'words')] : []),
    join(__dirname, '../../resources/dict/words'),
    ...(platform === 'linux' ? ['/usr/share/dict/words'] : []),
  ]
}
let dictionary: Set<string> | undefined
/** the word list; without one every name counts as a word, so lowercase words are never changed */
function isWord(w: string): boolean {
  if (!dictionary) {
    dictionary = new Set()
    for (const f of dictionaryFiles(process.platform, process.resourcesPath)) {
      try { dictionary = new Set(readFileSync(f, 'utf8').toLowerCase().split(/\r?\n/)); break } catch { /* the next one */ }
    }
  }
  return !dictionary.size || dictionary.has(w.toLowerCase())
}

/** shorter words are too often an everyday word one letter off a name */
const MIN_RESPELL = 5

/**
 * How a word sounds, roughly: letters that sound alike made the same (d and t too, often misheard for each other)
 * and every run of vowels one vowel, so "Kaylynn" and "Kaylin", or "Brookes" and "Brooks", sound the same.
 */
function soundOf(word: string): string {
  return word.toLowerCase().normalize('NFD').replace(/[^a-z]/g, '')
    .replace(/^([kgp])n/, 'n').replace(/^wr/, 'r').replace(/ph/g, 'f').replace(/ck/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k')
    .replace(/x/g, 'ks').replace(/z/g, 's').replace(/d/g, 't').replace(/(?<=[^aeiouy])h|h(?![aeiouy])/g, '').replace(/(?<=[^aeiouy])es$|(?<=[^aeiouy])e$/, '')
    .replace(/(.)\1+/g, '$1').replace(/[aeiouy]+/g, 'a')
}

/** where a term came from; a person's name or a word of the title is taken only for a word heard capitalised */
type Source = 'name' | 'title' | 'jargon' | 'company'
type Term = { spelled: string; key: string; sound: string; from: Source; proper: boolean; acronym: boolean; everyday: boolean }
const letters = (s: string) => s.toLowerCase().normalize('NFD').replace(/[^\p{L}]/gu, '')
const isAcronym = (t: string) => /^[A-Z]{2,6}s?$/.test(t)

/** a word, or a word with an ending no dictionary lists ("topics", "synced") */
const everydayWord = (w: string) => isWord(w) || [/s$/, /es$/, /ed$/, /d$/, /ing$/].some((end) => end.test(w) && isWord(w.replace(end, '')))
/** The proper nouns of a title: words no dictionary has ("Zentrik"), and acronyms ("QBR") unless the whole title is in capitals */
const titleTerms = (title: string) => (title.match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => !/\p{N}/u.test(t)
  && (isAcronym(t) ? /\p{Ll}/u.test(title) && !isWord(t) : /^\p{Lu}/u.test(t) && t.length >= MIN_RESPELL - 1 && !everydayWord(t)))
/** a call app can list a notice as a person ("Waiting room (1)", "People panel is open"): not a name to spell */
const looksLikeName = (n: string) => !/[\p{N}():/@]/u.test(n) && n.split(/\s+/).every((x) => /^\p{Lu}/u.test(x) || x.length <= 3)

/** the last meeting's terms: a transcript is respelled line by line with the same words */
let lastTerms: { of: string; terms: Term[] } | undefined
function termsOf(w: MeetingWords): Term[] {
  const of = JSON.stringify(w)
  if (lastTerms?.of !== of) lastTerms = { of, terms: findTerms(w) }
  return lastTerms.terms
}

function findTerms(w: MeetingWords): Term[] {
  const term = (spelled: string, from: Source): Term => ({ spelled, key: letters(spelled), sound: soundOf(spelled), from, proper: from === 'name' || from === 'title', acronym: isAcronym(spelled), everyday: isWord(spelled.replace(/\s+/g, '')) })
  // a person's names one by one; a term of several words (a brand, "Acme Rocketry") whole and word by word
  const whole = (xs: string[], from: Source) => xs.filter((x) => !/\p{N}/u.test(x)).flatMap((x) => (/\s/.test(x) ? [x, ...x.split(/\s+/)] : [x])).map((x) => term(x, from))
  const people = w.names.filter(looksLikeName).flatMap((n) => n.split(/\s+/)).map((x) => term(x, 'name'))
  const seen = new Set<string>()
  return [...whole(w.jargon ?? [], 'jargon'), ...whole(w.companies, 'company'), ...people, ...titleTerms(w.title).map((x) => term(x, 'title'))]
    .filter((t) => (t.acronym || t.key.length >= MIN_RESPELL - 1) && !seen.has(t.key) && seen.add(t.key))
}

/**
 * How near a heard span is to a term: 0 the same letters, 1 one letter off, 2 sounds the same and two letters off or
 * cut short by a letter or two ("Frigad" for Frigade); null not near
 */
function nearness(heard: string, sound: () => string, t: Term): number | null {
  if (heard === t.key) return 0
  if (t.acronym) return null
  if (heard.length >= MIN_RESPELL && t.key.length - heard.length <= 2 && t.key.startsWith(heard) && !isWord(heard)) return t.key.length - heard.length
  const d = Math.abs(heard.length - t.key.length) <= 2 ? distance(heard, t.key) : 9
  if (d === 1 && t.key.length >= MIN_RESPELL) return 1
  if (d <= 2 && sound() === t.sound && (d === 1 || (d === 2 && t.key.length >= 6))) return d
  // a short name heard as a longer one it starts like ("Ronald" for Ron); only for a capitalised word no dictionary has
  if (t.from === 'name' && d === 2 && heard.length === t.key.length + 1 && heard.slice(0, 3) === t.key.slice(0, 3) && !isWord(heard)) return 2
  return null
}

/**
 * Speech to text can substitute a familiar word for an unfamiliar name, or hear one as two ("Kay Lynn" for Kaylin):
 * a span of one or two words that is a name or term of the meeting, one letter off it or sounding like it, takes its
 * spelling. Guards keep ordinary speech as it was: a lowercase word is never taken for a person, an everyday word
 * only for a term no dictionary has, an all-capitals word only for the same acronym, nothing next to a number or
 * inside a word, and nothing at all when two terms fit equally well.
 */
export function respell(text: string, w: MeetingWords): string {
  let out = text
  for (const e of respellEdits(text, w).reverse()) out = out.slice(0, e.at) + e.to + out.slice(e.end)
  return out
}

/** the changes respell makes, in order, each with where its spelling came from */
export function respellEdits(text: string, w: MeetingWords): Array<{ at: number; end: number; to: string; from: Source }> {
  const terms = termsOf(w)
  if (!terms.length) return []
  const keys = new Set(terms.map((t) => t.key))
  const toks = [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ at: m.index!, end: m.index! + m[0].length, s: m[0] }))
  const nearNumber = (i: number) => [toks[i - 1], toks[i + 1]].some((n, k) => n && /\p{N}/u.test(n.s) && /^[-.]?$/.test(k ? text.slice(toks[i].end, n.at) : text.slice(n.end, toks[i].at)))
  // a web address or an email: its parts are not words
  const inAddress = (i: number) => /[@/_]$|\p{L}\.$/u.test(text.slice(Math.max(0, toks[i].at - 2), toks[i].at)) || /^([@/_]|\.\p{L})/u.test(text.slice(toks[i].end, toks[i].end + 2))
  const sentenceStart = (i: number) => i === 0 || /[.!?]["')\]]?\s+$/u.test(text.slice(toks[i - 1].end, toks[i].at))
  const edits: ReturnType<typeof respellEdits> = []
  for (let i = 0; i < toks.length; i++) {
    for (const n of [3, 2, 1]) {
      const span = toks.slice(i, i + n)
      if (span.length < n || (n === 3 && span.some((t) => t.s.length > 1))) continue
      if (span.some((t, k) => /\p{N}/u.test(t.s) || nearNumber(i + k) || inAddress(i + k) || (k > 0 && !/^[ -]$/.test(text.slice(span[k - 1].end, t.at))))) continue
      const heard = letters(span.map((t) => t.s).join(''))
      let heardSound: string | undefined
      const sound = () => (heardSound ??= soundOf(heard))
      const shown = text.slice(span[0].at, span.at(-1)!.end)
      // a word starting a sentence has its capital from the sentence, not from being a name
      const capital = span.every((t, k) => /^\p{Lu}/u.test(t.s) && !(k === 0 && sentenceStart(i) && isWord(t.s)))
      // lowercase words are joined only into a term with exactly their letters
      if (n > 1 && !capital && !keys.has(heard)) continue
      const caps = n === 1 && /^\p{Lu}{2,}$/u.test(shown)
      const everyday = span.every((t) => isWord(t.s))
      const fits = terms.flatMap((t) => {
        const d = nearness(heard, sound, t)
        if (d === null) return []
        // several words joined only when they are that term's letters, or all capitalised and near it; an acronym's
        // letters may be heard one by one
        if (n > 1 && !capital && (d > 0 || (everyday && !/^[\p{L}-]+$/u.test(shown)))) return []
        // everyday words joined into a title's word ("Stand Up" for Standup) only change how it looks
        if (n > 1 && d === 0 && everyday && t.from === 'title') return []
        // a company from an email address has lost its spaces ("Acmerocketry"): words near it are not joined into it
        if (n > 1 && d > 0 && t.from === 'company') return []
        // a line can end mid-word, its next line starting with the rest ("Zentr" then "ik"): a term cut short is finished
        // only when the line goes on after it
        if (d > 0 && t.key.startsWith(heard) && !text.slice(span.at(-1)!.end).trim()) return []
        if (n > 2 && !(t.acronym && span.every((x) => x.s.length === 1))) return []
        if (caps && !t.acronym) return []
        // an everyday word only when capitalised mid-sentence, and then not for a name that is an everyday word too
        if (d > 0 && (everyday || isWord(heard)) && (!capital || (t.everyday && (t.proper || d > 1)) || t.key.length < MIN_RESPELL + d - 1)) return []
        if (!capital && !/^\p{Lu}/u.test(shown) && (t.proper || (t.everyday && d > 0) || (everyday && t.everyday))) return []
        if (d > 0 && t.proper && !capital) return []
        return [{ t, d }]
      })
      if (!fits.length) continue
      const best = Math.min(...fits.map((f) => f.d))
      const top = [...new Set(fits.filter((f) => f.d === best).map((f) => f.t.spelled))]
      // two terms equally near: better to leave the word as heard
      if (top.length > 1) { i += n - 1; break }
      const to = keepCapital(top[0], /^\p{Lu}/u.test(shown))
      if (to !== shown) edits.push({ at: span[0].at, end: span.at(-1)!.end, to, from: fits.find((f) => f.t.spelled === top[0])!.t.from })
      i += n - 1
      break
    }
  }
  return edits
}

/** a term the person typed all in lowercase keeps the capital a sentence gave it */
const keepCapital = (t: string, capital: boolean) => (capital && t === t.toLowerCase() ? t[0].toUpperCase() + t.slice(1) : t)
