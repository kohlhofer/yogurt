import { expect, it, vi } from 'vitest'
import { openStore } from '../src/main/store'
import { hookSearch } from '../src/main/searchIpc'
import * as peopleStore from '../src/main/people'
import { matchSearchPeople } from '../src/shared/searchPeople'
import { parseSearchQuery } from '../src/shared/searchQuery'

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
vi.mock('electron', () => ({ default: {}, app: { getLocale: () => 'en-US' },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) },
}))

it('measures first-open reads with 5000 fictional meetings and 1000 attendees', async () => {
  const store = openStore(':memory:')
  try {
    store.db.exec('BEGIN')
    for (let i = 0; i < 5000; i++) {
      const meeting = store.createMeeting({ title: `Sample meeting ${i}`, startedAt: i, endedAt: i + 1,
        eventId: null, app: null, state: 'done', attendees: Array.from({ length: 8 }, (_, j) => {
          const person = (i + j) % 1000
          return { name: `Sample participant ${person}`, email: `participant${person}@example.test` }
        }) })
      store.setNotes(meeting.id, { mine: 'Sample notes for the recent meeting preview.' })
    }
    store.db.exec('COMMIT')
    const measure = <T,>(read: () => T) => {
      const start = performance.now(), value = read()
      return { value, ms: Number((performance.now() - start).toFixed(2)) }
    }
    const people = measure(() => [...peopleStore.searchPeopleIndex(store.db).meetingCounts.keys()])
    hookSearch(store)
    const scan = vi.spyOn(peopleStore, 'searchPeopleIndex')
    const start = performance.now()
    const recent = await handlers.get('search:query')!({}, '', undefined, [])
    const queryMs = Number((performance.now() - start).toFixed(2))
    const again = performance.now()
    const repeated = await handlers.get('search:query')!({}, '', undefined, [])
    const repeatedQueryMs = Number((performance.now() - again).toFixed(2))
    const renderer = measure(() => {
      const matched = matchSearchPeople('', people.value)
      return parseSearchQuery(matched.text, { locale: 'en-US', language: 'en' })
    })
    const cards = store.meetingCards({ limit: 3 })
    expect(people.value).toHaveLength(1000)
    expect(repeated).toEqual(recent)
    expect(cards.map(c => c.title)).toEqual(['Sample meeting 4999', 'Sample meeting 4998', 'Sample meeting 4997'])
    expect(recent).toMatchObject(cards.map(card => ({ meetingId: card.id, preview: card.preview })))
    expect(renderer.value.words).toEqual([])
    expect(scan).not.toHaveBeenCalled()
    console.info(JSON.stringify({ peopleMs: people.ms, emptyQueryMs: queryMs, repeatedQueryMs, rendererBlankParseMs: renderer.ms }))
  } finally { store.close() }
})
