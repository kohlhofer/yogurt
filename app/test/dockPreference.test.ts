import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({ app: { getPreferredSystemLanguages: () => ['en-US'] }, ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) }, BrowserWindow: {}, nativeTheme: {} }))
import { hookPreferences } from '../src/main/preferences'
import { loadSettings, migrateVisibility, updateSettings, visibilityOf } from '../src/main/settings'

const dirs: string[] = []
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); handlers.clear(); vi.restoreAllMocks() })

const hook = (file: string, setDockVisible: (...args: any[]) => any, setTrayVisible: (...args: any[]) => any, os = 'darwin') => {
  const deps = { setShowNextMeeting: vi.fn(), file, os, permissions: {} as Parameters<typeof hookPreferences>[0]['permissions'], ask: false, setLogin: vi.fn(), loginOn: () => false, macName: () => '', relaunch: () => false, setTrayVisible, setDockVisible }
  hookPreferences(deps)
  return deps
}

it('defaults to both and persists each choice as the existing two booleans', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-dock-pref-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  hook(file, vi.fn(), vi.fn())
  const get = () => handlers.get('settings:get')!()
  const set = (value: unknown) => handlers.get('settings:visibility')!(null, value)
  expect(get().appVisibility).toBe('both')
  updateSettings(file, { openAtLogin: true })
  set('menu-bar')
  expect(loadSettings(file)).toEqual({ showInDock: false, openAtLogin: true })
  hook(file, vi.fn(), vi.fn())
  expect(get().appVisibility).toBe('menu-bar')
  set('dock')
  expect(loadSettings(file)).toEqual({ showInMenuBar: false, openAtLogin: true })
  expect(get().appVisibility).toBe('dock')
  set('both')
  expect(loadSettings(file)).toEqual({ openAtLogin: true })
  expect(get().appVisibility).toBe('both')
})

it('rejects invalid choices without persisting or touching either icon', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-dock-invalid-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  updateSettings(file, { showInDock: false })
  const dock = vi.fn(), tray = vi.fn()
  hook(file, dock, tray)
  for (const value of [null, undefined, true, false, 1, '', 'neither', 'BOTH', [], {}]) handlers.get('settings:visibility')!(null, value)
  expect(loadSettings(file)).toEqual({ showInDock: false })
  expect(dock).not.toHaveBeenCalled()
  expect(tray).not.toHaveBeenCalled()
})

it('shows the kept icon before hiding the other in all nine choice transitions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-dock-transitions-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  for (const initial of [[true, true], [true, false], [false, true]]) {
    for (const [choice, expected, calls] of [
      ['both', [true, true], ['tray:true', 'dock:true']],
      ['menu-bar', [true, false], ['tray:true', 'dock:false']],
      ['dock', [false, true], ['dock:true', 'tray:false']],
    ] as const) {
      let [menuBar, dock] = initial
      const order: string[] = []
      updateSettings(file, { showInMenuBar: menuBar, showInDock: dock, openAtLogin: true })
      const changed = (kind: string, on: boolean) => {
        order.push(`${kind}:${on}`)
        expect(menuBar || dock).toBe(true)
        if (!on) expect(handlers.get('settings:get')!().appVisibility).toBe(choice)
      }
      hook(file, (on) => { dock = on; changed('dock', on) }, (on) => { menuBar = on; changed('tray', on) })
      handlers.get('settings:visibility')!(null, choice)
      expect(order).toEqual(calls)
      expect([menuBar, dock]).toEqual(expected)
      expect(handlers.get('settings:get')!().appVisibility).toBe(choice)
      expect(visibilityOf(loadSettings(file))).toEqual({ showInMenuBar: expected[0], showInDock: expected[1], recordingIndicator: 'pill' })
      expect(loadSettings(file).openAtLogin).toBe(true)
    }
  }
})

it('keeps the existing entry point and saved choice if showing its replacement fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-dock-failure-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  updateSettings(file, { showInMenuBar: false })
  const dock = vi.fn()
  hook(file, dock, () => { throw new Error('unavailable') })
  expect(() => handlers.get('settings:visibility')!(null, 'menu-bar')).toThrow('unavailable')
  expect(dock).not.toHaveBeenCalled()
  expect(loadSettings(file)).toEqual({ showInMenuBar: false })
})

it('keeps platform-specific IPCs separate, so the tray setter cannot bypass the Mac choice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-dock-platform-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  updateSettings(file, { showInDock: false })
  const dock = vi.fn(), tray = vi.fn()
  hook(file, dock, tray)
  handlers.get('settings:menu-bar')!(null, false)
  for (const os of ['win32', 'linux']) {
    hook(file, dock, tray, os)
    handlers.get('settings:visibility')!(null, 'dock')
  }
  expect(loadSettings(file)).toEqual({ showInDock: false })
  expect(dock).not.toHaveBeenCalled()
  expect(tray).not.toHaveBeenCalled()
})

it('reads legacy booleans without a migration and retains the both-off startup heal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yogurt-dock-legacy-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  hook(file, vi.fn(), vi.fn())
  for (const [menuBar, dock, choice] of [
    [undefined, undefined, 'both'], [true, true, 'both'],
    [undefined, false, 'menu-bar'], [false, undefined, 'dock'], [false, false, 'dock'],
  ] as const) {
    updateSettings(file, { showInMenuBar: menuBar, showInDock: dock })
    expect(handlers.get('settings:get')!().appVisibility).toBe(choice)
    expect(loadSettings(file).showInMenuBar).toBe(menuBar)
    expect(loadSettings(file).showInDock).toBe(dock)
  }
  expect(visibilityOf({ showInMenuBar: false, showInDock: false })).toEqual({ showInMenuBar: false, showInDock: true, recordingIndicator: 'pill' })
})

