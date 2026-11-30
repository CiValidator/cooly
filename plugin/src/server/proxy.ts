// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

import { connect, createServer, type Socket } from 'node:net'
import { PROXY_PORT } from '../shared/contract'
import type { Logger } from '../shared/log'

const BIND_HOST = '127.0.0.1'
const FIRST_BYTE_MS = 30_000
const DRAIN_MS = 10_000
const MAX_CONNECTION_MS = 120_000
const CLOSE_GRACE_MS = 2_000
const HEADER_LIMIT = 64 * 1024

const BAD_BODY = '{"error":"bad_request"}'
const UPSTREAM_BODY = '{"error":"upstream"}'
const ESTABLISHED = 'HTTP/1.1 200 Connection Established\r\n\r\n'

export interface ProxyOptions {
  log: Logger
  isBypass(host: string): boolean
  onRoute?(host: string, route: 'warp' | 'direct', status: number, ms: number): void
}

export interface ProxyHandle {
  readonly port: number
  listen(): Promise<void>
  close(): Promise<void>
}

type Route = 'warp' | 'direct'
type Timer = ReturnType<typeof setTimeout>

interface ParsedHead {
  method: string
  target: string
  version: string
  headers: string
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function oneLine(value: string): string {
  return value.replace(/\r?\n/g, ' ').slice(0, 200)
}

function destroy(socket: Socket | undefined): void {
  if (!socket) return
  try {
    socket.destroy()
  } catch {
    // Already closed.
  }
}

function withPort(host: string, port: number): string {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]:${port}`
  return `${host}:${port}`
}

function respond(socket: Socket, status: number, body: string): void {
  if (socket.destroyed) return
  const reason = status === 400 ? 'Bad Request' : status === 502 ? 'Bad Gateway' : 'OK'
  const payload = Buffer.from(body, 'utf8')
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    'Content-Type: application/json',
    `Content-Length: ${payload.length}`,
    'Connection: close',
    '',
    '',
  ].join('\r\n')
  try {
    socket.end(`${head}${body}`)
  } catch {
    destroy(socket)
  }
}

function parseHead(head: string): ParsedHead | null {
  const lines = head.split('\r\n')
  const requestLine = lines[0] ?? ''
  const match = /^(\S+)\s+(\S+)\s+(HTTP\/1\.[01])$/.exec(requestLine)
  if (!match) return null
  return {
    method: (match[1] ?? '').toUpperCase(),
    target: match[2] ?? '',
    version: match[3] ?? 'HTTP/1.1',
    headers: lines.slice(1).join('\r\n'),
  }
}

function splitAuthority(text: string): { host: string; port: number } | null {
  if (!text || /[\s/]/.test(text)) return null
  let host = ''
  let portText = ''

  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end < 0) return null
    host = text.slice(1, end)
    const rest = text.slice(end + 1)
    if (!rest.startsWith(':')) return null
    portText = rest.slice(1)
  } else {
    const first = text.indexOf(':')
    const last = text.lastIndexOf(':')
    if (first < 1 || first !== last) return null
    host = text.slice(0, first)
    portText = text.slice(first + 1)
  }

  if (!host || /[\s/]/.test(host) || !/^\d+$/.test(portText)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

function absoluteTarget(target: string): { host: string; port: number; origin: string } | null {
  if (!/^http:\/\//i.test(target)) return null
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' || !url.hostname) return null
  let host = url.hostname
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const port = url.port ? Number(url.port) : 80
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port, origin: `${url.pathname || '/'}${url.search}` }
}

export function createProxy(options: ProxyOptions): ProxyHandle {
  const sockets = new Set<Socket>()
  const server = createServer()
  let listening = false
  let closed = false

  const warn = (message: string): void => {
    try {
      options.log.warn('proxy', message)
    } catch {
      // Logging must never break the lane.
    }
  }

  const fault = (where: string, error: unknown): void => {
    try {
      options.log.error('proxy', `${where}: ${oneLine(describe(error))}`)
    } catch {
      // Logging must never break the lane.
    }
  }

  const routeFor = (host: string): Route => {
    try {
      return options.isBypass(host) ? 'direct' : 'warp'
    } catch {
      return 'warp'
    }
  }

  function open(
    client: Socket,
    host: string,
    port: number,
    started: number,
    isConnect: boolean,
    onReady: (upstream: Socket) => void,
  ): void {
    const authority = withPort(host, port)
    const route = routeFor(authority)
    const timers = new Set<Timer>()
    let upstream: Socket | undefined
    let finished = false
    let sawData = false
    let reported = false

    const report = (status: number): void => {
      if (reported) return
      reported = true
      try {
        options.onRoute?.(authority, route, status, Date.now() - started)
      } catch {
        // A consumer callback must never break the lane.
      }
    }

    const clear = (): void => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    }

    const later = (where: string, fn: () => void, ms: number): void => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        try {
          fn()
        } catch (error) {
          fault(where, error)
        }
      }, ms)
      timer.unref()
      timers.add(timer)
    }

    const settle = (): void => {
      if (finished) return
      finished = true
      clear()
      destroy(upstream)
    }

    const conclude = (): void => {
      settle()
      destroy(client)
    }

    const fail = (reason: unknown): void => {
      if (finished) return
      const elapsed = Date.now() - started
      warn(`upstream ${authority} route=${route} ms=${elapsed} ${oneLine(describe(reason))}`)
      report(502)
      if (isConnect) {
        conclude()
        return
      }
      if (!sawData) {
        respond(client, 502, UPSTREAM_BODY)
        settle()
        return
      }
      conclude()
    }

    client.once('close', settle)
    client.once('error', conclude)
    client.on('end', () => {
      if (!finished) later('drain', conclude, DRAIN_MS)
    })

    later(
      'first-byte',
      () => {
        if (finished || sawData) return
        fail(new Error('no first byte from upstream'))
      },
      FIRST_BYTE_MS,
    )

    let sock: Socket
    try {
      sock = connect({ host, port })
    } catch (error) {
      fail(error)
      return
    }
    upstream = sock

    try {
      sock.setNoDelay(true)
      sock.setKeepAlive(true, 30_000)
    } catch {
      // Keepalive is an optimisation, not a requirement.
    }

    const onConnectError = (error: Error): void => {
      if (!finished) fail(error)
    }

    sock.once('connect', () => {
      try {
        sock.removeListener('error', onConnectError)
        if (finished) {
          destroy(sock)
          return
        }
        sock.on('data', () => {
          sawData = true
          if (!isConnect) report(200)
        })
        sock.on('end', () => {
          if (!finished) later('drain', conclude, DRAIN_MS)
        })
        sock.on('close', () => {
          if (!finished) later('drain', conclude, DRAIN_MS)
        })
        sock.on('error', (error) => {
          if (!finished) fail(error)
        })
        onReady(sock)
        if (isConnect) report(200)
      } catch (error) {
        fail(error)
      }
    })
    sock.once('error', onConnectError)
  }

  function tunnel(client: Socket, host: string, port: number, extra: Buffer, started: number): void {
    open(client, host, port, started, true, (upstream) => {
      client.write(ESTABLISHED)
      if (extra.length) upstream.write(extra)
      client.pipe(upstream)
      upstream.pipe(client)
      client.resume()
    })
  }

  function forward(
    client: Socket,
    parsed: ParsedHead,
    host: string,
    port: number,
    origin: string,
    extra: Buffer,
    started: number,
  ): void {
    open(client, host, port, started, false, (upstream) => {
      const lines = [`${parsed.method} ${origin} ${parsed.version}`]
      if (parsed.headers) lines.push(parsed.headers)
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (extra.length) upstream.write(extra)
      client.pipe(upstream)
      upstream.pipe(client)
      client.resume()
    })
  }

  function request(client: Socket, head: string, extra: Buffer, started: number): void {
    const parsed = parseHead(head)
    if (!parsed) {
      respond(client, 400, BAD_BODY)
      return
    }

    if (parsed.method === 'CONNECT') {
      const target = splitAuthority(parsed.target)
      if (!target) {
        respond(client, 400, BAD_BODY)
        return
      }
      tunnel(client, target.host, target.port, extra, started)
      return
    }

    const target = absoluteTarget(parsed.target)
    if (!target) {
      respond(client, 400, BAD_BODY)
      return
    }
    forward(client, parsed, target.host, target.port, target.origin, extra, started)
  }

  function serve(socket: Socket): void {
    sockets.add(socket)
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 30_000)
    socket.on('error', () => destroy(socket))
    socket.once('close', () => {
      sockets.delete(socket)
    })

    const deadline = setTimeout(() => destroy(socket), MAX_CONNECTION_MS)
    deadline.unref()
    socket.once('close', () => clearTimeout(deadline))

    let buffer = Buffer.alloc(0)
    let handedOver = false

    const onData = (chunk: Buffer): void => {
      try {
        if (handedOver) return
        buffer = Buffer.concat([buffer, chunk])
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) {
          if (buffer.length > HEADER_LIMIT) {
            handedOver = true
            socket.removeListener('data', onData)
            socket.pause()
            respond(socket, 400, BAD_BODY)
          }
          return
        }
        handedOver = true
        socket.removeListener('data', onData)
        socket.pause()
        const head = buffer.subarray(0, end).toString('latin1')
        const extra = buffer.subarray(end + 4)
        request(socket, head, extra, Date.now())
      } catch (error) {
        handedOver = true
        socket.removeListener('data', onData)
        fault('request', error)
        respond(socket, 400, BAD_BODY)
      }
    }

    socket.on('data', onData)
  }

  server.on('connection', (socket) => {
    try {
      serve(socket)
    } catch (error) {
      fault('connection', error)
      destroy(socket)
    }
  })

  const handle: ProxyHandle = {
    port: PROXY_PORT,
    listen(): Promise<void> {
      if (closed) return Promise.reject(new Error('proxy is closed'))
      if (listening) return Promise.resolve()
      return new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.removeListener('listening', onListening)
          reject(error)
        }
        const onListening = (): void => {
          server.removeListener('error', onError)
          listening = true
          server.on('error', (error: Error) => fault('listener', error))
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        try {
          server.listen(PROXY_PORT, BIND_HOST)
        } catch (error) {
          server.removeListener('error', onError)
          server.removeListener('listening', onListening)
          reject(error)
        }
      })
    },
    close(): Promise<void> {
      if (closed) return Promise.resolve()
      closed = true
      const wasListening = listening
      listening = false
      if (!wasListening) {
        try {
          server.close()
        } catch {
          // Never bound.
        }
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        let done = false
        let grace: Timer | undefined
        const finish = (): void => {
          if (done) return
          done = true
          if (grace) clearTimeout(grace)
          resolve()
        }
        const stopAll = (): void => {
          for (const socket of sockets) destroy(socket)
          sockets.clear()
          finish()
        }
        grace = setTimeout(stopAll, CLOSE_GRACE_MS)
        grace.unref()
        try {
          server.close(() => finish())
        } catch {
          finish()
        }
      })
    },
  }

  return handle
}
