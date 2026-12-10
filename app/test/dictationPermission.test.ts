import { EventEmitter } from 'node:events'
import type { FnEvent } from '../src/main/dictation/fn'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { hookDictation } from '../src/main/dictation'
import { DEFAULT_SHORTCUT } from '../src/shared/dictation'

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(), keys: new Map<string, () => void>(),
  send: vi.fn(), paste: vi.fn(), copy: vi.fn(), watchFn: vi.fn<(event: (edge: FnEvent) => void) => () => void>(),
  power: (() => {
    const fns = new Map<string, Set<() => void>>()
    const of = (e: string) => fns.get(e) ?? fns.set(e, new Set()).get(e)!
    return { on: (e: string, f: () => void) => { of(e).add(f) }, off: (e: string, f: () => void) => { of(e).delete(f) },
      emit: (e: string) => { for (const f of of(e)) f() }, listenerCount: (e: string) => of(e).size }
  })(), owner: vi.fn(), hide: vi.fn(), bounds: vi.fn(), ignoreMouse: vi.fn(), sound: vi.fn<(cue: 'start' | 'done', signal: AbortSignal, started?: (at: number) => void) => Promise<void>>(),
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (k: string, f: () => void) => ipc.handlers.set(k, f), on: (k: string, f: () => void) => ipc.handlers.set(k, f) },
  globalShortcut: { register: (k: string, f: () => void) => !!ipc.keys.set(k, f), unregister: (k: string) => ipc.keys.delete(k), isRegistered: (k: string) => ipc.keys.has(k) },
  BrowserWindow: class {
    static getAllWindows() { return [] }
    static fromWebContents(sender: object) { return ipc.owner(sender) }
    webContents = contents
    setIgnoreMouseEvents = ipc.ignoreMouse; loadFile() {} setBounds = ipc.bounds; showInactive() {} hide = ipc.hide; destroy() {} isDestroyed() { return false }
  },
  systemPreferences: { getMediaAccessStatus: () => 'granted' },
  powerMonitor: { on: (e: string, f: () => void) => ipc.power.on(e, f), off: (e: string, f: () => void) => ipc.power.off(e, f) },
  screen: { getCursorScreenPoint: () => ({}), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 700 } }) },
}))
vi.mock('../src/main/dictation/speech', async original => ({ ...await original<object>(), hasDictationSpeech: async () => true }))
vi.mock('../src/main/dictation/sound', () => ({ playDictationSound: ipc.sound }))
vi.mock('../src/main/dictation/fn', () => ({ watchFn: ipc.watchFn, fnSystemAction: async () => true }))
vi.mock('../src/main/float', () => ({ floatingType: vi.fn(), floatOverFullScreen: vi.fn() }))
vi.mock('../src/main/dictation/clipboard', () => ({ createDictationClipboard: () => ({ paste: ipc.paste, copy: ipc.copy }) }))
vi.mock('../src/main/dictation/paste', () => ({ untilReleased: async () => {} }))
vi.mock('../src/main/paths', async (original) => ({ ...await original<object>(), isFake: () => false }))
const contents = { send: ipc.send, getZoomFactor: vi.fn(() => 1) }
beforeEach(() => {
  vi.useFakeTimers()
  const actual = process
  vi.stubGlobal('process', new Proxy(actual, { get: (obj, key) => key === 'platform' ? 'darwin' : Reflect.get(obj, key) }))
  ipc.sound.mockReset().mockResolvedValue(undefined)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); ipc.keys.clear(); ipc.handlers.clear(); vi.clearAllMocks() })

