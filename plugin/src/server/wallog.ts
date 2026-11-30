// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { scanWallLog, type WallScan } from './guard'

export interface WallLog {
  /** New bytes since the last read; never replays history on first call. */
  read(): WallScan
  /** `true` when the host wrote to the log within `maxAgeMs`. */
  fresh(maxAgeMs?: number): boolean
  present(): boolean
}

const MAX_READ_BYTES = 4 * 1024 * 1024
const FRESH_MS = 20_000

const NOTHING: WallScan = { wall: false, free: false, sessions: [] }

/**
 * The host's own log is the only place a wall can hide behind a `200`. It is a
 * supplement: the probe stays the primary detector, and a missing log is not an
 * error, only a blind spot that is logged once.
 */
export function createWallLog(o: {
  path: string
  onMissing?(): void
  maxAgeMs?: number
}): WallLog {
  const freshMs = o.maxAgeMs ?? FRESH_MS
  let offset: number | null = null
  let missingNoted = false

  const present = (): boolean => {
    if (existsSync(o.path)) return true
    if (!missingNoted) {
      missingNoted = true
      o.onMissing?.()
    }
    return false
  }

  const read = (): WallScan => {
    if (!present()) return NOTHING
    let size: number
    try {
      size = statSync(o.path).size
    } catch {
      return NOTHING
    }
    // First call starts at the end: old walls are not this session's problem.
    if (offset === null) {
      offset = size
      return NOTHING
    }
    // A truncated or rotated log restarts from the beginning.
    if (size < offset) offset = 0
    if (size === offset) return NOTHING

    const start = Math.max(offset, size - MAX_READ_BYTES)
    const length = size - start
    const buffer = Buffer.alloc(length)
    let fd: number | null = null
    try {
      fd = openSync(o.path, 'r')
      let filled = 0
      while (filled < length) {
        const got = readSync(fd, buffer, filled, length - filled, start + filled)
        if (got <= 0) break
        filled += got
      }
      offset = start + filled
      if (filled === 0) return NOTHING
      return scanWallLog(buffer.subarray(0, filled).toString('utf8'))
    } catch {
      return NOTHING
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // Already closed.
        }
      }
    }
  }

  const fresh = (maxAgeMs = freshMs): boolean => {
    try {
      return Date.now() - statSync(o.path).mtimeMs <= maxAgeMs
    } catch {
      return false
    }
  }

  return { read, fresh, present }
}
