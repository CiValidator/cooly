import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Rotation, StateFile } from '../shared/contract'

const VERSION = 1

export function statePath(dir: string): string {
  return join(dir, 'state.json')
}

export function writeState(dir: string, value: StateFile): void {
  const path = statePath(dir)
  let tmp = ''
  try {
    mkdirSync(dirname(path), { recursive: true })
    tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    // A reader holding the destination makes rename fail on Windows; retry briefly.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        renameSync(tmp, path)
        return
      } catch {
        // Same rule as the journal: bounded retries, never a blocking wait.
      }
    }
  } catch {
    // State is a hint, never a recovery record: a full or read-only disk must
    // not stop the lane or turn a clean shutdown into a throw.
  } finally {
    if (tmp !== '') {
      try {
        rmSync(tmp, { force: true })
      } catch {
        // The rename moved it, or the folder is gone.
      }
    }
  }
}

const IDLE_ROTATION: Rotation = {
  source: null,
  state: 'idle',
  last_at: null,
  result: null,
  cooldown_until: null,
}

/**
 * Reads with defaults on any error. A missing or odd `version` is treated as
 * unreadable, because a state file is never proof of a live lane anyway.
 */
export function readState(dir: string): StateFile | null {
  try {
    const raw = JSON.parse(readFileSync(statePath(dir), 'utf8')) as Partial<StateFile>
    if (raw.version !== VERSION) return null
    return {
      version: VERSION,
      state: raw.state ?? 'stopped',
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
      started_at: raw.started_at ?? null,
      listen: raw.listen ?? { proxy: '', control: '' },
      last_probe: raw.last_probe ?? { time: null, result: 'unknown', latency_ms: null },
      rotation: raw.rotation ?? { ...IDLE_ROTATION },
      rotation_count: typeof raw.rotation_count === 'number' ? raw.rotation_count : 0,
      wall_pause_until: raw.wall_pause_until ?? null,
    }
  } catch {
    return null
  }
}