it('explains on enable, defers once, and requests Accessibility only on an explicit Allow', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dictation-permission-'))
  const request = vi.fn(async () => {})
  const phrase = ('Fictional résumé 🍋, "line two".\n').repeat(220).trim()
  expect(phrase.length).toBeGreaterThan(5_000)
  ipc.paste.mockResolvedValue('copied'); ipc.copy.mockResolvedValue(true)
  const service = hookDictation({ profile: dir, settingsFile: join(dir, 'settings.json'), words: () => [],
    read: async () => phrase, canPaste: async () => false, allowPaste: request })
  const call = (key: string, sender: object, ...values: unknown[]) => ipc.handlers.get('dictation:' + key)!({ sender }, ...values)
  const main = {}
  const dictate = async () => {
    ipc.keys.get(DEFAULT_SHORTCUT)!(); await vi.advanceTimersByTimeAsync(0)
    call('audio', contents, new Float32Array(16000))
    ipc.keys.get(DEFAULT_SHORTCUT)!(); await vi.advanceTimersByTimeAsync(10)
  }
  expect((await call('settings', main)).on).toBe(false)
  expect(await call('set', main, { on: true })).toMatchObject({ on: true, canPaste: false, pasteDeferred: false })
  await call('paste-explanation', main, false)
  await dictate()
  expect(ipc.hide).toHaveBeenCalledOnce()
  expect(ipc.send).toHaveBeenCalledWith('dictation:view', { state: 'hidden' })
  expect(ipc.sound.mock.calls.map(([cue]) => cue)).toEqual(['start', 'done'])
  expect(ipc.send).not.toHaveBeenCalledWith('dictation:view', expect.objectContaining({ state: 'copied' }))
  expect(ipc.paste).toHaveBeenCalledExactlyOnceWith(phrase, expect.any(AbortSignal), expect.any(Function), { pasteAutomatically: true, restoreClipboard: false })
  expect(ipc.copy).not.toHaveBeenCalled()
  const [item] = await call('history', main)
  expect(item.text).toBe(phrase)
  expect(await call('copy', main, item.id)).toBe(true)
  expect(ipc.copy).toHaveBeenCalledExactlyOnceWith(phrase)
  expect(request).not.toHaveBeenCalled()
  await call('allow-paste', main)
  expect(request).not.toHaveBeenCalled()
  await call('paste-explanation', main, true)
  await call('allow-paste', main)
  expect(request).toHaveBeenCalledOnce()
  service.stop()
})

it('learns one physical Fn tap, toggles on two taps, supports holds, and persists an empty binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dictation-fn-'))
  const d = { profile: dir, settingsFile: join(dir, 'settings.json'), words: () => [], read: async () => 'fixture',
    canPaste: async () => true, allowPaste: async () => {} }
  const owner = Object.assign(new EventEmitter(), { webContents: { send: vi.fn() }, isFocused: () => true })
  ipc.owner.mockReturnValue(owner)
  const stopWatch = vi.fn()
  ipc.watchFn.mockReturnValue(stopWatch)
  ipc.paste.mockResolvedValue('pasted')
  const service = hookDictation(d)
  const call = (k: string, ...args: unknown[]) => ipc.handlers.get('dictation:' + k)!({ sender: owner.webContents }, ...args)
  await call('set', { on: true })
  call('pick', true)
  expect(ipc.keys.has(DEFAULT_SHORTCUT)).toBe(false)
  const fn = ipc.watchFn.mock.calls[0][0]
  fn('ready'); fn('down'); fn('up')
  expect(owner.webContents.send).toHaveBeenCalledWith('dictation:fn-picked', true)
  expect(ipc.send).not.toHaveBeenCalledWith('dictation:listen', undefined)
  await call('set', { shortcut: 'Fn' }); call('pick', false)
  const speak = () => ipc.handlers.get('dictation:audio')!({ sender: contents }, new Float32Array(16000).fill(.05))
  fn('up'); fn('down'); fn('up'); await vi.advanceTimersByTimeAsync(0); speak()
  fn('down'); fn('cancel') // A chord must not stop the running tap dictation.
  expect(ipc.paste).not.toHaveBeenCalled()
  fn('down'); fn('up'); await vi.advanceTimersByTimeAsync(1)
  expect(ipc.paste).toHaveBeenCalledTimes(1)
  fn('down'); await vi.advanceTimersByTimeAsync(0); speak(); await vi.advanceTimersByTimeAsync(450); fn('up')
  await vi.advanceTimersByTimeAsync(1)
  expect(ipc.paste).toHaveBeenCalledTimes(2)
  fn('down'); fn('cancel'); fn('up')
  expect(ipc.paste).toHaveBeenCalledTimes(2)
  call('pick', true); owner.emit('blur')
  expect(owner.listenerCount('closed')).toBe(0)
  expect((await call('set', { shortcut: '' })).shortcut).toBe('')
  expect(stopWatch).toHaveBeenCalledOnce()
  expect(ipc.keys.size).toBe(0)
  service.stop()
  const reopened = hookDictation(d)
  expect(await call('settings')).toMatchObject({ on: true, shortcut: '' })
  expect(ipc.watchFn).toHaveBeenCalledOnce()
  expect(ipc.keys.size).toBe(0)
  reopened.stop()
})

function soundFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'dictation-sounds-'))
  const settingsFile = join(dir, 'settings.json')
  writeFileSync(settingsFile, JSON.stringify({ dictation: { on: true, shortcut: 'F8' } }))
  const read = vi.fn(async (_samples: Float32Array) => 'fixture')
  const deps = { profile: dir, settingsFile, words: () => [], read, canPaste: async () => true, allowPaste: async () => {} }
  const service = hookDictation(deps)
  const call = (key: string, sender: object, ...args: unknown[]) => ipc.handlers.get('dictation:' + key)!({ sender }, ...args)
  const press = () => ipc.keys.get('F8')!()
  const audio = (value: number) => call('audio', contents, new Float32Array(16000).fill(value))
  return { service, deps, call, press, audio, read }
}

it('lets clicks pass through the overlay except when it offers a recovery action', async () => {
  const { service, press, call } = soundFixture()
  expect(ipc.ignoreMouse).toHaveBeenLastCalledWith(true)
  press(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.ignoreMouse).toHaveBeenLastCalledWith(true)
  call('mic-error', contents, true)
  expect(ipc.ignoreMouse).toHaveBeenLastCalledWith(false) // Open Settings is clickable.
  press(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.ignoreMouse).toHaveBeenLastCalledWith(true)
  call('mic-error', contents, false)
  expect(ipc.ignoreMouse).toHaveBeenLastCalledWith(true)
  service.stop()
})

it('fits the capsule and its recovery message around the same bottom anchor', async () => {
  const { service, press, call } = soundFixture()
  press(); await vi.advanceTimersByTimeAsync(0)
  const compact = { x: 476, y: 628, width: 49, height: 38 }
  expect(ipc.bounds).toHaveBeenLastCalledWith(compact)
  contents.getZoomFactor.mockReturnValueOnce(2.5).mockReturnValueOnce(2.5)
  call('mic-error', contents, true)
  expect(ipc.send).toHaveBeenCalledWith('dictation:view', { state: 'error', problem: 'microphone-blocked', maxWidth: 400 })
  const before = ipc.bounds.mock.calls.length
  call('size', {}, 'microphone-blocked', 332, 38)
  call('size', contents, 'model', 332, 38)
  call('size', contents, 'microphone-blocked', NaN, 38)
  expect(ipc.bounds).toHaveBeenCalledTimes(before)
  call('size', contents, 'microphone-blocked', 331.25, 55.5)
  expect(ipc.bounds).toHaveBeenLastCalledWith({ x: 334, y: 610, width: 332, height: 56 })
  contents.getZoomFactor.mockReturnValueOnce(1.5)
  call('size', contents, 'microphone-blocked', 331.25, 55.5)
  expect(ipc.bounds).toHaveBeenLastCalledWith({ x: 252, y: 582, width: 497, height: 84 })
  press(); await vi.advanceTimersByTimeAsync(0)
  call('size', contents, 'microphone-blocked', 332, 56)
  expect(ipc.bounds).toHaveBeenLastCalledWith(compact)
  service.stop()
})

