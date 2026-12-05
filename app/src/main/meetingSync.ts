import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { meetingTables } from './backup'
import { isId } from './ipcArgs'
import { backfillPeople } from './people'

/**
 * Meetings kept the same on several Macs through a shared folder (iCloud Drive), never the database itself.
 * Each Mac writes the meetings it changed into its own subfolder, one folder per meeting: meeting.json (its rows,
 * stamped with when it was last edited) and audio/ (its recordings, copied once). Each Mac reads the other Macs'
 * subfolders and takes a meeting whose edit is newer than its own copy, whole: newest edit wins per meeting.
 * A meeting deleted for good leaves a meeting.json that says so, and is deleted on the other Macs.
 *
 * Here: sync_clock (when each meeting was last changed on this Mac, by trigger so every write path counts),
 * sync_state (the version this Mac holds, so a meeting just taken from another Mac is not sent back as an edit)
 * and sync_meta (this Mac's subfolder). None of them is in a backup.
 */
export const SYNC_FORMAT = 1

type Row = Record<string, string | number | bigint | null | Uint8Array>
type Value = string | number | null | { bytes: string }
export type Bundle = {
  format: number; id: string; version: number; from: string
  deleted?: true
  rows?: Record<string, Array<Record<string, Value>>>
  folders?: Array<Record<string, Value>>
  audio?: Array<{ name: string; size: number }>
}

const q = (name: string) => `"${name.replace(/"/g, '""')}"`
/** meeting tables that stay on this Mac: the legacy per-meeting chat, a transcription half done, and search (made again here) */
const LEFT_OUT = new Set(['chat_turns', 'transcription_drafts', 'library_sources', 'library_chunks'])
/** columns that change while Yogurt works on a meeting or someone opens it: not an edit */
const NOT_EDITS = new Set(['last_opened_at', 'suggested_folder_id', 'suggestion_state', 'suggestion_confidence', 'suggestion_attempt',
  'transcription_state', 'transcription_was_pending', 'transcription_again', 'transcription_deferred', 'transcription_pending'])
/** files in a meeting's folder that are not recordings: the live copy older versions kept, and one still being written */
const scratch = (name: string) => name.endsWith('.f32') || name.endsWith('.part') || name.startsWith('.')

export function syncedTables(db: DatabaseSync) {
  return [{ table: 'meetings', column: 'id' }, ...meetingTables(db).filter((t) => !LEFT_OUT.has(t.table))]
}

/** the shared folder from settings.json, or YOGURT_SYNC_FOLDER (which wins); "~/" is the home folder */
export function syncFolderOf(settings: { sync?: { folder?: string } }, env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  const raw = env.YOGURT_SYNC_FOLDER?.trim() || settings.sync?.folder?.trim()
  if (!raw) return undefined
  const path = raw === '~' ? home : raw.startsWith('~/') ? join(home, raw.slice(2)) : raw
  return isAbsolute(path) ? path : undefined
}

const columns = (db: DatabaseSync, table: string) => db.prepare(`PRAGMA table_info(${q(table)})`).all() as Array<{ name: string; type: string; pk: number }>

