/** Small shared helpers with no imports, so every module can use them. */

/** A plain JSON object, never an array or `null`. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The lane marks work already running with one of these words. */
export function isBusyFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /in progress/i.test(error.message) || /busy/i.test(error.message)
}

/** The one time format the whole product writes: UTC ISO with milliseconds. */
export function stamp(at: Date = new Date()): string {
  return at.toISOString()
}

/** Timer that never keeps the process alive on its own. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}
