// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  Health,
  Issue,
  Mode,
  ControlReply,
  RepairReply,
  Rotation,
  StateFile,
  FixId,
} from '../shared/contract'
import type { Logger } from '../shared/log'
import { stamp } from '../shared/log'
import { createControl, type ControlHandle } from './control'
import type { LaneController } from './actions'
import { createProxy, type ProxyHandle } from './proxy'
import { bypassList, isBypassHost, providerHosts } from './hosts'
import { createWarp, type Warp, type WarpReply } from './warp'
import { createGuard, type Guard } from './guard'
import { probeThrough, type ProbeAnswer } from './probe'
import { assertLaneEnv, clearLaneEnv } from './env'
import { writeState } from './state'
import { ensureToken } from './token'
import { loadSettings, saveSettings } from './settings'

const PROBE_INTERVAL_MS = 20_000
const PROBE_TIMEOUT_MS = 10_000
const PROBE_HOST = 'api.opencode.ai'
const PROBE_PATH = '/'
const ROTATION_FAIL_COOLDOWN_MS = 180_000
const STREAM_DEFER_MS = 60_000
const REPAIR_BUDGET_MS = 30_000

export interface LaneOptions {
  dir: string
  version: string
  journalPath: string
  opencodeConfig: string
  warpCli: string
  log: Logger
  autoRotateSeconds: number
}

export interface LaneHandle {
  start(): Promise<void>
  stop(): Promise<void>
}


const FIX_LABEL: Record<string, string> = {
  restart_proxy: 'Restart the lane listener',
  rebind_port: 'Rebind the lane port',
  connect_warp: 'Reconnect WARP',
  repair_warp: 'Repair WARP',
  reroll_edge: 'Roll a fresh egress',
  refresh_config: 'Reload provider hosts',
  restart_lane: 'Restart the lane',
  open_warp_app: 'Open the WARP app',
}