/** The tables and triggers, made again on every start so a column or table added since is counted. */
export function syncTables(db: DatabaseSync) {
  db.exec('BEGIN')
  try {
    const fresh = !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_clock'").get()
    db.exec(`CREATE TABLE IF NOT EXISTS sync_clock (seq INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_state (meeting_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
    for (const r of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'sync\\_%' ESCAPE '\\'").all()) db.exec(`DROP TRIGGER ${q(String(r.name))}`)
    // delete then insert: a new seq says "changed here since", and an outer INSERT OR IGNORE can't swallow it
    const touch = (id: string) => `DELETE FROM sync_clock WHERE meeting_id = ${id};
      INSERT INTO sync_clock (meeting_id, at) VALUES (${id}, CAST(unixepoch('subsec') * 1000 AS INTEGER));`
    for (const { table, column } of syncedTables(db)) {
      const watched = columns(db, table).map((c) => c.name).filter((c) => table !== 'meetings' || !NOT_EDITS.has(c))
      db.exec(`CREATE TRIGGER ${q(`sync_${table}_ai`)} AFTER INSERT ON ${q(table)} BEGIN ${touch(`new.${q(column)}`)} END;
        CREATE TRIGGER ${q(`sync_${table}_ad`)} AFTER DELETE ON ${q(table)} BEGIN ${touch(`old.${q(column)}`)} END;
        CREATE TRIGGER ${q(`sync_${table}_au`)} AFTER UPDATE OF ${watched.map(q).join(', ')} ON ${q(table)} BEGIN ${touch(`new.${q(column)}`)} END;`)
    }
    // meetings from before sync: last edited when the phone's change log says, else as old as can be
    if (fresh) {
      const log = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'companion_changes'").get()
      db.exec(`INSERT INTO sync_clock (meeting_id, at) SELECT id, ${log ? "COALESCE((SELECT MAX(at) FROM companion_changes c WHERE c.entity_id = m.id AND c.entity IN ('meeting', 'notes', 'segments')), 0)" : '0'} FROM meetings m ORDER BY started_at`)
    }
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

/** this Mac's subfolder: its name and a short random part, made once */
export function machineFolder(db: DatabaseSync, name = hostname()): string {
  const had = db.prepare("SELECT value FROM sync_meta WHERE key = 'machine'").get()?.value
  if (had) return String(had)
  const clean = name.split('.')[0].replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'Mac'
  const folder = `${clean}-${randomUUID().slice(0, 8)}`
  db.prepare("INSERT INTO sync_meta (key, value) VALUES ('machine', ?)").run(folder)
  return folder
}

type Clock = { seq: number; at: number }
const clockOf = (db: DatabaseSync, id: string): Clock | undefined => {
  const r = db.prepare('SELECT seq, at FROM sync_clock WHERE meeting_id = ?').get(id)
  return r ? { seq: Number(r.seq), at: Number(r.at) } : undefined
}
const stateOf = (db: DatabaseSync, id: string) => {
  const r = db.prepare('SELECT seq, version FROM sync_state WHERE meeting_id = ?').get(id)
  return r ? { seq: Number(r.seq), version: Number(r.version) } : undefined
}
const settle = (db: DatabaseSync, id: string, version: number) =>
  db.prepare('INSERT OR REPLACE INTO sync_state (meeting_id, seq, version) VALUES (?, ?, ?)').run(id, clockOf(db, id)?.seq ?? 0, version)

/** the edit time of the version this Mac holds: its own last edit, or the version it took from another Mac */
export function localVersion(db: DatabaseSync, id: string): number {
  const clock = clockOf(db, id), state = stateOf(db, id)
  if (!clock) return state?.version ?? -1
  return state && clock.seq <= state.seq ? state.version : clock.at
}

const toJson = (v: Row[string]): Value => v instanceof Uint8Array ? { bytes: Buffer.from(v).toString('base64') } : typeof v === 'bigint' ? Number(v) : v
const fromJson = (v: Value | undefined) => v !== null && typeof v === 'object' ? new Uint8Array(Buffer.from(v.bytes, 'base64')) : v ?? null

/** written beside, then renamed: the folder never holds half a file under the real name */
async function whole(file: string, data: string) {
  const tmp = `${file}.${randomUUID().slice(0, 8)}.part`
  await writeFile(tmp, data)
  await rename(tmp, file)
}

const sizeOf = (file: string) => stat(file).then((s) => (s.isFile() ? s.size : undefined), () => undefined)
const subfolders = async (dir: string) => (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name)

export type SyncDeps = {
  db: DatabaseSync
  meetingsDir: string
  /** the shared folder */
  folder: string
  /** recording, transcribing or writing notes: left alone until it is done */
  busy: (id: string) => boolean
  /** delete a meeting for good, the way the app's own button does; false when it couldn't */
  remove: (id: string) => Promise<boolean>
  /** names this Mac's subfolder the first time; the computer's name when left out */
  name?: string
}

/** where some Mac's copy of a recording is, when it is whole */
async function findAudio(d: SyncDeps, id: string, a: { name: string; size: number }): Promise<string | undefined> {
  for (const m of await subfolders(d.folder)) {
    const file = join(d.folder, m, id, 'audio', a.name)
    if ((await sizeOf(file)) === a.size) return file
  }
}

/** Writes each meeting changed here since it was last written or taken. Returns the ids written. */
export async function exportChanges(d: SyncDeps): Promise<string[]> {
  const me = machineFolder(d.db, d.name)
  const due = d.db.prepare('SELECT c.meeting_id AS id, c.seq, c.at FROM sync_clock c LEFT JOIN sync_state s ON s.meeting_id = c.meeting_id WHERE s.seq IS NULL OR c.seq > s.seq ORDER BY c.seq').all()
  const written: string[] = []
  for (const r of due) {
    const id = String(r.id), version = Number(r.at)
    if (!isId(id)) continue
    const m = d.db.prepare('SELECT state FROM meetings WHERE id = ?').get(id)
    // a meeting still being made stays here until it is done; one that never got that far is nobody else's business
    if (m && (m.state !== 'done' || d.busy(id))) continue
    const dir = join(d.folder, me, id)
    let bundle: Bundle
    if (!m) {
      // deleted before any other Mac had it (a meeting that was only ever prepared): nothing to tell them
      if (!stateOf(d.db, id)) { settle(d.db, id, version); continue }
      bundle = { format: SYNC_FORMAT, id, version, from: me, deleted: true }
      await mkdir(dir, { recursive: true })
    } else {
      const rows: Bundle['rows'] = {}
      for (const { table, column } of syncedTables(d.db)) {
        rows[table] = (d.db.prepare(`SELECT * FROM ${q(table)} WHERE ${q(column)} = ?`).all(id) as Row[]).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, toJson(v)])))
      }
      const folders = (d.db.prepare('SELECT f.* FROM folders f JOIN folder_meetings l ON l.folder_id = f.id WHERE l.meeting_id = ?').all(id) as Row[])
        .map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, toJson(v)])))
      // recordings don't change after the meeting: copied once, by whichever Mac has them first
      const audio: Bundle['audio'] = []
      await mkdir(dir, { recursive: true })
      const src = join(d.meetingsDir, id)
      for (const name of existsSync(src) ? (await readdir(src)).filter((n) => !scratch(n)).sort() : []) {
        const s = await lstat(join(src, name))
        if (!s.isFile()) continue
        audio.push({ name, size: s.size })
        if (await findAudio(d, id, { name, size: s.size })) continue
        await mkdir(join(dir, 'audio'), { recursive: true })
        const tmp = join(dir, 'audio', `${name}.part`)
        await copyFile(join(src, name), tmp)
        await rename(tmp, join(dir, 'audio', name))
      }
      bundle = { format: SYNC_FORMAT, id, version, from: me, rows, folders, audio }
    }
    await whole(join(dir, 'meeting.json'), JSON.stringify(bundle))
    // the clock may have moved while the audio copied: only what was written counts as sent
    const now = clockOf(d.db, id)
    if (now?.seq === Number(r.seq)) settle(d.db, id, version)
    written.push(id)
  }
  return written
}

/** the newest copy of each meeting in the other Macs' subfolders */
async function newestElsewhere(d: SyncDeps, me: string): Promise<Map<string, Bundle>> {
  const best = new Map<string, Bundle>()
  for (const m of await subfolders(d.folder)) {
    if (m === me) continue
    for (const id of await subfolders(join(d.folder, m))) {
      if (!isId(id)) continue
      let b: Bundle
      try { b = JSON.parse(await readFile(join(d.folder, m, id, 'meeting.json'), 'utf8')) } catch { continue }
      if (b?.id !== id || !Number.isFinite(b.version) || !Number.isInteger(b.format) || b.format > SYNC_FORMAT) continue
      const had = best.get(id)
      if (!had || b.version > had.version || (b.version === had.version && b.from > had.from)) best.set(id, b)
    }
  }
  return best
}

/** Replaces the meeting's rows with the bundle's, in one transaction, by the columns both sides have. */
export function applyBundle(db: DatabaseSync, b: Bundle) {
  db.exec('BEGIN')
  try {
    // its rows in every meeting table go with it (ON DELETE CASCADE), search included
    db.prepare('DELETE FROM meetings WHERE id = ?').run(b.id)
    const insert = (table: string, rows: Array<Record<string, Value>>, orIgnore = false) => {
      const mine = columns(db, table)
      if (!mine.length) return
      const pks = mine.filter((c) => c.pk > 0)
      // a table's own number id is given out again here (the other Mac's may already be taken)
      const ownNumber = pks.length === 1 && pks[0].type.toUpperCase() === 'INTEGER' ? pks[0].name : undefined
      for (const row of rows) {
        const cols = mine.map((c) => c.name).filter((c) => c !== ownNumber && c in row)
        const r = db.prepare(`INSERT ${orIgnore ? 'OR IGNORE ' : ''}INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
          .run(...cols.map((c) => fromJson(row[c])))
        // the insert trigger puts every line in search; hidden echo lines come out again, as addSegments does
        if (table === 'segments' && Number(row.hidden) === 1) {
          db.prepare("INSERT INTO segments_fts(segments_fts, rowid, text) VALUES ('delete', ?, ?)").run(r.lastInsertRowid, String(row.text))
        }
      }
    }
    // folders first, so its places in them have somewhere to go; a folder already here keeps its name
    insert('folders', b.folders ?? [], true)
    for (const { table } of syncedTables(db)) insert(table, b.rows?.[table] ?? [])
    backfillPeople(db)
    db.exec('COMMIT')
  } catch (e) { db.exec('ROLLBACK'); throw e }
}

