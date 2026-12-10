import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openStore, type Person, type Store } from '../src/main/store'
import { searchPeopleIndex } from '../src/main/people'

let store: Store
beforeEach(() => { store = openStore(':memory:') })
afterEach(() => store.close())
const now = new Date(2026, 10, 12, 14)
const at = (day: number, hour = 10) => new Date(2026, 10, day, hour).getTime()
const make = (title: string, day = 10, attendees: string[] = []) => store.createMeeting({
  title, startedAt: at(day), endedAt: at(day, 11), eventId: null, app: null,
  attendees: attendees.map(name => ({ name, email: null })), state: 'done',
})
const transcript = (id: string, text: string, hidden = false) => store.addSegments([
  { meetingId: id, text, hidden, track: 'them', startMs: 0, endMs: 1000, speaker: null },
])
const search = (query: string, folder?: string) => store.search(query, 30, folder, { now, locale: 'en-US' })
const ids = (query: string, folder?: string) => search(query, folder).map(h => h.meetingId)

describe('meeting search', () => {
  it('finds standup nov 10 by local start time, including both day boundaries', () => {
    const first = make('Team standup'), last = make('Team standup'), outside = make('Team standup', 11)
    store.updateMeeting(first.id, { startedAt: at(10, 0) })
    store.updateMeeting(last.id, { startedAt: at(11, 0) - 1 })
    store.updateMeeting(outside.id, { startedAt: at(11, 0) })
    make('Other discussion')
    expect(ids('standup nov 10')).toEqual([last.id, first.id])
    expect(search('standup nov 10').every(h => h.confident)).toBe(true)
  })

  it('finds a first name and combines words across fields and transcript lines', () => {
    const m = make('Planning', 10, ['Robin Sample'])
    const folder = store.createFolder('Launch')
    store.addToFolder(folder.id, m.id)
    store.setNotes(m.id, { mine: 'Budget approved' })
    transcript(m.id, 'Schedule milestones')
    transcript(m.id, 'Assign owners')
    expect(ids('Robin')).toEqual([m.id])
    expect(ids('launch')).toEqual([m.id])
    expect(ids('meeting with robin about planning from the launch on budget and schedule owners')).toEqual([m.id])
    expect(ids('planning missing')).toEqual([])
    expect(search('robin launch')[0].confident).toBe(true)
    expect(search('budget')[0].confident).toBe(false)
  })

  it('matches only the last word as a prefix', () => {
    const m = make('Daily standup', 10, ['Robin Sample'])
    expect(ids('stand')).toEqual([m.id])
    expect(ids('robin stand')).toEqual([m.id])
    expect(ids('rob standup')).toEqual([])
    expect(ids('tand')).toEqual([])
  })

  it('allows a single typo only in title and attendee words of at least five letters', () => {
    const m = make('Standup', 10, ['Robin Sample'])
    const other = make('Other')
    store.setNotes(other.id, { mine: 'Standup' })
    transcript(other.id, 'Standup')
    const folder = store.createFolder('Standup')
    store.addToFolder(folder.id, other.id)
    expect(ids('standap')).toEqual([m.id])
    expect(ids('robim')).toEqual([m.id])
    expect(ids('stendap')).toEqual([])
    const newerTypo = make('Standap', 12)
    expect(ids('standup')).toEqual([m.id, newerTypo.id, other.id])
  })

  it('reads only matching cards with their people, folder color and plain notes preview', () => {
    const kept = make('Planning', 10, ['Ana López'])
    const deleted = make('Other')
    const f = store.createFolder('Design', { color: 'teal', icon: 'folder' })
    store.addToFolder(f.id, kept.id)
    store.setNotes(kept.id, { enhanced: '## Decisions\n- **Ship** on Friday.' })
    store.trashMeeting(deleted.id)
    expect(ids('with Ana nov 10')).toEqual([kept.id])
    expect(store.meetingCards({ ids: [kept.id, deleted.id], limit: 2 })).toMatchObject([
      { id: kept.id, attendees: [{ name: 'Ana López' }], folders: [{ name: 'Design', color: 'teal' }], preview: 'Ship on Friday.' },
    ])
  })

  it('filters yesterday even without other words and returns nothing for a miss', () => {
    const yesterday = make('Planning', 11)
    make('Planning', 12)
    expect(ids('yesterday')).toEqual([yesterday.id])
    expect(ids('planning yesterday')).toEqual([yesterday.id])
    expect(ids('unfindable')).toEqual([])
    expect(ids('meeting with the')).toEqual([])
  })

  it('ranks titles, then attendees, then other matches newest first', () => {
    const title = make('Launch', 1)
    const attendee = make('One', 2, ['Launch'])
    const folderMeeting = make('Two', 3)
    const folder = store.createFolder('Launch')
    store.addToFolder(folder.id, folderMeeting.id)
    const notes = make('Three', 4)
    store.setNotes(notes.id, { mine: 'Launch' })
    const spoken = make('Four', 5)
    transcript(spoken.id, 'Launch')
    expect(ids('launch')).toEqual([title.id, attendee.id, spoken.id, notes.id, folderMeeting.id])
  })

  it('uses recency within each tier even when an older meeting has an exact phrase', () => {
    const phrase = make('Launch planning', 1)
    const separated = make('Planning for launch', 2)
    expect(ids('launch planning')).toEqual([separated.id, phrase.id])
    const notePhrase = make('One', 3), noteSeparated = make('Two', 4)
    store.setNotes(notePhrase.id, { mine: 'Launch planning' })
    store.setNotes(noteSeparated.id, { mine: 'Planning for launch' })
    expect(ids('launch planning')).toEqual([separated.id, phrase.id, noteSeparated.id, notePhrase.id])
  })

  it('requires all words in the title tier and ranks before applying the limit', () => {
    const partial = make('Mango', 12)
    store.setNotes(partial.id, { mine: 'Mango budget' })
    const full = make('Budget for mango', 1)
    const attended = make('Planning', 2, ['Budget Mango'])
    expect(ids('mango budget')).toEqual([full.id, attended.id, partial.id])
    expect(store.search('mango budget', 1).map(h => h.meetingId)).toEqual([full.id])
  })

  it('keeps title and attendee tiers above repeated body mentions with one row per meeting', () => {
    const titleOld = make('Rowan review', 1), titleNew = make('Review with Rowan', 2)
    const attendeeOld = make('Planning', 3, ['Rowan Vale']), attendeeNew = make('Planning', 4, ['Rowan Vale'])
    const bodyOld = make('Planning', 10), bodyNew = make('Planning', 11)
    for (const m of [bodyOld, bodyNew]) {
      store.setNotes(m.id, { mine: 'Rowan', enhanced: 'Rowan '.repeat(100) })
      transcript(m.id, 'Rowan'); transcript(m.id, 'Rowan again')
    }
    expect(ids('rowan')).toEqual([titleNew.id, titleOld.id, attendeeNew.id, attendeeOld.id, bodyNew.id, bodyOld.id])
  })

  it('searches attendee email tokens and prefixes and follows edits', () => {
    const attendee = make('Planning', 1)
    store.updateMeeting(attendee.id, { attendees: [{ name: 'Mira Finch', email: 'orchard@example.test' }] })
    const mention = make('Planning', 12)
    store.setNotes(mention.id, { mine: 'orchard' })
    expect(ids('orchard')).toEqual([attendee.id, mention.id])
    expect(ids('orch')).toEqual([attendee.id, mention.id])
    store.updateMeeting(attendee.id, { attendees: [{ name: 'Mira Finch', email: 'grove@example.test' }] })
    expect(ids('orchard')).toEqual([mention.id])
    expect(ids('grove')).toEqual([attendee.id])
    store.trashMeeting(attendee.id)
    expect(ids('grove')).toEqual([])
  })

  it('cleans snippets before cropping without losing matches in links, emphasis or Unicode', () => {
    const meeting = make('Planning')
    const markdown = '### **Café** &amp; _pear_\n\n- [**mango**](https://example.test/fruit) &#x1F34B; &nbsp; &#233;'
    store.setNotes(meeting.id, { enhanced: markdown })
    const hit = search('mango')[0]
    expect(hit.snippet).toBe('Café & pear · mango 🍋 é')
    expect(hit.parts.filter(p => p.hit).map(p => p.text)).toEqual(['mango'])
    expect(hit.parts.map(p => p.text).join('')).toBe(hit.snippet)
    expect(store.notes(meeting.id).enhanced).toBe(markdown)

    store.setNotes(meeting.id, { enhanced: '**' + 'filler '.repeat(35) + '[mango](https://example.test/fruit) ' + 'tail '.repeat(30) + '**' })
    const cropped = search('mango')[0]
    expect(cropped.snippet).not.toMatch(/[*_\[\]\n]|https:/)
    expect(cropped.snippet).toContain('mango')
    expect(cropped.parts.filter(p => p.hit).map(p => p.text)).toEqual(['mango'])
    expect(cropped.snippet.split(/\s+/).length).toBeLessThanOrEqual(24)
  })

  it.each([
    ['&amp;', '&'], ['&lt;', '<'], ['&gt;', '>'], ['&quot;', '"'], ['&apos;', "'"],
    ['&#39;', "'"], ['&nbsp;', ' '], ['&#233;', 'é'], ['&#x1F34B;', '🍋'],
  ])('decodes %s in snippets and preserves highlights', (entity, decoded) => {
    const meeting = make('Planning')
    store.setNotes(meeting.id, { mine: `mango${entity}pear` })
    const hit = search('mango')[0]
    expect(hit.snippet).toBe(`mango${decoded}pear`)
    expect(hit.parts.filter(p => p.hit).map(p => p.text)).toEqual(['mango'])
  })

  it('keeps unsupported names literal and handles invalid numeric entities without leaking markers', () => {
    const meeting = make('Planning')
    store.setNotes(meeting.id, { mine: 'mango &lt;tag&gt; &mdash; &eacute; &NotEqualTilde; &#8364; &#0; &#xD800; &#x110000; &constructor;' })
    const hit = search('mango')[0]
    expect(hit.snippet).toBe('mango <tag> &mdash; &eacute; &NotEqualTilde; € � � � &constructor;')
    expect(hit.parts.filter(p => p.hit).map(p => p.text)).toEqual(['mango'])
    store.setNotes(meeting.id, { mine: 'mango &amp; pear&#2;&#3;' })
    const entity = search('amp')[0]
    expect(entity.snippet).toBe('mango & pear')
    expect(entity.parts.filter(p => p.hit).map(p => p.text)).toEqual(['&'])
    expect(entity.snippet).not.toMatch(/[\x02\x03]/)
  })

  it('respects folder scope, Trash and hidden transcript lines for every term', () => {
    const inside = make('Standup'), outside = make('Standup'), trashed = make('Standup')
    const folder = store.createFolder('Project')
    store.addToFolder(folder.id, inside.id)
    store.addToFolder(folder.id, trashed.id)
    store.trashMeeting(trashed.id)
    transcript(inside.id, 'Hiddenword', true)
    expect(ids('standup nov 10', folder.id)).toEqual([inside.id])
    expect(ids('project', folder.id)).toEqual([inside.id])
    expect(ids('hiddenword')).toEqual([])
    expect(ids('nov 10')).toContain(outside.id)
    expect(ids('nov 10')).not.toContain(trashed.id)
  })
})

