// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import type { Logger } from '../shared/log'
import { delay, stamp } from '../shared/util'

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
  /** True when the trace answered, even if it carried no IPv6 address. */
  ok: boolean
  at: string
}

export type RotateResult = 'fresh' | 'reused' | 'down' | 'unreachable'

export interface RotateOutcome {
  ok: boolean
  result: RotateResult
  /** The `/64` in use after the attempt, when one could be read. */
  prefix: string | null
  /** The `/64` in use before the attempt. */
  previous: string | null
  attempts: number
}

export interface RotateOptions {
  /** `/64` values that must not be accepted, including today's blacklist. */
  avoid?: readonly string[]
  previous?: string | null
}

export interface Warp {
  status(force?: boolean): Promise<WarpReply>
  connect(): Promise<boolean>
  disconnect(): Promise<boolean>
  rotate(options?: RotateOptions): Promise<RotateOutcome>
  launchApp(): boolean
  egress(): Promise<Egress>
  cached(): WarpReply | null
  /** Resolved client path, `""` when none was found. */
  cli(): string
  /** Last `/64` seen by any egress read, never guessed. */
  prefix(): string | null
}

const STATUS_TTL_MS = 12_000
const POLL_MS = 1_000
const POLL_TRIES = 10
const STATUS_TIMEOUT_MS = 8_000
const CHANGE_TIMEOUT_MS = 10_000
const ROTATE_TIMEOUT_MS = 15_000
const TRACE_TIMEOUT_MS = 6_000
const KEYS_TIMEOUT_MS = 15_000
const OUT_CAP = 8 * 1024
const ROTATE_ATTEMPTS = 3
const PROBE_TRIES = 6
const PROBE_GAP_MS = 1_500
const SETTLE_MS = 800

interface RunResult {
  stdout: string
  stderr: string
  timedOut: boolean
  error: string | null
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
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

/**
 * First match wins; exit codes are ignored because warp-cli exits 0 even when it
 * did nothing. This build can answer `status` with JSON, where the word
 * "connected" also appears in `"connected": false`, so the boolean is checked
 * before any word.
 */
function classifyReadback(text: string, spawnFailed: boolean): WarpStatus {
  if (spawnFailed) return 'not_running'
  const trimmed = text.trim()
  if (trimmed === '') return 'not_running'

  const object = /(\{[^\r\n]*\})/.exec(trimmed)
  if (object !== null) {
    try {
      const parsed = JSON.parse(object[1] ?? '') as Record<string, unknown>
      const flag = parsed['connected'] ?? parsed['Connected']
      if (typeof flag === 'boolean') return flag ? 'connected' : 'disconnected'
      for (const key of ['status', 'Status', 'text', 'state']) {
        const value = parsed[key]
        if (typeof value !== 'string') continue
        const word = value.toLowerCase()
        if (word.includes('disconnected')) return 'disconnected'
        if (word.includes('connected')) return 'connected'
      }
    } catch {
      // Not one JSON object; the word checks below still apply.
    }
  }

  const words = trimmed.toLowerCase()
  if (/\bnot\s+connected\b/.test(words) || /\bdisconnected\b/.test(words)) return 'disconnected'
  if (/\bconnected\b/.test(words)) return 'connected'
  if (/\b(?:reconnecting|connecting)\b/.test(words)) return 'unknown'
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
  const zeros =
    parts.length > 1 ? Array.from({ length: Math.max(0, 8 - head.length - tail.length) }, () => '0') : []
  const groups = [...head, ...zeros, ...tail].slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '') || '0')
  return `${groups.join(':')}::/64`
}

function parseTrace(body: string, at: string): Egress {
  const values = new Map<string, string>()
  for (const line of body.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    const value = line.slice(eq + 1).trim()
    if (key === '' || values.has(key)) continue
    values.set(key, value)
  }
  const ip = values.get('ip') ?? null
  let prefix: string | null = null
  for (const key of ['ip', 'ipv6', 'warp']) {
    const value = values.get(key)
    if (value !== undefined && looksIpv6(value)) {
      prefix = slash64(value)
      break
    }
  }
  return { ip, prefix, warp: values.get('warp') === 'on', ok: true, at }
}

