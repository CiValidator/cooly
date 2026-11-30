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

export function logsDir(): string {
  return join(coolyRoot(), 'logs')
}

export function laneLogPath(): string {
  return join(logsDir(), 'lane.log')
}

export function launcherLogPath(): string {
  return join(logsDir(), 'launcher.log')
}
