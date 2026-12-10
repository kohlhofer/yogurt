import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../src/main/store'
import { localVersion, machineFolder, syncOnce, syncTables, type SyncDeps } from '../src/main/meetingSync'

const dirs: string[] = []
const stores: Store[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'yogurt-sync-')); dirs.push(d); return d }
afterEach(() => {
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})

/** one Mac: its own database and recordings, the shared folder, and what it reports busy */
function mac(folder: string, name: string) {
  const home = tmp()
  const store = openStore(join(home, 'yogurt.db'))
  stores.push(store)
  syncTables(store.db)
  const busy = new Set<string>()
  const deps: SyncDeps = {
    db: store.db, meetingsDir: join(home, 'meetings'), folder, name, busy: (id) => busy.has(id),
    remove: async (id) => { rmSync(join(home, 'meetings', id), { recursive: true, force: true }); store.deleteMeeting(id); return true },
  }
  return { store, deps, busy, sync: () => syncOnce(deps), audio: (id: string) => join(home, 'meetings', id) }
}
const base = { endedAt: 2000, eventId: null, app: null, attendees: [{ name: 'Ann Lee', email: 'ann@example.com' }], state: 'done' as const }
function meeting(m: ReturnType<typeof mac>, title: string) {
  const x = m.store.createMeeting({ ...base, title, startedAt: 1000 })
  m.store.addSegments([
    { meetingId: x.id, track: 'them', startMs: 0, endMs: 900, text: 'We talked about the budget', speaker: 'Ann Lee' },
    { meetingId: x.id, track: 'me', startMs: 1000, endMs: 1900, text: 'an echo nobody should find', speaker: null, hidden: true, echoConfident: true },
  ])
  m.store.setNotes(x.id, { mine: 'my notes', enhanced: '## Budget' })
  mkdirSync(m.audio(x.id), { recursive: true })
  writeFileSync(join(m.audio(x.id), 'me.m4a'), 'me-audio')
  writeFileSync(join(m.audio(x.id), 'them.m4a'), 'them-audio')
  return x
}
const later = () => new Promise((r) => setTimeout(r, 5))

