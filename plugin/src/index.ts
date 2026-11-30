/**
 * open-unltd plugin entry for OpenCode Desktop.
 *
 * The plugin owns the UI and the listener lifecycle. All networking lives in the
 * detached listener child (src/listener/index.ts), spawned by the supervisor.
 * The plugin talks to it over http://127.0.0.1:41988 via the client.
 *
 * onCleanup stops only the listener PID this plugin spawned — never by name.
 */

import { Ipc } from '@opencode/plugin/gui'
import * as supervisor from './supervisor'
import * as client from './client'
import { mark, nowSeconds, dirs, readJson, writeJson } from './core'

export const Lane = Ipc.define({
  id: 'openunltd-lane',
  state: {
    running: false,
    proxy: false,
    warp: false,
    snoop: false,
    mode: 'clean',
    strict: false,
    autoRepair: true,
    autoResume: true,
    autoRotate: false,
    autoRotateSeconds: 300,
    lastRotate: null,
    nextRotate: null,
    hops: 0,
    lastHop: null,
    prefix: '',
    edge: '',
    startedAt: null,
    message: 'starting',
    resumes: 0,
    lastResume: null,
    burned: 0,
    switches: 0,
    blacklist: 0,
    uptime: null,
  },
  methods: {
    start: {},
    stop: {},
    rotate: {},
    strict: { input: { type: 'boolean' as const } },
    autoRepair: { input: { type: 'boolean' as const } },
    autoResume: { input: { type: 'boolean' as const } },
    autoRotate: { input: { type: 'object' as const, properties: { enabled: { type: 'boolean' as const }, seconds: { type: 'number' as const } } } },
    worker: { input: { type: 'object' as const, properties: { name: { type: 'string' as const }, enable: { type: 'boolean' as const } } } },
    repair: {},
    refresh: {},
    snoopClear: {},
    forceDirect: {},
  },
})

let current: any = { ...Lane.state }
let refreshTimer: ReturnType<typeof setInterval> | null = null

const publish = async (message?: string) => {
  const snap = await client.snapshot()
  current = message === undefined ? snap : { ...snap, message }
  ;(Lane as any).provider?.changed?.()
}

export async function main(ctx: any) {
  ctx.provide(Lane, {
    state: () => current,
    async start() {
      const ok = await supervisor.startListener()
      await publish(ok ? 'listener started' : 'listener did not start')
      startRefreshLoop()
    },
    async stop() {
      stopRefreshLoop()
      await supervisor.stopListener()
      await publish('listener stopped')
    },
    async rotate() {
      current = { ...current, message: 'rotating…' }
      ;(Lane as any).provider?.changed?.()
      const ans = await client.control({ command: 'warp', action: 'rotate' })
      await publish(ans.ok ? 'rotated' : `rotation failed: ${ans.message}`)
    },
    async strict(on: boolean) {
      const ans = await client.control({ command: 'lane', action: 'strict', on })
      await publish(ans.ok ? `strict ${on ? 'on' : 'off'}` : ans.message)
    },
    async autoRepair(on: boolean) {
      const ans = await client.control({ command: 'lane', action: 'autorepair', on })
      await publish(ans.ok ? `auto-repair ${on ? 'on' : 'off'}` : ans.message)
    },
    async autoResume(on: boolean) {
      const ans = await client.control({ command: 'lane', action: 'autoresume', on })
      await publish(ans.ok ? `auto-resume ${on ? 'on' : 'off'}` : ans.message)
    },
    async autoRotate(input: { enabled: boolean; seconds: number }) {
      const ans = await client.control({
        command: 'lane',
        action: 'autrotate',
        on: input.enabled,
        seconds: input.seconds,
      })
      await publish(ans.ok ? `timed rotate ${input.enabled ? input.seconds + 's' : 'off'}` : ans.message)
    },
    async worker(input: { name: string; enable: boolean }) {
      if (input.name === 'listener') {
        if (input.enable) {
          await supervisor.startListener()
        } else {
          await supervisor.stopListener()
        }
        await publish(`${input.name} ${input.enable ? 'on' : 'off'}`)
      } else {
        await publish(`unknown worker: ${input.name}`)
      }
    },
    async repair() {
      const ans = await client.control({ command: 'lane', action: 'repair' })
      await publish(ans.ok ? 'repair done' : ans.message)
    },
    async refresh() {
      await publish('refreshed')
    },
    async snoopClear() {
      const ans = await client.control({ command: 'snoop', action: 'clear' })
      await publish(ans.ok ? 'snoopdog latch cleared' : ans.message)
    },
    async forceDirect() {
      const ans = await client.control({ command: 'snoop', action: 'clear' })
      await publish(ans.ok ? 'forced direct (bypass latch cleared)' : ans.message)
    },
  })

  mark('main ready')

  // Start the listener as soon as the plugin loads
  void supervisor.startListener().then((up: boolean) => {
    if (!up) mark('listener did not answer after start')
    startRefreshLoop()
  })

  // Cleanup: stop only the listener we spawned
  ctx.onCleanup?.(async () => {
    mark('onCleanup: stopping listener')
    stopRefreshLoop()
    await supervisor.cleanup()
  })
}

function startRefreshLoop() {
  stopRefreshLoop()
  refreshTimer = setInterval(() => {
    void publish()
  }, 5_000)
}

function stopRefreshLoop() {
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
}