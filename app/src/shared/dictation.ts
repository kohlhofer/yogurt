/** Dictation (Settings → Dictation): press a shortcut in any app, talk, press it again, and Yogurt types what was said */
import { t } from './i18n'

export type Dictation = { id: string; text: string; at: number; /** how long the person talked */ ms: number }

export class MissingDictationModel extends Error {}
export type DictationProblem = 'microphone-blocked' | 'microphone-device' | 'model' | 'read' | 'clipboard'

export type DictationView =
  | { state: 'hidden' | 'loading' | 'listening' | 'finishing' | 'pasting' }
  | { state: 'error'; problem: DictationProblem; /** available width on the active display, in CSS pixels */ maxWidth?: number }

export type DictationSettings = {
  on: boolean
  playSounds: boolean
  pasteAutomatically: boolean
  restoreClipboard: boolean
  /** An Electron accelerator, standalone Mac Fn, or the empty string for an explicitly cleared binding. */
  shortcut: string
  /** the shortcut could not be claimed: another app has it */
  taken: boolean
  fnStatus?: 'ready' | 'permission' | 'unavailable'
  /** Mac: Yogurt may press paste in other apps (Accessibility) */
  canPaste: boolean
  pasteDeferred: boolean
  /** this computer can dictate (Mac and Windows) */
  available: boolean
}

export const DEFAULT_SHORTCUT = 'CommandOrControl+Shift+Space'

export const DICTATION_SHORTCUTS: Readonly<Record<string, readonly string[]>> = {
  darwin: ['Fn', 'RightOption', 'RightCommand', DEFAULT_SHORTCUT],
  win32: [DEFAULT_SHORTCUT],
}

/** Dictation runs on Mac and Windows; Linux is not supported */
export const dictationAvailable = (platform: string): boolean => platform === 'darwin' || platform === 'win32'

/**
 * A key press in the shortcut field as an Electron accelerator: at least one modifier and one other key; none while
 * only modifiers are down. mac: Command is the Mac's ⌘ (CommandOrControl stays portable across both).
 */
export function acceleratorOf(e: { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }, mac: boolean): string | null {
  if (['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn'].includes(e.key)) return null
  const key = e.code === 'Space' ? 'Space'
    : /^Key[A-Z]$/.test(e.code) ? e.code.slice(3)
    : /^Digit\d$/.test(e.code) ? e.code.slice(5)
    : /^F(?:[1-9]|1\d|2[0-4])$/.test(e.code) ? e.code
    : ({ Enter: 'Return', Tab: 'Tab', Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/' } as Record<string, string>)[e.code]
  if (!key) return null
  const mods = [
    (mac ? e.metaKey : e.ctrlKey) && 'CommandOrControl',
    mac && e.ctrlKey && 'Control',
    e.altKey && 'Alt',
    e.shiftKey && 'Shift',
    !mac && e.metaKey && 'Super',
  ].filter(Boolean) as string[]
  // a function key alone is fine; a letter alone would take that letter from every app
  if (!mods.length && !/^F\d/.test(key)) return null
  return [...mods, key].join('+')
}

/** An accelerator as the keys a person sees: ⌘⇧Space on a Mac, Ctrl+Shift+Space elsewhere */
/** Keys that are a shortcut alone on a Mac, watched by the helper (yogurt-mac fn-watch KEY) rather than registered */
const SOLO_KEYS: Record<string, string> = { Fn: 'fn', RightShift: 'right-shift', RightOption: 'right-option', RightCommand: 'right-command', RightControl: 'right-control' }
export const soloKeyOf = (shortcut: string): string | undefined => SOLO_KEYS[shortcut]
const RIGHT: Record<string, string> = { ShiftRight: 'RightShift', AltRight: 'RightOption', MetaRight: 'RightCommand', ControlRight: 'RightControl' }
const RIGHT_SYMBOL: Record<string, string> = { RightShift: '⇧', RightOption: '⌥', RightCommand: '⌘', RightControl: '⌃' }
/** A right-side modifier let go with nothing else held: a shortcut alone on a Mac (Right Shift, as other dictation apps do) */
export function soloShortcutFrom(e: { code: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean }, mac: boolean): string | null {
  return mac && RIGHT[e.code] && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey ? RIGHT[e.code] : null
}

export function shortcutLabel(accel: string, mac: boolean): string {
  if (mac && accel === 'Fn') return 'Fn'
  if (mac && RIGHT_SYMBOL[accel]) return t('Right {key}', { key: RIGHT_SYMBOL[accel] })
  const parts = accel.split('+')
  if (!mac) return parts.map((p) => ({ CommandOrControl: 'Ctrl', Control: 'Ctrl', Super: 'Win' } as Record<string, string>)[p] ?? p).join('+')
  const sym: Record<string, string> = { CommandOrControl: '⌘', Command: '⌘', Control: '⌃', Alt: '⌥', Shift: '⇧' }
  return parts.map((p) => sym[p] ?? (p === 'Space' ? ' Space' : p)).join('').trim()
}

/** The shortcut's modifier keys as the helpers name them (cmd, ctrl, alt, shift, win): while they're down, it's held */
export function heldKeys(accel: string, mac: boolean): string {
  const names: Record<string, string> = { CommandOrControl: mac ? 'cmd' : 'ctrl', Command: 'cmd', Control: 'ctrl', Alt: 'alt', Shift: 'shift', Super: 'win' }
  return accel.split('+').flatMap((k) => names[k] ?? []).join(',')
}
