/**
 * Supervisor for the detached listener child.
 *
 * The plugin owns exactly one listener process. It spawns it, records its PID
 * + start time, and on onCleanup stops only that PID. It never kills by name
 * and never guesses a PID — that was the old crash vector.
 *
 * The listener is detached (stdio ignored, unref'd) so it survives plugin
 * reloads. The plugin talks to it over http://127.0.0.1:41988.
 */

import { dirs, mark, nowSeconds, readJson, spawnDetached, writeJson } from './core'
import type { ListenerSpawnInfo } from './contract'

let spawnInfo: ListenerSpawnInfo | null = null
let startPromise: Promise<boolean> | null = null

/** Check whether a PID is alive (Windows: tasklist filter). */
export async function pidAlive(pid: number): Promise<boolean> {
  const { run } = await import('./core')
  const answer = await run(
    'tasklist.exe',
    ['/FI', `PID eq ${pid}`, '/NH'],
    5_000,
  )
  return answer.out.toLowerCase().includes(String(pid))
}

/** Start the listener if it is not already running. Idempotent. */
export async function startListener(): Promise<boolean> {
  if (startPromise) return startPromise
  startPromise = doStart()
  return startPromise
}

async function doStart(): Promise<boolean> {
  // If we have a recorded PID and it is still alive, the listener is up.
  if (spawnInfo) {
    if (await pidAlive(spawnInfo.pid)) {
      mark(`listener already running pid=${spawnInfo.pid}`)
      return true
    }
    mark(`stale pid ${spawnInfo.pid} dead, clearing`)
    spawnInfo = null
  }

  const dir = dirs()
  const nodeExe = process.execPath
  const path = require('node:path')
  const listenerPath = path.join(__dirname, 'listener.js')

  mark(`spawning listener at ${listenerPath}`)

  const pid = spawnDetached(nodeExe, [listenerPath], dir.root)
  if (pid === 0) {
    mark('failed to spawn listener')
    return false
  }

  // Wait briefly for the control port to accept connections.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200))
    if (await controlPortOpen()) {
      spawnInfo = {
        pid,
        startTime: nowSeconds(),
        port: 41988,
      }
      await writeJson(dir.pidFile, spawnInfo)
      mark(`listener spawned pid=${pid} startTime=${spawnInfo.startTime}`)
      return true
    }
  }

  mark('listener did not bind control port in time')
  return false
}

/** Stop only the listener PID this supervisor spawned. Never by name. */
export async function stopListener(): Promise<boolean> {
  if (!spawnInfo) {
    // Try to recover from pid file as a last resort, but only if it matches.
    const dir = dirs()
    const stored = readPidFile()
    if (stored && (await pidAlive(stored.pid))) {
      return killPid(stored.pid)
    }
    mark('no listener to stop')
    return true
  }

  const ok = await killPid(spawnInfo.pid)
  if (ok) {
    const stoppedPid = spawnInfo.pid
    spawnInfo = null
    const dir = dirs()
    removeFile(dir.pidFile)
    mark(`listener stopped pid=${stoppedPid}`)
  }
  return ok
}

async function killPid(pid: number): Promise<boolean> {
  const { run } = await import('./core')
  const answer = await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], 10_000)
  return answer.code === 0
}

function readPidFile(): ListenerSpawnInfo | null {
  const dir = dirs()
  return readJson<ListenerSpawnInfo>(dir.pidFile) ?? null
}

function removeFile(file: string): boolean {
  const { remove } = require('./core')
  return remove(file)
}

/** Get the recorded spawn info, if any. */
export function getSpawnInfo(): ListenerSpawnInfo | null {
  return spawnInfo
}

/** Called by the plugin onCleanup. Stops only the listener we spawned. */
export async function cleanup(): Promise<void> {
  await stopListener()
  startPromise = null
}

/** Probe the control port. */
async function controlPortOpen(timeoutMs = 700): Promise<boolean> {
  const net = require('node:net')
  return new Promise((resolve) => {
    let settled = false
    let socket: any
    const done = (value: boolean) => {
      if (settled) return
      settled = true
      try {
        socket?.removeAllListeners()
        socket?.destroy()
      } catch {}
      resolve(value)
    }
    try {
      socket = net.connect({ host: '127.0.0.1', port: 41988 })
      socket.setTimeout(timeoutMs, () => done(false))
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    } catch {
      done(false)
    }
  })
}