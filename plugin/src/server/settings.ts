// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SettingsView } from '../shared/contract'

/** The three panel toggles plus the interval, which the contract persists. */
export type Settings = SettingsView

const DEFAULTS: Settings = {
  auto_resume: true,
  auto_repair: true,
  auto_rotate: false,
  auto_rotate_seconds: 300,
  strict: false,
  verbose_logs: false,
}

const MIN_SECONDS = 60
const MAX_SECONDS = 86_400

function clampSeconds(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  if (value < MIN_SECONDS || value > MAX_SECONDS) return fallback
  return value
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function settingsPath(dir: string): string {
  return join(dir, 'settings.json')
}

export function loadSettings(dir: string): Settings {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(dir), 'utf8')) as Record<string, unknown>
    return {
      auto_resume: bool(raw['auto_resume'], DEFAULTS.auto_resume),
      auto_repair: bool(raw['auto_repair'], DEFAULTS.auto_repair),
      auto_rotate: bool(raw['auto_rotate'], DEFAULTS.auto_rotate),
      auto_rotate_seconds: clampSeconds(raw['auto_rotate_seconds'], DEFAULTS.auto_rotate_seconds),
      strict: bool(raw['strict'], DEFAULTS.strict),
      verbose_logs: bool(raw['verbose_logs'], DEFAULTS.verbose_logs),
    }
  } catch {
    return { ...DEFAULTS }
  }
}

/** Write through a temporary file so a crash cannot leave half a setting file. */
export function saveSettings(dir: string, settings: Settings): boolean {
  const target = settingsPath(dir)
  const temporary = `${target}.${process.pid}.tmp`
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  } catch {
    return false
  }
  // A reader holding the destination makes rename fail on Windows; retry briefly.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(temporary, target)
      return true
    } catch {
      // Same rule as the journal and state.json: bounded retries, no wait loop.
    }
  }
  try {
    rmSync(temporary, { force: true })
  } catch {
    // Already gone.
  }
  return false
}
