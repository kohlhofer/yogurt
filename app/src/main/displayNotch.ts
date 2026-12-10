import { powerMonitor, screen } from 'electron'
import type { DisplayNotch } from '../shared/widgetMorph'
import { runHelper } from './calendar'

/** A display reconfiguration can finish a newer probe before the previous one returns. */
export function watchDisplayNotch(changed: (notch: DisplayNotch | null) => void) {
  let revision = 0
  const refresh = async () => {
    const request = ++revision
    const result = await runHelper(['display-notch']).catch(() => null) as Partial<DisplayNotch> | null
    if (revision !== request) return
    const { displayId, left, right, height } = result ?? {}
    changed(typeof displayId === 'number' && Number.isInteger(displayId) &&
      typeof left === 'number' && Number.isFinite(left) && left >= 0 &&
      typeof right === 'number' && Number.isFinite(right) && right > left &&
      typeof height === 'number' && Number.isFinite(height) && height > 0 ? { displayId, left, right, height } : null)
  }
  screen.on('display-added', refresh)
  screen.on('display-removed', refresh)
  screen.on('display-metrics-changed', refresh)
  powerMonitor.on('resume', refresh)
  void refresh()
}