/** Takes each meeting another Mac edited after this one's copy. Returns the ids taken and deleted. */
export async function importChanges(d: SyncDeps): Promise<{ taken: string[]; deleted: string[] }> {
  const me = machineFolder(d.db, d.name)
  const taken: string[] = [], deleted: string[] = []
  for (const [id, b] of await newestElsewhere(d, me)) {
    if (b.version <= localVersion(d.db, id)) continue
    const here = d.db.prepare('SELECT state FROM meetings WHERE id = ?').get(id)
    if (here && (here.state === 'recording' || d.busy(id))) continue
    if (b.deleted) {
      if (here && !(await d.remove(id))) continue
      settle(d.db, id, b.version)
      if (here) deleted.push(id)
      continue
    }
    if (!b.rows?.meetings?.length) continue
    // every recording first, whole, or the meeting waits for the folder to catch up (iCloud brings files in any order)
    const want: Array<{ from: string; to: string }> = []
    let missing = false
    for (const a of b.audio ?? []) {
      // a plain file name only: a bundle names nothing outside the meeting's own folder
      if (basename(a.name) !== a.name || a.name.startsWith('.') || scratch(a.name)) { missing = true; break }
      const to = join(d.meetingsDir, id, a.name)
      if ((await sizeOf(to)) === a.size) continue
      const from = await findAudio(d, id, a)
      if (!from) { missing = true; break }
      want.push({ from, to })
    }
    if (missing) continue
    for (const { from, to } of want) {
      await mkdir(join(d.meetingsDir, id), { recursive: true })
      await copyFile(from, `${to}.part`)
      await rename(`${to}.part`, to)
    }
    applyBundle(d.db, b)
    settle(d.db, id, b.version)
    taken.push(id)
  }
  return { taken, deleted }
}

