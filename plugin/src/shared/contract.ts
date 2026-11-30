/**
 * Wire contract for the cooly lane, transcribed from docs/PROTOCOL.md.
 * Types only plus plain constants: no imports and no side effects.
 */

/** `41987` carries proxy traffic and is never authenticated. */
export const PROXY_PORT = 41987
/** `41988` carries JSON only and always requires the control token. */
export const CONTROL_PORT = 41988

export type Mode = 'lane' | 'bypass'

/** `stopping` is entered at unload and never left. */
export type LaneState = 'running' | 'bypass' | 'stopping'

/** `not_running` means the daemon did not answer, which is not `disconnected`. */
export type WarpStatus = 'connected' | 'disconnected' | 'not_running' | 'unknown'

export type ProbeResult =
  | 'ok'
  | 'proxy_down'
  | 'offline'
  | 'timeout'
  | 'upstream'
  | 'checking'
  | 'unknown'

export type IssueLevel = 'bad' | 'warn' | 'info'

export type FixId =
  | 'restart_proxy'
  | 'rebind_port'
  | 'connect_warp'
  | 'repair_warp'
  | 'reroll_edge'
  | 'refresh_config'
  | 'restart_lane'
  | 'open_warp_app'

export type ActionName =
  | 'stop_lane'
  | 'resume_now'
  | 'rotate_now'
  | 'repair_everything'
  | 'apply_fix'
  | 'restart_lane'
  | 'warp_launch'
  | 'clear_blacklist'
  | 'copy_diagnostics'
  | 'auto_resume'
  | 'auto_repair'
  | 'auto_rotate'
  | 'strict'
  | 'verbose_logs'

export type RotationSource = 'manual' | 'wall' | 'timer'
export type RotationState = 'idle' | 'holding' | 'connecting' | 'verifying'
export type RotationResult = 'fresh' | 'reused' | 'down' | 'unreachable'

/** Absolute path to `%LOCALAPPDATA%\cooly\token`. */
export type TokenPath = string

export interface Issue {
  id: string
  level: IssueLevel
  title: string
  /** `null` when the reader must act outside the product. */
  fix: FixId | null
  fix_label: string
}

export interface Rotation {
  source: RotationSource | null
  state: RotationState
  last_at: string | null
  result: RotationResult | null
  cooldown_until: string | null
}

export interface ProbeState {
  /** The instant the probe itself was issued, never the last success. */
  time: string | null
  result: ProbeResult
  latency_ms: number | null
}

/** What was actually bound, so no reader assumes a port. */
export interface Listeners {
  proxy: string
  control: string
}

export interface ResumeState {
  /** Sessions known to have been walled and not yet confirmed resumed. */
  pending: number
  last_at: string | null
  /** `false` when no supported channel exists to continue a chat. */
  available: boolean
}

/** The five panel toggles plus the interval, stored in `settings.json`. */
export interface SettingsView {
  auto_resume: boolean
  auto_repair: boolean
  auto_rotate: boolean
  auto_rotate_seconds: number
  strict: boolean
  verbose_logs: boolean
}

export interface Health {
  state: LaneState
  mode: Mode
  pid: number
  version: string
  uptime_seconds: number
  /** `null` when no journal exists yet, never a guess. */
  generation: string | null
  listen: Listeners
  since: string
  last_success: string | null
  failures: number
  rotation: Rotation
  /** Rotations that reached `fresh` since this process started. */
  rotation_count: number
  wall_pause_until: string | null
  /** Live tunnelled connections through `41987`. */
  tunnels: number
  /** `/64` entries skipped for the rest of the UTC day. */
  blacklist_size: number
  resume: ResumeState
  /** Resolved `warp-cli.exe`, or `""` when none was found. */
  warp_cli: string
  settings: SettingsView
  issues: Issue[]
}

export interface WarpReply {
  status: WarpStatus
  readback_at: string
  detail: string | null
}

export interface ToggleReply {
  on: boolean
}

export interface AutoRotateReply {
  on: boolean
  seconds: number | null
}

/** One closed reply shape; only the fields the action defines are present. */
export interface ControlReply {
  action: ActionName
  accepted: boolean
  state: LaneState
  message: string
  detail?: string
  rotation?: Rotation
  mode?: Mode
  diagnostics?: string
  auto_resume?: ToggleReply
  auto_repair?: ToggleReply
  auto_rotate?: AutoRotateReply
  strict?: ToggleReply
  verbose_logs?: ToggleReply
  fix?: FixId
  fix_result?: 'ok' | 'skipped' | 'failed'
}

export type FixOutcomeResult = 'ok' | 'skipped' | 'failed'

export interface FixOutcome {
  fix: FixId
  result?: FixOutcomeResult
  detail?: string
}

export interface RepairReply {
  done: FixOutcome[]
  failed: FixOutcome[]
  /** Work the plugin refuses to do; not an error. */
  manual: FixOutcome[]
  rounds: number
  elapsed_ms: number
  health: Health
}

/** `stopped` means no session is recorded, not that a lane is alive. */
export type StateFileState = LaneState | 'stopped'

export interface StateFile {
  version: 1
  state: StateFileState
  pid: number
  started_at: string | null
  listen: Listeners
  last_probe: ProbeState
  rotation: Rotation
  rotation_count: number
  wall_pause_until: string | null
}

export type JournalState = 'running' | 'stopping' | 'ended'

export interface JournalDaemon {
  pid: number
  image: 'opencode-cli.exe' | 'opencode-pty.exe'
  /** Without a usable start time an entry is recorded but never acted on. */
  started: string | null
}

export interface Journal {
  generation: string
  state: JournalState
  session_started_at: string
  session_ended_at: string | null
  session_end: boolean
  warp_before: string
  warp_left_connected: boolean | 'unknown'
  forced_reset: boolean
  session_daemons: JournalDaemon[]
}

export const ACTION_NAMES = [
  'stop_lane',
  'resume_now',
  'rotate_now',
  'repair_everything',
  'apply_fix',
  'restart_lane',
  'warp_launch',
  'clear_blacklist',
  'copy_diagnostics',
  'auto_resume',
  'auto_repair',
  'auto_rotate',
  'strict',
  'verbose_logs',
] as const satisfies readonly ActionName[]

export const FIX_IDS = [
  'restart_proxy',
  'rebind_port',
  'connect_warp',
  'repair_warp',
  'reroll_edge',
  'refresh_config',
  'restart_lane',
  'open_warp_app',
] as const satisfies readonly FixId[]