it('opens the mic at the shortcut and retains the first samples while the start sound is still playing', async () => {
  const { service, call, press, audio, read } = soundFixture()
  let finishStart!: () => void, finishDone!: () => void
  ipc.sound.mockImplementationOnce(() => new Promise(resolve => { finishStart = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { finishDone = resolve }))
  ipc.paste.mockResolvedValue('copied')
  press()
  expect(ipc.send).toHaveBeenCalledWith('dictation:listen', undefined)
  audio(0.75) // Speech at the shortcut, before the sound worker even starts.
  await vi.advanceTimersByTimeAsync(0)
  expect(ipc.sound.mock.calls.map(([cue]) => cue)).toEqual(['start'])
  call('ready', contents)
  audio(0.5) // Speech over the still-playing cue.
  finishStart(); await vi.advanceTimersByTimeAsync(0)
  audio(0.125)
  press(); await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledOnce()
  const [samples] = read.mock.calls[0]
  expect(samples.length).toBe(48000)
  for (const [i, value] of [0.75, 0.5, 0.125].entries()) {
    expect(samples.subarray(i * 16000, (i + 1) * 16000).every(sample => sample === value)).toBe(true)
  }
  expect(ipc.sound.mock.calls.map(([cue]) => cue)).toEqual(['start', 'done'])
  expect(ipc.hide).toHaveBeenCalledOnce() // Done is still playing.
  finishDone()
  service.stop()
})

it('a sleep or a screen lock ends a dictation that is listening', async () => {
  for (const event of ['suspend', 'lock-screen']) {
    const { service, press, read } = soundFixture()
    press(); await vi.advanceTimersByTimeAsync(0)
    ipc.send.mockClear()
    ipc.power.emit(event); await vi.advanceTimersByTimeAsync(0)
    expect(ipc.send).toHaveBeenCalledWith('dictation:stop-listening', undefined)
    expect(read).not.toHaveBeenCalled()
    service.stop()
    expect(ipc.power.listenerCount(event)).toBe(0)
  }
})

it('stops the microphone and cancels the cue on a quick stop without reopening capture', async () => {
  const { service, press, read } = soundFixture()
  let finish!: () => void
  ipc.sound.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  press(); await vi.advanceTimersByTimeAsync(0)
  press(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.sound.mock.calls[0][1].aborted).toBe(true)
  finish(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.send.mock.calls.filter(([channel]) => channel === 'dictation:listen')).toHaveLength(1)
  expect(ipc.send).toHaveBeenCalledWith('dictation:stop-listening', undefined)
  expect(ipc.sound).toHaveBeenCalledTimes(1)
  expect(read).not.toHaveBeenCalled()
  service.stop()
})

it('defaults existing profiles to sounds on, applies changes to the active dictation and persists the switch', async () => {
  const { service, deps, call, press, audio } = soundFixture()
  expect(await call('settings', {})).toMatchObject({ playSounds: true, on: true, shortcut: 'F8' })
  await call('set', {}, { playSounds: false })
  expect(JSON.parse(readFileSync(deps.settingsFile, 'utf8')).dictation).toMatchObject({ playSounds: false, on: true, shortcut: 'F8' })
  ipc.paste.mockResolvedValue('copied')
  press(); await vi.advanceTimersByTimeAsync(0); audio(0.125); press(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.sound).not.toHaveBeenCalled()
  expect(ipc.hide).toHaveBeenCalledOnce()

  // A silent start can still finish audibly if the setting changes while speaking.
  press(); await vi.advanceTimersByTimeAsync(0); audio(0.125)
  await call('set', {}, { playSounds: true })
  ipc.paste.mockResolvedValue('pasted')
  press(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.sound.mock.calls.map(([cue]) => cue)).toEqual(['done'])
  await call('set', {}, { playSounds: false })
  expect(ipc.sound.mock.calls[0][1].aborted).toBe(true)
  service.stop()
  const reopened = hookDictation(deps)
  expect(await call('settings', {})).toMatchObject({ playSounds: false, on: true, shortcut: 'F8' })
  reopened.stop()
})

it('opens the next microphone even while an interrupted finish sound is still stopping', async () => {
  const { service, call, press, audio } = soundFixture()
  let ended!: () => void
  ipc.sound.mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise(resolve => { ended = resolve }))
  ipc.paste.mockResolvedValue('pasted')
  press(); await vi.advanceTimersByTimeAsync(0); audio(0.125); press(); await vi.advanceTimersByTimeAsync(0)
  ipc.send.mockClear()
  await call('set', {}, { playSounds: false })
  press(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.sound.mock.calls[1][1].aborted).toBe(true)
  expect(ipc.send).toHaveBeenCalledWith('dictation:listen', undefined)
  audio(0.125)
  ended(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.send.mock.calls.filter(([channel]) => channel === 'dictation:listen')).toHaveLength(1)
  service.stop()
})

