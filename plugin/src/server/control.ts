// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

import { readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { CONTROL_PORT } from '../shared/contract'
import type { Logger } from '../shared/log'
import type { LaneController } from './actions'
import { dispatch } from './actions'

export interface ControlHandle {
  readonly port: number
  listen(): Promise<void>
  close(): Promise<void>
}

export interface ControlOptions {
  tokenPath: string
  lane: LaneController
  log: Logger
  version: string
}

/** Plain HTTP has no body worth reading above this; larger is a client bug. */
const MAX_BODY_BYTES = 4096
const HEADERS_TIMEOUT_MS = 5_000
const REQUEST_TIMEOUT_MS = 10_000
// Must stay below headersTimeout so an idle keep-alive socket never races it.
const KEEP_ALIVE_TIMEOUT_MS = 4_000
const SHUTDOWN_GRACE_MS = 1_000

type BodyRead =
  | { kind: 'ok'; value: unknown }
  | { kind: 'invalid'; detail: string }
  | { kind: 'too_large' }
  | { kind: 'aborted' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLowerHex(token: string): boolean {
  if (token.length !== 64) return false
  for (const character of token) {
    const code = character.charCodeAt(0)
    const digit = code >= 48 && code <= 57
    const lower = code >= 97 && code <= 102
    if (!digit && !lower) return false
  }
  return true
}

/** The file is read every request so deleting it ends access immediately. */
function authorized(req: IncomingMessage, tokenPath: string): boolean {
  const header = req.headers.authorization
  if (typeof header !== 'string') return false
  const match = /^Bearer ([0-9a-f]{64})$/.exec(header)
  if (match === null) return false

  let expected: string
  try {
    expected = readFileSync(tokenPath, 'utf8')
  } catch {
    return false
  }
  if (expected.endsWith('\r\n')) expected = expected.slice(0, -2)
  else if (expected.endsWith('\n')) expected = expected.slice(0, -1)
  if (!isLowerHex(expected)) return false

  const given = Buffer.from(match[1], 'ascii')
  const wanted = Buffer.from(expected, 'ascii')
  if (given.length !== wanted.length) return false
  return timingSafeEqual(given, wanted)
}

function readBody(req: IncomingMessage): Promise<BodyRead> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (result: BodyRead): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        req.pause()
        finish({ kind: 'too_large' })
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') {
        finish({ kind: 'ok', value: {} })
        return
      }
      try {
        finish({ kind: 'ok', value: JSON.parse(text) as unknown })
      } catch {
        finish({ kind: 'invalid', detail: 'invalid json' })
      }
    })
    req.on('error', () => finish({ kind: 'aborted' }))
    req.on('aborted', () => finish({ kind: 'aborted' }))
  })
}

function busyFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /in progress/i.test(error.message) || /busy/i.test(error.message)
}

