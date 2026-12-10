import { describe, expect, it } from 'vitest'
import { byMeetings, scoreCommand, searchPalette } from '../src/renderer/src/searchRanking'
import { openStore, type Person } from '../src/main/store'
import { searchPeopleIndex } from '../src/main/people'
import { matchSearchPeople } from '../src/shared/searchPeople'

const commands = [
  { label: 'Settings', group: 'Go to', synonyms: ['preferences', 'prefs'] },
  { label: 'Trash', group: 'Go to' },
  { label: 'Keyboard shortcuts', group: 'Go to' },
  { label: 'Dark theme', group: 'Appearance', synonyms: ['theme', 'appearance', 'mode', 'dark'] },
  { label: 'Light theme', group: 'Appearance', synonyms: ['theme', 'appearance', 'mode', 'light'] },
  { label: 'Match my system', group: 'Appearance', synonyms: ['theme', 'appearance', 'mode', 'system'] },
  { label: 'Open at login', group: 'Settings' },
  { id: 'folder-planning', label: 'Dark planning', group: 'Folders' },
]
const labels = (query: string, source = commands) => searchPalette(source, [{ meetingId: 'meeting' }], query).rows
  .map(row => row.kind === 'command' ? row.command.label : row.kind === 'meeting' && row.meeting.meetingId)

describe('command scoring', () => {
  it('ranks exact labels, prefixes, word starts, aliases, then substrings', () => {
    const scores = ['dark theme', 'dark', 'theme', 'mode', 'ark'].map((q) => scoreCommand(commands[3], q))
    expect(scores).toEqual([5, 4, 3, 2, 1])
    expect(scoreCommand(commands[3], 'appearance')).toBe(2)
    expect(scoreCommand(commands[0], 'prefs')).toBe(2)
    expect(scoreCommand(commands[0], 'preferences')).toBe(2)
    expect(scoreCommand(commands[0], 'budget review')).toBe(0)
  })

  it('normalizes case and whitespace and requires every query word to match', () => {
    expect(scoreCommand(commands[3], '  DARK   THEME  ')).toBe(5)
    expect(scoreCommand(commands[3], 'theme dark')).toBe(3)
    expect(scoreCommand(commands[3], 'dark mode')).toBe(2)
    expect(scoreCommand(commands[3], 'dark budget')).toBe(0)
    expect(scoreCommand(commands[3], '(.*)')).toBe(0)
  })

  it('matches localized labels and groups, with English synonyms as a bonus', () => {
    const command = { label: 'Thème sombre', group: 'Apparence', synonyms: ['dark', 'mode'] }
    expect(scoreCommand(command, 'thème')).toBe(4)
    expect(scoreCommand(command, 'sombre')).toBe(3)
    expect(scoreCommand(command, 'apparence')).toBe(2)
    expect(scoreCommand(command, 'dark')).toBe(2)
    expect(scoreCommand({ label: '深色主题', group: '外观' }, '深色')).toBe(4)
  })
})

describe('search ordering', () => {
  it.each([
    ['dark', ['Dark theme', 'Dark planning', 'meeting']],
    ['light', ['Light theme', 'meeting']],
    ['set', ['Settings', 'meeting']],
    ['trash', ['Trash', 'meeting']],
    ['short', ['Keyboard shortcuts', 'meeting']],
    ['budget review', ['meeting']],
    ['theme', ['Dark theme', 'Light theme', 'meeting']],
    ['mode', ['Dark theme', 'Light theme', 'Match my system', 'meeting']],
    ['appearance', ['Dark theme', 'Light theme', 'Match my system', 'meeting']],
    ['prefs', ['Settings', 'meeting']],
    ['ark', ['Dark theme', 'Dark planning', 'meeting']],
  ])('orders commands and meetings for %s', (query, expected) => {
    expect(labels(query)).toEqual(expected)
  })

  it('keeps the empty-query order, including whitespace-only queries', () => {
    for (const query of ['', '   ']) expect(searchPalette(commands, ['1', '2', '3', '4'].map(meetingId => ({ meetingId })), query).rows.map(r => r.kind === 'meeting' && r.meeting.meetingId)).toEqual(['1', '2', '3'])
  })

  it('caps matching folders in stable order without reordering the source', () => {
    const folders = Array.from({ length: 6 }, (_, i) => ({ id: `folder-${i}`, label: `Plan ${i}`, group: 'Folders' }))
    expect(labels('plan', folders)).toEqual(['Plan 0', 'Plan 1', 'Plan 2', 'meeting'])
    expect(folders.map((f) => f.label)).toEqual(['Plan 0', 'Plan 1', 'Plan 2', 'Plan 3', 'Plan 4', 'Plan 5'])
  })

  it('preserves meeting order and shows commands when there are no meetings', () => {
    const meetings = [{ meetingId: 'recent' }, { meetingId: 'older' }]
    expect(searchPalette(commands, meetings, 'ark').rows.slice(-2)).toEqual(meetings.map(meeting => ({ kind: 'meeting', meeting })))
    expect(searchPalette(commands, [], 'prefs').rows).toEqual([{ kind: 'command', command: commands[0] }])
    expect(searchPalette(commands, [], 'unknown').rows).toEqual([])
  })
})


