type Blocker = { start(type: 'prevent-app-suspension'): number; stop(id: number): void }

/**
 * While a meeting records, the computer doesn't go to sleep on its own: a laptop left on the table in a room meeting
 * would otherwise idle-sleep and cut the recording off (#254). Only system sleep is held off: the screen still turns
 * off, and closing the lid still sleeps the computer, as people expect.
 */
export function createKeepAwake(blocker: Blocker) {
  let id: number | null = null
  return {
    started() { if (id === null) id = blocker.start('prevent-app-suspension') },
    stopped() { if (id !== null) { blocker.stop(id); id = null } },
  }
}
