// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

import type {
  ActionName,
  ControlReply,
  Health,
  RepairReply,
} from '../shared/contract'

/** The lane implements exactly these; HTTP and body rules stay in this file. */
export interface LaneController {
  health(): Health
  diagnostics(): string
  stopLane(): ControlReply
  resumeNow(): ControlReply
  rotateNow(): ControlReply
  repairEverything(): Promise<RepairReply>
  restartLane(): ControlReply
  warpLaunch(): Promise<ControlReply>
  clearBlacklist(): ControlReply
  setAutoResume(on: boolean): ControlReply
  setAutoRotate(on: boolean, seconds?: number): ControlReply
  setStrict(on: boolean): ControlReply
  setVerbose(on: boolean): ControlReply
  warpStatus(): Promise<{ status: string; readback_at: string; detail: string | null }>
}

export type DispatchReply = ControlReply | RepairReply | { error: string; detail?: string }

export interface DispatchResult {
  status: number
  reply: DispatchReply
}

const ACTION_NAMES: readonly ActionName[] = [
  'stop_lane',
  'resume_now',
  'rotate_now',
  'repair_everything',
  'restart_lane',
  'warp_launch',
  'clear_blacklist',
  'copy_diagnostics',
  'auto_resume',
  'auto_rotate',
  'strict',
  'verbose_logs',
]

/** Sibling fields that each action accepts, beyond `action` itself. */
const ARG_FIELDS: Record<ActionName, readonly string[]> = {
  stop_lane: [],
  resume_now: [],
  rotate_now: [],
  repair_everything: [],
  restart_lane: [],
  warp_launch: [],
  clear_blacklist: [],
  copy_diagnostics: [],
  auto_resume: ['on'],
  auto_rotate: ['on', 'seconds'],
  strict: ['on'],
  verbose_logs: ['on'],
}

/** Work that outlives the reply, so an accepted call is `202`, not `200`. */
const ASYNC_ACTIONS: readonly ActionName[] = ['rotate_now', 'restart_lane', 'warp_launch']

function isActionName(value: unknown): value is ActionName {
  return typeof value === 'string' && ACTION_NAMES.some((name) => name === value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function badRequest(detail: string): DispatchResult {
  return { status: 400, reply: { error: 'bad_request', detail } }
}

function busy(detail: string): DispatchResult {
  return { status: 409, reply: { error: 'busy', detail } }
}

function failureStatus(action: ActionName, reply: ControlReply): number {
  if (!reply.accepted) return 200
  return ASYNC_ACTIONS.some((name) => name === action) ? 202 : 200
}

function isBusyFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  return /in progress/i.test(error.message) || /busy/i.test(error.message)
}

/** Validates the whole body before any lane call; a `4xx` changes nothing. */
export async function dispatch(
  lane: LaneController,
  action: string,
  body: Record<string, unknown>,
): Promise<DispatchResult> {
  if (!isRecord(body)) return badRequest('body must be a JSON object')
  if (typeof action !== 'string' || action.length === 0) return badRequest('action is required')
  if (!isActionName(action)) return badRequest('unknown action')

  const declared = body['action']
  if (declared !== undefined && declared !== action) {
    return badRequest('action must match the request body')
  }

  const allowed = ARG_FIELDS[action]
  for (const key of Object.keys(body)) {
    if (key === 'action') continue
    if (!allowed.includes(key)) return badRequest(`unexpected field "${key}"`)
  }

  let on: boolean | undefined
  if (action === 'auto_resume' || action === 'auto_rotate' || action === 'strict' || action === 'verbose_logs') {
    const value = body['on']
    if (typeof value !== 'boolean') {
      return badRequest(value === undefined ? 'on is required' : 'on must be a boolean')
    }
    on = value
  }

  let seconds: number | undefined
  if (action === 'auto_rotate' && on === true) {
    const value = body['seconds']
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 60 || value > 86400) {
      return badRequest('seconds must be an integer from 60 to 86400')
    }
    seconds = value
  }

  const health = lane.health()
  if (health.state === 'stopping') return busy('lane is stopping')
  if ((action === 'rotate_now' || action === 'resume_now') && health.rotation.state !== 'idle') {
    return busy('rotation in progress')
  }

  switch (action) {
    case 'stop_lane':
      return { status: 200, reply: lane.stopLane() }
    case 'resume_now':
      return { status: 200, reply: lane.resumeNow() }
    case 'rotate_now': {
      const reply = lane.rotateNow()
      return { status: failureStatus(action, reply), reply }
    }
    case 'restart_lane': {
      const reply = lane.restartLane()
      return { status: failureStatus(action, reply), reply }
    }
    case 'warp_launch': {
      const reply = await lane.warpLaunch()
      return { status: failureStatus(action, reply), reply }
    }
    case 'clear_blacklist':
      return { status: 200, reply: lane.clearBlacklist() }
    case 'copy_diagnostics': {
      const state = lane.health().state
      const reply: ControlReply = {
        action,
        accepted: true,
        state,
        message: 'diagnostics ready',
        diagnostics: lane.diagnostics(),
      }
      return { status: 200, reply }
    }
    case 'auto_resume':
      return { status: 200, reply: lane.setAutoResume(on === true) }
    case 'auto_rotate':
      return {
        status: 200,
        reply: on === true ? lane.setAutoRotate(true, seconds) : lane.setAutoRotate(false),
      }
    case 'strict':
      return { status: 200, reply: lane.setStrict(on === true) }
    case 'verbose_logs':
      return { status: 200, reply: lane.setVerbose(on === true) }
    case 'repair_everything': {
      try {
        return { status: 200, reply: await lane.repairEverything() }
      } catch (error) {
        if (isBusyFailure(error)) return busy('repair in progress')
        throw error
      }
    }
  }
}