export function createControl(options: ControlOptions): ControlHandle {
  const { tokenPath, lane, log } = options

  const send = (
    res: ServerResponse,
    status: number,
    body: unknown,
    destroySocket = false,
  ): void => {
    if (res.headersSent) {
      if (destroySocket) res.destroy()
      return
    }
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(Buffer.byteLength(text)),
      'cache-control': 'no-store',
      connection: 'close',
    })
    if (destroySocket) {
      res.end(text, () => {
        res.socket?.destroy()
      })
    } else {
      res.end(text)
    }
  }

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!authorized(req, tokenPath)) {
      send(res, 401, { error: 'unauthorized' })
      return
    }

    const target = req.url ?? '/'
    if (target.includes('?')) {
      send(res, 400, { error: 'bad_request', detail: 'query parameters are not allowed' })
      return
    }
    const path = target === '' ? '/' : target
    const method = req.method ?? ''

    if (path === '/health') {
      if (method !== 'GET') {
        send(res, 405, { error: 'method_not_allowed' })
        return
      }
      send(res, 200, lane.health())
      return
    }

    if (path === '/warp') {
      if (method !== 'GET') {
        send(res, 405, { error: 'method_not_allowed' })
        return
      }
      const status = await lane.warpStatus()
      send(res, 200, status)
      return
    }

    if (path === '/log') {
      if (method !== 'GET') {
        send(res, 405, { error: 'method_not_allowed' })
        return
      }
      send(res, 200, { log: lane.laneLog() })
      return
    }

    if (path === '/control') {
      if (method !== 'POST') {
        send(res, 405, { error: 'method_not_allowed' })
        return
      }
      const body = await readBody(req)
      if (body.kind === 'aborted') return
      if (body.kind === 'too_large') {
        send(res, 400, { error: 'bad_request', detail: 'body too large' }, true)
        return
      }
      if (body.kind === 'invalid') {
        send(res, 400, { error: 'bad_request', detail: body.detail })
        return
      }
      if (!isRecord(body.value)) {
        send(res, 400, { error: 'bad_request', detail: 'body must be a JSON object' })
        return
      }
      const action = typeof body.value['action'] === 'string' ? body.value['action'] : ''
      const outcome = await dispatch(lane, action, body.value)
      send(res, outcome.status, outcome.reply)
      return
    }

    if (path === '/repair') {
      if (method !== 'POST') {
        send(res, 405, { error: 'method_not_allowed' })
        return
      }
      const body = await readBody(req)
      if (body.kind === 'aborted') return
      if (body.kind === 'too_large') {
        send(res, 400, { error: 'bad_request', detail: 'body too large' }, true)
        return
      }
      if (body.kind === 'invalid') {
        send(res, 400, { error: 'bad_request', detail: body.detail })
        return
      }
      if (!isRecord(body.value)) {
        send(res, 400, { error: 'bad_request', detail: 'body must be a JSON object' })
        return
      }
      if (Object.keys(body.value).length > 0) {
        send(res, 400, { error: 'bad_request', detail: 'repair takes no arguments' })
        return
      }
      if (lane.health().state === 'stopping') {
        send(res, 409, { error: 'busy', detail: 'lane is stopping' })
        return
      }
      try {
        const reply = await lane.repairEverything()
        send(res, 200, reply)
      } catch (error) {
        if (busyFailure(error)) {
          send(res, 409, { error: 'busy', detail: 'repair in progress' })
          return
        }
        throw error
      }
      return
    }

    send(res, 404, { error: 'not_found' })
  }

  const server: Server = createServer((req, res) => {
    const started = Date.now()
    void handle(req, res)
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : 'unknown error'
        log.error('control', `handler failed: ${detail}`)
        if (res.headersSent) {
          res.destroy()
          return
        }
        send(res, 500, { error: 'internal' })
      })
      .finally(() => {
        const route = (req.url ?? '/').split('?')[0] || '/'
        log.info('control', `${req.method ?? '-'} ${route} ${res.statusCode} ${Date.now() - started}ms`)
      })
      .catch(() => {
        // Logging must never take the lane down; the handler already answered.
      })
  })

  server.headersTimeout = HEADERS_TIMEOUT_MS
  server.requestTimeout = REQUEST_TIMEOUT_MS
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS

  server.on('clientError', (_error, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    } else {
      socket.destroy()
    }
  })

  server.on('error', (error: Error) => {
    log.error('control', `server error: ${error.message}`)
  })

  let listening = false
  let closing: Promise<void> | null = null
  let boundPort = CONTROL_PORT

  return {
    get port(): number {
      return boundPort
    },
    listen: (): Promise<void> => {
      if (listening) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const onListening = (): void => {
          listening = true
          server.removeListener('error', onError)
          const address = server.address()
          if (address !== null && typeof address === 'object') boundPort = address.port
          log.info('control', `listening on 127.0.0.1:${boundPort} version ${options.version}`)
          resolve()
        }
        const onError = (error: Error): void => {
          server.removeListener('listening', onListening)
          reject(error)
        }
        server.once('listening', onListening)
        server.once('error', onError)
        // No reuse flags: a second lane must fail to bind, not share the port.
        server.listen({ host: '127.0.0.1', port: CONTROL_PORT, exclusive: true })
      })
    },
    close: (): Promise<void> => {
      if (closing !== null) return closing
      closing = new Promise((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        const grace = setTimeout(() => {
          server.closeAllConnections()
          resolve()
        }, SHUTDOWN_GRACE_MS)
        grace.unref()
        server.close(() => {
          clearTimeout(grace)
          resolve()
        })
        server.closeIdleConnections()
      })
      return closing
    },
  }
}
