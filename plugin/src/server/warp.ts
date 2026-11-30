// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from '../shared/log'

export type WarpStatus = 'connected' | 'disconnected' | 'not_running' | 'unknown'

export interface WarpReply {
  status: WarpStatus
  readback_at: string
  detail: string | null
}

export interface Egress {
  ip: string | null
  prefix: string | null
  warp: boolean
  at: string
}

export interface Warp {
  status(force?: boolean): Promise<WarpReply>
  connect(): Promise<boolean>
  disconnect(): Promise<boolean>
  rotate(): Promise<{ ok: boolean; result: 'fresh' | 'reused' | 'down' | 'unreachable'; prefix: string | null }>
  launchApp(): boolean
  egress(): Promise<Egress>
  cached(): WarpReply | null
}

const STATUS_TTL_MS = 12_000
const POLL_MS = 1_000
const POLL_TRIES = 10
const STATUS_TIMEOUT_MS = 8_000
const CHANGE_TIMEOUT_MS = 10_000
const ROTATE_TIMEOUT_MS = 15_000
const TRACE_TIMEOUT_MS = 6_000
const OUT_CAP = 8 * 1024

interface RunResult {
  stdout: string
  stderr: string
  timedOut: boolean
  error: string | null
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function nowIso(): string {
  return new Date().toISOString()
}

function cap(text: string): string {
  return text.length > OUT_CAP ? text.slice(0, OUT_CAP) : text
}

function run(file: string, args: readonly string[], timeoutMs: number): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const finish = (r: RunResult): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolve(r)
    }

    let child: ChildProcess
    try {
      // Never a shell and never a string command line.
      child = spawn(file, [...args], { windowsHide: true, shell: false })
    } catch (e) {
      resolve({ stdout: '', stderr: '', timedOut: false, error: messageOf(e) })
      return
    }

    timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Already gone.
      }
      finish({ stdout, stderr, timedOut: true, error: 'timeout' })
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = cap(stdout + chunk.toString('utf8'))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = cap(stderr + chunk.toString('utf8'))
    })
    child.on('error', (e: Error) => {
      finish({ stdout, stderr, timedOut: false, error: e.message })
    })
    child.on('close', () => {
      finish({ stdout, stderr, timedOut: false, error: null })
    })
  })
}

const DAEMON_DOWN =
  /unable to (?:connect|communicate|reach)|failed to (?:connect|communicate|reach)|could not (?:connect|communicate|reach)|daemon (?:is )?(?:not running|unavailable|not reachable)|no daemon/i

/** First match wins; exit codes are ignored because warp-cli exits 0 even when it did nothing. */
function classifyReadback(text: string, spawnFailed: boolean): WarpStatus {
  if (spawnFailed) return 'not_running'
  const trimmed = text.trim()
  if (trimmed === '') return 'not_running'
  const connected = /\bconnected\b/i.test(trimmed) && !/\bnot\s+connected\b/i.test(trimmed)
  if (connected) return 'connected'
  if (/\b(?:reconnecting|connecting)\b/i.test(trimmed)) return 'unknown'
  if (/\bdisconnected\b/i.test(trimmed)) return 'disconnected'
  if (DAEMON_DOWN.test(trimmed)) return 'not_running'
  return 'unknown'
}

function looksIpv6(value: string): boolean {
  return value.includes(':') && /^[0-9a-fA-F:.%[\]]+$/.test(value)
}

/** The /64 of an address, normalised to the first four hextets. */
function slash64(address: string): string {
  const clean = address.replace(/\[/g, '').replace(/\]/g, '').replace(/%.*$/, '').toLowerCase()
  const parts = clean.split('::')
  const head = parts[0] === '' ? [] : parts[0].split(':')
  const tail = parts.length > 1 && parts[1] !== '' ? parts[1].split(':') : []
  const zeros = parts.length > 1 ? Array.from({ length: Math.max(0, 8 - head.length - tail.length) }, () => '0') : []
  const groups = [...head, ...zeros, ...tail].slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '') || '0')
  return `${groups.join(':')}::/64`
}

interface Trace {
  values: Map<string, string>
}

function parseTrace(body: string, at: string): Egress {
  const trace: Trace = { values: new Map<string, string>() }
  for (const line of body.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const value = line.slice(eq + 1).trim()
    if (key === '' || trace.values.has(key)) continue
    trace.values.set(key, value)
  }
  const ip = trace.values.get('ip') ?? null
  let prefix: string | null = null
  for (const key of ['ip', 'ipv6', 'warp']) {
    const value = trace.values.get(key)
    if (value !== undefined && looksIpv6(value)) {
      prefix = slash64(value)
      break
    }
  }
  return { ip, prefix, warp: trace.values.get('warp') === 'on', at }
}

function programFiles(): string {
  return process.env['ProgramFiles'] ?? process.env['PROGRAMFILES'] ?? 'C:\\Program Files'
}

