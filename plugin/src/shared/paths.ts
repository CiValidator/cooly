/**
 * Paths are resolved with runtime `require` so this module can be loaded by the
 * desktop renderer, where node builtins are absent. The main process and the CLI
 * still have them, so every caller works unchanged.
 */
declare const require: (id: string) => unknown

const APP_DIR = 'cooly'

function node<T>(id: string): T {
  return (require as (name: string) => T)(id)
}

function joinPath(...parts: string[]): string {
  return node<typeof import('node:path')>('node:path').join(...parts)
}

function home(): string {
  return node<typeof import('node:os')>('node:os').homedir()
}

function exists(path: string): boolean {
  return node<typeof import('node:fs')>('node:fs').existsSync(path)
}

function localAppData(): string {
  const fromEnv = process.env.LOCALAPPDATA
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv
  return joinPath(home(), 'AppData', 'Local')
}

export function coolyRoot(): string {
  return joinPath(localAppData(), APP_DIR)
}

export function tokenPath(): string {
  return joinPath(coolyRoot(), 'token')
}

export function statePath(): string {
  return joinPath(coolyRoot(), 'state.json')
}

export function journalPath(): string {
  return joinPath(coolyRoot(), 'journal.json')
}

export function changesPath(): string {
  return joinPath(coolyRoot(), 'changes.md')
}

export function logsDir(): string {
  return joinPath(coolyRoot(), 'logs')
}

export function laneLogPath(): string {
  return joinPath(logsDir(), 'lane.log')
}

export function launcherLogPath(): string {
  return joinPath(logsDir(), 'launcher.log')
}

/**
 * The host's own log. Two layouts exist in the wild and neither is guaranteed,
 * so the first one that exists wins and a missing file is not an error.
 */
export function opencodeLogPath(): string {
  const candidates = [
    joinPath(home(), '.local', 'share', 'opencode', 'log', 'opencode.log'),
    joinPath(localAppData(), 'opencode', 'log', 'opencode.log'),
    joinPath(home(), '.config', 'opencode', 'log', 'opencode.log'),
  ]
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate
  }
  return candidates[0] ?? ''
}
