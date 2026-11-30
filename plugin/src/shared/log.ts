import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type Level = 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  debug(component: string, message: string): void
  info(component: string, message: string): void
  warn(component: string, message: string): void
  error(component: string, message: string): void
}

const RANK: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 }

/** UTC, RFC 3339 with milliseconds, exactly as docs/PROTOCOL.md section 13. */
export function stamp(at: Date = new Date()): string {
  return at.toISOString()
}

/** YYYYMMDDTHH in UTC, the suffix the hourly archive uses. */
export function hourKey(at: Date): string {
  return at.toISOString().slice(0, 13).replace(/-/g, '').replace(':', '')
}

function rotate(file: string, now: Date): void {
  const dir = dirname(file)
  const base = file.slice(dir.length + 1).replace(/\.log$/, '')
  const live = file
  try {
    const at = statSync(live)
    if (at.size > 0 && hourKey(at.mtime) !== hourKey(now)) {
      // The lines in `live` belong to the hour they were written in, not to now.
      const target = join(dir, `${base}-${hourKey(at.mtime)}.log`)
      if (statSync(target).isFile()) appendFileSync(target, readFileSync(live))
      else renameSync(live, target)
    }
  } catch {
    // No live file yet, or a reader holds it; the next hour tries again.
  }
  const cutoff = now.getTime() - 24 * 60 * 60 * 1000
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  const kept: Array<{ path: string; mtime: number }> = []
  for (const name of entries) {
    if (!name.startsWith(`${base}-`) || !name.endsWith('.log')) continue
    const path = join(dir, name)
    try {
      const mtime = statSync(path).mtimeMs
      if (mtime < cutoff) unlinkSync(path)
      else kept.push({ path, mtime })
    } catch {
      // Already gone.
    }
  }
  kept.sort((a, b) => a.mtime - b.mtime)
  for (const { path } of kept.slice(0, Math.max(0, kept.length - 23))) {
    try {
      unlinkSync(path)
    } catch {
      // Already gone.
    }
  }
}

/**
 * One file, one writer, no cross-process lock. Rotation runs on the first line
 * of a new hour; a missed tick is caught by the next line, never by a timer.
 */
export function openLog(file: string, level: Level = 'info'): Logger {
  mkdirSync(dirname(file), { recursive: true })
  let currentHour = ''
  const write = (lvl: Level, component: string, message: string) => {
    if (RANK[lvl] < RANK[level]) return
    const now = new Date()
    const key = hourKey(now)
    if (key !== currentHour) {
      currentHour = key
      rotate(file, now)
    }
    const line = `${stamp(now)} ${lvl.toUpperCase()} ${component} ${message.replace(/\r?\n/g, '\\n')}\n`
    try {
      appendFileSync(file, line, 'utf8')
    } catch {
      // A log that cannot be written must never break the lane.
    }
  }
  return {
    debug: (c, m) => write('debug', c, m),
    info: (c, m) => write('info', c, m),
    warn: (c, m) => write('warn', c, m),
    error: (c, m) => write('error', c, m),
  }
}

export function nullLogger(): Logger {
  const noop = () => {}
  return { debug: noop, info: noop, warn: noop, error: noop }
}
