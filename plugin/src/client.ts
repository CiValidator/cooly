/**
 * HTTP client for the detached listener control API.
 *
 * All calls go to http://127.0.0.1:41988. Every call carries a request id
 * that is echoed in the response and logged by the listener. Calls are
 * idempotent and never throw — they return { ok, message, state }.
 */

import type {
  ControlCommand,
  ControlResult,
  Snapshot,
} from './contract'
import { dirs, mark, nowSeconds, readJson } from './core'

let requestCounter = 0

function nextRequestId(): string {
  return `req-${nowSeconds()}-${++requestCounter}`
}

/** POST a control command to the listener. Never throws. */
export async function control(
  cmd: ControlCommand,
  timeoutMs = 10_000,
): Promise<ControlResult> {
  const reqId = nextRequestId()
  const body = JSON.stringify({ id: reqId, ...cmd })
  mark(`client control ${cmd.command} id=${reqId}`)

  try {
    const http = require('node:http')
    const answer = await new Promise<ControlResult>((resolve) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: 41988,
          path: `/api/${cmd.command}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'X-Request-Id': reqId,
          },
          timeout: timeoutMs,
        },
        (res: any) => {
          let data = ''
          res.on('data', (chunk: any) => {
            data += String(chunk)
          })
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data)
              resolve({
                ok: parsed.ok ?? false,
                message: parsed.message ?? '',
                state: parsed.state ?? {},
              })
            } catch {
              resolve({ ok: false, message: `bad json: ${data.slice(0, 200)}`, state: {} })
            }
          })
        },
      )
      req.on('error', (err: any) => {
        mark(`client error ${cmd.command} id=${reqId}: ${err?.message ?? err}`)
        resolve({
          ok: false,
          message: `listener unreachable: ${err?.message ?? err}`,
          state: {},
        })
      })
      req.on('timeout', () => {
        req.destroy()
        resolve({
          ok: false,
          message: `listener timeout after ${timeoutMs}ms`,
          state: {},
        })
      })
      req.write(body)
      req.end()
    })
    mark(`client result ${cmd.command} id=${reqId}: ok=${answer.ok}`)
    return answer
  } catch (error: any) {
    mark(`client threw ${cmd.command} id=${reqId}: ${error?.message ?? error}`)
    return {
      ok: false,
      message: String(error?.message ?? error),
      state: {},
    }
  }
}

/** GET the full snapshot from the listener. Never throws. */
export async function snapshot(timeoutMs = 10_000): Promise<Snapshot> {
  try {
    const http = require('node:http')
    const answer = await new Promise<Snapshot>((resolve) => {
      const req = http.get(
        {
          hostname: '127.0.0.1',
          port: 41988,
          path: '/api/snapshot',
          timeout: timeoutMs,
          headers: { 'X-Request-Id': nextRequestId() },
        },
        (res: any) => {
          let data = ''
          res.on('data', (chunk: any) => {
            data += String(chunk)
          })
          res.on('end', () => {
            try {
              resolve(JSON.parse(data) as Snapshot)
            } catch {
              resolve(blankSnapshot())
            }
          })
        },
      )
      req.on('error', () => resolve(blankSnapshot()))
      req.on('timeout', () => {
        req.destroy()
        resolve(blankSnapshot())
      })
    })
    return answer
  } catch {
    return blankSnapshot()
  }
}

/** GET the SSE event stream from the listener. */
export function events(onSnapshot: (snapshot: Snapshot) => void): () => void {
  let closed = false
  const http = require('node:http')
  const req = http.get(
    {
      hostname: '127.0.0.1',
      port: 41988,
      path: '/api/events',
      headers: { 'X-Request-Id': nextRequestId() },
    },
    (res: any) => {
      let buffer = ''
      res.on('data', (chunk: any) => {
        buffer += String(chunk)
        let idx: number
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx)
          buffer = buffer.slice(idx + 2)
          const dataLine = block.split('\n').find((l: string) => l.startsWith('data: '))
          if (dataLine && !closed) {
            try {
              onSnapshot(JSON.parse(dataLine.slice(6)) as Snapshot)
            } catch {
              // ignore malformed SSE lines
            }
          }
        }
      })
      res.on('error', () => {
        if (!closed) req.destroy()
      })
    },
  )
  req.on('error', () => {})
  return () => {
    closed = true
    try {
      req.destroy()
    } catch {}
  }
}

function blankSnapshot(): Snapshot {
  return {
    running: false,
    proxy: false,
    warp: false,
    snoop: false,
    mode: 'clean',
    strict: false,
    autoRepair: true,
    autoResume: true,
    autoRotate: false,
    autoRotateSeconds: 300,
    lastRotate: null,
    nextRotate: null,
    hops: 0,
    lastHop: null,
    prefix: '',
    edge: '',
    startedAt: null,
    message: 'listener unreachable',
    resumes: 0,
    lastResume: null,
    burned: 0,
    switches: 0,
    blacklist: 0,
    uptime: null,
  }
}

/** Read the last known snapshot from disk (fallback when listener is down). */
export function readLastSnapshot(): Snapshot | undefined {
  const dir = dirs()
  return readJson<Snapshot>(dir.stateFile)
}