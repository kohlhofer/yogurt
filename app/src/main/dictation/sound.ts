import { spawn } from 'node:child_process'
import { helperPath } from '../calendar'

/** Keep successive cues from overlapping. Microphone capture runs independently. */
export function playDictationSound(cue: 'start' | 'done', signal: AbortSignal, started?: (at: number) => void): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const child = spawn(helperPath(), ['dictation-sound', cue], { stdio: 'ignore', windowsHide: true, signal, timeout: 5000 })
    if (started) child.once('spawn', () => { if (!signal.aborted) started(performance.timeOrigin + performance.now()) })
    child.on('error', () => { /* A missing or cancelled helper also emits close. */ })
    child.once('close', () => resolve())
  })
}
