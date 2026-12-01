// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { call } from './api'
import { Control } from './ipc'

/**
 * Electron main. It holds no lane state: the listener and the control API live
 * in the OpenCode CLI process. This file only reads the token, which never
 * leaves main, and forwards the renderer's requests to loopback.
 */
interface MainContext {
  provide?(token: unknown, impl: Record<string, unknown>): void
  onCleanup?(fn: () => void | Promise<void>): void
}

/** The host can evaluate main twice on reload; the bridge is registered once. */
let registered = false

export function main(ctx: unknown): void {
  const c = ctx as MainContext | undefined
  if (registered) return
  registered = true
  c?.onCleanup?.(() => {
    registered = false
  })

  const json = async (route: string, method: 'GET' | 'POST', body?: string) => {
    const result = await call(route, method, body)
    return JSON.stringify(result.body)
  }

  c?.provide?.(Control, {
    health: () => json('/health', 'GET'),
    warp: () => json('/warp', 'GET'),
    log: () => json('/log', 'GET'),
    control: (body: string) => json('/control', 'POST', String(body)),
  })
}
