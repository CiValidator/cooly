import { connect as netConnect, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import type { ProbeResult } from '../shared/contract'

export interface ProbeAnswer {
  result: ProbeResult
  status: number | null
  latency_ms: number | null
  body: string
}

const MAX_HEAD = 8192
const MAX_BODY = 2048

function statusOf(text: string): number | null {
  const line = /^HTTP\/1\.[01] (\d{3})/.exec(text)
  return line ? Number(line[1]) : null
}

/**
 * One probe goes through the lane itself, so it proves the listener, the CONNECT
 * relay and the tunnel at once. It never touches the provider bypass path.
 */
export function probeThrough(
  port: number,
  host: string,
  path: string,
  timeoutMs: number,
  now: () => number = Date.now,
): Promise<ProbeAnswer> {
  const started = now()
  return new Promise<ProbeAnswer>(resolve => {
    let done = false
    let stage: 'connect' | 'tunnel' | 'tls' | 'http' = 'connect'
    let raw = ''
    let secure: TLSSocket | null = null

    const finish = (result: ProbeResult, status: number | null, body: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      secure?.destroy()
      socket.destroy()
      resolve({ result, status, latency_ms: now() - started, body })
    }
    const timer = setTimeout(() => finish('timeout', null, ''), timeoutMs)

    const socket: Socket = netConnect({ port, host: '127.0.0.1' })

    socket.on('error', () => finish(stage === 'connect' ? 'proxy_down' : 'offline', null, ''))

    socket.on('connect', () => {
      stage = 'tunnel'
      socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`)
    })

    const onTunnel = (chunk: Buffer) => {
      raw += chunk.toString('utf8')
      const end = raw.indexOf('\r\n\r\n')
      if (end === -1) {
        if (raw.length > MAX_HEAD) finish('upstream', null, '')
        return
      }
      const code = statusOf(raw)
      // After the tunnel is established the socket carries TLS records, and only
      // the wrapping TLSSocket may read them.
      socket.removeListener('data', onTunnel)
      if (code !== 200) {
        finish('upstream', code, '')
        return
      }
      stage = 'tls'
      secure = tlsConnect({ socket, servername: host })
      let text = ''
      secure.on('error', () => finish('offline', null, ''))
      secure.on('secureConnect', () => {
        stage = 'http'
        secure!.write(
          `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: proxy-probe\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
        )
      })
      secure.on('data', (data: Buffer) => {
        text += data.toString('utf8')
        const status = statusOf(text)
        const split = text.indexOf('\r\n\r\n')
        if (status !== null && split !== -1) {
          finish('ok', status, text.slice(split + 4, split + 4 + MAX_BODY))
          return
        }
        if (text.length > MAX_HEAD + MAX_BODY) finish('upstream', null, '')
      })
      secure.on('close', () => {
        const status = statusOf(text)
        if (status !== null) finish('ok', status, '')
        else finish('offline', null, '')
      })
    }
    socket.on('data', onTunnel)
    socket.on('close', () => {
      if (!done && stage !== 'http' && stage !== 'tls') finish('offline', null, '')
    })
  })
}
