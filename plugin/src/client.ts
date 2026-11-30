/**
 * Typed client for the openunltd child control API.
 *
 * One request per call, three-second deadline, no retries. The child owns every
 * socket and every action; this module only reads the token file and speaks
 * HTTP to 127.0.0.1:41988. It never spawns, binds, kills or writes a file.
 */

export const CONTROL_PORT = 41988
export const PROXY_PORT = 41987
export const REQUEST_TIMEOUT_MS = 3_000

const CONTROL_HOST = '127.0.0.1'
const MAX_BODY_BYTES = 256 * 1024

export type ClientErrorKind =
  | 'no_token'
  | 'invalid_action'
  | 'unreachable'
  | 'timeout'
  | 'unauthorized'
  | 'http'
  | 'bad_response'

export interface ClientError {
  kind: ClientErrorKind
  message: string
  status?: number
}

/** Transport success or a typed transport failure. A child "ok: false" reply is
 *  still a transport success: the pane renders it verbatim. */
export type ClientResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: ClientError }

export const CONTROL_ACTIONS = [
  'stop_lane',
  'resume_now',
  'rotate_now',
  'repair_everything',
  'restart_child',
  'warp_launch',
  'clear_blacklist',
  'copy_diagnostics',
  'auto_resume',
  'auto_rotate',
  'strict',
  'verbose_logs',
] as const

/** Closed set. Unknown names are rejected before a request is sent. */
export type ControlAction = (typeof CONTROL_ACTIONS)[number]

export const FIXES = [
  'restart_proxy',
  'rebind_port',
  'connect_warp',
  'repair_warp',
  'reroll_edge',
  'refresh_config',
  'restart_child',
  'open_warp_app',
] as const

/** Closed repair set from the health model. */
export type FixId = (typeof FIXES)[number]

export type HealthLevel = 'bad' | 'warn' | 'info'

export interface HealthIssue {
  id: string
  level: HealthLevel
  title: string
  fix: FixId | null
  fix_label: string
}

export interface Health {
  state: string
  mode: string
  pid: number
  version: string
  uptime_seconds: number
  journal_generation: string
  listen: { proxy: string; control: string }
  since: string
  last_success: string | null
  failures: number
  rotation: Rotation
  wall_pause_until: string | null
  issues: HealthIssue[]
}

export interface Rotation {
  source: 'manual' | 'wall' | 'timer' | null
  state: 'idle' | 'holding' | 'connecting' | 'verifying'
  last_at: string | null
  result: 'fresh' | 'reused' | 'down' | 'unreachable' | null
  cooldown_until: string | null
}

export const WARP_STATUSES = [
  'connected',
  'disconnected',
  'not_running',
  'unknown',
] as const

export type WarpStatus = (typeof WARP_STATUSES)[number]

export interface WarpReply {
  status: WarpStatus
  readback_at: string
  detail: string | null
}

export interface ControlReply {
  action: ControlAction
  ok: boolean
  accepted?: boolean
  message: string
  state?: string
  detail?: string
  [key: string]: unknown
}

export interface RepairReport {
  done: string[]
  failed: string[]
  manual: string[]
  health: Health | null
}

export interface ShutdownAck {
  accepted: true
  status: 'stopping'
}

function success<T>(value: T): ClientResult<T> {
  return { ok: true, value }
}

function failure<T>(
  kind: ClientErrorKind,
  message: string,
  status?: number,
): ClientResult<T> {
  const error: ClientError = { kind, message }
  if (status !== undefined) error.status = status
  return { ok: false, error }
}

function mapResult<T, U>(
  result: ClientResult<T>,
  map: (value: T) => U,
): ClientResult<U> {
  return result.ok ? success(map(result.value)) : result
}

/** `%LOCALAPPDATA%\openunltd\token`, with an os.homedir fallback. */
function tokenFile(): string {
  const os = require('node:os')
  const path = require('node:path')
  const env = (globalThis as any).process?.env ?? {}
  const base =
    env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  return path.join(base, 'openunltd', 'token')
}

