/**
 * IPC contract between the OpenCode Desktop plugin and the detached listener child.
 *
 * The plugin never touches the network. It spawns the listener (Node, detached),
 * then sends JSON-RPC-style control calls over http://127.0.0.1:41988.
 * Every call is idempotent and logged with a request id.
 *
 * The listener owns all networking: proxy, WARP, snoopdog, guard.
 * The plugin owns the UI: chip, pane, settings tab.
 */

export const CONTROL_PORT = 41988
export const PROXY_PORT = 41987

export interface Snapshot {
  running: boolean
  proxy: boolean
  warp: boolean
  snoop: boolean
  mode: string           // 'warp' | 'custom' | 'clean' | 'bypass'
  strict: boolean
  autoRepair: boolean
  autoResume: boolean
  autoRotate: boolean
  autoRotateSeconds: number
  lastRotate: number | null
  nextRotate: number | null
  hops: number
  lastHop: number | null
  prefix: string
  edge: string
  startedAt: number | null
  message: string
  resumes: number
  lastResume: number | null
  burned: number
  switches: number
  blacklist: number
  uptime: number | null
}

export interface ControlResult {
  ok: boolean
  message: string
  state: Record<string, unknown>
}

export type ControlCommand =
  | { command: 'state' }
  | { command: 'proxy'; action: 'start' | 'stop' }
  | { command: 'warp'; action: 'connect' | 'disconnect' | 'rotate' | 'repair' }
  | { command: 'lane'; action: 'strict'; on: boolean }
  | { command: 'lane'; action: 'autorepair'; on: boolean }
  | { command: 'lane'; action: 'autoresume'; on: boolean }
  | { command: 'lane'; action: 'autrotate'; on: boolean; seconds: number }
  | { command: 'lane'; action: 'repair' }
  | { command: 'snoop'; action: 'clear' }
  | { command: 'egress'; mode: 'warp' | 'custom' | 'clean' }

export interface ListenerSpawnInfo {
  pid: number
  startTime: number
  port: number
}