describe('Ask in the command palette', () => {
  const meeting = { title: 'Budget review', confident: true }
  it('groups meeting and command matches and selects the strongest intent', () => {
    const command = searchPalette(commands, [meeting], 'dark')
    expect(command.rows.map(r => r.kind)).toEqual(['command', 'command', 'meeting'])
    expect(command.rows[command.active]).toEqual({ kind: 'command', command: commands[3] })
    expect(searchPalette(commands, [meeting], 'dark', ' dark ').active).toBe(command.active)
    const found = searchPalette(commands, [meeting], 'budget')
    expect(found.rows[0].kind).toBe('meeting')
    expect(found.rows[found.active]).toEqual({ kind: 'meeting', meeting })
  })
  it.each(['Budget review?', 'who', 'what', 'when', 'where', 'why', 'how', 'did', 'does', 'is', 'are', 'can', 'should'])('selects Ask for a question starting with %s', query => {
    const palette = searchPalette(commands, [meeting], query)
    expect(palette.active).toBe(0)
    expect(palette.rows[0]).toEqual({ kind: 'ask', query })
  })
  it('uses word boundaries for question words', () => {
    const palette = searchPalette(commands, [meeting], 'island')
    expect(palette.rows[palette.active].kind).toBe('meeting')
  })
  it('leaves unmatched searches empty and keeps weak matches selectable', () => {
    expect(searchPalette(commands, [], 'unfindable')).toEqual({ rows: [], active: 0 })
    expect(searchPalette(commands, [{ confident: false }], 'budget').active).toBe(0)
    expect(searchPalette(commands, [], 'prefs').active).toBe(0)
  })
  it('keeps empty-query behavior and shows the latest question while results settle', () => {
    expect(searchPalette(commands, [meeting], '   ').rows[0]).toEqual({ kind: 'meeting', meeting })
    const pending = searchPalette(commands, [meeting], '', 'new question?')
    expect(pending.rows[0]).toEqual({ kind: 'ask', query: 'new question?' })
    expect(pending.active).toBe(0)
  })
})


it('keeps a strong selection through pending keystrokes, while questions stay on Ask', () => {
  const meeting = { confident: true }
  for (const [settled, typed] of [['t', 'th'], ['th', 'the'], ['the', 'them'], ['them', 'theme'], ['theme', 'them']]) {
    const before = searchPalette(commands, [meeting], settled)
    const pending = searchPalette(commands, [meeting], settled, typed)
    expect(pending.rows[pending.active]).toEqual(before.rows[before.active])
  }
  expect(searchPalette(commands, [meeting], 'theme', 'what is theme').active).toBe(0)
  expect(searchPalette(commands, [meeting], 'what is', 'what is next').active).toBe(0)
})

it('lists a matching person above the meetings, however many meetings match', () => {
  const choice = { person: { name: 'Riley Example', email: 'riley@example.test' }, start: 0, end: 3 }
  const many = Array.from({ length: 30 }, (_, i) => ({ meetingId: `m${i}` }))
  const result = searchPalette(commands, many, 'Ril', 'Ril', [choice])
  expect(result.rows[0]).toEqual({ kind: 'person', ...choice })
  expect(result.rows.slice(1)).toEqual(many.slice(0, 5).map(meeting => ({ kind: 'meeting', meeting })))
})

