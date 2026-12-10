import { isDeepStrictEqual } from 'node:util'
import { recordingSpeech, silentSpeech } from '../shared/speechWave'
import { BrowserWindow, ipcMain, Notification, screen } from 'electron'
import { join } from 'node:path'
import type { Meeting } from './store'
import { NOTICE_OPEN_MS, WidgetModel } from './widgetModel'
import { onRecordingEvent, recordingFinished } from './capture'
import { onMeetingChange, onMeetingStart, onMeetingStop, stopSavePending } from './meeting'
import { micIsOff, type RecordingIndicator } from '../shared/types'
import { floatingType, floatOverFullScreen } from './float'
import { isFake } from './paths'
import { t, onLanguage } from '../shared/i18n'
import { MAX_WIDGET_SURFACE, notchLayout, type DisplayNotch, widgetLayout, widgetDragLayout, widgetRestLayout, widgetSizedPill, widgetContains, type WidgetSurface, type WidgetLayout } from '../shared/widgetMorph'

const BACKGROUND = process.env.YOGURT_BACKGROUND === '1'
const FIRST_W = 79, FIRST_H = 42

/** Remembered while Yogurt runs, including the next meeting and temporary warning cards. */
let lastWidth = FIRST_W
let lastPosition: { x: number; y: number } | null = null

function fit(bounds: Electron.Rectangle): Electron.Rectangle {
  const { workArea } = screen.getDisplayNearestPoint({ x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) })
  return {
    ...bounds,
    x: Math.max(workArea.x, Math.min(workArea.x + workArea.width - bounds.width, Math.round(bounds.x))),
    y: Math.max(workArea.y, Math.min(workArea.y + workArea.height - bounds.height, Math.round(bounds.y))),
  }
}

function initialPill(area: Electron.Rectangle) {
  return { x: area.x + area.width - lastWidth - 12, y: Math.round(area.y + area.height * 0.38), width: lastWidth, height: FIRST_H }
}

function createWindow(os = 'darwin'): BrowserWindow {
  // the display the person is working on (the mouse is there), not always the main one
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  const bounds = fit({ ...initialPill(workArea), ...lastPosition })
  lastPosition = { x: bounds.x, y: bounds.y }
  const w = new BrowserWindow({
    ...widgetLayout(bounds, screen.getDisplayMatching(bounds).workArea).bounds,
    // One open-sized window avoids native resizing during the morph; transparent space passes clicks through.
    type: floatingType(os, 'panel', false),
    // A frameless Mac panel can enter the menu bar only with unconstrained placement.
    enableLargerThanScreen: os === 'darwin',
    // CSS owns the outline; macOS corner clipping cuts through its border.
    frame: false, transparent: true, roundedCorners: false, hasShadow: false, resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true, focusable: false, acceptFirstMouse: true, show: false,
    webPreferences: { preload: join(__dirname, '../preload/index.cjs'), sandbox: false, backgroundThrottling: false },
  })
  floatOverFullScreen(w)
  w.setIgnoreMouseEvents(true, { forward: true })
  const hash = 'widget'
  if (process.env.ELECTRON_RENDERER_URL) void w.loadURL(`${process.env.ELECTRON_RENDERER_URL}#${hash}`)
  else void w.loadFile(join(__dirname, '../renderer/index.html'), { hash })
  return w
}

function closeAfterLoad(w: BrowserWindow) {
  if (w.isDestroyed()) return
  const close = () => { if (!w.isDestroyed()) w.close() }
  // A tray stop can arrive while the recording window is still navigating to its page.
  if (w.webContents.isLoadingMainFrame()) w.webContents.once('did-stop-loading', close)
  else close()
}

/** every window: the pill draws the level, and the note's recording bar does too */
const broadcast = (channel: string, v: unknown) => { for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, v) }

/**
 * The recording-only pill grows into its transcript and warning. Finished
 * meetings use a native notification. The notch stays visible while paused and while the recording finishes.
 */
