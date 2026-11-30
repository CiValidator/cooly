// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, mkdirSync, openSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Logger } from '../shared/log'

/**
 * The audit trail: one JSON object per line, the ten keys in wire order.
 * The launcher, the installer and this plugin all append here, so the lock is a
 * file rather than a Windows mutex; both writers honour the same one.
 */
export interface ChangeEntry {
  id: string
  phase: 'start' | 'end'
  time: string
  actor: string
  action: string
  from: string
  to: string
  location: string
  revert: string
  result: 'pending' | 'ok' | 'refused' | 'unknown' | 'failed'
}

export interface Changes {
  /** Records `phase: start` and returns the id to close with `end`. */
  begin(action: string, from: string, to: string, location: string, revert: string): string
  end(id: string, result: ChangeEntry['result'], detail?: string): void
  /** One closed entry, for a fix that reports its own outcome. */
  note(action: string, from: string, to: string, location: string, revert: string, result: ChangeEntry['result']): void
}

const FILE = 'changes.md'
const LOCK = 'changes.lock'
const LOCK_WAIT_MS = 2_000
const LOCK_POLL_MS = 25
const LOCK_STALE_MS = 10_000
const ROTATE_BYTES = 1 << 20

const sleeper = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  // Blocks this thread without spinning; Node allows Atomics.wait off the UI.
  Atomics.wait(sleeper, 0, 0, ms)
}

function stamp(at: Date): string {
  return at.toISOString()
}

function idFor(at: Date): string {
  const key = at.toISOString().replace(/[-:]/g, '').slice(0, 15)
  return `c-${key}-${randomBytes(2).toString('hex')}`
}

export function createChanges(o: { dir: string; actor: string; log: Logger }): Changes {
  const file = join(o.dir, FILE)
  const lock = join(o.dir, LOCK)
  const open = new Map<string, ChangeEntry>()

  const takeLock = (): number | null => {
    const deadline = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        return openSync(lock, 'wx')
      } catch {
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
            rmSync(lock, { force: true })
            continue
          }
        } catch {
          // The holder released between the two calls; try again.
        }
      }
      if (Date.now() >= deadline) return null
      sleepSync(LOCK_POLL_MS)
    }
  }

  const rotate = (): void => {
    try {
      if (statSync(file).size < ROTATE_BYTES) return
      const target = join(o.dir, `changes-${stamp(new Date()).replace(/[:.]/g, '')}.md`)
      renameSync(file, target)
    } catch {
      // No file yet, or a reader holds it; the next append tries again.
    }
  }

  const append = (entry: ChangeEntry): void => {
    let fd: number | null = null
    try {
      mkdirSync(o.dir, { recursive: true })
      fd = takeLock()
      if (fd === null) {
        o.log.warn('changes', `lock timeout, appending ${entry.action} unlocked`)
      }
      rotate()
      appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    } catch (err) {
      o.log.warn('changes', `append failed: ${(err as Error).message}`)
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // Already closed.
        }
        try {
          rmSync(lock, { force: true })
        } catch {
          // A stale lock is removed by the next writer.
        }
      }
    }
  }

  const begin: Changes['begin'] = (action, from, to, location, revert) => {
    const at = new Date()

    const id = idFor(at)
    const entry: ChangeEntry = {
      id,
      phase: 'start',
      time: stamp(at),
      actor: o.actor,
      action,
      from,
      to,
      location,
      revert,
      result: 'pending',
    }
    open.set(id, entry)
    append(entry)
    return id
  }

  const end: Changes['end'] = (id, result, detail) => {
    const entry = open.get(id)
    if (entry === undefined) return
    open.delete(id)
    append({
      ...entry,
      phase: 'end',
      time: stamp(new Date()),
      to: detail === undefined ? entry.to : detail,
      result,
    })
  }

  const note: Changes['note'] = (action, from, to, location, revert, result) => {
    const at = new Date()

    append({
      id: idFor(at),
      phase: 'end',
      time: stamp(at),
      actor: o.actor,
      action,
      from,
      to,
      location,
      revert,
      result,
    })
  }

  return { begin, end, note }
}
