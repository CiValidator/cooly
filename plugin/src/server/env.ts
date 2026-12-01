/**
 * The eight variables are the whole lane contract on the client side. They are
 * set by the launcher and re-asserted here only after the listener is bound.
 */
import { PROXY_PORT } from '../shared/contract'

export const PROXY_KEYS = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'ALL_PROXY',
  'https_proxy',
  'http_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
] as const

const PROXY_URL = `http://127.0.0.1:${PROXY_PORT}`

export function assertLaneEnv(noProxy: string): void {
  const env = process.env as Record<string, string | undefined>
  env.HTTPS_PROXY = PROXY_URL
  env.HTTP_PROXY = PROXY_URL
  env.ALL_PROXY = PROXY_URL
  env.https_proxy = PROXY_URL
  env.http_proxy = PROXY_URL
  env.all_proxy = PROXY_URL
  env.NO_PROXY = noProxy
  env.no_proxy = noProxy
}

/**
 * The fail-open lever. A process must never make provider requests through an
 * environment that points at a port nothing listens on.
 */
export function clearLaneEnv(): void {
  const env = process.env as Record<string, string | undefined>
  for (const key of PROXY_KEYS) delete env[key]
}
