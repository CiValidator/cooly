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

/** The host can evaluate main again on reload, so the flag lives on the process. */
const BRIDGE_SLOT = Symbol.for('proxy.gui.bridge')

function bridge(): { registered: boolean } {
  const host = globalThis as unknown as Record<symbol, unknown>
  const value = host[BRIDGE_SLOT]
  if (typeof value === 'object' && value !== null) return value as { registered: boolean }
  const created = { registered: false }
  host[BRIDGE_SLOT] = created
  return created
}

export function main(ctx: unknown): void {
  const c = ctx as MainContext | undefined
  const state = bridge()
  if (state.registered) return
  const provide = c?.provide
  // Without a provider there is nothing to register; do not latch the failure.
  if (typeof provide !== 'function') return
  state.registered = true
  c?.onCleanup?.(() => {
    state.registered = false
  })

  const json = async (route: string, method: 'GET' | 'POST', body?: string) => {
    const result = await call(route, method, body)
    if (result.status < 200 || result.status >= 300) {
      const detail = (result.body as { error?: unknown }).error
      // The renderer shows this text, so it must not be a bare status code.
      throw new Error(detail === 'unreachable' ? 'lane is not answering' : String(detail ?? `http ${result.status}`))
    }
    return JSON.stringify(result.body)
  }

  provide.call(c, Control, {
    health: () => json('/health', 'GET'),
    warp: () => json('/warp', 'GET'),
    log: () => json('/log', 'GET'),
    control: (body: string) => json('/control', 'POST', String(body)),
  })
}
