// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { CONTROL_PORT, FIX_IDS, PROXY_PORT } from '../shared/contract'
import type {
  ControlReply,
  FixId,
  Health,
  Issue,
  LaneState,
  Mode,
  RepairReply,
  Rotation,
  RotationSource,
  SettingsView,
  StateFile,
} from '../shared/contract'
import type { Logger } from '../shared/log'
import { delay, stamp } from '../shared/util'
import { createControl, type ControlHandle } from './control'
import type { LaneController } from './actions'
import { createProxy, type ProxyHandle } from './proxy'
import { bypassList, isBypassHost, providerHosts } from './hosts'
import { createWarp, type Warp, type WarpReply } from './warp'
import { createGuard, type Guard } from './guard'
import { createWallLog } from './wallog'
import { probeThrough, type ProbeAnswer } from './probe'
import { assertLaneEnv, clearLaneEnv } from './env'
import { writeState } from './state'
import { ensureToken } from './token'
import { loadSettings, saveSettings } from './settings'
import { createChanges, type Changes } from './changes'

const PROBE_INTERVAL_MS = 20_000
const PROBE_TIMEOUT_MS = 10_000
const PROBE_HOST = 'api.opencode.ai'
const PROBE_PATH = '/'
const ROTATION_FAIL_COOLDOWN_MS = 180_000
const ROTATION_MIN_GAP_MS = 15_000
const WALL_RETRY_MS = 30_000
const WALL_RETRY_LIMIT = 3
/** The probe refreshes this cache, so the gate must outlive one probe interval. */
const STRICT_READBACK_MAX_AGE_MS = PROBE_INTERVAL_MS + 5_000
const STREAM_DEFER_MS = 20_000
const STREAM_DEFER_CAP_MS = 300_000
const REPAIR_BUDGET_MS = 30_000
const REPAIR_INTERVAL_MS = 20_000
const STREAM_WAIT_MS = 60_000
const STREAM_POLL_MS = 2_000
const LOG_TAIL_BYTES = 8 * 1024

/**
 * True when something already accepts connections on a loopback port. A lane in
 * another OpenCode process answers there, and this copy must not fight it.
 */
function portTaken(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    let settled = false
    const done = (taken: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(taken)
    }
    socket.setTimeout(400, () => done(true))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/**
 * True only when the listener on port answers `/health` with our token. Any
 * other local process on 41987/41988 is not an owner to stand down for.
 */
function laneOwner(port: number, tokenPath: string): Promise<boolean> {
  let token = ''
  try {
    token = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return Promise.resolve(false)
  }
  if (!/^[0-9a-f]{64}$/.test(token)) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        timeout: 800,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          done(false)
          return
        }
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          if (text.length < 4096) text += chunk
        })
        res.on('end', () => {
          try {
            const body = JSON.parse(text) as { state?: unknown; version?: unknown }
            done(typeof body.state === 'string' && typeof body.version === 'string')
          } catch {
            done(false)
          }
        })
        res.on('error', () => done(false))
      },
    )
    req.on('timeout', () => {
      req.destroy()
      done(false)
    })
    req.on('error', () => done(false))
    req.end()
  })
}

/** A port held by anything other than this product's lane. */
async function foreignPort(): Promise<boolean> {
  return (await portTaken(PROXY_PORT)) || (await portTaken(CONTROL_PORT))
}

export interface LaneOptions {
  dir: string
  version: string
  journalPath: string
  opencodeConfig: string
  /** Optional override; `warp.ts` still searches `WARP_CLI`, PATH and Program Files. */
  warpCli: string
  log: Logger
  /** The only supported way to continue a chat; absent means `resume_now` cannot act. */
  resume?: (sessionID: string) => Promise<boolean>
  /** The host log a wall can hide in. Absent means the probe is the only detector. */
  wallLogPath?: string
}

export interface LaneHandle {
  start(): Promise<void>
  stop(): Promise<void>
  setResume(resume: LaneOptions['resume']): void
  /** Last synchronous write for the process exit hook. */
  finalize(): void
}

const FIX_LABEL: Record<FixId, string> = {
  restart_proxy: 'Restart the lane listener',
  rebind_port: 'Rebind the lane port',
  connect_warp: 'Reconnect WARP',
  repair_warp: 'Repair WARP',
  reroll_edge: 'Roll a fresh egress',
  refresh_config: 'Reload provider hosts',
  restart_lane: 'Restart the lane',
  open_warp_app: 'Open the WARP app',
}

function tailOf(file: string, bytes: number): string {
  try {
    const raw = readFileSync(file)
    return (raw.length <= bytes ? raw : raw.subarray(raw.length - bytes)).toString('utf8')
  } catch {
    return ''
  }
}

