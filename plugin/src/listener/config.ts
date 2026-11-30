/**
 * Paths and constants for the detached listener child.
 * Mirrors plugin/src/core.ts but runs inside the listener process itself.
 */

export const PROXY_PORT = 41987
export const CONTROL_PORT = 41988

const path = require('node:path')
const os = require('node:os')
const env = process.env ?? {}
const home = env.USERPROFILE ?? os.homedir()
const base = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
const root = path.join(base, 'openunltd')
const lane = path.join(root, 'lane')
const share = path.join(home, '.local', 'share', 'opencode')

export const DIRS = {
  root,
  lane,
  log: path.join(lane, 'listener.log'),
  pidFile: path.join(lane, 'listener.pid'),
  stateFile: path.join(lane, 'state.json'),
  serviceFile: path.join(home, '.config', 'opencode', 'service.json'),
  opencodeLog: path.join(share, 'log', 'opencode.log'),
  opencodeDb: path.join(share, 'opencode.db'),
}

export function ensureDirs(): void {
  const fs = require('node:fs')
  fs.mkdirSync(lane, { recursive: true })
}