/** One round: this Mac's changes out, then the other Macs' newer ones in. */
export async function syncOnce(d: SyncDeps) {
  await mkdir(d.folder, { recursive: true })
  const exported = await exportChanges(d)
  const imported = await importChanges(d)
  return { exported, ...imported }
}

/**
 * Every half minute while a folder is set (read from settings each round, so no restart is needed to turn it on).
 * One round at a time; a failed round is logged and tried again on the next.
 */
export function startMeetingSync(d: Omit<SyncDeps, 'folder'> & { folder: () => string | undefined; changed: (ids: string[]) => void; everyMs?: number }) {
  let ready = false, running = false
  const round = async () => {
    const folder = d.folder()
    if (!folder || running) return
    running = true
    try {
      if (!ready) { syncTables(d.db); ready = true }
      const r = await syncOnce({ ...d, folder })
      if (r.exported.length || r.taken.length || r.deleted.length) console.info(`SYNC ${folder}: sent ${r.exported.length}, took ${r.taken.length}, deleted ${r.deleted.length}`)
      if (r.taken.length || r.deleted.length) d.changed([...r.taken, ...r.deleted])
    } catch (e) {
      console.error('meeting sync failed', e)
    } finally { running = false }
  }
  void round()
  const timer = setInterval(() => void round(), d.everyMs ?? 30_000)
  timer.unref?.()
  return { stop: () => clearInterval(timer), now: round }
}
