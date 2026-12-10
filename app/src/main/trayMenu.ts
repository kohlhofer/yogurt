import { language, t } from '../shared/i18n'
import { dayLabel, daysAgo } from '../shared/dates'
import { formatElapsed } from '../shared/wave'
import type { CalEvent } from './calendar'

export type TrayItem = { id: 'status' | 'warning' | 'open' | 'new' | 'stop' | 'pause' | 'ask' | 'next' | 'record' | 'join' | 'recent' | 'settings' | 'quit' | 'sep' | `note:${string}`; label: string; enabled: boolean; eventId?: string; accelerator?: string; submenu?: TrayItem[] }
type Recent = { id: string; title: string; startedAt: number }

/** Include the full seventh local date so next week's meeting can be seen all day. */
export function trayWindowEnd(now: number): number {
  const end = new Date(now)
  end.setDate(end.getDate() + 8)
  end.setHours(0, 0, 0, 0)
  return end.getTime()
}

export function nextTrayEvent(events: CalEvent[], now = Date.now()): CalEvent | undefined {
  const end = trayWindowEnd(now)
  return events.filter(e => !e.declined && e.end > now && e.start < end && (e.attendees.length > 0 || !!e.url?.trim()))
    .sort((a, b) => a.start - b.start)[0]
}

const MINUTE = 60_000
const TITLE_LIMIT = 22
const graphemes = new Intl.Segmenter()

function shortMeetingTitle(raw: string): string {
  const title = raw.replace(/[\s\p{Cc}]+/gu, ' ').trim() || t('Meeting')
  let length = 0
  for (const { index, segment } of graphemes.segment(title)) {
    if (++length === TITLE_LIMIT && index + segment.length < title.length) return title.slice(0, index).trimEnd() + '…'
  }
  return title
}

/** The system's locale can end in keywords, which Intl rejects as a language tag: a Mac with a Region different from its
 * language reports en-US@rg=eszzzz. Keep the language, and take the region the keyword names (Spain here) for the clock and dates. */
function intlLocale(id: string): string {
  const [tag, keywords = ''] = id.split('@')
  const region = /(?:^|;)rg=([a-z]{2})zzzz(?:;|$)/i.exec(keywords)?.[1]
  return region ? new Intl.Locale(tag, { region: region.toUpperCase() }).toString() : tag
}

export function formatTrayTime(start: number, dated: boolean, locale: string = language(), hour12?: boolean): string {
  const date = new Date(start), tag = intlLocale(locale)
  const time = date.toLocaleTimeString(tag, { hour: 'numeric', minute: '2-digit', hour12 })
  return dated ? `${date.toLocaleDateString(tag, { month: 'short', day: 'numeric' })} ${time}` : time
}

export function trayTitle(active: { elapsedMs: number; paused: boolean } | null, next?: CalEvent, now = Date.now(), clock = formatTrayTime): string {
  if (active) return active.paused ? t('Paused') : formatElapsed(active.elapsedMs)
  if (!next || next.end <= now) return ''
  const title = shortMeetingTitle(next.title)
  if (next.start <= now) return t('Now · {title}', { title })
  const dated = daysAgo(next.start, now) !== 0
  const minutes = Math.ceil((next.start - now) / MINUTE)
  if (dated || minutes > 60) return `${title} · ${clock(next.start, dated)}`
  const time = new Intl.NumberFormat(language(), { style: 'unit', unit: minutes === 60 ? 'hour' : 'minute', unitDisplay: 'narrow' }).format(minutes === 60 ? 1 : minutes)
  return t('{title} · in {time}', { title, time })
}

