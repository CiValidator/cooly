// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import type { Logger } from '../shared/log'

export type WallVerdict = 'none' | 'wall' | 'unknown'

export interface Guard {
  classify(status: number, body: string): WallVerdict
  pauseUntil(now?: Date): string | null
  wallPauseExceeded(now?: Date): boolean
  blacklist: {
    has(prefix: string): boolean
    add(prefix: string): void
    clear(): void
    size(): number
    values(): string[]
  }
}

// Short and explicit: a wall body names one of these, nothing else.
const WALL_WORDS = ['quota', 'limit', 'usage', 'capacity', 'credit', 'balance', 'exceeded', 'too many']
const WALL_STATUSES = new Set([402, 429])
const BLACKLIST_MAX = 64
const DAY_MS = 24 * 60 * 60 * 1000

function mentionsWall(body: string): boolean {
  const lower = body.toLowerCase()
  return WALL_WORDS.some((word) => lower.includes(word))
}

/** The 00:00 UTC boundary after `at`; exactly midnight rolls to the next day. */
function nextUtcMidnight(at: Date): Date {
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
  return new Date(midnight + DAY_MS)
}

function dayKey(at: Date): string {
  return at.toISOString().slice(0, 10)
}

export function createGuard(o: { log: Logger; now?: () => Date }): Guard {
  const { log } = o
  const clock = o.now ?? (() => new Date())

  let pauseAt: string | null = null
  let blacklistDay = ''
  let blacklistEntries: string[] = []

  const syncDay = (): void => {
    const key = dayKey(clock())
    if (key === blacklistDay) return
    blacklistDay = key
    blacklistEntries = []
  }

  const wall = (status: number): void => {
    pauseAt = nextUtcMidnight(clock()).toISOString()
    log.warn('guard', `wall detected status=${status} pause_until=${pauseAt}`)
  }

  // 402 and 429 are wall statuses on their own; 403 needs a word because it is
  // also used for plain authorisation failures. 401 never counts.
  const classify = (status: number, body: string): WallVerdict => {
    if (status >= 200 && status < 300) return 'none'
    if (status === 401) return 'none'
    if (WALL_STATUSES.has(status)) {
      wall(status)
      return 'wall'
    }
    if (status === 403 && mentionsWall(body)) {
      wall(status)
      return 'wall'
    }
    return 'none'
  }

  const pauseUntil = (_now?: Date): string | null => pauseAt

  const wallPauseExceeded = (now?: Date): boolean => {
    if (pauseAt === null) return false
    const at = now ?? clock()
    if (at.getTime() < Date.parse(pauseAt)) return false
    pauseAt = null
    log.info('guard', 'wall pause elapsed')
    return true
  }

  const blacklist = {
    has(prefix: string): boolean {
      syncDay()
      return blacklistEntries.includes(prefix)
    },
    add(prefix: string): void {
      syncDay()
      if (blacklistEntries.includes(prefix)) return
      blacklistEntries.push(prefix)
      // Oldest evicted first, so the newest 64 prefixes stay.
      while (blacklistEntries.length > BLACKLIST_MAX) blacklistEntries.shift()
    },
    clear(): void {
      blacklistEntries = []
    },
    size(): number {
      syncDay()
      return blacklistEntries.length
    },
    values(): string[] {
      syncDay()
      return blacklistEntries.slice()
    },
  }

  return { classify, pauseUntil, wallPauseExceeded, blacklist }
}
