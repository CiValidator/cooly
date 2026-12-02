// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { join } from 'node:path'
import { proxyRoot, journalPath, laneLogPath, opencodeLogPath } from '../shared/paths'
import { openLog } from '../shared/log'
import { createLane, type LaneHandle } from '../server/lane'
import { clearLaneEnv } from '../server/env'

declare const __PROXY_VERSION__: string

type Lane = LaneHandle & { stop(): Promise<void> }

/**
 * A plugin rebuild evaluates this module again. A plain module variable would
 * start empty in the new copy, so a second lane would try to bind the ports the
 * first one still holds and fail on every reload. The handle and its reference
 * count live on the process instead, and each evaluated copy takes one
 * reference, so an unload only stops the lane when the last copy lets go.
 */
interface SharedLane {
  handle: Lane | null
  refs: number
  /** The in-flight first start, so two copies cannot create two lanes. */
  starting: Promise<Lane> | null
}

const LANE_SLOT = Symbol.for('proxy.lane')
const EXIT_SLOT = Symbol.for('proxy.exit')

function sharedLane(): SharedLane {
  const host = globalThis as unknown as Record<symbol, unknown>
  const value = host[LANE_SLOT]
  if (typeof value === 'object' && value !== null) return value as SharedLane
  const created: SharedLane = { handle: null, refs: 0, starting: null }
  host[LANE_SLOT] = created
  return created
}

/** True once this evaluated copy holds a reference; unload can fire twice. */
let held = false

type Prompt = (input: { sessionID: string; text: string }) => unknown

/** The host exposes the session API on the context or, in older 1.x builds, under `client`. */
function promptOf(ctx: unknown): { prompt: Prompt; owner: unknown } | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  let session = (ctx as { session?: unknown }).session
  if (typeof session !== 'object' || session === null) {
    const client = (ctx as { client?: unknown }).client
    if (typeof client !== 'object' || client === null) return undefined
    session = (client as { session?: unknown }).session
  }
  if (typeof session !== 'object' || session === null) return undefined
  const prompt = (session as { prompt?: unknown }).prompt
  return typeof prompt === 'function' ? { prompt: prompt as Prompt, owner: session } : undefined
}

/**
 * The only supported way to continue a chat is the host's own session API. When
 * the context does not expose one, resuming stays a manual action rather than
 * spawning a second CLI the launcher's journal would never know about.
 */
function resumeChannel(ctx: unknown): ((sessionID: string) => Promise<boolean>) | undefined {
  const found = promptOf(ctx)
  if (found === undefined) return undefined
  return async (sessionID: string) => {
    await found.prompt.call(found.owner, { sessionID, text: 'continue' })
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
  if (shared.handle !== null) {
    shared.refs += 1
    held = true
    // A reloaded copy has a live host context; walled chats must continue
    // through it, not through the client the previous copy captured.
    shared.handle.setResume(resumeChannel(ctx))
    // The handle keeps its own logger; this copy must not open a second one.
    process.stderr.write('Proxy: lane reused after plugin reload\n')
    return
  }
  let owning = false
  if (shared.starting === null) {
    owning = true
    shared.starting = (async () => {
      const log = openLog(laneLogPath())
      const root = proxyRoot()
      const hostLog = opencodeLogPath()
      const resume = resumeChannel(ctx)
      log.info('lane', resume === undefined ? 'chat resume channel missing; walled chats stay manual' : 'chat resume channel available')
      const started = createLane({
        dir: root,
        version: typeof __PROXY_VERSION__ === 'string' ? __PROXY_VERSION__ : '0.0.0',
        journalPath: journalPath(),
        opencodeConfig: join(process.env.USERPROFILE ?? '', '.config', 'opencode', 'opencode.json'),
        warpCli: '',
        log,
        resume,
        wallLogPath: hostLog === '' ? undefined : hostLog,
      })
      await started.start()
      log.info('lane', `active in opencode-cli pid ${process.pid}`)
      return started
    })()
  }
  let started: Lane
  try {
    started = await shared.starting
  } finally {
    shared.starting = null
  }
  if (!owning) {
    // The copy that created the promise owns the handle; this one only holds a
    // reference, so it must not stop the lane the owner just installed.
    shared.refs += 1
    held = true
    return
  }
  shared.handle = started
  shared.refs = 1
  held = true
}

export async function stopLane(): Promise<void> {
  // Unload can fire twice for one copy. The second call owns nothing, and must
  // never clear an environment that a surviving lane still serves.
  if (!held) return
  held = false
  const shared = sharedLane()
  shared.refs = Math.max(0, shared.refs - 1)
  if (shared.refs > 0) return
  const handle = shared.handle
  shared.handle = null
  if (handle === null) return
  await handle.stop()
}

// The host dies with OpenCode, so the process itself is the finalizer. Only
// synchronous work is possible here: closing sockets and dropping the env.
// Registered once per process: a reload evaluates this module again.
const host = globalThis as unknown as Record<symbol, unknown>
if (host[EXIT_SLOT] !== true) {
  host[EXIT_SLOT] = true
  process.on('exit', () => {
    clearLaneEnv()
    // state.json must not keep claiming a lane after the host is gone.
    try {
      sharedLane().handle?.finalize()
    } catch {
      // Nothing useful can be done from an exit hook.
    }
  })
}