/** Keep native and hidden-test menus identical; only the native icon is optional. */
export function trayItems(active: { id?: string; title: string; paused?: boolean; fallingBehind?: boolean } | null, next?: CalEvent, recent: Recent[] = [], now = Date.now(), os = 'darwin', clock = formatTrayTime): TrayItem[] {
  const sep: TrayItem = { id: 'sep', label: '', enabled: true }
  const open: TrayItem = { id: 'open', label: t('Open Yogurt'), enabled: true }
  const ask: TrayItem = { id: 'ask', label: t('Ask Yogurt'), enabled: true }
  const settings: TrayItem = { id: 'settings', label: t('Settings…'), accelerator: os === 'darwin' ? 'Command+,' : 'Ctrl+,', enabled: true }
  const quit: TrayItem = { id: 'quit', label: t('Quit Yogurt'), enabled: true }
  const history: TrayItem = { id: 'recent', label: t('Recent'), enabled: recent.length > 0, submenu: [...recent].sort((a, b) => b.startedAt - a.startedAt).slice(0, 5)
    .map(m => ({ id: `note:${m.id}`, label: `${m.title || t('Untitled meeting')} · ${dayLabel(m.startedAt)}`, enabled: true })) }
  if (!active) {
    const meeting: TrayItem[] = []
    if (next) {
      const title = next.title.trim() || t('Meeting')
      const laterDay = next.start > now && daysAgo(next.start, now) !== 0
      const label = next.start <= now ? t('Now · {title}', { title }) : `${title} · ${clock(next.start, laterDay)}`
      meeting.push({ id: 'next', label, enabled: false }, sep)
      if (!laterDay) meeting.push(next.url?.trim()
        ? { id: 'join', label: t('Join and record'), enabled: true, eventId: next.id }
        : { id: 'record', label: t('Record {title}', { title }), enabled: true, eventId: next.id })
    }
    return [...meeting, { id: 'new', label: t('New recording'), enabled: true }, ask, history, sep, open, settings, sep, quit]
  }
  return [
    { id: 'status', label: active.paused ? t('Paused · {title}', { title: active.title }) : t('Recording · {title}', { title: active.title }), enabled: false },
    ...(active.fallingBehind ? [{ id: 'warning' as const, label: t('Yogurt is falling behind. Some lines may be missing.'), enabled: false }] : []),
    { id: 'pause', label: active.paused ? t('Resume recording') : t('Pause recording'), enabled: true },
    { id: 'stop', label: t('Stop recording'), enabled: true }, sep,
    ask, open, history, settings, sep, quit,
  ]
}

/** macOS shows the timer beside its template icon, except while Yogurt's pill or notch is on screen showing the recording
 * (indicatorShown): one live timer on screen. Other platforms mark the running timer in the tooltip. */
export function trayLook(os: string, active: { paused: boolean; indicatorShown?: boolean } | null, elapsedMs: number, next?: CalEvent, now = Date.now(), clock = formatTrayTime): { icon: 'tray' | 'tray-titled' | 'tray-color' | 'tray-recording'; template: boolean; title: string | null; tooltip: string } {
  const tooltip = active?.paused ? t('Recording paused') : active ? t('Yogurt is recording') : 'Yogurt'
  const title = trayTitle(active ? { elapsedMs, paused: active.paused } : null, next, now, clock)
  if (os === 'darwin') {
    const shown = active?.indicatorShown ? '' : title
    // The titled template adds 1 pt between the mark and the native title.
    return { icon: shown ? 'tray-titled' : 'tray', template: true, title: shown, tooltip }
  }
  const recording = active && !active.paused
  // Linux: a tooltip that changes every second makes Electron send the whole menu again each time, and GNOME redraws an
  // open menu, so it blinked once a second while recording (#265). The recording icon already says it's recording.
  if (recording && os === 'linux') return { icon: 'tray-recording', template: false, title: null, tooltip }
  return { icon: recording ? 'tray-recording' : 'tray-color', template: false, title: null, tooltip: recording ? `● ${title}` : title || tooltip }
}

/** dbus-send's answer to NameHasOwner org.kde.StatusNotifierWatcher: is there a tray to show an icon in? */
export const hasTrayHost = (stdout: string): boolean => /\bboolean true\b/.test(stdout)
