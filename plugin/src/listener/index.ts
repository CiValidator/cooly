#!/usr/bin/env node
import { ensureDirs, DIRS, PROXY_PORT, CONTROL_PORT } from './config'
const http = require('node:http')
const fs = require('node:fs')
let state: any = { running: false, proxy: false, warp: false, snoop: false, mode: 'clean', strict: false, autoRepair: true, autoResume: true, autoRotate: false, autoRotateSeconds: 300, lastRotate: null, nextRotate: null, hops: 0, lastHop: null, prefix: '', edge: '', startedAt: null as number | null, message: 'starting', resumes: 0, lastResume: null, burned: 0, switches: 0, blacklist: 0, uptime: null }
const startTime = Date.now()
let snoopHeartbeat = startTime
let sseClients: Array<{ res: any }> = []
function mark(l: string): void { try { fs.appendFileSync(DIRS.log, `${new Date().toISOString()} ${l}\n`) } catch {} }
function writeState(): void { try { const t = `${DIRS.stateFile}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify(state, null, 2) + '\n', 'utf8'); fs.renameSync(t, DIRS.stateFile) } catch {} }
function writePidFile(): void { try { const t = `${DIRS.pidFile}.${process.pid}.tmp`; fs.writeFileSync(t, JSON.stringify({ pid: process.pid, startTime: Date.now() }), 'utf8'); fs.renameSync(t, DIRS.pidFile) } catch {} }
function broadcast(s: any): void { const d = `data: ${JSON.stringify(s)}\n\n`; sseClients = sseClients.filter((c) => { try { c.res.write(d); return true } catch { try { c.res.end() } catch {} return false } }) }
function snoopProbe(): void { snoopHeartbeat = Date.now(); state.snoop = true; state.message = 'snoopdog active'; writeState(); broadcast({ ...state, uptime: Date.now() - startTime }) }
function handleControl(req: any, res: any, body: any) {
  const { command } = body
  const id = body.id ?? 'unknown'
  try {
    if (command === 'state') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, message: '', state: { ...state, uptime: Date.now() - startTime } }))
      return
    }
    if (command === 'proxy' && body.action === 'start') {
      state.proxy = true; state.message = 'proxy start requested (Phase 3)'; writeState(); broadcast({ ...state, uptime: Date.now() - startTime })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, message: state.message, state: { ...state } }))
      return
    }
    if (command === 'proxy' && body.action === 'stop') {
      state.proxy = false; state.message = 'proxy stopped'; writeState(); broadcast({ ...state, uptime: Date.now() - startTime })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, message: state.message, state: { ...state } }))
      return
    }
    res.writeHead(400, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, message: `unknown command: ${command}`, state: {} }))
  } catch (err: any) {
    mark(`control error ${command} id=${id}: ${err?.message ?? err}`)
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: false, message: String(err?.message ?? err), state: {} }))
  }
}
const server = http.createServer((req: any, res: any) => {
  const url = new URL(req.url ?? '', `http://127.0.0.1:${CONTROL_PORT}`)
  const pathname = url.pathname
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Request-Id',
    })
    res.end(); return
  }
  if (pathname === '/healthz' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return
  }
  if (pathname === '/api/snapshot' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ...state, uptime: Date.now() - startTime })); return
  }
  if (pathname.startsWith('/api/') && req.method === 'POST') {
    let body = ''
    req.on('data', (chunk: any) => { body += String(chunk) })
    req.on('end', () => {
      try { const parsed = JSON.parse(body || '{}'); handleControl(req, res, parsed) }
      catch { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, message: 'invalid json body', state: {} })) }
    }); return
  }
  if (pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' })
    const client = { res }; sseClients.push(client)
    res.write(`data: ${JSON.stringify({ ...state, uptime: Date.now() - startTime })}\n\n`)
    req.on('close', () => { sseClients = sseClients.filter(c => c !== client); try { res.end() } catch {} }); return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found')
})
server.on('error', (err: any) => { mark(`server error: ${err?.message ?? err}`); process.exit(1) })
server.listen(CONTROL_PORT, '127.0.0.1', () => {
  state.running = true; state.startedAt = Date.now(); state.message = 'listener ready'
  writePidFile(); writeState()
  mark(`listener bound to 127.0.0.1:${CONTROL_PORT} pid=${process.pid}`)
  setInterval(() => { snoopProbe() }, 2_000)
  setInterval(() => { writeState() }, 5_000)
})
process.on('SIGTERM', () => { mark('listener SIGTERM, shutting down'); state.running = false; writeState(); server.close(() => process.exit(0)) })
process.on('SIGINT', () => { mark('listener SIGINT, shutting down'); state.running = false; writeState(); server.close(() => process.exit(0)) })
ensureDirs()