// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import type { Logger } from '../shared/log'

export type WallVerdict = 'none' | 'wall' | 'unknown'

export interface WallScan {
  wall: boolean
  /** The body reads like a free-tier allowance, not a paid quota. */
  free: boolean
  sessions: string[]
}

export interface WallHold {
  /** `true` when rotating again would only burn tunnels. */
  hold: boolean
  reason: string
  pause_until: string | null
}

export interface Guard {
  classify(status: number, body: string): WallVerdict
  /** Records an accepted wall and returns the decision for this attempt. */
  noteWall(input: { status: number | null; free: boolean }): WallHold
  /** A rotation produced a confirmed new `/64`. */
  noteFresh(prefix: string | null): void
  pauseActive(now?: Date): boolean
  pauseUntil(now?: Date): string | null
  /** Wall-pause expiry, for the health reply. */
  wallPauseExceeded(now?: Date): boolean
  pending: {
    add(sessions: readonly string[]): void
    /** Sessions due for a retry right now; each one is marked as tried. */
    take(now?: Date): string[]
    count(now?: Date): number
    lastAt(): string | null
    clear(): void
  }
  blacklist: {
    has(prefix: string): boolean
    add(prefix: string): void
    clear(): void
    size(): number
    values(): string[]
  }
}

/**
 * Nineteen concrete phrases, taken from the shapes providers actually return.
 * A bare 429 is already a wall by status; these catch walls inside a 403 or a
 * 200 body that never reached a status the classifier could trust.
 */
const WALL_PATTERNS: readonly string[] = [
  'quotaexceeded',
  'quota exceeded',
  'quota_exceeded',
  'free usage limit',
  'free usage exceeded',
  'free-tier usage limit',
  'usage limit reached',
  'exceeded your current quota',
  'credits exhausted',
  'rate limit exceeded',
  'rate_limit_exceeded',
  'rate limited',
  'ratelimited',
  'resource_exhausted',
  'too many requests',
  'status=429',
  'status: 429',
  'status 429',
  'code=429',
]

const FREE_PATTERN = /free usage|free-tier|free_usage|upgrade to continue|go-upsell/i
const SESSION_RE = /\bsessionID=(ses_[A-Za-z0-9]+)/g

const WALL_STATUSES = new Set([402, 429])
const BLACKLIST_MAX = 64
const DAY_MS = 24 * 60 * 60 * 1000
const REWALL_WINDOW_MS = 180_000
const REWALL_PAUSE_MS = 900_000
const RESUME_EXPIRY_MS = 1_800_000
const RESUME_GAP_MS = 120_000
const REWALL_STRIKES_TO_DAY = 3

function mentionsWall(body: string): boolean {
  const lower = body.toLowerCase()
  return WALL_PATTERNS.some((word) => lower.includes(word))
}

/** The 00:00 UTC boundary after `at`; exactly midnight rolls to the next day. */
function nextUtcMidnight(at: Date): Date {
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
  return new Date(midnight + DAY_MS)
}

function dayKey(at: Date): string {
  return at.toISOString().slice(0, 10)
}

/** One log chunk in, one verdict out; no file access and no clock. */
export function scanWallLog(text: string): WallScan {
  const lower = text.toLowerCase()
  const wall = WALL_PATTERNS.some((word) => lower.includes(word))
  if (!wall) return { wall: false, free: false, sessions: [] }
  const sessions: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(SESSION_RE)) {
    const id = match[1]
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    sessions.push(id)
  }
  return { wall: true, free: FREE_PATTERN.test(text), sessions }
}

