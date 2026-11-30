// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** The four panel toggles, which the contract says persist across sessions. */
export interface Settings {
  auto_resume: boolean
  auto_rotate: boolean
  auto_rotate_seconds: number
  strict: boolean
  verbose_logs: boolean
}

const DEFAULTS: Settings = {
  auto_resume: true,
  auto_rotate: false,
  auto_rotate_seconds: 3600,
  strict: false,
  verbose_logs: false,
}

const MIN_SECONDS = 60
const MAX_SECONDS = 86400

function clampSeconds(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  if (value < MIN_SECONDS || value > MAX_SECONDS) return fallback
  return value
}

export function settingsPath(dir: string): string {
  return join(dir, 'settings.json')
}

export function loadSettings(dir: string): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dir), 'utf8')) as Record<string, unknown>
    return {
      auto_resume: typeof raw['auto_resume'] === 'boolean' ? raw['auto_resume'] : DEFAULTS.auto_resume,
      auto_rotate: typeof raw['auto_rotate'] === 'boolean' ? raw['auto_rotate'] : DEFAULTS.auto_rotate,
      auto_rotate_seconds: clampSeconds(raw['auto_rotate_seconds'], DEFAULTS.auto_rotate_seconds),
      strict: typeof raw['strict'] === 'boolean' ? raw['strict'] : DEFAULTS.strict,
      verbose_logs: typeof raw['verbose_logs'] === 'boolean' ? raw['verbose_logs'] : DEFAULTS.verbose_logs,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

/** Write through a temporary file so a crash cannot leave half a setting file. */
export function saveSettings(dir: string, settings: Settings): void {
  const target = settingsPath(dir)
  const temporary = `${target}.tmp`
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  renameSync(temporary, target)
}
