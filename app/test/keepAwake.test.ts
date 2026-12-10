import { describe, expect, it, vi } from 'vitest'
import { createKeepAwake } from '../src/main/keepAwake'

describe('keeping the computer awake while recording (#254)', () => {
  it('blocks system sleep (not the display) from start to stop, once', () => {
    const blocker = { start: vi.fn(() => 7), stop: vi.fn(), isStarted: vi.fn(() => true) }
    const k = createKeepAwake(blocker)
    k.started(); k.started()
    expect(blocker.start).toHaveBeenCalledOnce()
    expect(blocker.start).toHaveBeenCalledWith('prevent-app-suspension')
    k.stopped()
    expect(blocker.stop).toHaveBeenCalledWith(7)
    k.stopped()
    expect(blocker.stop).toHaveBeenCalledOnce()
  })
  it('a new recording after one ended blocks sleep again', () => {
    let n = 0
    const blocker = { start: vi.fn(() => ++n), stop: vi.fn(), isStarted: vi.fn(() => true) }
    const k = createKeepAwake(blocker)
    k.started(); k.stopped(); k.started()
    expect(blocker.start).toHaveBeenCalledTimes(2)
    k.stopped()
    expect(blocker.stop).toHaveBeenLastCalledWith(2)
  })
})
