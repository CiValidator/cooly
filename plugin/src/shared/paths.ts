import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { TokenPath } from './contract'

const APP_DIR = 'cooly'

function localAppData(): string {
  const fromEnv = process.env.LOCALAPPDATA
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv
  return join(homedir(), 'AppData', 'Local')
}

export function coolyRoot(): string {
  return join(localAppData(), APP_DIR)
}

export function tokenPath(): TokenPath {
  return join(coolyRoot(), 'token')
}

export function statePath(): string {
  return join(coolyRoot(), 'state.json')
}

export function journalPath(): string {
  return join(coolyRoot(), 'journal.json')
}

export function changesPath(): string {
  return join(coolyRoot(), 'changes.md')
}

export function logsDir(): string {
  return join(coolyRoot(), 'logs')
}

export function laneLogPath(): string {
  return join(logsDir(), 'lane.log')
}

export function launcherLogPath(): string {
  return join(logsDir(), 'launcher.log')
}

/**
 * The host's own log. Two layouts exist in the wild and neither is guaranteed,
 * so the first one that exists wins and a missing file is not an error.
 */
export function opencodeLogPath(): string {
  const candidates = [
    join(homedir(), '.local', 'share', 'opencode', 'log', 'opencode.log'),
    join(localAppData(), 'opencode', 'log', 'opencode.log'),
    join(homedir(), '.config', 'opencode', 'log', 'opencode.log'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0] ?? ''
}