export function createLane(o: LaneOptions): LaneHandle & LaneController {
  const warp: Warp = createWarp({ cliPath: o.warpCli, log: o.log })
  const guard: Guard = createGuard({ log: o.log })
  const changes: Changes = createChanges({ dir: o.dir, actor: 'lane', log: o.log })
  const wallLog = o.wallLogPath === undefined
    ? null
    : createWallLog({
        path: o.wallLogPath,
        onMissing: () => o.log.info('guard', 'host log not found; only the probe can see a wall'),
      })
  const tokenFile = join(o.dir, 'token')
  /** Replaced on a plugin reload so walled chats use the live host client. */
  let resume = o.resume
  const stored = loadSettings(o.dir)
  const settings: SettingsView = { ...stored }

  let proxy: ProxyHandle | null = null
  let control: ControlHandle | null = null
  let mode: Mode = 'lane'
  let lnState: LaneState = 'running'
  let proxyAddr = ''
  let controlAddr = ''
  let since = stamp()
  let startedAt = Date.now()
  let lastProbe: ProbeAnswer = { result: 'checking', status: null, latency_ms: null, body: '' }
  let lastProbeAt: string | null = null
  let lastSuccess: string | null = null
  let failures = 0
  let rotation: Rotation = { source: null, state: 'idle', last_at: null, result: null, cooldown_until: null }
  let rotationCount = 0
  /** Wall-triggered attempts since the last fresh block; capped so a dead wall cannot spin. */
  let wallRetries = 0
  let lastRotationAt = 0
  let deferSince = 0
  /** Set only when bypass came from a failure, so auto-repair may retry it. */
  let bypassByFailure = false
  let generation: string | null = null
  let probeTimer: ReturnType<typeof setInterval> | null = null
  let rotateTimer: ReturnType<typeof setInterval> | null = null
  let repairTimer: ReturnType<typeof setInterval> | null = null
  let rotating = false
  let repairing = false
  /** One probe at a time: the timer and a repair ladder can both ask. */
  let probing: Promise<void> | null = null
  let stopped = false
  /** A second OpenCode server whose ports another lane already owns. */
  let passive = false
  /** Consecutive control binds that failed; three ends the retries. */
  let controlAttempts = 0
  let noProxy = '127.0.0.1,localhost,::1,41987,41988'
  let bypass: (host: string) => boolean = () => false
  let hostCount = 0

  const readGeneration = (): string | null => {
    try {
      const raw = JSON.parse(readFileSync(o.journalPath, 'utf8')) as { generation?: unknown }
      return typeof raw.generation === 'string' ? raw.generation : null
    } catch {
      return null
    }
  }

  const listeners = (): { proxy: string; control: string } => ({
    proxy: proxyAddr,
    control: controlAddr,
  })

  const resumeState = () => ({
    pending: guard.pending.count(),
    last_at: guard.pending.lastAt(),
    available: o.resume !== undefined,
  })

  const snapshot = (): StateFile => ({
    version: 1,
    state: lnState,
    pid: process.pid,
    started_at: new Date(startedAt).toISOString(),
    listen: listeners(),
    last_probe: { time: lastProbeAt, result: lastProbe.result, latency_ms: lastProbe.latency_ms },
    rotation,
    rotation_count: rotationCount,
    wall_pause_until: guard.pauseUntil(),
  })

  const persist = () => {
    try {
      writeState(o.dir, snapshot())
    } catch (err) {
      o.log.warn('lane', `state write failed: ${(err as Error).message}`)
    }
  }

  const issues = (): Issue[] => {
    const list: Issue[] = []
    const cached = warp.cached()
    if (mode === 'bypass') {
      list.push({
        id: 'lane_bypassed',
        level: 'warn',
        title: 'The lane is not carrying traffic',
        fix: 'restart_lane',
        fix_label: FIX_LABEL.restart_lane,
      })
    } else if (!proxy) {
      list.push({
        id: 'proxy_down',
        level: 'bad',
        title: 'The lane listener is not running',
        fix: 'restart_proxy',
        fix_label: FIX_LABEL.restart_proxy,
      })
    }
    if (!control) {
      list.push({
        id: 'control_down',
        level: 'bad',
        title: 'The control listener is not running',
        fix: 'restart_lane',
        fix_label: FIX_LABEL.restart_lane,
      })
    }
    if (warp.cli() === '') {
      list.push({
        id: 'warp_missing',
        level: 'bad',
        title: 'warp-cli was not found',
        fix: null,
        fix_label: 'Install Cloudflare WARP',
      })
    } else if (cached !== null && cached.status === 'unknown') {
      list.push({
        id: 'warp_unknown',
        level: 'warn',
        title: 'WARP answered with output this build cannot classify',
        fix: 'repair_warp',
        fix_label: FIX_LABEL.repair_warp,
      })
    } else if (cached !== null && cached.status === 'not_running') {
      list.push({
        id: 'warp_daemon',
        level: 'bad',
        title: 'The WARP daemon is not answering',
        fix: 'open_warp_app',
        fix_label: FIX_LABEL.open_warp_app,
      })
    } else if (cached !== null && cached.status !== 'connected') {
      list.push({
        id: 'warp_disconnected',
        level: 'bad',
        title: 'WARP reports disconnected',
        fix: 'connect_warp',
        fix_label: FIX_LABEL.connect_warp,
      })
    }
    if (!existsSync(tokenFile)) {
      list.push({
        id: 'token_missing',
        level: 'bad',
        title: 'The control token is missing',
        fix: 'restart_lane',
        fix_label: FIX_LABEL.restart_lane,
      })
    }
    if (hostCount === 0) {
      list.push({
        id: 'config_unreadable',
        level: 'info',
        title: 'No provider hosts were found in opencode.json',
        fix: 'refresh_config',
        fix_label: FIX_LABEL.refresh_config,
      })
    }
    if (failures >= 3) {
      list.push({
        id: 'probe_failing',
        level: 'bad',
        title: 'The last probes did not reach the provider',
        fix: 'reroll_edge',
        fix_label: FIX_LABEL.reroll_edge,
      })
    }
    if (guard.pauseActive()) {
      list.push({
        id: 'wall_paused',
        level: 'warn',
        title: `Rotations paused until ${guard.pauseUntil()}`,
        fix: null,
        fix_label: 'The allowance has to reset first',
      })
    }
    if (rotation.result === 'down' || rotation.result === 'unreachable') {
      list.push({
        id: 'rotation_failed',
        level: 'warn',
        title: `The last rotation ended ${rotation.result}`,
        fix: 'reroll_edge',
        fix_label: FIX_LABEL.reroll_edge,
      })
    }
    if (settings.strict && warp.cli() !== '' && (cached === null || cached.status !== 'connected')) {
      list.push({
        id: 'strict_blocking',
        level: 'warn',
        title: 'Strict is on; provider requests are refused until WARP reports connected',
        fix: 'connect_warp',
        fix_label: FIX_LABEL.connect_warp,
      })
    }
    if (guard.pending.count() > 0 && o.resume === undefined) {
      list.push({
        id: 'resume_manual',
        level: 'info',
        title: 'Chats hit the wall; no supported channel exists to continue them',
        fix: null,
        fix_label: 'Continue them by hand',
      })
    }
    if (settings.strict && mode === 'bypass') {
      list.push({
        id: 'strict_broken',
        level: 'warn',
        title: 'Strict is on but the lane is bypassed; the environment was cleared to stay safe',
        fix: 'restart_lane',
        fix_label: FIX_LABEL.restart_lane,
      })
    }
    return list
  }

  const health = (): Health => {
    // The launcher or reaper can rewrite the journal mid-session; a cached
    // generation would then name a record that no longer exists.
    const current = readGeneration()
    if (current !== null) generation = current
    return {
    state: lnState,
    mode,
    pid: process.pid,
    version: o.version,
    uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
    generation,
    listen: listeners(),
    since,
    last_success: lastSuccess,
    failures,
    rotation,
    rotation_count: rotationCount,
    wall_pause_until: guard.pauseUntil(),
    tunnels: proxy?.tunnels() ?? 0,
    blacklist_size: guard.blacklist.size(),
    resume: resumeState(),
    warp_cli: warp.cli(),
    settings: { ...settings },
    issues: issues(),
    }
  }

  const reply = (
    action: ControlReply['action'],
    accepted: boolean,
    message: string,
    extra: Partial<ControlReply> = {},
  ): ControlReply => ({ action, accepted, state: lnState, message, ...extra })

  const setMode = (next: Mode, why: string) => {
    if (next === 'lane') bypassByFailure = false
    if (mode === next) return
    mode = next
    since = stamp()
    o.log.info('lane', `mode ${next}: ${why}`)
  }

  const persistSettings = () => {
    try {
      if (!saveSettings(o.dir, { ...settings })) {
        o.log.warn('lane', 'settings were not saved; the change lasts until this session ends')
      }
    } catch (err) {
      o.log.warn('lane', `settings write failed: ${(err as Error).message}`)
    }
  }

  const recomputeHosts = () => {
    const hosts = providerHosts(o.opencodeConfig)
    hostCount = hosts.length
    // Strict keeps provider traffic inside the listener so a refusal is possible;
    // otherwise those hosts are dialled directly by the host process. The proxy
    // routes from the same list, so the environment and the route cannot disagree.
    const list = bypassList(settings.strict ? [] : hosts, !settings.strict)
    noProxy = list
    bypass = isBypassHost(list.split(','))
  }

  const strictGate = (): string | null => {
    if (!settings.strict) return null
    const cached = warp.cached()
    if (cached !== null && cached.status === 'connected') {
      const age = Date.now() - Date.parse(cached.readback_at)
      // A stale "connected" is not evidence; the tunnel may have dropped since.
      if (Number.isFinite(age) && age <= STRICT_READBACK_MAX_AGE_MS) return null
    }
    return 'strict: no confirmed WARP connection'
  }

  const closeProxy = async (why: string): Promise<void> => {
    const current = proxy
    if (!current) return
    proxy = null
    const was = proxyAddr
    proxyAddr = ''
    // While the listener is down the environment must not point at it; the
    // rebind re-asserts it. This is the fail-open rule, not an optimisation.
    clearLaneEnv()
    o.log.info('proxy', `closing listener ${was} (${why})`)
    const id = changes.begin('close lane listener', was, 'closed', was, 'rebind on next start')
    await current.close()
    changes.end(id, 'ok')
    persist()
  }

  let binding: Promise<boolean> | null = null

  const bindProxy = (why: string): Promise<boolean> => {
    // A late caller after stop must not bind a socket nobody will close.
    if (stopped) return Promise.resolve(false)
    if (proxy) return Promise.resolve(true)
    // One binder at a time: resume, repair and restart can all ask at once.
    if (binding !== null) return binding
    binding = (async () => {
      const handle = createProxy({
        log: o.log,
        mode: () => mode,
        isBypass: (host) => bypass(host),
        gate: strictGate,
        onRoute: (host, route, status, ms) => {
          if (settings.verbose_logs) o.log.info('proxy', `${host} ${route} ${status} ${ms}ms`)
          else o.log.debug('proxy', `${host} ${route} ${status} ${ms}ms`)
        },
      })
      const id = changes.begin('bind lane listener', 'free', `127.0.0.1:${PROXY_PORT}`, `127.0.0.1:${PROXY_PORT}`, 'close the lane')
      try {
        await handle.listen()
        if (stopped) {
          // The lane ended while the bind was in flight; never leave a listener
          // that no timer, environment or state record owns.
          await handle.close().catch(() => {})
          changes.end(id, 'failed', 'lane stopped during bind')
          return false
        }
        proxy = handle
        proxyAddr = `127.0.0.1:${handle.port}`
        o.log.info('proxy', `listening on ${proxyAddr} (${why})`)
        changes.end(id, 'ok')
        return true
      } catch (err) {
        o.log.error('proxy', `bind failed: ${(err as Error).message}`)
        changes.end(id, 'failed', (err as Error).message)
        return false
      }
    })().finally(() => {
      binding = null
    })
    return binding
  }

  /** One place that binds the control port, so a rebind cannot forget the token. */
  let openingControl: Promise<boolean> | null = null

  const openControl = async (): Promise<boolean> => {
    if (stopped) return false
    if (control) return true
    // Two callers (auto-repair and a restart) must not race: the loser would
    // otherwise close or overwrite the listener the winner just bound.
    if (openingControl !== null) return openingControl
    openingControl = (async () => {
      ensureToken(tokenFile, o.log)
      const handle = createControl({ tokenPath: tokenFile, lane: controller, log: o.log, version: o.version })
      try {
        await handle.listen()
        if (stopped) {
          await handle.close().catch(() => {})
          return false
        }
        if (control) {
          await handle.close().catch(() => {})
          return true
        }
        control = handle
        controlAddr = `127.0.0.1:${handle.port}`
        controlAttempts = 0
        return true
      } catch (err) {
        o.log.error('control', `bind failed: ${(err as Error).message}`)
        return false
      }
    })().finally(() => {
      openingControl = null
    })
    return openingControl
  }

  /** A live proxy environment aimed at a closed port is the one forbidden state. */
  const enterBypass = (why: string) => {
    bypassByFailure = true
    clearLaneEnv()
    lnState = 'bypass'
    setMode('bypass', why)
    o.log.warn('lane', `bypass: ${why}; proxy environment cleared, dialling direct`)
    persist()
  }

  let deferTimer: ReturnType<typeof setTimeout> | null = null

  const deferRotation = (source: RotationSource): boolean => {
    const now = Date.now()
    // deferSince is the first deferral in this chain and survives the timer, so
    // the cap can be reached; resetting it per retry would defer forever.
    if (deferSince === 0) deferSince = now
    if (now - deferSince > STREAM_DEFER_CAP_MS) {
      deferSince = 0
      return false
    }
    if (deferTimer !== null) return true
    o.log.info('guard', `rotation deferred ${STREAM_DEFER_MS / 1000}s while the host is writing`)
    deferTimer = setTimeout(() => {
      deferTimer = null
      startRotation(source)
    }, STREAM_DEFER_MS)
    deferTimer.unref()
    return true
  }

  const holdsRotation = (source: RotationSource): string | null => {
    if (source === 'manual') return null
    if (guard.pauseActive()) return `paused until ${guard.pauseUntil()}`
    // A wall is proof the current egress is dead. The failure cooldown protects
    // the timer from hammering WARP, but must not keep walled chats waiting.
    if (source !== 'wall' && rotation.cooldown_until !== null && Date.now() < Date.parse(rotation.cooldown_until)) {
      return `cooldown until ${rotation.cooldown_until}`
    }
    if (Date.now() - lastRotationAt < ROTATION_MIN_GAP_MS) return 'a rotation just ran'
    return null
  }

  const resumePending = () => {
    if (!settings.auto_resume) {
      if (guard.pending.count() > 0) o.log.info('resume', 'auto-resume is off; chats stay waiting')
      return
    }
    // Taking the list stamps the attempt and clears the record. With no channel
    // there is nothing to attempt, so the chats must stay pending for a later
    // build that can continue them.
    if (resume === undefined) {
      if (guard.pending.count() > 0) o.log.info('resume', 'chats are waiting; no supported continuation channel')
      return
    }
    const due = guard.pending.take()
    if (due.length === 0) return
    for (const sessionID of due) {
      void resume(sessionID).then(
        (ok) => {
          if (ok) {
            o.log.info('resume', `${sessionID} continued`)
            return
          }
          // A refusal is not proof the chat is gone; keep it for a later block.
          guard.pending.add([sessionID])
          o.log.warn('resume', `${sessionID} refused; it stays waiting`)
        },
        (err: unknown) => {
          guard.pending.add([sessionID])
          o.log.warn('resume', `${sessionID} failed: ${(err as Error).message}; it stays waiting`)
        },
      )
    }
  }

  const startRotation = (source: RotationSource) => {
    if (stopped) return
    if (rotating) return
    // A manual or wall rotation supersedes any deferred one, whatever asked for it.
    if (source !== 'timer' && deferTimer !== null) {
      clearTimeout(deferTimer)
      deferTimer = null
      deferSince = 0
    }
    // Only the timer waits out a live stream. A wall is detected because the
    // host just wrote, so deferring it would always delay the rotation that the
    // wall itself asked for.
    if (wallLog !== null && wallLog.fresh() && source === 'timer' && deferRotation(source)) return
    const held = holdsRotation(source)
    if (held !== null) {
      // A held rotation ends the deferral chain; a later wall must start fresh.
      deferSince = 0
      o.log.info('guard', `rotation held: ${held}`)
      if (source !== 'manual') {
        rotation = { ...rotation, source, state: 'holding' }
        persist()
      }
      return
    }
    rotating = true
    lastRotationAt = Date.now()
    // A rotation actually ran, so the next deferral chain starts fresh.
    deferSince = 0
    rotation = { ...rotation, source, state: 'connecting', result: null, cooldown_until: null }
    persist()
    void (async () => {
      const before = warp.prefix()
      const changeId = changes.begin('warp rotate', before ?? 'unknown', 'fresh /64', 'tunnel', 'warp-cli connect')
      try {
        const outcome = await warp.rotate({ avoid: guard.blacklist.values(), previous: before })
        if (outcome.ok) {
          if (outcome.previous !== null) guard.blacklist.add(outcome.previous)
          guard.noteFresh(outcome.prefix)
          rotationCount++
          wallRetries = 0
          changes.end(changeId, 'ok')
          rotation = {
            source,
            state: 'idle',
            last_at: stamp(),
            result: 'fresh',
            cooldown_until: null,
          }
          o.log.info('guard', `rotation ${source}: fresh ${outcome.prefix ?? '?'} after ${outcome.attempts} attempt(s)`)
          resumePending()
        } else {
          changes.end(changeId, 'failed', outcome.result)
          if (source === 'wall') wallRetries++
          rotation = {
            source,
            state: 'idle',
            last_at: stamp(),
            result: outcome.result,
            cooldown_until: new Date(Date.now() + ROTATION_FAIL_COOLDOWN_MS).toISOString(),
          }
          o.log.warn('guard', `rotation ${source}: ${outcome.result} after ${outcome.attempts} attempt(s)`)
        }
      } catch (err) {
        changes.end(changeId, 'failed', (err as Error).message)
        if (source === 'wall') wallRetries++
        rotation = {
          source,
          state: 'idle',
          last_at: stamp(),
          result: 'down',
          cooldown_until: new Date(Date.now() + ROTATION_FAIL_COOLDOWN_MS).toISOString(),
        }
        o.log.error('guard', `rotation ${source} crashed: ${(err as Error).message}`)
      } finally {
        rotating = false
        persist()
        // A walled chat still has no fresh block, and the host may never write the
        // wall line again. Retry on our own, a bounded number of times.
        if (
          source === 'wall' &&
          !stopped &&
          wallRetries < WALL_RETRY_LIMIT &&
          rotation.result !== 'fresh' &&
          settings.auto_resume &&
          resume !== undefined &&
          deferTimer === null &&
          !guard.pauseActive() &&
          guard.pending.count() > 0
        ) {
          o.log.info('guard', `rotation wall: retrying in ${WALL_RETRY_MS / 1000}s`)
          deferTimer = setTimeout(() => {
            deferTimer = null
            startRotation('wall')
          }, WALL_RETRY_MS)
          deferTimer.unref()
        }
      }
    })()
  }

  const runProbe = async () => {
    if (stopped) return
    // Sharing the in-flight promise lets a repair ladder wait for the probe
    // instead of silently probing nothing.
    if (probing !== null) return probing
    probing = (async () => {
      try {
        await probeOnce()
      } finally {
        probing = null
      }
    })()
    return probing
  }

  const probeOnce = async () => {
    const at = stamp()
    lastProbeAt = at
    // The strict gate reads this cache, so finish the readback before the probe
    // asks; otherwise the probe races its own status read and can be refused.
    await warp.status(true)
    if (stopped) return
    if (!proxy) {
      lastProbe = { result: 'proxy_down', status: null, latency_ms: null, body: '' }
      failures++
      if (!stopped) persist()
      return
    }
    const answer = await probeThrough(proxy.port, PROBE_HOST, PROBE_PATH, PROBE_TIMEOUT_MS)
    if (stopped) return
    lastProbe = answer
    let sawWall = false
    if (answer.status !== null) {
      const verdict = guard.classify(answer.status, answer.body)
      if (verdict === 'wall') {
        sawWall = true
        wallRetries = 0
        o.log.warn('guard', `probe wall ${answer.status}`)
        startRotation('wall')
      }
      // A 5xx comes from the lane or the tunnel, not from a provider answering.
      if (answer.status < 500) {
        lastSuccess = stamp()
        failures = 0
      } else {
        failures++
      }
      if (settings.verbose_logs) o.log.info('lane', `probe ${answer.status} ${answer.latency_ms ?? -1}ms`)
    } else {
      failures++
    }

    if (wallLog !== null) {
      const scan = wallLog.read()
      if (scan.wall) {
        guard.pending.add(scan.sessions)
        // The probe may already have counted this wall; do not strike twice.
        const hold = sawWall ? { hold: false, reason: '' } : guard.noteWall({ status: null, free: scan.free })
        o.log.warn('guard', `wall in the host log${hold.hold ? `: ${hold.reason}` : ''}`)
        wallRetries = 0
        startRotation('wall')
      }
    }
    if (!stopped) persist()
  }

  const doFix = async (fix: FixId): Promise<boolean> => {
    // A rotation owns the tunnel; a second changer would fight the ladder.
    if (rotating && (fix === 'connect_warp' || fix === 'repair_warp' || fix === 'reroll_edge' || fix === 'restart_lane')) {
      return false
    }
    switch (fix) {
      case 'restart_proxy': {
        const ok = await bindProxy('fix restart_proxy')
        // A listener that is back must be named by the environment again.
        if (ok) {
          assertLaneEnv(noProxy)
          lnState = 'running'
          setMode('lane', 'fix restart_proxy')
        }
        return ok
      }
      case 'rebind_port': {
        await closeProxy('fix rebind_port')
        const ok = await bindProxy('fix rebind_port')
        if (ok) {
          assertLaneEnv(noProxy)
          lnState = 'running'
          setMode('lane', 'fix rebind_port')
        } else {
          enterBypass('rebind failed')
        }
        persist()
        return ok
      }
      case 'connect_warp': {
        const id = changes.begin('warp connect', 'unknown', 'Connected', 'tunnel', 'warp-cli disconnect')
        const ok = await warp.connect()
        changes.end(id, ok ? 'ok' : 'failed')
        return ok
      }
      case 'repair_warp': {
        const status = await warp.status(true)
        if (status.status === 'connected') return true
        const id = changes.begin('warp repair', status.status, 'Connected', 'tunnel', 'warp-cli disconnect')
        await warp.disconnect()
        await delay(500)
        const ok = await warp.connect()
        changes.end(id, ok ? 'ok' : 'failed')
        return ok
      }
      case 'reroll_edge': {
        if (rotating) return false
        const before = warp.prefix()
        const id = changes.begin('warp rotate', before ?? 'unknown', 'fresh /64', 'tunnel', 'warp-cli connect')
        const outcome = await warp.rotate({ avoid: guard.blacklist.values(), previous: before })
        if (outcome.ok) {
          changes.end(id, 'ok')
          if (outcome.previous !== null) guard.blacklist.add(outcome.previous)
          guard.noteFresh(outcome.prefix)
          rotationCount++
          rotation = {
            source: 'manual',
            state: 'idle',
            last_at: stamp(),
            result: 'fresh',
            cooldown_until: null,
          }
          resumePending()
        } else {
          changes.end(id, 'failed', outcome.result)
        }
        return outcome.ok
      }
      case 'refresh_config':
        recomputeHosts()
        if (proxy) assertLaneEnv(noProxy)
        return true
      case 'restart_lane': {
        await closeProxy('fix restart_lane')
        await control?.close()
        control = null
        controlAddr = ''
        const bound = await bindProxy('fix restart_lane')
        if (bound) {
          assertLaneEnv(noProxy)
          lnState = 'running'
          setMode('lane', 'fix restart_lane')
        } else {
          enterBypass('rebind failed')
        }
        await openControl()
        persist()
        return bound
      }
      case 'open_warp_app': {
        const id = changes.begin('launch WARP app', 'not running', 'started', 'Cloudflare WARP', 'stop Cloudflare WARP')
        const ok = warp.launchApp()
        changes.end(id, ok ? 'ok' : 'failed')
        return ok
      }
    }
  }

  /** WARP repair drops sockets, so it waits out an in-flight model response. */
  const waitForIdle = async (): Promise<boolean> => {
    const deadline = Date.now() + STREAM_WAIT_MS
    while (proxy !== null && proxy.tunnels() > 0) {
      if (Date.now() >= deadline) return false
      await delay(STREAM_POLL_MS)
    }
    return true
  }

  /** Fixes that drop sockets wait out an in-flight model response once. */
  const CLOSES_SOCKETS: ReadonlySet<FixId> = new Set(['repair_warp', 'rebind_port', 'restart_lane'])

  const repairLadder = async (): Promise<RepairReply> => {
    if (repairing) throw new Error('repair in progress')
    if (rotating) throw new Error('rotation in progress')
    repairing = true
    await warp.status(true)
    const entered = Date.now()
    let waited = 0
    const overBudget = (): boolean => Date.now() - entered - waited > REPAIR_BUDGET_MS
    const attempted = new Set<FixId>()
    const done: RepairReply['done'] = []
    const failed: RepairReply['failed'] = []
    const manual: RepairReply['manual'] = []
    let rounds = 0
    try {
      for (let round = 0; round < 2 && !overBudget(); round++) {
        rounds = round + 1
        for (const fix of FIX_IDS) {
          if (overBudget()) break
          if (attempted.has(fix)) continue
          const needed = issues().some((issue) => issue.fix === fix)
          if (!needed) continue
          if (fix === 'open_warp_app') {
            manual.push({ fix, detail: 'install or start Cloudflare WARP, then repair again' })
            continue
          }
          if (CLOSES_SOCKETS.has(fix)) {
            const startedWait = Date.now()
            const idle = await waitForIdle()
            waited += Date.now() - startedWait
            if (!idle) o.log.warn('repair', `${fix} ran while the host was still streaming`)
          }
          attempted.add(fix)
          try {
            const ok = await doFix(fix)
            done.push({ fix, result: ok ? 'ok' : 'skipped' })
          } catch (err) {
            failed.push({ fix, result: 'failed', detail: (err as Error).message })
          }
        }
        if (issues().length === 0) break
      }
    } finally {
      repairing = false
    }
    // A probe already in flight may have started before the fixes, so wait for
    // it, then take one fresh reading that includes their effect.
    const inFlight = probing
    if (inFlight !== null) await inFlight
    if (!stopped) await probeOnce()
    return { done, failed, manual, rounds, elapsed_ms: Date.now() - entered, health: health() }
  }

  /** Every 20 s: the two listeners only, never WARP and never a rotation. */
  const autoRepair = () => {
    if (stopped) return
    if (!settings.auto_repair || repairing || rotating) return
    // A manual stop is left alone; a failure may be retried.
    if (!proxy && (mode === 'lane' || bypassByFailure)) {
      repairing = true
      void bindProxy('auto-repair')
        .then((ok) => {
          if (ok) {
            assertLaneEnv(noProxy)
            lnState = 'running'
            setMode('lane', 'auto-repair')
          } else {
            enterBypass('auto-repair could not rebind')
          }
        })
        .catch((err: unknown) => {
          enterBypass(`auto-repair failed: ${(err as Error).message}`)
        })
        .finally(() => {
          repairing = false
          persist()
        })
      return
    }
    if (!control) {
      // A control bind that cannot succeed will never succeed on its own; three
      // tries is enough to ride out a listener that is still closing.
      if (controlAttempts >= 3) return
      repairing = true
      void openControl()
        .then((ok) => {
          controlAttempts = ok ? 0 : controlAttempts + 1
          if (!ok && controlAttempts >= 3) {
            o.log.warn('control', 'giving up on the control listener; restart OpenCode to bind it again')
          }
        })
        .catch((err: unknown) => {
          controlAttempts += 1
          o.log.warn('control', `rebind failed: ${(err as Error).message}`)
        })
        .finally(() => {
          repairing = false
          persist()
        })
    }
  }

  const controller: LaneController = {
    health,
    warpStatus: (): Promise<WarpReply> => warp.status(),
    laneLog: () => tailOf(join(o.dir, 'logs', 'lane.log'), LOG_TAIL_BYTES),
    diagnostics: () =>
      JSON.stringify(
        {
          version: o.version,
          health: health(),
          last_probe: {
            at: lastProbeAt,
            result: lastProbe.result,
            status: lastProbe.status,
            latency_ms: lastProbe.latency_ms,
          },
          settings,
          bypass: noProxy,
          blacklist: guard.blacklist.values(),
          pending: resumeState(),
          warp_cli: warp.cli(),
          journal: o.journalPath,
          dir: o.dir,
        },
        null,
        2,
      ),
    stopLane: () => {
      // Turning the lane off is direct egress; strict exists to forbid exactly
      // that while WARP is the promise.
      if (settings.strict) {
        return reply('stop_lane', false, 'strict is on; turn strict off first')
      }
      lnState = 'bypass'
      setMode('bypass', 'stop_lane')
      clearLaneEnv()
      // The listener stays open: a stopped lane dials direct rather than leaving
      // a caller with a connection error.
      persist()
      return { ...reply('stop_lane', true, 'lane stopped, dialling direct'), mode: 'bypass' }
    },
    resumeNow: () => {
      if (rotating) return reply('resume_now', false, 'rotation in progress', { detail: 'busy' })
      const was = mode
      lnState = 'running'
      setMode('lane', 'resume_now')
      if (!proxy) {
        void bindProxy('resume_now')
          .then((ok) => {
            if (ok) assertLaneEnv(noProxy)
            else enterBypass('resume bind failed')
          })
          .catch((err: unknown) => {
            enterBypass(`resume failed: ${(err as Error).message}`)
          })
      } else {
        assertLaneEnv(noProxy)
      }
      resumePending()
      return { ...reply('resume_now', true, was === 'lane' ? 'already live' : 'lane live'), mode: 'lane' }
    },
    rotateNow: () => {
      if (rotating) return reply('rotate_now', false, 'rotation in progress', { detail: 'busy' })
      startRotation('manual')
      return { ...reply('rotate_now', true, 'rotation started'), rotation }
    },
    repairEverything: repairLadder,
    applyFix: doFix,
    restartLane: () => {
      void doFix('restart_lane').catch((err: unknown) => {
        enterBypass(`restart failed: ${(err as Error).message}`)
      })
      return reply('restart_lane', true, 'lane restarting')
    },
    warpLaunch: async () => {
      const up = warp.launchApp()
      return up
        ? reply('warp_launch', true, 'WARP app launch requested')
        : reply('warp_launch', false, 'WARP app not found', { detail: 'install Cloudflare WARP, then repair again' })
    },
    clearBlacklist: () => {
      guard.blacklist.clear()
      return reply('clear_blacklist', true, 'blacklist cleared')
    },
    setAutoResume: (on) => {
      settings.auto_resume = on
      // Turning it back on should not wait for the next rotation.
      if (on) resumePending()
      persistSettings()
      return { ...reply('auto_resume', true, `auto-resume ${on ? 'on' : 'off'}`), auto_resume: { on } }
    },
    setAutoRepair: (on) => {
      settings.auto_repair = on
      persistSettings()
      return { ...reply('auto_repair', true, `auto-repair ${on ? 'on' : 'off'}`), auto_repair: { on } }
    },
    setAutoRotate: (on, seconds) => {
      settings.auto_rotate = on
      if (seconds !== undefined) settings.auto_rotate_seconds = seconds
      scheduleRotateTimer()
      persistSettings()
      return {
        ...reply('auto_rotate', true, `auto-rotate ${on ? 'on' : 'off'}`),
        auto_rotate: { on, seconds: settings.auto_rotate_seconds },
      }
    },
    setStrict: (on) => {
      settings.strict = on
      // The bypass list is derived from strict, so it changes with the toggle.
      recomputeHosts()
      if (proxy) assertLaneEnv(noProxy)
      // Enabling strict can make the gate refuse until a readback lands; ask now.
      if (on) void warp.status(true)
      persistSettings()
      persist()
      return { ...reply('strict', true, `strict ${on ? 'on' : 'off'}`), strict: { on } }
    },
    setVerbose: (on) => {
      settings.verbose_logs = on
      persistSettings()
      return { ...reply('verbose_logs', true, `verbose ${on ? 'on' : 'off'}`), verbose_logs: { on } }
    },
  }

  function scheduleRotateTimer(): void {
    if (rotateTimer) clearInterval(rotateTimer)
    rotateTimer = null
    if (stopped || !settings.auto_rotate) return
    rotateTimer = setInterval(() => startRotation('timer'), settings.auto_rotate_seconds * 1000)
    rotateTimer.unref?.()
  }

  const start = async () => {
    stopped = false
    startedAt = Date.now()
    since = stamp()
    generation = readGeneration()
    recomputeHosts()
    o.log.info('lane', `start: ${hostCount} bypass host(s), generation ${generation ?? 'none'}`)

    // Another OpenCode server may already own the ports. Either port counts:
    // a half-bound owner still owns the lane's identity. Check before binding so
    // this copy never writes a bind error it is not responsible for. Only a
    // listener that answers `/health` with our token is an owner; any other
    // process holding the port is left for the bind to report.
    if (await foreignPort()) {
      if (await laneOwner(CONTROL_PORT, tokenFile)) {
        passive = true
        lnState = 'bypass'
        o.log.info('lane', 'another Proxy lane owns the ports; standing down')
        return
      }
      o.log.warn('lane', 'a process that is not this lane holds a lane port')
    }

    const bound = await bindProxy('start')
    // Unload can land while the bind is in flight; the socket must not outlive it.
    if (stopped) {
      await proxy?.close()
      proxy = null
      proxyAddr = ''
      clearLaneEnv()
      return
    }
    if (bound) {
      assertLaneEnv(noProxy)
      lnState = 'running'
      if (!existsSync(o.journalPath)) o.log.warn('lane', 'no journal yet; the launcher did not run')
    } else if (await foreignPort()) {
      // Two OpenCode servers can run at once: the desktop's own and a terminal
      // one. Only one lane can hold the ports, and its proxy is the one the
      // process environment already names. This copy stands down quietly and
      // leaves state.json, the timers and the environment to the owner.
      if (await laneOwner(CONTROL_PORT, tokenFile)) {
        passive = true
        lnState = 'bypass'
        o.log.info('lane', 'another Proxy lane owns the ports; standing down')
        return
      }
      enterBypass('port 41987 unavailable')
    } else {
      enterBypass('port 41987 unavailable')
    }

    await openControl()
    if (stopped) return
    persist()
    void runProbe()
    probeTimer = setInterval(() => void runProbe(), PROBE_INTERVAL_MS)
    probeTimer.unref?.()
    scheduleRotateTimer()
    repairTimer = setInterval(autoRepair, REPAIR_INTERVAL_MS)
    repairTimer.unref?.()
  }

  const stop = async () => {
    stopped = true
    if (deferTimer !== null) clearTimeout(deferTimer)
    deferTimer = null
    deferSince = 0
    lnState = 'stopping'
    if (!passive) persist()
    if (probeTimer) clearInterval(probeTimer)
    if (rotateTimer) clearInterval(rotateTimer)
    if (repairTimer) clearInterval(repairTimer)
    probeTimer = null
    rotateTimer = null
    repairTimer = null
    // The fail-open rule comes first: no window where the environment names a
    // listener that has already stopped accepting.
    if (!passive) clearLaneEnv()
    await control?.close()
    control = null
    controlAddr = ''
    await proxy?.close()
    proxy = null
    proxyAddr = ''
    // A passive copy never served anything, so the owner's state file is left
    // exactly as it is.
    if (!passive) writeState(o.dir, { ...snapshot(), state: 'stopped' })
  }

  /** Runs in the process exit hook, where only synchronous writes are safe. */
  const finalize = () => {
    if (!passive) writeState(o.dir, { ...snapshot(), state: 'stopped' })
  }

  return {
    ...controller,
    start,
    stop,
    setResume: (next) => {
      resume = next
    },
    finalize,
  }
}
