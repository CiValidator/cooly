// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { join } from 'node:path'
import { coolyRoot, journalPath, laneLogPath, opencodeLogPath } from '../shared/paths'
import { openLog } from '../shared/log'
import { createLane, type LaneHandle } from '../server/lane'
import { clearLaneEnv } from '../server/env'

declare const __COOLY_VERSION__: string

type Lane = LaneHandle & { stop(): Promise<void> }

/**
 * A plugin rebuild evaluates this module again. A plain module variable would
 * start empty in the new copy, so a second lane would try to bind the ports the
 * first one still holds and fail on every reload. The handle and its reference
 * count live on the process instead, and each evaluated copy takes one
 * reference, so an unload only stops the lane when the last copy lets go.
 */
interface SharedLane {
  handle: Lane
  refs: number
}

const LANE_SLOT = Symbol.for('cooly.lane')

function sharedLane(): SharedLane | null {
  const value = (globalThis as unknown as Record<symbol, unknown>)[LANE_SLOT]
  if (typeof value !== 'object' || value === null) return null
  const shared = value as SharedLane
  return typeof shared.handle?.stop === 'function' ? shared : null
}

function setSharedLane(value: SharedLane | null): void {
  const host = globalThis as unknown as Record<symbol, unknown>
  if (value) host[LANE_SLOT] = value
  else delete host[LANE_SLOT]
}

/** True once this evaluated copy holds a reference; unload can fire twice. */
let held = false

type Prompt = (input: { sessionID: string; text: string }) => unknown

function promptOf(ctx: unknown): Prompt | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const client = (ctx as { client?: unknown }).client
  if (typeof client !== 'object' || client === null) return undefined
  const session = (client as { session?: unknown }).session
  if (typeof session !== 'object' || session === null) return undefined
  const prompt = (session as { prompt?: unknown }).prompt
  return typeof prompt === 'function' ? (prompt as Prompt) : undefined
}

/**
 * The only supported way to continue a chat is the host's own client. When the
 * context does not expose one, resuming stays a manual action rather than
 * spawning a second CLI the launcher's journal would never know about.
 */
function resumeChannel(ctx: unknown): ((sessionID: string) => Promise<boolean>) | undefined {
  const prompt = promptOf(ctx)
  if (prompt === undefined) return undefined
  const client = (ctx as { client: { session: unknown } }).client
  return async (sessionID: string) => {
    await prompt.call(client.session, { sessionID, text: 'continue' })
    return true
  }
}

/**
 * Runs inside `opencode-cli.exe`, which is also the process that makes provider
 * requests. That is what makes the fail-open rule enforceable rather than hoped.
 */
export async function startLane(ctx?: unknown): Promise<void> {
  if (held) return
  const shared = sharedLane()
  if (shared) {
    shared.refs += 1
    held = true
    // The handle keeps its own logger; this copy must not open a second one.
    process.stderr.write('cooly: lane reused after plugin reload\n')
    return
  }
  const log = openLog(laneLogPath())
  const root = coolyRoot()
  const hostLog = opencodeLogPath()
  const started = createLane({
    dir: root,
    version: typeof __COOLY_VERSION__ === 'string' ? __COOLY_VERSION__ : '0.0.0',
    journalPath: journalPath(),
    opencodeConfig: join(process.env.USERPROFILE ?? '', '.config', 'opencode', 'opencode.json'),
    warpCli: '',
    log,
    resume: resumeChannel(ctx),
    wallLogPath: hostLog === '' ? undefined : hostLog,
  })
  await started.start()
  held = true
  setSharedLane({ handle: started, refs: 1 })
  log.info('lane', `active in opencode-cli pid ${process.pid}`)
}

export async function stopLane(): Promise<void> {
  if (!held) {
    clearLaneEnv()
    return
  }
  held = false
  const shared = sharedLane()
  if (!shared) {
    clearLaneEnv()
    return
  }
  shared.refs -= 1
  if (shared.refs > 0) return
  setSharedLane(null)
  await shared.handle.stop()
}

// The host dies with OpenCode, so the process itself is the finalizer. Only
// synchronous work is possible here: closing sockets and dropping the env.
process.on('exit', () => {
  clearLaneEnv()
})