it('offers people as choices without turning partial names into filters', () => {
  const choice = { person: { name: 'Riley Example', email: 'riley@example.test' }, start: 0, end: 3 }
  const result = searchPalette(commands, [], 'Ril', 'Ril', [choice])
  expect(result.rows.map(r => r.kind)).toEqual(['person'])
  expect(result.rows[0]).toEqual({ kind: 'person', ...choice })
  expect(result.active).toBe(0)
})

describe('default selection settling', () => {
  const meeting = { meetingId: 'planning', confident: true }
  const choose = (query: string, typed = query) => {
    const palette = searchPalette(commands, [meeting], query, typed)
    const row = palette.rows[palette.active]
    return row.kind === 'command' ? row.command.label : row.kind
  }

  it('keeps the displayed choice until the next search settles, then defaults to its first row', () => {
    let completed = ''
    for (const [query, expected] of [
      ['dark', 'Dark theme'], ['light', 'Light theme'], ['set', 'Settings'], ['trash', 'Trash'],
      ['budget review', 'meeting'], ['theme', 'Dark theme'], ['mode', 'Dark theme'], ['', 'meeting'],
    ]) {
      expect(choose(completed, query)).toBe(choose(completed))
      expect(choose(query)).toBe(expected)
      completed = query
    }
  })

  it('gives the named command Return even when the previous query selected a strong meeting', () => {
    expect(choose('budget')).toBe('meeting')
    expect(choose('dark')).toBe('Dark theme')
    expect(choose('dark theme')).toBe('Dark theme')
    expect(choose('what is dark theme?')).toBe('ask')
    expect(choose('   ')).toBe('meeting')
  })

  it('caps the four groups independently, with the default section commands capped too', () => {
    const actions = Array.from({ length: 7 }, (_, i) => ({ id: 'action-' + i, label: 'Plan action ' + i, group: 'Go to' }))
    const folders = actions.map((_, i) => ({ id: 'folder-' + i, label: 'Plan folder ' + i, group: 'Folders' }))
    const people = actions.map((_, i) => ({ person: { name: 'Plan ' + i, email: null }, start: 0, end: 4 }))
    const meetings = actions.map(a => ({ meetingId: a.id }))
    const { rows } = searchPalette([...folders, ...actions], meetings, 'plan', 'plan', people)
    expect(rows.map(r => r.kind === 'command' ? r.command.id : r.kind)).toEqual([
      'action-0', 'action-1', 'action-2', 'person', 'person', 'person', 'folder-0', 'folder-1', 'folder-2',
      'meeting', 'meeting', 'meeting', 'meeting', 'meeting',
    ])
    expect(searchPalette(actions, meetings, '', '', [], false, actions).rows.map(r => r.kind))
      .toEqual(['command', 'command', 'command', 'meeting', 'meeting', 'meeting'])
  })
})

it('offers typed people and folders with the most meetings first, the latest met first among equals', () => {
  const store = openStore(':memory:')
  try {
    const at = (startedAt: number, attendees: Person[]) => store.createMeeting({ title: 'Planning', startedAt, endedAt: startedAt + 1, eventId: null, app: null, attendees, state: 'done' })
    const often = { name: 'Lane Often', email: 'often@example.test' }, lately = { name: 'Lane Lately', email: 'lately@example.test' }, once = { name: 'Lane Once', email: 'once@example.test' }
    const a = at(1, [often]), b = at(2, [often, once]), c = at(3, [lately])
    expect(matchSearchPeople('lane', [...searchPeopleIndex(store.db).meetingCounts.keys()]).suggestions.map(m => m.person)).toEqual([often, lately, once])
    const busy = store.createFolder('Lane busy'), latest = store.createFolder('Lane latest'), quiet = store.createFolder('Lane quiet')
    store.addToFolder(busy.id, a.id); store.addToFolder(busy.id, b.id); store.addToFolder(latest.id, c.id); store.addToFolder(quiet.id, a.id)
    expect(store.folders().sort(byMeetings).map(f => f.name)).toEqual(['Lane busy', 'Lane latest', 'Lane quiet'])
  } finally { store.close() }
})