describe('meeting sync', () => {
  it('a meeting made on one Mac arrives on the other whole, recordings and search included, and is not sent back', async () => {
    const folder = tmp(), a = mac(folder, 'studio'), b = mac(folder, 'rainbow')
    const m = meeting(a, 'Budget review')
    expect((await a.sync()).exported).toEqual([m.id])
    expect((await b.sync()).taken).toEqual([m.id])
    expect(b.store.meeting(m.id)).toMatchObject({ title: 'Budget review', state: 'done' })
    expect(b.store.notes(m.id)).toMatchObject({ mine: 'my notes', enhanced: '## Budget' })
    expect(b.store.segments(m.id, { hidden: true }).map((s) => s.text)).toEqual(['We talked about the budget', 'an echo nobody should find'])
    expect(readFileSync(join(b.audio(m.id), 'them.m4a'), 'utf8')).toBe('them-audio')
    const hits = (q: string) => b.store.db.prepare('SELECT COUNT(*) AS n FROM segments_fts WHERE segments_fts MATCH ?').get(q)?.n
    expect([hits('budget'), hits('echo')]).toEqual([1, 0])
    // taken, not edited here: nothing goes back, and the next rounds are quiet
    expect(await b.sync()).toEqual({ exported: [], taken: [], deleted: [] })
    expect(await a.sync()).toEqual({ exported: [], taken: [], deleted: [] })
    // nothing of the laptop's own went into the folder
    expect(existsSync(join(folder, machineFolder(b.store.db)))).toBe(false)
  })

  it('a later edit on either Mac wins, newest first', async () => {
    const folder = tmp(), a = mac(folder, 'studio'), b = mac(folder, 'rainbow')
    const m = meeting(a, 'Budget review')
    await a.sync(); await b.sync()
    await later()
    b.store.setNotes(m.id, { mine: 'edited on the laptop' })
    expect((await b.sync()).exported).toEqual([m.id])
    expect((await a.sync()).taken).toEqual([m.id])
    expect(a.store.notes(m.id)?.mine).toBe('edited on the laptop')
    await later()
    a.store.db.prepare('UPDATE meetings SET title = ? WHERE id = ?').run('Renamed on the Studio', m.id)
    await a.sync(); await b.sync()
    expect(b.store.meeting(m.id)?.title).toBe('Renamed on the Studio')
    expect(b.store.notes(m.id)?.mine).toBe('edited on the laptop')
  })

  it('an older copy never replaces a newer edit here', async () => {
    const folder = tmp(), a = mac(folder, 'studio'), b = mac(folder, 'rainbow')
    const m = meeting(a, 'Budget review')
    await a.sync(); await b.sync()
    await later()
    a.store.setNotes(m.id, { mine: 'older edit' })
    await a.sync()
    await later()
    b.store.setNotes(m.id, { mine: 'newer edit' })
    expect((await b.sync()).taken).toEqual([])
    expect(b.store.notes(m.id)?.mine).toBe('newer edit')
    expect((await a.sync()).taken).toEqual([m.id])
    expect(a.store.notes(m.id)?.mine).toBe('newer edit')
  })

  it('opening a meeting or Yogurt working on it is not an edit', async () => {
    const folder = tmp(), a = mac(folder, 'studio')
    const m = meeting(a, 'Budget review')
    await a.sync()
    a.store.db.prepare('UPDATE meetings SET last_opened_at = 5, transcription_state = ? WHERE id = ?').run('done', m.id)
    expect((await a.sync()).exported).toEqual([])
    expect(localVersion(a.store.db, m.id)).toBeGreaterThan(0)
  })

  it('a meeting deleted for good is deleted on the other Mac, and not brought back', async () => {
    const folder = tmp(), a = mac(folder, 'studio'), b = mac(folder, 'rainbow')
    const m = meeting(a, 'Budget review')
    await a.sync(); await b.sync()
    await later()
    b.store.deleteMeeting(m.id)
    expect((await b.sync()).exported).toEqual([m.id])
    expect((await a.sync()).deleted).toEqual([m.id])
    expect(a.store.meeting(m.id)).toBeUndefined()
    expect(existsSync(a.audio(m.id))).toBe(false)
    expect(await a.sync()).toEqual({ exported: [], taken: [], deleted: [] })
    expect(await b.sync()).toEqual({ exported: [], taken: [], deleted: [] })
  })

  it('leaves a busy meeting alone, and waits for recordings that have not arrived', async () => {
    const folder = tmp(), a = mac(folder, 'studio'), b = mac(folder, 'rainbow')
    const m = meeting(a, 'Budget review')
    a.busy.add(m.id)
    expect((await a.sync()).exported).toEqual([])
    a.busy.delete(m.id)
    await a.sync()
    // iCloud still bringing the recording in
    rmSync(join(folder, machineFolder(a.store.db), m.id, 'audio', 'them.m4a'))
    expect((await b.sync()).taken).toEqual([])
    expect(b.store.meeting(m.id)).toBeUndefined()
    writeFileSync(join(folder, machineFolder(a.store.db), m.id, 'audio', 'them.m4a'), 'them-audio')
    expect((await b.sync()).taken).toEqual([m.id])
  })

  it('a meeting still recording or never finished stays on its Mac', async () => {
    const folder = tmp(), a = mac(folder, 'studio'), b = mac(folder, 'rainbow')
    const live = a.store.createMeeting({ ...base, title: 'Live', startedAt: 1000, state: 'recording' })
    a.store.createMeeting({ ...base, title: 'Prepared', startedAt: 1000, state: 'prepared' })
    expect((await a.sync()).exported).toEqual([])
    expect(await b.sync()).toEqual({ exported: [], taken: [], deleted: [] })
    a.store.db.prepare("UPDATE meetings SET state = 'done' WHERE id = ?").run(live.id)
    expect((await a.sync()).exported).toEqual([live.id])
  })

  it('folders come along, and a folder already there keeps its name', async () => {
    const folder = tmp(), a = mac(folder, 'studio'), b = mac(folder, 'rainbow')
    const m = meeting(a, 'Budget review')
    const f = a.store.createFolder('Clients')
    a.store.addToFolder(f.id, m.id)
    await a.sync(); await b.sync()
    expect(b.store.folderMeetingIds(f.id)).toEqual([m.id])
  })
})
