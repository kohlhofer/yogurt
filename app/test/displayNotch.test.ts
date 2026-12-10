import { expect, it, vi } from 'vitest'
import { watchDisplayNotch } from '../src/main/displayNotch'
import { runHelper } from '../src/main/calendar'

const events = vi.hoisted(() => new Map<string, () => Promise<void>>())
vi.mock('electron', () => {
  const on = (event: string, refresh: () => Promise<void>) => events.set(event, refresh)
  return { screen: { on }, powerMonitor: { on } }
})
vi.mock('../src/main/calendar', () => ({ runHelper: vi.fn() }))

it('drops obsolete geometry after disconnect and uses the fresh measurement after wake', async () => {
  const measured = { displayId: 1, left: 663, right: 848, height: 32 }
  let old!: (v: unknown) => void
  vi.mocked(runHelper).mockImplementationOnce(() => new Promise(resolve => { old = resolve }))
  const changed = vi.fn()
  watchDisplayNotch(changed)
  vi.mocked(runHelper).mockRejectedValueOnce(new Error('display unavailable'))
  await events.get('display-removed')!()
  old(measured); await Promise.resolve(); await Promise.resolve()
  expect(changed.mock.calls).toEqual([[null]])
  vi.mocked(runHelper).mockResolvedValueOnce({ ...measured, right: 662 })
  await events.get('display-metrics-changed')!()
  expect(changed).toHaveBeenLastCalledWith(null)
  vi.mocked(runHelper).mockResolvedValueOnce(measured)
  await events.get('resume')!()
  expect(changed).toHaveBeenLastCalledWith(measured)
  vi.mocked(runHelper).mockResolvedValueOnce({})
  await events.get('display-added')!()
  expect(changed).toHaveBeenLastCalledWith(null)
  expect(runHelper).toHaveBeenCalledWith(['display-notch'])
})
