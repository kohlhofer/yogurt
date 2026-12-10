import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { helperPath } from '../calendar'

export type FnEvent = 'ready' | 'down' | 'up' | 'cancel' | 'permission' | 'unavailable'

/** AppleFnUsageType is zero for Do Nothing. An unset preference can depend on the keyboard. */
export function fnSystemAction(): Promise<boolean | null> {
  return new Promise(resolve => execFile('/usr/bin/defaults', ['read', 'com.apple.HIToolbox', 'AppleFnUsageType'],
    { timeout: 1200 }, (err, value) => resolve(!err && /^\d+$/.test(value.trim()) ? Number(value) !== 0 : null)))
}

/** key: fn, or a right-side modifier (right-shift, right-option, right-command, right-control), held alone */
export function watchFn(event: (edge: FnEvent) => void, key = 'fn'): () => void {
  const child = spawn(helperPath(), ['fn-watch', key], { stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout })
  let stopped = false
  lines.on('line', line => {
    if (!stopped && (line === 'ready' || line === 'down' || line === 'up' || line === 'cancel')) event(line)
  })
  child.on('error', () => { /* close also reports a failed spawn */ })
  child.once('close', code => { if (!stopped) event(code === 2 ? 'permission' : 'unavailable') })
  return () => { stopped = true; lines.close(); child.stdin.end() }
}
