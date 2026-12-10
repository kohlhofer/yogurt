import { BrowserWindow, globalShortcut, ipcMain, powerMonitor, screen, systemPreferences } from 'electron'
import { join } from 'node:path'
import { DEFAULT_SHORTCUT, dictationAvailable, heldKeys, soloKeyOf, type DictationSettings, type DictationView } from '../../shared/dictation'
import { floatingType, floatOverFullScreen } from '../float'
import { loadSettings, updateSettings } from '../settings'
import { isFake } from '../paths'
import { createHistory } from './history'
import { untilReleased } from './paste'
import { createDictationClipboard } from './clipboard'
import { fnSystemAction, watchFn, type FnEvent } from './fn'
import { createDictation } from './session'
import { hasDictationSpeech } from './speech'
import { playDictationSound } from './sound'

// A 41 × 30 capsule with four transparent pixels on each side.
const W = 49, H = 38
const RECOVERY_W = 520, RECOVERY_H = 132

/**
 * Dictation (Settings → Dictation, off until turned on): a shortcut starts capture and a level meter, and the next press types the final words. Mac and Windows; never Linux.
 */
export function hookDictation(d: { settingsFile: string; profile: string; english?(): boolean; canPaste(): Promise<boolean>; allowPaste(): Promise<void>; read(samples: Float32Array, signal: AbortSignal, words: string[]): Promise<string>; words(): string[]
  /** a dictation started or ended */
  active?(on: boolean): void
  /** starts the speech model on a press (settles once it's loaded; undefined: it is) */
  warm?(): Promise<void> | undefined }) {
  const available = dictationAvailable(process.platform)
  const history = createHistory(join(d.profile, 'dictations.json'))
  let win: BrowserWindow | undefined
  let workArea: Electron.Rectangle | undefined
  let registered: string | null = null
  let picker: BrowserWindow | undefined
  let stopFn: (() => void) | undefined, watching: string | undefined
  let fnStatus: DictationSettings['fnStatus']
  let fnDown: 'pick' | 'start' | 'stop' | undefined
  let taken = false
  let latest: DictationView | undefined
  let listening = false
  let micRequest: AbortSignal | undefined
  let cue: AbortController | undefined
  let quiet = Promise.resolve()

  const conf = () => {
    const s = loadSettings(d.settingsFile)
    return { on: available && s.dictation?.on === true, shortcut: s.dictation?.shortcut ?? DEFAULT_SHORTCUT,
      playSounds: s.dictation?.playSounds !== false, pasteAutomatically: s.dictation?.pasteAutomatically !== false,
      restoreClipboard: s.dictation?.restoreClipboard === true }
  }
  const settings = async (): Promise<DictationSettings> => ({ ...conf(), taken, available, fnStatus,
    canPaste: process.platform !== 'darwin' || await d.canPaste(),
    pasteDeferred: loadSettings(d.settingsFile).dictation?.pasteDeferred === true })
  const setPasteDeferred = (pasteDeferred: boolean) => {
    updateSettings(d.settingsFile, { dictation: { ...loadSettings(d.settingsFile).dictation, pasteDeferred } })
    toSettingsWindows('dictation:settings-changed')
  }
  const toSettingsWindows = (channel: string, v?: unknown) => { for (const w of BrowserWindow.getAllWindows()) if (w !== win && !w.isDestroyed()) w.webContents.send(channel, v) }

  const pill = (): BrowserWindow => {
    if (win && !win.isDestroyed()) return win
    win = new BrowserWindow({
      width: W, height: H, show: false, frame: false, transparent: true, roundedCorners: false, hasShadow: false, resizable: false, movable: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, focusable: false,
      // a Mac panel that never takes focus: the app the person is typing in keeps it, so paste lands there
      type: floatingType(process.platform, 'panel', false),
      webPreferences: { preload: join(__dirname, '../preload/index.cjs'), sandbox: false, backgroundThrottling: false },
    })
    floatOverFullScreen(win)
    win.setIgnoreMouseEvents(true)
    const hash = 'dictation'
    if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}#${hash}`)
    else void win.loadFile(join(__dirname, '../renderer/index.html'), { hash })
    return win
  }
  const send = (channel: string, v?: unknown) => { if (win && !win.isDestroyed()) win.webContents.send(channel, v) }
  function fit(cssWidth: number, cssHeight: number) {
    if (!workArea || !win || win.isDestroyed()) return
    const zoom = win.webContents.getZoomFactor()
    const width = Math.min(workArea.width, Math.ceil(Math.min(RECOVERY_W, Math.max(W, cssWidth)) * zoom))
    const height = Math.min(workArea.height, Math.ceil(Math.min(RECOVERY_H, Math.max(H, cssHeight)) * zoom))
    // Four pixels of transparent inset put the capsule at the original 38 px bottom offset.
    win.setBounds({ x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + Math.max(0, workArea.height - height - 34), width, height })
  }

  const play = (which: 'start' | 'done', started?: (at: number) => void) => {
    cue?.abort()
    if (!conf().playSounds || isFake()) return
    const controller = cue = new AbortController()
    // Serialize only the sounds. Capture starts independently, including on a quick restart.
    quiet = quiet.then(() => playDictationSound(which, controller.signal, started)).catch(() => {})
  }
  const transfer = createDictationClipboard()
  const session = createDictation({
    hasSpeech: (samples, signal) => isFake() ? Promise.resolve(true) : hasDictationSpeech(samples, signal),
    read: (samples, signal) => d.read(samples, signal, d.words()),
    words: d.words,
    english: d.english,
    active: d.active,
    warm: d.warm,
    level: packet => send('dictation:level', packet),
    type: (text, signal, beforePaste) => {
      const { pasteAutomatically, restoreClipboard } = conf()
      return isFake() ? Promise.resolve('pasted') : transfer.paste(text, signal, beforePaste, { pasteAutomatically, restoreClipboard })
    },
    show() {
      const w = pill()
      // the screen the person is working on (the mouse is there), a little above the bottom
      workArea = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
      fit(W, H)
      w.showInactive()
    },
    hide() {
      latest = undefined
      workArea = undefined
      if (win && !win.isDestroyed()) {
        win.hide()
        win.webContents.send('dictation:view', { state: 'hidden' })
      }
      globalShortcut.unregister('Escape')
    },
    doneSound() { play('done') },
    listen(signal) {
      micRequest = signal
      const startMic = (granted: boolean) => {
        if (micRequest !== signal || signal.aborted) return
        if (!granted) { session.fail('microphone-blocked'); return }
        listening = true
        send('dictation:listen')
        play('start', process.platform === 'darwin' ? at => session.startCueRequested(at, signal) : undefined)
      }
      if (!globalShortcut.isRegistered('Escape')) globalShortcut.register('Escape', () => session.escape())
      const status = process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('microphone') : 'granted'
      if (status === 'not-determined') {
        void systemPreferences.askForMediaAccess('microphone').then(startMic, () => startMic(false))
      } else if (status === 'granted') startMic(true)
      else queueMicrotask(() => startMic(false))
    },
    stopListening() {
      micRequest = undefined
      cue?.abort()
      listening = false
      send('dictation:stop-listening'); globalShortcut.unregister('Escape')
    },
    send(view) {
      if (win && !win.isDestroyed()) {
        if (view.state === 'error' && workArea) {
          fit(RECOVERY_W, RECOVERY_H)
          view = { ...view, maxWidth: Math.min(RECOVERY_W, Math.floor(workArea.width / win.webContents.getZoomFactor())) }
        }
        const hasAction = view.state === 'error' && (view.problem === 'microphone-blocked' || view.problem === 'model')
        win.setIgnoreMouseEvents(!hasAction)
      }
      latest = view
      send('dictation:view', view)
    },
    save(text, ms) { history.add(text, ms); toSettingsWindows('dictation:history-changed') },
  })

  function cancelFnPress() {
    if (fnDown === 'start' && session.active()) session.cancel()
    fnDown = undefined
  }
  function fnEvent(edge: FnEvent) {
    if (edge === 'ready' || edge === 'permission' || edge === 'unavailable') {
      if (edge !== 'ready') cancelFnPress()
      if (edge !== fnStatus) { fnStatus = edge; toSettingsWindows('dictation:settings-changed') }
    } else if (edge === 'cancel') {
      if (fnDown === 'pick') picker?.webContents.send('dictation:fn-picked', false)
      cancelFnPress()
    } else if (edge === 'down' && !fnDown) {
      if (picker) fnDown = 'pick'
      else if (session.listening()) fnDown = 'stop'
      else if (session.press()) fnDown = 'start'
    } else if (edge === 'up') {
      if (fnDown === 'pick' && picker?.isFocused()) picker.webContents.send('dictation:fn-picked', true)
      if (fnDown === 'start') session.release()
      // Fn is already up: the press that finishes counts once, and the next Fn down starts another
      if (fnDown === 'stop' && session.listening()) { session.press(); session.release() }
      fnDown = undefined
    }
  }

  /** Suspend the current binding while the field learns its replacement. */
  const apply = (retryFn = false) => {
    const c = conf()
    if (registered && (picker || !c.on || registered !== c.shortcut)) { globalShortcut.unregister(registered); registered = null }
    taken = false
    // Fn while the field picks (the page can't see it); Fn or a right-side modifier as the shortcut itself
    const watchKey = process.platform !== 'darwin' ? undefined : picker ? 'fn' : c.on ? soloKeyOf(c.shortcut) : undefined
    const useFn = !!watchKey
    if (stopFn && (!useFn || watchKey !== watching || (retryFn && (fnStatus === 'permission' || fnStatus === 'unavailable')))) {
      stopFn(); stopFn = undefined; cancelFnPress()
      if (!useFn) fnStatus = undefined
    }
    if (useFn && !stopFn && !isFake()) { stopFn = watchFn(fnEvent, watchKey); watching = watchKey }
    if (c.on && c.shortcut && !picker && !registered && !soloKeyOf(c.shortcut)) {
      const keys = heldKeys(c.shortcut, process.platform === 'darwin')
      const pressed = () => {
        const signal = session.press()
        // held, it's push to talk: letting go finishes; a tap leaves it listening for the next press
        if (signal) void untilReleased(keys, signal).then(() => { if (!signal.aborted) session.release() })
      }
      try { taken = !globalShortcut.register(c.shortcut, pressed) } catch { taken = true }
      if (!taken) registered = c.shortcut
      else console.warn('DICTATION shortcut-taken')
    }
    if (c.on && c.shortcut && !picker) pill()
    if ((!c.on || !c.shortcut) && win && !win.isDestroyed()) { session.cancel(); win.destroy(); win = undefined }
  }

  function leavePicker() {
    picker?.removeListener('blur', endPick)
    picker?.removeListener('closed', endPick)
    picker = undefined
    cancelFnPress()
  }
  function endPick() { leavePicker(); apply() }
  ipcMain.on('dictation:pick', (event, start) => {
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || owner === win || (picker && picker !== owner)) return
    if (start === true && owner.isFocused() && !picker) {
      if (session.active()) session.cancel()
      cancelFnPress()
      picker = owner
      owner.once('blur', endPick); owner.once('closed', endPick)
      apply(true)
    } else if (start === false && picker === owner) endPick()
  })
  ipcMain.handle('dictation:fn-system-action', () => {
    if (process.platform !== 'darwin' || isFake()) return null
    apply(true)
    return fnSystemAction()
  })
  ipcMain.handle('dictation:settings', () => settings())
  ipcMain.handle('dictation:set', (_e, patch: unknown) => {
    const p = (patch ?? {}) as { on?: unknown; shortcut?: unknown; playSounds?: unknown; pasteAutomatically?: unknown; restoreClipboard?: unknown }
    const now = loadSettings(d.settingsFile).dictation ?? {}
    if (typeof p.shortcut === 'string' && p.shortcut !== conf().shortcut && session.active()) session.cancel()
    updateSettings(d.settingsFile, { dictation: {
      ...now,
      ...(p.on === true && !now.on ? { pasteDeferred: false } : {}),
      ...(typeof p.on === 'boolean' ? { on: p.on } : {}),
      ...(typeof p.playSounds === 'boolean' ? { playSounds: p.playSounds } : {}),
      ...(typeof p.pasteAutomatically === 'boolean' ? { pasteAutomatically: p.pasteAutomatically } : {}),
      ...(typeof p.restoreClipboard === 'boolean' ? { restoreClipboard: p.restoreClipboard } : {}),
      ...(typeof p.shortcut === 'string' && p.shortcut.length < 60 ? { shortcut: p.shortcut } : {}),
    } })
    if (p.playSounds === false || p.on === false) cue?.abort()
    apply()
    return settings()
  })
  ipcMain.handle('dictation:history', () => history.list())
  ipcMain.handle('dictation:copy', (_e, id: unknown) => {
    const item = history.list().find((d) => d.id === id)
    return item ? transfer.copy(item.text).catch(() => false) : false
  })
  ipcMain.handle('dictation:remove', (_e, id: unknown) => { if (typeof id === 'string') history.remove(id); return history.list() })
  ipcMain.handle('dictation:clear', () => { history.clear(); return history.list() })
  ipcMain.handle('dictation:paste-explanation', (_event, show) => {
    if (typeof show === 'boolean' && conf().on) setPasteDeferred(!show)
    return settings()
  })
  ipcMain.handle('dictation:allow-paste', async (event) => {
    if (process.platform !== 'darwin') return true
    if (event.sender === win?.webContents || !conf().on || loadSettings(d.settingsFile).dictation?.pasteDeferred) return false
    if (await d.canPaste()) return true
    setPasteDeferred(true)
    await d.allowPaste()
    return d.canPaste()
  })
  ipcMain.on('dictation:ready', (event) => {
    if (event.sender !== win?.webContents) return
    if (latest) send('dictation:view', latest)
    if (listening) send('dictation:listen')
  })
  ipcMain.on('dictation:size', (event, problem, width, height) => {
    if (event.sender !== win?.webContents || latest?.state !== 'error' || latest.problem !== problem) return
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) fit(width, height)
  })
  // the pill's microphone: 16 kHz mono floats
  ipcMain.on('dictation:audio', (event, samples: unknown, startedAt: unknown) => {
    if (!listening || event.sender !== win?.webContents || !(samples instanceof Float32Array)) return
    session.audio(samples, typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : undefined)
  })
  ipcMain.on('dictation:mic-error', (event, blocked: unknown) => {
    if (event.sender !== win?.webContents || !session.active()) return
    console.warn('DICTATION microphone-unavailable')
    session.fail(blocked === true ? 'microphone-blocked' : 'microphone-device')
  })

  // end-to-end tests: a dictation of so many seconds, as if spoken, without a microphone
  if (isFake()) Object.assign(((globalThis as Record<string, unknown>).__fake__ ??= {}) as object, {
    dictate: async (seconds: number) => {
      session.press(); session.release()
      session.audio(new Float32Array(16000 * seconds).fill(0.05))
      await new Promise((r) => setTimeout(r, 900))
      session.press()
    },
    dictationWindow: () => !!win && !win.isDestroyed() && win.isVisible(),
  })

  // asleep or locked, the microphone track ends: a dictation going then would sit listening to nothing
  const asleep = () => { if (session.active()) session.cancel() }
  powerMonitor.on('suspend', asleep)
  powerMonitor.on('lock-screen', asleep)
  apply()
  return { apply, stop() { powerMonitor.off('suspend', asleep); powerMonitor.off('lock-screen', asleep); cue?.abort(); leavePicker(); stopFn?.(); session.cancel(); if (registered) globalShortcut.unregister(registered); win?.destroy() } }
}
