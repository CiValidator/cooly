// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { startLane, stopLane } from './lane/main'
import { clearLaneEnv } from './server/env'

/**
 * OpenCode's server plugin entry. The CLI loads this into the same Bun process
 * that makes provider requests, so the lane can bind its ports and the
 * environment can be corrected in the only process where that matters.
 */
interface ServerContext {
  scope?: { addFinalizer?(fn: () => void | Promise<void>): void }
  onCleanup?(fn: () => void | Promise<void>): void
}

const server = {
  id: 'proxy',
  setup(ctx: unknown): void {
    const c = ctx as ServerContext | undefined
    void startLane(ctx).catch(err => {
      // Fail-open, not fail-closed: a lane that cannot start must not leave a
      // dead proxy in the environment.
      clearLaneEnv()
      process.stderr.write(`Proxy: lane did not start: ${(err as Error).message}\n`)
    })
    const finish = () => stopLane()
    c?.scope?.addFinalizer?.(finish)
    c?.onCleanup?.(finish)
  },
}

export default server