export function createWidget(d: { open(meetingId: string): void; stop(meetingId: string): void; foreground(): boolean; recordingIndicator?(): RecordingIndicator; notch?(): DisplayNotch | null; os?: string
  /** the pill or notch came on or went off screen (onScreen): the menu bar leaves its timer to it */
  onScreenChanged?(): void
  /** the computer the windows are made for (a Mac's panel, a tool window elsewhere) */
  windowOs?: string
  /** the computer Yogurt really runs on (tests pass one) */
  platform?: NodeJS.Platform }) {
  const model = new WidgetModel(d.os)
  let speech = silentSpeech
  const floors = { me: [] as number[], them: [] as number[] }
  let win: BrowserWindow | undefined
  /**
   * Linux (X11): Electron crashes when a window is destroyed while the X server still answers about its size, as
   * after stopping a recording a moment after it started. There a stopped pill is only hidden, and destroyed once
   * the next recording has its own window, long after its last resize.
   */
  const retires = (d.platform ?? process.platform) === 'linux'
  let retired: BrowserWindow | undefined
  let pill = { x: 0, y: 0, width: FIRST_W, height: FIRST_H }
  let layout: WidgetLayout | null = null
  let dragFrame: { layout: WidgetLayout; pill: typeof pill; surface: WidgetSurface } | null = null
  let surface: WidgetSurface | null = null
  let pressed = false, ignoring = true, sentPointer: string | null = null
  let pointerTimer: NodeJS.Timeout | undefined
  let sized = false
  let dragPosition: { x: number; y: number } | null = null
  let noteTimer: NodeJS.Timeout | undefined
  let notifyOnChange = false
  /** the person just ended it (the app was in front, or they pressed the pill), so a success banner would only repeat it */
  let stoppedHere = false, stopPressed = false
  let notice: { title: string; body: string; meetingId: string } | null = null
  let notification: Notification | undefined
  /** what a test can see: the window itself is hidden in tests */
  let shown = false
  /** On screen: shown, and its window up once the first surface is painted (visibilityChanged shows it only then). */
  const onScreen = () => shown && sized
  let reported = false
  const report = () => { if (onScreen() !== reported) { reported = !reported; d.onScreenChanged?.() } }

  const hitTest = () => {
    if (!win || win.isDestroyed()) return false
    const cursor = screen.getCursorScreenPoint(), bounds = win.getBounds()
    const x = cursor.x - bounds.x, y = cursor.y - bounds.y
    const ignore = !shown || (!pressed && (!surface || !widgetContains(surface, x, y)))
    if (ignore !== ignoring) { ignoring = ignore; win.setIgnoreMouseEvents(ignore, { forward: true }) }
    // Only a pointer over the window matters; a still or distant pointer sends nothing.
    const over = x >= 0 && y >= 0 && x < bounds.width && y < bounds.height, key = over ? `${x},${y}` : ''
    if (!BACKGROUND && key !== sentPointer) { sentPointer = key; win.webContents.send('widget:pointer', over ? { x, y } : { x: -1, y: -1 }) }
    return over
  }
  // Frame-rate checks only while the pointer is over the window; elsewhere a slow check, and none while hidden.
  // The renderer's own mouse events (forwarded through the click-through area) speed it up at once.
  const poll = () => {
    clearTimeout(pointerTimer)
    if (!shown || BACKGROUND || !win || win.isDestroyed()) return
    pointerTimer = setTimeout(poll, hitTest() || pressed ? 16 : 250)
  }
  const place = (next?: WidgetLayout) => {
    if (!win || win.isDestroyed()) return
    const previous = layout
    layout = next ?? widgetLayout(pill, screen.getDisplayMatching(pill).workArea)
    if (surface && previous) surface = { ...surface, x: surface.x + layout.pill.x - previous.pill.x, y: surface.y + layout.pill.y - previous.pill.y }
    win.setBounds(layout.bounds)
    win.webContents.send('widget:layout', layout)
    hitTest()
  }

  const selectSurface = (choice: RecordingIndicator) => {
    if (!win || win.isDestroyed()) return
    const notch = choice === 'notch' ? d.notch?.() ?? null : null
    const display = notch && screen.getAllDisplays().find(({ id }) => id === notch.displayId)
    const next = display ? notchLayout(display, notch) : null
    if (next ? isDeepStrictEqual(next, layout) : !layout?.notch) return
    // Wait for a hit region from the newly painted surface before accepting clicks.
    if (!BACKGROUND) win.hide()
    surface = null; sized = false; pressed = false; dragPosition = null; dragFrame = null; sentPointer = null
    if (!!layout?.notch !== !!next) win.setAlwaysOnTop(true, next ? 'status' : 'floating', next ? 1 : 0)
    place(next ?? undefined)
  }

  const visibilityChanged = () => {
    const view = model.view(Date.now())
    const choice = d.recordingIndicator?.() ?? 'pill'
    selectSurface(choice)
    shown = !!view && !!win && choice !== 'off' && !d.foreground() && (!!layout?.notch || (view.kind === 'recording' && !view.paused))
    if (!shown) { clearTimeout(pointerTimer); pressed = false; win?.webContents.send('widget:reset') }
    hitTest(); poll(); report()
    if (!win || win.isDestroyed()) return
    // hidden, it is throttled like any hidden window (its clock, meter and preview pause); floating over other apps it
    // runs freely, which is why the window is made with throttling off
    win.webContents.setBackgroundThrottling(!shown)
    if (BACKGROUND) return
    if (!shown) win.hide()
    else if (sized && !win.isVisible()) win.showInactive()
  }

  const push = () => { broadcast('widget:state', model.view(Date.now())); visibilityChanged() }
  // its hints are written here, so a new interface language sends them again
  onLanguage(() => { if (win && !win.isDestroyed()) push() })
  const close = () => {
    clearTimeout(noteTimer)
    shown = false; sized = false; dragPosition = null; dragFrame = null
    clearTimeout(pointerTimer); surface = null; pressed = false; report()
    screen.removeListener('display-added', displayChanged)
    screen.removeListener('display-removed', displayChanged)
    screen.removeListener('display-metrics-changed', displayChanged)
    const w = win
    win = undefined; layout = null
    if (!w || w.isDestroyed()) return
    w.hide()
    if (retires) { w.webContents.setBackgroundThrottling(true); retired = w }
    else closeAfterLoad(w)
  }
  const open = () => {
    if (win && !win.isDestroyed()) return
    screen.on('display-added', displayChanged)
    screen.on('display-removed', displayChanged)
    screen.on('display-metrics-changed', displayChanged)
    const w = win = createWindow(d.windowOs); sized = false; ignoring = true; sentPointer = null
    pill = { ...lastPosition!, width: lastWidth, height: FIRST_H }
    layout = widgetLayout(pill, screen.getDisplayMatching(pill).workArea)
    w.on('closed', () => { if (win === w) { clearTimeout(pointerTimer); win = undefined } })
    if (retired) closeAfterLoad(retired)
    retired = undefined
  }

  onMeetingStart((m) => {
    if (win && model.view(Date.now())?.kind === 'captured') close()
    speech = silentSpeech
    floors.me.length = floors.them.length = 0
    notifyOnChange = false; notice = null; stopPressed = false
    model.start({ id: m.id, title: m.title, transcriptionDeferred: m.transcriptionDeferred, transcriptionManual: m.transcriptionState === 'manual', startedAt: m.resume ? m.resume.startedAt - m.resume.capturedMs : m.startedAt })
    open(); push()
  })
  onMeetingStop((m: Meeting) => {
    if (model.meetingId !== m.id || model.view(Date.now())?.kind !== 'recording') return
    // The following change event reports whether the stopped metadata was saved.
    model.stop(Date.now())
    notifyOnChange = true
    stoppedHere = stopPressed || d.foreground(); stopPressed = false
    if (layout?.notch) {
      const stoppingWindow = win
      const finish = () => { if (win === stoppingWindow && model.view(Date.now())?.kind === 'captured') close() }
      void recordingFinished(m.id).then(finish, finish)
    } else close()
    push()
  })
  // renamed in the note while it records
  onMeetingChange((m: Meeting) => {
    if (model.meetingId !== m.id) return
    model.retitle(m.title)
    model.stopSavePending(stopSavePending(m.id))
    const view = model.view(Date.now())
    if (notifyOnChange && view?.kind === 'captured') {
      notifyOnChange = false
      const completed = { title: view.note?.text ?? (view.crashed ? t('Recording stopped. Your notes are safe.') : t('Meeting captured')), body: m.title, meetingId: m.id }
      const quiet = stoppedHere && !view.note && !view.crashed
      void recordingFinished(m.id).then(() => {
        // The call-ended prompt already owns its native notification.
        if (view.callEnded) return
        notice = completed
        if (quiet || BACKGROUND || isFake() || !Notification.isSupported()) return
        notification?.close()
        notification = new Notification({ title: completed.title, body: completed.body, silent: true })
        notification.on('click', () => d.open(completed.meetingId))
        notification.show()
      }).catch((error) => console.error('could not notify after recording', error))
    }
    push()
  })
  onRecordingEvent((e) => {
    if (!model.meetingId) return
    if (e.t === 'level') {
      speech = recordingSpeech(speech, e, floors, micIsOff(model.micState), performance.timeOrigin + performance.now())
      broadcast('widget:level', { me: e.me, them: e.them, speech })
    } else if (e.t === 'mic-state' && e.meetingId === model.meetingId) {
      if (micIsOff(model.micState) !== micIsOff(e.state)) speech = silentSpeech
      model.micState = e.state
      push()
    } else if (e.t === 'paused' && e.meetingId === model.meetingId) { model.pause(e.paused, e.at); push() }
    else if (e.t === 'warn') {
      model.warn(e.code); push()
      // a notice about the transcript lets the recorder close again by itself
      const id = model.meetingId
      setTimeout(() => { if (model.meetingId === id) push() }, NOTICE_OPEN_MS + 100)
    }
    else if (e.t === 'gave-up') model.gaveUp()
    else if (e.t === 'hiccup') {
      model.hiccup(Date.now()); push()
      // the hiccup note leaves by itself
      clearTimeout(noteTimer)
      noteTimer = setTimeout(push, 4100)
    }
  })

  ipcMain.handle('widget:state', () => model.view(Date.now()))
  const owns = (sender: Electron.WebContents) => !!win && !win.isDestroyed() && sender === win.webContents
  ipcMain.on('widget:open', (e) => {
    const id = model.meetingId
    if (!id || !owns(e.sender)) return
    shown = false
    clearTimeout(pointerTimer); pressed = false; report()
    if (win && !win.isDestroyed()) { win.webContents.send('widget:reset'); hitTest(); win.hide() }
    d.open(id)
  })
  ipcMain.on('widget:stop', (e) => {
    const id = model.meetingId
    if (!id || !owns(e.sender) || model.view(Date.now())?.kind !== 'recording') return
    stopPressed = true
    d.stop(id)
  })
  ipcMain.handle('widget:layout', () => win && !win.isDestroyed() ? layout : null)
  ipcMain.on('widget:surface', (e, value: unknown) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !value || typeof value !== 'object') return
    const r = value as WidgetSurface
    if (![r.x, r.y, r.width, r.height, r.radius].every(n => typeof n === 'number' && Number.isFinite(n)) || r.width <= 0 || r.height <= 0 || r.width > MAX_WIDGET_SURFACE || r.height > MAX_WIDGET_SURFACE || r.radius < 0 || r.radius > 100 || Math.abs(r.x) > MAX_WIDGET_SURFACE || Math.abs(r.y) > MAX_WIDGET_SURFACE) return
    if (!!r.notch !== !!layout?.notch) return
    surface = r; poll()
    // The renderer has painted its first surface before the native window appears.
    if (!sized) { sized = true; visibilityChanged() }
  })
  ipcMain.on('widget:pressed', (e, value: unknown) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || typeof value !== 'boolean') return
    pressed = value; poll()
  })
  ipcMain.on('widget:drag', (e, dx: unknown, dy: unknown) => {
    if (!win || win.isDestroyed() || layout?.notch || e.sender !== win.webContents || typeof dx !== 'number' || typeof dy !== 'number' || !Number.isFinite(dx) || !Number.isFinite(dy)) return
    const from = dragPosition ?? pill
    const x = from.x + dx, y = from.y + dy
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    // Keep the unclamped gesture position so small deltas can cross a display boundary.
    dragPosition = { x, y }
    if (!layout) return
    dragFrame ??= { layout, pill: { ...pill }, surface: surface ?? { ...layout.pill, radius: 10 } }
    const { workArea } = screen.getDisplayNearestPoint({ x: Math.round(x + pill.width / 2), y: Math.round(y + pill.height / 2) })
    if (dragFrame.surface.width > workArea.width || dragFrame.surface.height > workArea.height) {
      pill = fit({ ...pill, x, y }); place(); dragFrame = null; return
    }
    layout = widgetDragLayout(dragFrame.layout, dragFrame.surface, x - dragFrame.pill.x, y - dragFrame.pill.y, workArea)
    pill = { ...layout.pill, x: layout.bounds.x + layout.pill.x, y: layout.bounds.y + layout.pill.y }
    surface = { ...dragFrame.surface, x: dragFrame.surface.x + layout.pill.x - dragFrame.layout.pill.x, y: dragFrame.surface.y + layout.pill.y - dragFrame.layout.pill.y }
    win.setBounds(layout.bounds)
    win.webContents.send('widget:layout', layout)
    hitTest()
  })
  ipcMain.on('widget:drag-end', (e) => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents || !dragPosition) return
    lastPosition = { x: pill.x, y: pill.y }
    dragPosition = null; dragFrame = null
    if (layout && surface && surface.height > FIRST_H + 1) place(widgetRestLayout(layout, screen.getDisplayMatching(pill).workArea, surface.height))
    else place()
  })
  ipcMain.on('widget:size', (e, w: unknown, h: unknown) => {
    if (!win || win.isDestroyed() || !layout || layout.notch || e.sender !== win.webContents || typeof w !== 'number' || !Number.isFinite(w) || w < 60 || w > 340 || h !== FIRST_H || pressed) return
    const next = widgetSizedPill(layout, w)
    if (next.width === pill.width) return
    // Remember the measured pill without moving the native window that contains both shapes.
    layout = { ...layout, pill: next }
    lastWidth = next.width
    pill = { ...next, x: layout.bounds.x + next.x, y: layout.bounds.y + next.y }
    lastPosition = { x: pill.x, y: pill.y }
    win.webContents.send('widget:layout', layout)
  })
  const displayChanged = () => {
    if (!win || win.isDestroyed()) return
    pill = fit(pill); lastPosition = { x: pill.x, y: pill.y }
    if (!layout?.notch) place()
    visibilityChanged()
  }

  return {
    visibilityChanged,
    onScreen,
    owns,
    elapsed: () => model.view(Date.now())?.elapsedMs ?? 0,
    /** the recording is about to stop because its call ended: the finished card says so */
    callEnded: (meetingId: string) => { if (model.meetingId === meetingId) model.callEnded() },
    /** The same actual transcript events used by the main note, delivered to the recorder. */
    transcript: (channel: string, value: unknown) => { if (win && !win.isDestroyed()) win.webContents.send(channel, value) },
    /** for tests: what the widget would show, and where it sits */
    snapshot: () => {
      const painted = surface?.notch ? surface : layout?.pill
      const bounds = layout?.notch && painted ? { x: layout.bounds.x + painted.x, y: layout.bounds.y + painted.y, width: painted.width, height: painted.height } : pill
      const active = win && !win.isDestroyed()
      return { visible: shown, view: model.view(Date.now()), notice, bounds: active ? { ...bounds } : null,
        workArea: (active ? screen.getDisplayMatching(bounds) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())).workArea }
    },
  }
}