function readToken(): ClientResult<string> {
  try {
    const fs = require('node:fs')
    const token = String(fs.readFileSync(tokenFile(), 'utf8')).trim()
    if (!/^[0-9a-f]{64}$/.test(token)) {
      return failure<string>(
        'no_token',
        'token file does not hold 64 lowercase hex characters',
      )
    }
    return success(token)
  } catch (error: any) {
    return failure<string>(
      'no_token',
      `token file unreadable: ${error?.message ?? error}`,
    )
  }
}

interface RawResponse {
  status: number
  text: string
}

function send(
  method: 'GET' | 'POST',
  path: string,
  payload?: unknown,
): Promise<ClientResult<RawResponse>> {
  const token = readToken()
  if (!token.ok) return Promise.resolve(token)

  return new Promise<ClientResult<RawResponse>>((resolve) => {
    let settled = false
    const finish = (result: ClientResult<RawResponse>) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    try {
      const http = require('node:http')
      const body = payload === undefined ? undefined : JSON.stringify(payload)
      const headers: Record<string, string | number> = {
        Authorization: `Bearer ${token.value}`,
        Accept: 'application/json',
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = Buffer.byteLength(body)
      }

      const req = http.request(
        {
          hostname: CONTROL_HOST,
          port: CONTROL_PORT,
          path,
          method,
          timeout: REQUEST_TIMEOUT_MS,
          headers,
        },
        (res: any) => {
          let text = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: any) => {
            if (text.length < MAX_BODY_BYTES) text += String(chunk)
          })
          res.on('end', () => {
            finish(
              success({
                status: typeof res.statusCode === 'number' ? res.statusCode : 0,
                text,
              }),
            )
          })
          res.on('error', (error: any) => {
            finish(
              failure<RawResponse>(
                'unreachable',
                `control response failed: ${error?.message ?? error}`,
              ),
            )
          })
        },
      )

      req.on('timeout', () => {
        req.destroy()
        finish(
          failure<RawResponse>(
            'timeout',
            `child did not answer within ${REQUEST_TIMEOUT_MS} ms`,
          ),
        )
      })
      req.on('error', (error: any) => {
        finish(
          failure<RawResponse>(
            'unreachable',
            `child unreachable at ${CONTROL_HOST}:${CONTROL_PORT}: ${
              error?.message ?? error
            }`,
          ),
        )
      })

      if (body !== undefined) req.write(body)
      req.end()
    } catch (error: any) {
      finish(
        failure<RawResponse>(
          'unreachable',
          `control request failed: ${error?.message ?? error}`,
        ),
      )
    }
  })
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  payload?: unknown,
  acceptText = false,
): Promise<ClientResult<T>> {
  const raw = await send(method, path, payload)
  if (!raw.ok) return raw

  const { status, text } = raw.value
  if (status === 401) {
    return failure<T>('unauthorized', 'child rejected the control token', status)
  }
  if (status < 200 || status >= 300) {
    const detail = text.trim().slice(0, 200)
    return failure<T>(
      'http',
      detail ? `${path} answered ${status}: ${detail}` : `${path} answered ${status}`,
      status,
    )
  }
  if (!text.trim()) return success(undefined as T)

  if (acceptText) {
    try {
      return success(JSON.parse(text) as T)
    } catch {
      return success(text.trim() as unknown as T)
    }
  }

  try {
    return success(JSON.parse(text) as T)
  } catch {
    return failure<T>(
      'bad_response',
      `${path} returned invalid JSON: ${text.trim().slice(0, 200)}`,
    )
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function number(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function asFix(value: unknown): FixId | null {
  return (FIXES as readonly string[]).includes(String(value))
    ? (value as FixId)
    : null
}

function asLevel(value: unknown): HealthLevel {
  return value === 'bad' || value === 'warn' ? value : 'info'
}

function asIssue(value: unknown): HealthIssue | null {
  const issue = record(value)
  if (typeof issue.id !== 'string' || typeof issue.title !== 'string') return null
  return {
    id: issue.id,
    level: asLevel(issue.level),
    title: issue.title,
    fix: asFix(issue.fix),
    fix_label: text(issue.fix_label, text(issue.fix)),
  }
}

const ROTATION_SOURCES = ['manual', 'wall', 'timer'] as const
const ROTATION_STATES = ['idle', 'holding', 'connecting', 'verifying'] as const
const ROTATION_RESULTS = ['fresh', 'reused', 'down', 'unreachable'] as const

function oneOf<T extends readonly string[]>(
  value: unknown,
  allowed: T,
): T[number] | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T[number])
    : null
}

function asRotation(value: unknown): Rotation {
  const body = record(value)
  return {
    source: oneOf(body.source, ROTATION_SOURCES),
    state: oneOf(body.state, ROTATION_STATES) ?? 'idle',
    last_at: typeof body.last_at === 'string' ? body.last_at : null,
    result: oneOf(body.result, ROTATION_RESULTS),
    cooldown_until:
      typeof body.cooldown_until === 'string' ? body.cooldown_until : null,
  }
}

function asHealth(value: unknown): Health {
  const body = record(value)
  const issues = Array.isArray(body.issues)
    ? body.issues.map(asIssue).filter((issue): issue is HealthIssue => issue !== null)
    : []
  const listen = record(body.listen)
  return {
    state: text(body.state, 'unknown'),
    mode: text(body.mode, 'lane'),
    pid: number(body.pid),
    version: text(body.version),
    uptime_seconds: number(body.uptime_seconds ?? body.uptime),
    journal_generation: text(body.journal_generation ?? body.generation),
    listen: {
      proxy: text(listen.proxy, `127.0.0.1:${PROXY_PORT}`),
      control: text(listen.control, `127.0.0.1:${CONTROL_PORT}`),
    },
    since: text(body.since),
    last_success: typeof body.last_success === 'string' ? body.last_success : null,
    failures: number(body.failures),
    rotation: asRotation(body.rotation),
    wall_pause_until:
      typeof body.wall_pause_until === 'string' ? body.wall_pause_until : null,
    issues,
  }
}

function asWarp(value: unknown): WarpReply {
  const body = record(value)
  const candidate =
    typeof value === 'string'
      ? value
      : text(body.status, text(body.state, 'unknown'))
  return {
    status: (WARP_STATUSES as readonly string[]).includes(candidate)
      ? (candidate as WarpStatus)
      : 'unknown',
    readback_at: text(body.readback_at),
    detail: typeof body.detail === 'string' ? body.detail : null,
  }
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

/** GET /health: state, pid, version, uptime, journal generation, issue list. */
export function health(): Promise<ClientResult<Health>> {
  return request<unknown>('GET', '/health').then((result) =>
    mapResult(result, asHealth),
  )
}

/** GET /warp: connected | disconnected | not_running | unknown. */
export function warp(): Promise<ClientResult<WarpReply>> {
  return request<unknown>('GET', '/warp', undefined, true).then((result) =>
    mapResult(result, asWarp),
  )
}

/** POST /control with one action from the closed set. Toggles send `on`. */
export function control(
  action: ControlAction,
  args: { on?: boolean; seconds?: number } = {},
): Promise<ClientResult<ControlReply>> {
  if (!(CONTROL_ACTIONS as readonly string[]).includes(action)) {
    return Promise.resolve(
      failure<ControlReply>(
        'invalid_action',
        `unknown control action: ${String(action)}`,
      ),
    )
  }

  const body: Record<string, unknown> = { action }
  if (args.on !== undefined) body.on = args.on
  if (args.seconds !== undefined) body.seconds = args.seconds

  return request<unknown>('POST', '/control', body).then((result) =>
    mapResult(result, (value) => {
      const reply = record(value)
      return {
        ...reply,
        action,
        ok: reply.ok === true || reply.accepted === true,
        message: text(reply.message),
      } as ControlReply
    }),
  )
}

/** POST /repair: one bounded pass over the closed fix ladder, plus new health. */
export function repair(): Promise<ClientResult<RepairReport>> {
  return request<unknown>('POST', '/repair', {}).then((result) =>
    mapResult(result, (value) => {
      const body = record(value)
      return {
        done: asStrings(body.done),
        failed: asStrings(body.failed),
        manual: asStrings(body.manual),
        health: body.health === undefined ? null : asHealth(body.health),
      }
    }),
  )
}

/** POST /shutdown: the launcher's only exit path. Idempotent, answers 202. */
export function shutdown(): Promise<ClientResult<ShutdownAck>> {
  return request<unknown>('POST', '/shutdown', {}).then((result) =>
    mapResult(result, () => ({ accepted: true, status: 'stopping' as const })),
  )
}
