// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { readFileSync } from 'node:fs'
import { CONTROL_PORT } from '../shared/contract'
import { tokenPath } from '../shared/paths'

const BASE = `http://127.0.0.1:${CONTROL_PORT}`
const TIMEOUT_MS = 3000

export interface CallResult {
  status: number
  body: unknown
}

/**
 * The token stays in the main process. The renderer never sees it, and every
 * call it makes lands here first.
 */
export async function call(route: string, method: 'GET' | 'POST', body?: string): Promise<CallResult> {
  let token = ''
  try {
    token = readFileSync(tokenPath(), 'utf8').trim()
  } catch {
    return { status: 0, body: { error: 'no_token' } }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(`${BASE}${route}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body,
      signal: controller.signal,
    })
    const text = await res.text()
    try {
      return { status: res.status, body: JSON.parse(text) as unknown }
    } catch {
      return { status: res.status, body: { error: 'bad_json' } }
    }
  } catch {
    return { status: 0, body: { error: 'unreachable' } }
  } finally {
    clearTimeout(timer)
  }
}