describe('attendee filters', () => {
  const person = { name: 'Riley Example', email: 'riley@example.test' }
  const attending = (day: number, people: Person[] = [person]) => {
    const m = make('Planning', day)
    store.updateMeeting(m.id, { attendees: people })
    return m
  }

  it('combines people with an inclusive date range', () => {
    const first = attending(8), last = attending(10)
    attending(7); attending(11); make('Planning', 9)
    expect(ids('Riley Example nov 8 - 10')).toEqual([last.id, first.id])
  })

  it.each(['may I ask', 'march on', 'sunday standup'])('finds a meeting titled %s without inventing a date filter', title => {
    const meeting = make(title, 10)
    expect(ids(title)).toEqual([meeting.id])
  })

  it('finds all attended meetings by exact name or email, not mentions in notes or titles', () => {
    const first = attending(10), second = attending(11, [{ name: 'Riley', email: 'RILEY@EXAMPLE.TEST' }])
    const mention = make('Riley Example', 12)
    store.setNotes(mention.id, { mine: 'riley@example.test' })
    expect(ids('Riley Example')).toEqual([second.id, first.id])
    expect(ids('RILEY@EXAMPLE.TEST')).toEqual([second.id, first.id])
    expect(store.searchPeople()).toEqual([person])
  })

  it('counts and opens every meeting once when a name matches one emailed attendee', () => {
    const bare = { name: ' rILEY   Example ', email: null }
    const invitee = { ...person, name: person.email }
    const peer = { name: 'Darcy Vale', email: 'darcy@example.test' }
    const invite = attending(6, [invitee])
    store.renameAttendee(invite.id, 0, person.name)
    const both = attending(7, [invitee, bare])
    const call = attending(10, [bare])
    for (const day of [3, 5, 9]) attending(day, [peer])

    expect([...searchPeopleIndex(store.db).meetingCounts.keys()]).toEqual([person, peer]) // Same count, latest meeting was name-only.
    attending(1, [peer])
    expect([...searchPeopleIndex(store.db).meetingCounts.keys()]).toEqual([peer, person]) // Both forms in one meeting still count once.
    const meetings = [call.id, both.id, invite.id]
    expect(ids(person.name)).toEqual(meetings)
    expect(ids(person.email)).toEqual(meetings)
    expect(store.search('', Infinity, undefined, { people: [person] }).map(h => h.meetingId)).toEqual(meetings)
    expect(store.meeting(call.id)?.attendees).toEqual([bare])

    attending(11, [{ name: 'Riley', email: null }])
    expect(ids(person.email)).toEqual(meetings)
  })

  it('keeps partial names as ordinary text matches until a person is chosen', () => {
    const attended = attending(10), title = make('Riley discussion', 11)
    expect(ids('Ril')).toEqual([title.id, attended.id])
    expect(store.search('', Infinity, undefined, { people: [person] }).map(h => h.meetingId)).toEqual([attended.id])
  })

  it('combines automatic and chosen person filters with dates and folder scope', () => {
    const onDay = attending(10), anotherDay = attending(11)
    make('Planning', 10)
    expect(ids('Riley Example nov 10')).toEqual([onDay.id])
    expect(ids('riley@example.test nov 10')).toEqual([onDay.id])
    const chosen = store.search('nov 10', Infinity, undefined, { now, people: [person] })
    expect(chosen.map(h => h.meetingId)).toEqual([onDay.id])
    const folder = store.createFolder('Project')
    store.addToFolder(folder.id, anotherDay.id)
    expect(ids('Riley Example', folder.id)).toEqual([anotherDay.id])
    expect(ids('Riley Example nov 10', folder.id)).toEqual([])
  })

  it('falls back to names without emails and never includes trashed meetings', () => {
    const noEmail = { name: 'Casey Sample', email: null }
    const first = make('Planning', 10, [noEmail.name])
    const removed = make('Planning', 11, [noEmail.name])
    store.trashMeeting(removed.id)
    expect(ids(noEmail.name)).toEqual([first.id])
    expect(store.searchPeople()).toEqual([noEmail])
    store.trashMeeting(first.id)
    expect(store.searchPeople()).toEqual([])
  })

  it('requires a choice for shared names and filters that choice by email', () => {
    const other = { ...person, email: 'different@example.test' }
    const first = attending(10), second = attending(11, [other])
    expect(store.searchPeople()).toHaveLength(2)
    expect(ids(person.name)).toEqual([second.id, first.id])
    expect(store.search('', Infinity, undefined, { people: [person] }).map(h => h.meetingId)).toEqual([first.id])
    expect(store.search(person.name, Infinity, undefined, { people: [person] }).map(h => h.meetingId)).toEqual([first.id])
    expect(ids(other.email)).toEqual([second.id])

    const bare = { ...person, email: null }
    const call = attending(12, [bare])
    expect(store.searchPeople()).toEqual([bare, other, person])
    expect(ids(person.email)).toEqual([first.id])
    expect(ids(other.email)).toEqual([second.id])
    expect(store.search('', Infinity, undefined, { people: [bare] }).map(h => h.meetingId)).toEqual([call.id])
  })

  it('strips a completed single-word name before searching, including with a date', () => {
    const single = { name: 'Casey', email: 'casey@example.test' }
    const first = attending(10, [single]), second = attending(11, [single])
    const scoped = (query: string) => store.search(query, Infinity, undefined, { now, people: [single] }).map(h => h.meetingId)
    expect(scoped('Casey')).toEqual([second.id, first.id])
    expect(scoped('Casey yesterday')).toEqual([second.id])
  })
})