export function createLane(o: LaneOptions): LaneHandle & LaneController {
  const warp: Warp = createWarp({ cliPath: o.warpCli, log: o.log })
  const guard: Guard = createGuard({ log: o.log })
  const tokenFile = join(o.dir, 'token')
  const stored = loadSettings(o.dir)
  let proxy: ProxyHandle | null = null
  let control: ControlHandle | null = null
  let mode: Mode = 'lane'
  let lnState: Health['state'] = 'running'
  let since = stamp()
  let startedAt = Date.now()
  let lastProbe: ProbeAnswer = { result: 'checking', status: null, latency_ms: null, body: '' }
  let lastSuccess: string | null = null
  let failures = 0
  let rotation: Rotation = { source: null, state: 'idle', last_at: null, result: null, cooldown_until: null }
  let generation: string | null = null
  let probeTimer: ReturnType<typeof setInterval> | null = null
  let rotateTimer: ReturnType<typeof setInterval> | null = null
  let rotating = false
  let repairing = false
  let autoResume = stored.auto_resume
  let autoRotateOn = stored.auto_rotate
  let autoRotateSeconds = stored.auto_rotate_seconds
  let strict = stored.strict
  let verbose = stored.verbose_logs
  let streamingUntil = 0
  let noProxy = '127.0.0.1,localhost,::1,41987,41988'
  let bypass: (host: string) => boolean = () => false

  const readGeneration = (): string | null => {
    try {
      const raw = JSON.parse(readFileSync(o.journalPath, 'utf8')) as { generation?: unknown }
      return typeof raw.generation === 'string' ? raw.generation : null
    } catch {
      return null
    }
  }

  const snapshot = (): StateFile => ({
    version: 1,
    state: lnState,
    pid: process.pid,
    started_at: new Date(startedAt).toISOString(),
    listen: { proxy: `127.0.0.1:41987`, control: `127.0.0.1:41988` },
    last_probe: { time: lastSuccess, result: lastProbe.result, latency_ms: lastProbe.latency_ms },
    rotation,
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
    if (!proxy) {
      list.push({
        id: 'proxy_down',
        level: 'bad',
        title: 'The lane listener is not running',
        fix: 'restart_proxy',
        fix_label: FIX_LABEL.restart_proxy,
      })
    }
    if (mode === 'bypass') {
      list.push({
        id: 'lane_bypassed',
        level: 'warn',
        title: 'The lane is dialling direct',
        fix: 'restart_lane',
        fix_label: FIX_LABEL.restart_lane,
      })
    }
    if (failures >= 3) {
      list.push({
        id: 'probe_failing',
        level: 'bad',
        title: 'The last probes did not reach the tunnel',
        fix: 'reroll_edge',
        fix_label: FIX_LABEL.reroll_edge,
      })
    }
    return list
  }

  const health = (): Health => ({
    state: lnState,
    mode,
    pid: process.pid,
    version: o.version,
    uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
    generation,
    listen: { proxy: '127.0.0.1:41987', control: '127.0.0.1:41988' },
    since,
    last_success: lastSuccess,
    failures,
    rotation,
    wall_pause_until: guard.pauseUntil(),
    issues: issues(),
  })

  const reply = (
    action: ControlReply['action'],
    accepted: boolean,
    message: string,
    extra: Partial<ControlReply> = {},
  ): ControlReply => ({ action, accepted, state: lnState, message, ...extra })

  const setMode = (next: Mode, why: string) => {
    if (mode === next) return
    mode = next
    since = stamp()
    o.log.info('lane', `mode ${next}: ${why}`)
    persist()
  }

  const bindProxy = async (): Promise<boolean> => {
    if (proxy) return true
    const handle = createProxy({
      log: o.log,
      isBypass: host => bypass(host),
      onRoute: (host, route, status, ms) => o.log.debug('proxy', `${host} ${route} ${status} ${ms}ms`),
    })
    try {
      await handle.listen()
      proxy = handle
      mode = 'lane'
      return true
    } catch (err) {
      o.log.error('proxy', `bind failed: ${(err as Error).message}`)
      return false
    }
  }

  /** Toggles survive a restart, which section 7 requires of all four. */
  const persistSettings = () => {
    try {
      saveSettings(o.dir, {
        auto_resume: autoResume,
        auto_rotate: autoRotateOn,
        auto_rotate_seconds: autoRotateSeconds,
        strict,
        verbose_logs: verbose,
      })
    } catch (err) {
      o.log.warn('lane', `settings write failed: ${(err as Error).message}`)
    }
  }

  /** One place that binds the control port, so a rebind cannot forget the token. */
  const openControl = async () => {
    ensureToken(tokenFile, o.log)
    const handle = createControl({ tokenPath: tokenFile, lane: controller, log: o.log, version: o.version })
    try {
      await handle.listen()
      control = handle
    } catch (err) {
      o.log.error('control', `bind failed: ${(err as Error).message}`)
      control = null
    }
  }

  const failOpen = (why: string) => {    // A live proxy environment aimed at a closed port is the one forbidden state.
    clearLaneEnv()
    mode = 'bypass'
    since = stamp()
    o.log.warn('lane', `fail-open: ${why}; proxy environment cleared, dialling direct`)
    persist()
  }

  const runProbe = async () => {
    if (!proxy) {
      lastProbe = { result: 'proxy_down', status: null, latency_ms: null, body: '' }
      failures++
      persist()
      return
    }
    const answer = await probeThrough(41987, PROBE_HOST, PROBE_PATH, PROBE_TIMEOUT_MS)
    lastProbe = answer
    if (answer.status !== null) {
      lastSuccess = stamp()
      failures = 0
      const verdict = guard.classify(answer.status, answer.body)
      if (verbose) o.log.info('lane', `probe ${answer.status} ${answer.latency_ms ?? -1}ms`)
      if (verdict === 'wall' && !rotating && autoResume) startRotation('wall')
    } else {
      failures++
    }
    persist()
  }

  const startRotation = (source: Rotation['source']) => {
    if (rotating) return
    const cooldown = rotation.cooldown_until ? Date.parse(rotation.cooldown_until) : 0
    const defer = streamingUntil - Date.now()
    if (source !== 'manual' && defer > 0) {
      o.log.info('guard', `rotation deferred ${Math.round(defer / 1000)}s while streaming`)
      setTimeout(() => startRotation(source), Math.min(defer, STREAM_DEFER_MS))
      return
    }
    if (source !== 'manual' && cooldown > Date.now()) {
      o.log.info('guard', `rotation skipped, cooldown until ${rotation.cooldown_until}`)
      return
    }
    rotating = true
    rotation = { ...rotation, source, state: 'connecting', result: null, cooldown_until: null }
    persist()
    void (async () => {
      const rolled = await warp.rotate()
      rotating = false
      rotation = {
        source,
        state: 'idle',
        last_at: stamp(),
        result: rolled.result,
        cooldown_until: rolled.ok ? null : new Date(Date.now() + ROTATION_FAIL_COOLDOWN_MS).toISOString(),
      }
      o.log.info('guard', `rotation ${source}: ${rolled.result} ${rolled.prefix ?? 'no-prefix'}`)
      persist()
    })()
  }

  const repairLadder = async (): Promise<RepairReply> => {
    const entered = Date.now()
    const done: RepairReply['done'] = []
    const failed: RepairReply['failed'] = []
    const manual: RepairReply['manual'] = []
    let rounds = 0
    const tryFix = async (fix: FixId, fn: () => Promise<boolean>) => {
      if (Date.now() - entered > REPAIR_BUDGET_MS) return
      try {
        const ok = await fn()
        done.push({ fix, result: ok ? 'ok' : 'skipped' })
      } catch (err) {
        failed.push({ fix, result: 'failed', detail: (err as Error).message })
      }
    }
    for (let round = 0; round < 2 && Date.now() - entered < REPAIR_BUDGET_MS; round++) {
      rounds = round + 1
      if (!proxy) await tryFix('restart_proxy', async () => bindProxy())
      const status = await warp.status(true)
      if (status.status !== 'connected') {
        await tryFix('connect_warp', async () => {
          const ok = await warp.connect()
          if (!ok) manual.push({ fix: 'open_warp_app', detail: 'WARP did not reach connected' })
          return ok
        })
      }
      if (failures >= 3) await tryFix('reroll_edge', async () => (await warp.rotate()).ok)
      if (mode === 'bypass' && proxy) {
        await tryFix('restart_lane', async () => {
          assertLaneEnv(noProxy)
          mode = 'lane'
          return true
        })
      }
      if (mode === 'lane') break
    }
    await runProbe()
    return { done, failed, manual, rounds, elapsed_ms: Date.now() - entered, health: health() }
  }

  const controller: LaneController = {
    health,
    warpStatus: () => warp.status(),
    diagnostics: () =>
      JSON.stringify(
        {
          version: o.version,
          health: health(),
          last_probe: lastProbe,
          bypass: bypassList(providerHosts(o.opencodeConfig)),
          strict,
          no_proxy: noProxy,
          journal: o.journalPath,
          dir: o.dir,
        },
        null,
        2,
      ),
    stopLane: () => {
      setMode('bypass', 'stop_lane')
      return { ...reply('stop_lane', true, 'lane stopped, dialling direct'), mode: 'bypass' }
    },
    resumeNow: () => {
      if (rotating) return reply('resume_now', false, 'rotation in progress', { detail: 'busy' })
      const was = mode
      setMode('lane', 'resume_now')
      if (!proxy) {
        void bindProxy().then(ok => {
          if (ok) assertLaneEnv(noProxy)
          else failOpen('resume bind failed')
        })
      } else {
        assertLaneEnv(noProxy)
      }
      return { ...reply('resume_now', true, was === 'lane' ? 'already live' : 'lane live'), mode: 'lane' }
    },
    rotateNow: () => {
      if (rotating) return reply('rotate_now', false, 'rotation in progress', { detail: 'busy' })
      startRotation('manual')
      return { ...reply('rotate_now', true, 'rotation started'), rotation }
    },
    repairEverything: repairLadder,
    restartLane: () => {
      void (async () => {
        await control?.close()
        control = null
        await proxy?.close()
        proxy = null
        if (await bindProxy()) assertLaneEnv(noProxy)
        else failOpen('rebind failed')
        await openControl()
      })()
      return reply('restart_lane', true, 'lane restarting')
    },
    warpLaunch: async () => {
      const up = warp.launchApp()
      return reply('warp_launch', up, up ? 'WARP app launch requested' : 'WARP app not found')
    },
    clearBlacklist: () => {
      guard.blacklist.clear()
      return reply('clear_blacklist', true, 'blacklist cleared')
    },
    setAutoResume: on => {
      autoResume = on
      persistSettings()
      return { ...reply('auto_resume', true, `auto-resume ${on ? 'on' : 'off'}`), auto_resume: { on } }
    },
    setAutoRotate: (on, seconds) => {
      autoRotateOn = on
      if (on && seconds) autoRotateSeconds = seconds
      scheduleRotateTimer()
      persistSettings()
      return {
        ...reply('auto_rotate', true, `auto-rotate ${on ? 'on' : 'off'}`),
        auto_rotate: { on, seconds: autoRotateSeconds },
      }
    },
    setStrict: on => {
      strict = on
      persistSettings()
      return { ...reply('strict', true, `strict ${on ? 'on' : 'off'}`), strict: { on } }
    },
    setVerbose: on => {
      verbose = on
      persistSettings()
      o.log.info('lane', `verbose ${on ? 'on' : 'off'}`)
      return { ...reply('verbose_logs', true, `verbose ${on ? 'on' : 'off'}`), verbose_logs: { on } }
    },
  }

  const scheduleRotateTimer = () => {
    if (rotateTimer) clearInterval(rotateTimer)
    rotateTimer = null
    if (!autoRotateOn) return
    rotateTimer = setInterval(() => startRotation('timer'), autoRotateSeconds * 1000)
  }

  const start = async () => {
    startedAt = Date.now()
    since = stamp()
    generation = readGeneration()
    const hosts = providerHosts(o.opencodeConfig)
    bypass = isBypassHost(hosts)
    noProxy = bypassList(hosts)
    o.log.info('lane', `start: ${hosts.length} bypass host(s), generation ${generation ?? 'none'}`)

    const bound = await bindProxy()
    if (bound) {
      assertLaneEnv(noProxy)
      if (!existsSync(o.journalPath)) o.log.warn('lane', 'no journal yet; the launcher did not run')
    } else {
      failOpen('port 41987 unavailable')
    }

    await openControl()

    persist()
    void runProbe()
    probeTimer = setInterval(() => void runProbe(), PROBE_INTERVAL_MS)
    scheduleRotateTimer()
  }

  const stop = async () => {
    lnState = 'stopping'
    persist()
    if (probeTimer) clearInterval(probeTimer)
    if (rotateTimer) clearInterval(rotateTimer)
    probeTimer = null
    rotateTimer = null
    await control?.close()
    control = null
    await proxy?.close()
    proxy = null
    clearLaneEnv()
    writeState(o.dir, { ...snapshot(), state: 'stopped' })
  }

  return { ...controller, start, stop }
}