function programFiles(): string[] {
  const bases: string[] = []
  const first = process.env['ProgramFiles'] ?? process.env['PROGRAMFILES']
  const second = process.env['ProgramFiles(x86)'] ?? process.env['PROGRAMFILES(X86)']
  if (first) bases.push(first)
  if (second) bases.push(second)
  if (bases.length === 0) bases.push('C:\\Program Files', 'C:\\Program Files (x86)')
  return bases
}

function executableCandidates(explicit: string): string[] {
  const found: string[] = []
  if (explicit.trim() !== '') found.push(explicit)
  const fromEnv = process.env['WARP_CLI']
  if (fromEnv && fromEnv.trim() !== '') found.push(fromEnv)

  const path = process.env['PATH'] ?? process.env['Path'] ?? ''
  for (const entry of path.split(delimiter)) {
    if (entry.trim() !== '') found.push(join(entry, 'warp-cli.exe'))
  }
  for (const base of programFiles()) {
    found.push(join(base, 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'))
  }
  return found
}

export function createWarp(o: { cliPath: string; log: Logger; traceUrl?: string }): Warp {
  const explicit = o.cliPath
  const log = o.log
  const traceUrl = o.traceUrl ?? 'https://www.cloudflare.com/cdn-cgi/trace'

  let resolved: string | null = null
  let cache: { reply: WarpReply; at: number } | null = null
  let inflight: Promise<WarpReply> | null = null
  let missingLogged = false
  let unknownLogged = false
  let lastPrefix: string | null = null
  let lastEgress: Egress | null = null

  /** Discovery runs once per process; a wrong guess is fixed by restarting. */
  const resolve = (): string => {
    if (resolved !== null) return resolved
    for (const candidate of executableCandidates(explicit)) {
      if (!existsSync(candidate)) continue
      resolved = candidate
      if (candidate !== explicit) log.info('warp', `warp-cli resolved to ${candidate}`)
      return resolved
    }
    resolved = ''
    if (!missingLogged) {
      missingLogged = true
      log.warn('warp', 'warp-cli.exe not found in WARP_CLI, PATH or Program Files')
    }
    return resolved
  }

  const cliPresent = (): boolean => resolve() !== ''

  const readStatus = async (): Promise<WarpReply> => {
    const at = stamp()
    const cli = resolve()
    if (cli === '') return { status: 'not_running', readback_at: at, detail: null }
    let r = await run(cli, ['status'], STATUS_TIMEOUT_MS)
    let combined = [r.stdout.trim(), r.stderr.trim()].filter((s) => s !== '').join('\n')
    let status = classifyReadback(combined, r.error !== null)
    // A plain readback that cannot be classified says nothing; the JSON form of
    // the same call usually can, and only that retry is allowed to ask again.
    if (status === 'unknown') {
      const json = await run(cli, ['--json', 'status'], STATUS_TIMEOUT_MS)
      const retry = [json.stdout.trim(), json.stderr.trim()].filter((s) => s !== '').join('\n')
      if (retry !== '' && json.error === null) {
        combined = retry
        status = classifyReadback(retry, false)
      }
    }
    const detail = combined === '' ? null : combined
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
    const cli = resolve()
    if (cli === '') return false
    await run(cli, ['connect'], spawnTimeoutMs)
    // An exit code proves nothing; only a fresh readback confirms the state.
    for (let i = 0; i < POLL_TRIES; i++) {
      if (i > 0) await delay(POLL_MS)
      const reply = await status(true)
      if (reply.status === 'connected') return true
    }
    return false
  }

  const disconnectWithin = async (spawnTimeoutMs: number): Promise<boolean> => {
    const cli = resolve()
    if (cli === '') return false
    await run(cli, ['disconnect'], spawnTimeoutMs)
    let dead = 0
    for (let i = 0; i < POLL_TRIES; i++) {
      if (i > 0) await delay(POLL_MS)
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

  /** A rotation key request is best effort: the reconnect is what proves it. */
  const rotateKeys = async (): Promise<void> => {
    const cli = resolve()
    if (cli === '') return
    await run(cli, ['tunnel', 'rotate-keys'], KEYS_TIMEOUT_MS)
  }

  const egress = async (): Promise<Egress> => {
    const at = stamp()
    const empty: Egress = { ip: null, prefix: null, warp: false, ok: false, at }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TRACE_TIMEOUT_MS)
    try {
      const res = await fetch(traceUrl, { signal: controller.signal, redirect: 'follow' })
      if (!res.ok) return empty
      const body = await res.text()
      const answer = parseTrace(body, at)
      // A trace outside the tunnel is not this machine's WARP egress, so it must
      // not become the prefix a rotation compares against.
      if (answer.warp) {
        lastEgress = answer
        if (answer.prefix !== null) lastPrefix = answer.prefix
      }
      return answer
    } catch {
      return empty
    } finally {
      clearTimeout(timer)
    }
  }

  const rotate = async (options: RotateOptions = {}): Promise<RotateOutcome> => {
    if (!cliPresent()) {
      return { ok: false, result: 'down', prefix: null, previous: null, attempts: 0 }
    }
    const avoid = new Set((options.avoid ?? []).filter((value) => value !== ''))
    const started = await egress()
    const previous = options.previous ?? lastEgress?.prefix ?? (started.warp ? started.prefix : null)
    if (previous !== null) avoid.add(previous)

    // A rotation must start from a live tunnel; otherwise every readback lies.
    const first = await status(true)
    if (first.status !== 'connected') {
      if (!(await connectWithin(CHANGE_TIMEOUT_MS))) {
        log.warn('warp', `rotation: tunnel did not come up from ${first.status}`)
        return { ok: false, result: 'down', prefix: null, previous, attempts: 0 }
      }
    }

    let attempts = 0
    let sawPrefix: string | null = null
    for (let attempt = 0; attempt < ROTATE_ATTEMPTS; attempt++) {
      attempts = attempt + 1
      await rotateKeys()
      const stopped = await disconnectWithin(ROTATE_TIMEOUT_MS)
      if (!stopped) {
        // Never leave the machine disconnected just because a readback lagged.
        log.warn('warp', `rotation ${attempts}: disconnect not confirmed, reconnecting`)
        await connectWithin(ROTATE_TIMEOUT_MS)
        const back = await egress()
        if (back.ok && back.warp && back.prefix !== null) sawPrefix = back.prefix
        continue
      }
      await delay(SETTLE_MS)
      if (!(await connectWithin(ROTATE_TIMEOUT_MS))) {
        log.warn('warp', `rotation ${attempts}: reconnect not confirmed`)
        continue
      }
      for (let probe = 0; probe < PROBE_TRIES; probe++) {
        await delay(PROBE_GAP_MS)
        const live = (await status(true)).status === 'connected'
        const seen = await egress()
        // A trace outside the tunnel says nothing about the /64 the provider
        // sees, so only a `warp=on` answer may confirm a fresh block.
        if (!seen.ok || !seen.warp || seen.prefix === null) continue
        sawPrefix = seen.prefix
        if (live && !avoid.has(seen.prefix)) {
          log.info('warp', `rotation ${attempts}: fresh ${seen.prefix}`)
          return { ok: true, result: 'fresh', prefix: seen.prefix, previous, attempts }
        }
      }
    }

    const end = await status(true)
    if (end.status !== 'connected') {
      // The last attempt may have failed before reconnecting. One last connect
      // is what keeps a rotation from ending with the machine offline.
      if (await connectWithin(ROTATE_TIMEOUT_MS)) {
        await delay(SETTLE_MS)
        const seen = await egress()
        if (seen.ok && seen.warp && seen.prefix !== null && !avoid.has(seen.prefix)) {
          log.info('warp', `rotation recovered a fresh ${seen.prefix} after ${attempts} attempt(s)`)
          return { ok: true, result: 'fresh', prefix: seen.prefix, previous, attempts }
        }
        if (seen.ok && seen.warp && seen.prefix !== null) sawPrefix = seen.prefix
        return { ok: false, result: 'reused', prefix: sawPrefix, previous, attempts }
      }
      return { ok: false, result: 'down', prefix: sawPrefix, previous, attempts }
    }
    if (sawPrefix === null) {
      log.warn('warp', `rotation: trace showed no WARP /64 after ${attempts} attempt(s)`)
      return { ok: false, result: 'unreachable', prefix: null, previous, attempts }
    }
    return { ok: false, result: 'reused', prefix: sawPrefix, previous, attempts }
  }

  const launchApp = (): boolean => {
    for (const base of programFiles()) {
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
    cli: () => resolve(),
    prefix: () => lastPrefix,
  }
}