export function createGuard(o: { log: Logger; now?: () => Date }): Guard {
  const { log } = o
  const clock = o.now ?? (() => new Date())

  let pauseAt: number | null = null
  let lastFreshAt: number | null = null
  let strikes = 0
  let blacklistDay = ''
  let blacklistEntries: string[] = []

  const pendingSince = new Map<string, number>()
  const triedAt = new Map<string, number>()
  let lastResumeAt: string | null = null

  const syncDay = (): void => {
    const key = dayKey(clock())
    if (key === blacklistDay) return
    blacklistDay = key
    blacklistEntries = []
  }

  const setPause = (until: Date, why: string): void => {
    const next = until.getTime()
    if (pauseAt !== null && pauseAt >= next) return
    pauseAt = next
    log.warn('guard', `${why} pause_until=${new Date(next).toISOString()}`)
  }

  // 402 and 429 are wall statuses on their own; 403 needs a word because it is
  // also used for plain authorisation failures. 401 never counts.
  const classify = (status: number, body: string): WallVerdict => {
    if (status >= 200 && status < 300) return 'none'
    if (status === 401) return 'none'
    if (WALL_STATUSES.has(status)) {
      noteWall({ status, free: FREE_PATTERN.test(body) })
      return 'wall'
    }
    if (status === 403 && mentionsWall(body)) {
      noteWall({ status, free: FREE_PATTERN.test(body) })
      return 'wall'
    }
    return 'none'
  }

  /**
   * A wall that lands inside three minutes of a confirmed new `/64` says the
   * allowance is not following the address. Back off instead of rotating in a
   * loop; after three such walls stop until the day rolls over.
   */
  const noteWall = (input: { status: number | null; free: boolean }): WallHold => {
    const now = clock().getTime()
    if (lastFreshAt !== null && now - lastFreshAt <= REWALL_WINDOW_MS && input.free) {
      strikes++
    } else {
      strikes = 0
    }
    if (strikes >= REWALL_STRIKES_TO_DAY) {
      const until = nextUtcMidnight(clock())
      setPause(until, `wall ${input.status ?? '-'} survived ${strikes} fresh blocks;`)
      return {
        hold: true,
        reason: 'the allowance does not follow the address',
        pause_until: new Date(pauseAt ?? until.getTime()).toISOString(),
      }
    }
    if (strikes >= 2) {
      const until = new Date(now + REWALL_PAUSE_MS)
      setPause(until, `wall ${input.status ?? '-'} returned after a fresh block;`)
      return {
        hold: true,
        reason: 'a wall returned right after a fresh block',
        pause_until: new Date(pauseAt ?? until.getTime()).toISOString(),
      }
    }
    return { hold: false, reason: '', pause_until: pauseUntil() }
  }

  const noteFresh = (prefix: string | null): void => {
    lastFreshAt = clock().getTime()
    strikes = 0
    if (prefix !== null) log.info('guard', `fresh block ${prefix}`)
  }

  const pauseUntil = (_now?: Date): string | null => (pauseAt === null ? null : new Date(pauseAt).toISOString())

  const pauseActive = (now?: Date): boolean => {
    if (pauseAt === null) return false
    const at = (now ?? clock()).getTime()
    if (at < pauseAt) return true
    pauseAt = null
    log.info('guard', 'wall pause elapsed')
    return false
  }

  const wallPauseExceeded = (now?: Date): boolean => {
    if (pauseAt === null) return false
    const at = (now ?? clock()).getTime()
    if (at < pauseAt) return false
    pauseAt = null
    log.info('guard', 'wall pause elapsed')
    return true
  }

  const pending = {
    add(sessions: readonly string[]): void {
      const now = clock().getTime()
      for (const id of sessions) {
        if (id === '') continue
        pendingSince.set(id, now)
      }
      if (sessions.length > 0) log.info('guard', `${sessions.length} session(s) waiting on a fresh block`)
    },
    take(now?: Date): string[] {
      const at = (now ?? clock()).getTime()
      const due: string[] = []
      for (const [id, since] of pendingSince) {
        if (at - since > RESUME_EXPIRY_MS) {
          pendingSince.delete(id)
          continue
        }
        const tried = triedAt.get(id)
        if (tried !== undefined && at - tried < RESUME_GAP_MS) continue
        due.push(id)
      }
      for (const id of due) {
        triedAt.set(id, at)
        pendingSince.delete(id)
        lastResumeAt = new Date(at).toISOString()
      }
      return due
    },
    count(now?: Date): number {
      const at = (now ?? clock()).getTime()
      let live = 0
      for (const since of pendingSince.values()) {
        if (at - since <= RESUME_EXPIRY_MS) live++
      }
      return live
    },
    lastAt(): string | null {
      return lastResumeAt
    },
    clear(): void {
      pendingSince.clear()
      triedAt.clear()
    },
  }

  const blacklist = {
    has(prefix: string): boolean {
      syncDay()
      return blacklistEntries.includes(prefix)
    },
    add(prefix: string): void {
      syncDay()
      if (prefix === '' || blacklistEntries.includes(prefix)) return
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

  return { classify, noteWall, noteFresh, pauseActive, pauseUntil, wallPauseExceeded, pending, blacklist }
}