it.each(['darwin', 'win32', 'linux'].flatMap(os => [true, false].map(old => [os, old] as const)))('migrates the old recording switch on %s (%s) once and retains unrelated preferences', (os, old) => {
  const dir = mkdtempSync(join(tmpdir(), 'recording-migration-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  const settings = updateSettings(file, { showRecordingPill: old, openAtLogin: true })
  const choice = old ? 'pill' : 'off'
  expect(migrateVisibility(file, settings, os).recordingIndicator).toBe(choice)
  expect(loadSettings(file)).toEqual(old ? { openAtLogin: true } : { openAtLogin: true, recordingIndicator: 'off' })
  expect(migrateVisibility(file, loadSettings(file), os).recordingIndicator).toBe(choice)
})

it('keeps a recording indicator when the menu bar goes away and preserves a chosen notch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recording-indicators-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  const changes: string[] = []
  const deps = hook(file, vi.fn(), on => changes.push(`tray:${on}`))
  let available = true
  const prefs = hookPreferences({ ...deps, notchAvailable: () => available, recordingIndicatorChanged: value => changes.push(value) })
  const get = () => handlers.get('settings:get')!().recordingIndicator
  const set = (value: unknown) => handlers.get('settings:recording-indicator')!(null, value)
  expect(get()).toBe('pill')
  set('off')
  handlers.get('settings:next-meeting')!(null, false)
  expect(get()).toBe('off')
  for (const bad of [null, false, 0, 'false']) set(bad)
  expect(changes).toEqual(['off'])
  handlers.get('settings:visibility')!(null, 'dock')
  expect(changes.slice(-2)).toEqual(['pill', 'tray:false'])
  set('off')
  prefs.setRecordingIndicator('off') // Imported choices respect Dock only.
  expect(get()).toBe('pill')
  set('notch')
  handlers.get('settings:visibility')!(null, 'dock')
  expect(get()).toBe('notch')
  available = false
  set('pill'); set('notch')
  expect(get()).toBe('pill')
  handlers.get('settings:visibility')!(null, 'both')
  set('off')
  expect(loadSettings(file)).toEqual({ recordingIndicator: 'off', showNextMeeting: false })
})

it.each(['win32', 'linux'])('lets the pill be turned off on %s: the window in the taskbar/Dock stays as the entry point', os => {
  const dir = mkdtempSync(join(tmpdir(), 'recording-pill-platform-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  updateSettings(file, { showRecordingPill: false })
  const indicatorChanged = vi.fn()
  const prefs = hookPreferences({ ...hook(file, vi.fn(), vi.fn(), os), recordingIndicatorChanged: indicatorChanged })
  expect(prefs.read().recordingIndicator).toBe('off')
  handlers.get('settings:recording-indicator')!(null, 'pill')
  expect(loadSettings(file).showRecordingPill).toBeUndefined()
  expect(loadSettings(file).recordingIndicator).toBeUndefined()
  prefs.setRecordingIndicator('off')
  expect(loadSettings(file).recordingIndicator).toBe('off')
  expect(indicatorChanged).toHaveBeenCalledWith('off')
  expect(visibilityOf({ showInMenuBar: false, showRecordingPill: false }, 'darwin').recordingIndicator).toBe('pill')
  expect(visibilityOf({ showInMenuBar: false, showRecordingPill: false }, os).recordingIndicator).toBe('off')
})

it.each([['darwin', false], ['win32', true], ['linux', true]] as const)('on %s, the pill can be hidden with the tray off: %s', (os, hidesWithTrayOff) => {
  for (const tray of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), 'recording-pill-rule-')); dirs.push(dir)
    const file = join(dir, 'settings.json')
    updateSettings(file, { showInMenuBar: tray ? undefined : false })
    const indicatorChanged = vi.fn()
    const prefs = hookPreferences({ ...hook(file, vi.fn(), vi.fn(), os), recordingIndicatorChanged: indicatorChanged })
    const hides = tray || hidesWithTrayOff
    const set = (value: 'pill' | 'off') => handlers.get('settings:recording-indicator')!(null, value)
    set('off')
    expect(prefs.read().recordingIndicator).toBe(hides ? 'off' : 'pill')
    expect(loadSettings(file).recordingIndicator).toBe(hides ? 'off' : undefined)
    set('pill')
    expect(loadSettings(file).recordingIndicator).toBeUndefined()
    prefs.setRecordingIndicator('off') // Imported choices follow the same entry-point rule.
    expect(prefs.read().recordingIndicator).toBe(hides ? 'off' : 'pill')
    expect(indicatorChanged.mock.calls).toEqual(hides ? [['off'], ['pill'], ['off']] : [])
  }
})

it.each(['win32', 'linux'])('allows Off without a tray and falls back to Pill for a restored notch on %s', os => {
  const dir = mkdtempSync(join(tmpdir(), 'recording-platform-')); dirs.push(dir)
  const file = join(dir, 'settings.json')
  updateSettings(file, { showInMenuBar: false, showRecordingPill: false })
  const prefs = hookPreferences(hook(file, vi.fn(), vi.fn(), os))
  expect(prefs.read().recordingIndicator).toBe('off')
  handlers.get('settings:recording-indicator')!(null, 'notch')
  expect(prefs.read().recordingIndicator).toBe('off')
  prefs.setRecordingIndicator('notch')
  expect(prefs.read().recordingIndicator).toBe('pill')
  handlers.get('settings:recording-indicator')!(null, 'off')
  expect(prefs.read().recordingIndicator).toBe('off')
  expect(visibilityOf({ showInMenuBar: false, showRecordingPill: false }, 'darwin').recordingIndicator).toBe('pill')
})
