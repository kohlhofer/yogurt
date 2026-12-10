import { PALETTE_MEETINGS } from '../../shared/searchQuery'
import type { SearchPersonMatch } from '../../shared/searchPeople'
type Command = { id?: string; label: string; group: string; synonyms?: string[]; query?: string }
type Meeting = { meetingId?: string; confident?: boolean }
/** Equal matches: the one with the most meetings first, then the one with the latest meeting. */
export const byMeetings = (a: { count: number; latestAt?: number }, b: { count: number; latestAt?: number }) => b.count - a.count || (b.latestAt ?? 0) - (a.latestAt ?? 0)

const normalize = (text: string) => text.trim().toLocaleLowerCase().replace(/\s+/g, ' ')
const words = (text: string) => text.split(/[^\p{L}\p{N}]+/u)

/** Exact label > label prefix > word start > group/synonym > substring. */
export function scoreCommand(command: Command, query: string): number {
  const q = normalize(query), label = normalize(command.label)
  // A parsed date matches its original query, even when its formatted label uses different words.
  if (command.query !== undefined) return q && normalize(command.query) === q ? 5 : 0
  if (!q) return 0
  if (label === q) return 5
  if (label.startsWith(q)) return 4
  const aliases = [command.group, ...(command.synonyms ?? [])].map(normalize)
  return Math.min(...q.split(' ').map((word) => {
    if (words(label).some((part) => part.startsWith(word))) return 3
    if (aliases.some((alias) => alias.startsWith(word) || words(alias).some((part) => part.startsWith(word)))) return 2
    return [label, ...aliases].some((text) => text.includes(word)) ? 1 : 0
  }))
}

export function isSearchQuestion(query: string): boolean {
  const text = query.trim()
  return /[?？؟]$/.test(text) || /^(who|what|when|where|why|how|did|do|does|is|are|can|could|would|should|was|were|will|have|has)\b/i.test(text)
}

export function searchPalette<C extends Command, M extends Meeting, P extends SearchPersonMatch = SearchPersonMatch>(
  commands: C[], meetings: M[], query: string, askQuery = query, people: P[] = [], filtered = false, defaults: C[] = [],
) {
  const ranked = query.trim() ? commands.filter(c => !filtered || c.query !== undefined)
    .map(command => ({ command, score: scoreCommand(command, query) }))
    .filter(c => c.score > 0).sort((a, b) => b.score - a.score) : []
  const actions = ranked.filter(c => !c.command.id?.startsWith('folder-'))
  const named = actions.filter(c => c.score >= 3)
  const first = query.trim() ? (named.length ? named : actions).map(c => c.command) : defaults
  const folders = ranked.filter(c => c.command.id?.startsWith('folder-')).slice(0, 3)
  const rows = [
    ...(isSearchQuestion(askQuery) ? [{ kind: 'ask' as const, query: askQuery.trim() }] : []),
    ...first.slice(0, 3).map(command => ({ kind: 'command' as const, command })),
    ...people.slice(0, 3).map(person => ({ kind: 'person' as const, ...person })),
    ...folders.map(({ command }) => ({ kind: 'command' as const, command })),
    ...meetings.slice(0, query.trim() ? PALETTE_MEETINGS : 3).map(meeting => ({ kind: 'meeting' as const, meeting })),
  ]
  return { rows, active: 0 }
}
