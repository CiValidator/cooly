/**
 * Duration text for the timed-rotation input. Pure and total: anything it does
 * not understand becomes `0`, which the caller rejects rather than guesses.
 */

const MIN_SECONDS = 60
const MAX_SECONDS = 86_400

/** `90`, `90s`, `2m 3s`, `2:03`, `1h30m` and `1.5m` all parse. */
export function parseDuration(text: string): number {
  const clean = text.trim().toLowerCase().replace(/\s+/g, '')
  if (clean === '') return 0
  if (/^\d+$/.test(clean)) return Number(clean)
  if (/^\d+:\d{1,2}$/.test(clean)) {
    const [minutes, seconds] = clean.split(':').map(Number)
    return (minutes ?? 0) * 60 + (seconds ?? 0)
  }
  let total = 0
  let matched = false
  const re = /(\d+(?:\.\d+)?)(h|m|s)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(clean)) !== null) {
    matched = true
    const value = Number(match[1])
    const unit = match[2]
    total += value * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1)
  }
  return matched ? Math.round(total) : 0
}

/** Rounded first, so 59.6 prints `1m` and never `60s`. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return ''
  const whole = Math.round(seconds)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const rest = whole % 60
  const parts: string[] = []
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (rest > 0 && hours === 0) parts.push(`${rest}s`)
  return parts.join(' ')
}

export function clampSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 300
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(seconds)))
}

export function isValidSeconds(seconds: number): boolean {
  return Number.isInteger(seconds) && seconds >= MIN_SECONDS && seconds <= MAX_SECONDS
}