export function createWarp(o: { cliPath: string; log: Logger; traceUrl?: string }): Warp {
  const { cliPath, log } = o
  const traceUrl = o.traceUrl ?? 'https://www.cloudflare.com/cdn-cgi/trace'

  let cache: { reply: WarpReply; at: number } | null = null
  let inflight: Promise<WarpReply> | null = null
  let missingLogged = false
  let unknownLogged = false

  const cliPresent = (): boolean => {
    if (existsSync(cliPath)) return true
    if (!missingLogged) {
      missingLogged = true
      log.warn('warp', `warp-cli not found at ${cliPath}`)
    }
    return false
  }

  const readStatus = async (): Promise<WarpReply> => {
    const at = nowIso()
    if (!cliPresent()) return { status: 'not_running', readback_at: at, detail: null }
    const r = await run(cliPath, ['status'], STATUS_TIMEOUT_MS)
    const combined = [r.stdout.trim(), r.stderr.trim()].filter((s) => s !== '').join('\n')
    const detail = combined === '' ? null : combined
    const status = classifyReadback(combined, r.error !== null)
    if (status === 'unknown' && !unknownLogged) {
      unknownLogged = true
      log.warn('warp', `unclassified status readback: ${combined.replace(/\s+/g, ' ').slice(0, 300)}`)
    }
    return { status, readback_at: at, detail }
  }

  const status = async (force = false): Promise<WarpReply> => {
    if (!force && cache !== null && Date.now() - cache.at < STATUS_TTL_MS) return cache.reply
    if (inflight !== null) return inflight
    inflight = readStatus()
      .then((reply) => {
        cache = { reply, at: Date.now() }
        return reply
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  const connectWithin = async (spawnTimeoutMs: number): Promise<boolean> => {
    if (!cliPresent()) return false
    await run(cliPath, ['connect'], spawnTimeoutMs)
    // An exit code proves nothing; only a fresh readback confirms the state.
    for (let i = 0; i < POLL_TRIES; i++) {
      if (i > 0) await sleep(POLL_MS)
      const reply = await status(true)
      if (reply.status === 'connected') return true
    }
    return false
  }

  const disconnectWithin = async (spawnTimeoutMs: number): Promise<boolean> => {
    if (!cliPresent()) return false
    await run(cliPath, ['disconnect'], spawnTimeoutMs)
    let dead = 0
    for (let i = 0; i < POLL_TRIES; i++) {
      if (i > 0) await sleep(POLL_MS)
      const reply = await status(true)
      if (reply.status === 'disconnected') return true
      if (reply.status === 'not_running' || reply.status === 'unknown') dead++
      else dead = 0
      if (dead >= 2) return false
    }
    return false
  }

  const connect = (): Promise<boolean> => connectWithin(CHANGE_TIMEOUT_MS)
  const disconnect = (): Promise<boolean> => disconnectWithin(CHANGE_TIMEOUT_MS)

  const egress = async (): Promise<Egress> => {
    const at = nowIso()
    const empty: Egress = { ip: null, prefix: null, warp: false, at }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TRACE_TIMEOUT_MS)
    try {
      const res = await fetch(traceUrl, { signal: controller.signal, redirect: 'follow' })
      if (!res.ok) return empty
      const body = await res.text()
      return parseTrace(body, at)
    } catch {
      return empty
    } finally {
      clearTimeout(timer)
    }
  }

  const rotate = async (): Promise<{
    ok: boolean
    result: 'fresh' | 'reused' | 'down' | 'unreachable'
    prefix: string | null
  }> => {
    if (!cliPresent()) return { ok: false, result: 'down', prefix: null }
    const before = await egress()
    const stopped = await disconnectWithin(ROTATE_TIMEOUT_MS)
    if (!stopped) {
      log.warn('warp', 'rotation: disconnect not confirmed')
      return { ok: false, result: 'down', prefix: before.prefix }
    }
    const started = await connectWithin(ROTATE_TIMEOUT_MS)
    if (!started) {
      log.warn('warp', 'rotation: reconnect not confirmed')
      return { ok: false, result: 'down', prefix: null }
    }
    const after = await egress()
    if (after.prefix === null) return { ok: false, result: 'unreachable', prefix: null }
    if (after.prefix !== before.prefix) return { ok: true, result: 'fresh', prefix: after.prefix }
    return { ok: false, result: 'reused', prefix: after.prefix }
  }

  const launchApp = (): boolean => {
    const base = programFiles()
    const candidates = [
      join(base, 'Cloudflare', 'Cloudflare WARP', 'Cloudflare WARP.exe'),
      join(base, 'Cloudflare', 'Cloudflare WARP', 'warp.exe'),
    ]
    for (const file of candidates) {
      if (!existsSync(file)) continue
      try {
        const child = spawn(file, [], { detached: true, windowsHide: true, stdio: 'ignore', shell: false })
        child.on('error', (e: Error) => log.warn('warp', `warp app spawn failed: ${e.message}`))
        child.unref()
        if (child.pid !== undefined) {
          log.info('warp', 'warp app launched')
          return true
        }
      } catch (e) {
        log.warn('warp', `warp app spawn failed: ${messageOf(e)}`)
      }
    }
    log.warn('warp', 'warp app not found')
    return false
  }

  return {
    status,
    connect,
    disconnect,
    rotate,
    launchApp,
    egress,
    cached: () => (cache === null ? null : cache.reply),
  }
}
