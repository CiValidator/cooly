import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { StateFile } from '../shared/contract'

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