it('the shortcut opens the next dictation at once while the last one is still being read', async () => {
  const { service, press, audio, read } = soundFixture()
  let late!: (words: string) => void
  read.mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
  ipc.paste.mockResolvedValue('pasted')
  press(); await vi.advanceTimersByTimeAsync(0); audio(0.125)
  press(); await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledOnce()
  ipc.send.mockClear()
  press()
  expect(ipc.send).toHaveBeenCalledWith('dictation:view', { state: 'listening' })
  expect(ipc.send).toHaveBeenCalledWith('dictation:listen', undefined)
  // the old words come quickly: typed, ahead of the new take's
  late('old words'); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.paste).toHaveBeenCalledExactlyOnceWith('old words', expect.any(AbortSignal), expect.any(Function), { pasteAutomatically: true, restoreClipboard: false })
  audio(0.125); press(); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.paste.mock.calls.map(([text]) => text)).toEqual(['old words', 'fixture'])
  service.stop()
})

it('Fn opens the next dictation at once while the last one is still being read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dictation-fn-busy-'))
  const settingsFile = join(dir, 'settings.json')
  writeFileSync(settingsFile, JSON.stringify({ dictation: { on: true, shortcut: 'Fn' } }))
  let late!: (words: string) => void
  const read = vi.fn((_samples: Float32Array) => new Promise<string>(resolve => { late = resolve }))
  ipc.watchFn.mockReturnValue(() => {})
  ipc.paste.mockResolvedValue('pasted')
  const service = hookDictation({ profile: dir, settingsFile, words: () => [], read, canPaste: async () => true, allowPaste: async () => {} })
  const fn = ipc.watchFn.mock.calls[0][0]
  const speak = () => ipc.handlers.get('dictation:audio')!({ sender: contents }, new Float32Array(16000).fill(.05))
  fn('ready'); fn('down'); fn('up'); await vi.advanceTimersByTimeAsync(0); speak()
  fn('down'); fn('up'); await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledOnce()
  ipc.send.mockClear()
  fn('down')
  expect(ipc.send).toHaveBeenCalledWith('dictation:view', { state: 'listening' })
  fn('up'); await vi.advanceTimersByTimeAsync(0); speak()
  // the old words come late, and its start cue was never heard (it may have started in a password field): dropped
  await vi.advanceTimersByTimeAsync(2500)
  late('old words'); await vi.advanceTimersByTimeAsync(0)
  expect(ipc.paste).not.toHaveBeenCalled()
  expect(await ipc.handlers.get('dictation:history')!({})).toEqual([])
  fn('down'); fn('up'); await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(2)
  service.stop()
})

it.each(['darwin', 'win32'])('defaults and persists both paste preferences, and keeps history for each delivery on %s', async platform => {
  const actual = process
  vi.stubGlobal('process', new Proxy(actual, { get: (obj, key) => key === 'platform' ? platform : Reflect.get(obj, key) }))
  const { service, deps, call, press, audio } = soundFixture()
  expect(await call('settings', {})).toMatchObject({ pasteAutomatically: true, restoreClipboard: false, canPaste: true })
  await call('set', {}, { pasteAutomatically: 'false', restoreClipboard: 1 })
  expect(await call('settings', {})).toMatchObject({ pasteAutomatically: true, restoreClipboard: false })
  for (const pasteAutomatically of [true, false]) for (const restoreClipboard of [false, true]) {
    const options = { pasteAutomatically, restoreClipboard }
    await call('set', {}, options)
    ipc.paste.mockResolvedValue(pasteAutomatically ? 'pasted' : 'copied')
    press(); await vi.advanceTimersByTimeAsync(0); audio(0.125); press(); await vi.advanceTimersByTimeAsync(0)
    expect(ipc.paste).toHaveBeenLastCalledWith('fixture', expect.any(AbortSignal), expect.any(Function), options)
    expect(JSON.parse(readFileSync(deps.settingsFile, 'utf8')).dictation).toMatchObject(options)
  }
  expect((await call('history', {})).map((item: { text: string }) => item.text)).toEqual(['fixture', 'fixture', 'fixture', 'fixture'])
  service.stop()
  const reopened = hookDictation(deps)
  expect(await call('settings', {})).toMatchObject({ pasteAutomatically: false, restoreClipboard: true })
  reopened.stop()
})
