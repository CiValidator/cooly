// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

import { formatDuration, isValidSeconds, parseDuration } from '../shared/duration'

export interface ProxyClient {
  health(): Promise<string>
  warp(): Promise<string>
  log(): Promise<string>
  control(body: string): Promise<string>
}

export type Live<T> = { status: string; value?: T }
export type UseProxy = () => Live<ProxyClient>
export type OpenPanel = () => void

interface IssueView {
  id?: string
  level?: string
  title?: string
  fix?: string | null
  fix_label?: string
}

interface SettingsView {
  auto_resume?: boolean
  auto_repair?: boolean
  auto_rotate?: boolean
  auto_rotate_seconds?: number
  strict?: boolean
  verbose_logs?: boolean
}

interface HealthView {
  state?: string
  mode?: string
  generation?: string | null
  failures?: number
  last_success?: string | null
  listen?: { proxy?: string; control?: string }
  rotation?: { state?: string; source?: string | null; result?: string | null; last_at?: string | null }
  rotation_count?: number
  wall_pause_until?: string | null
  tunnels?: number
  blacklist_size?: number
  resume?: { pending?: number; last_at?: string | null; available?: boolean }
  warp_cli?: string
  settings?: SettingsView
  issues?: IssueView[]
}

interface WarpView {
  status?: string
  detail?: string | null
}

const REFRESH_MS = 3000
const LOG_LINES = 10
const DEFAULT_ROTATE_SECONDS = 300

let health: HealthView = {}
let warp: WarpView = {}
let logText = ''
let message = ''
let busy = false
let polling = false
/** The last poll did not produce a health reply. Values below are then old. */
let stale = false

interface ViewEntry {
  root: HTMLElement
  use: UseProxy
  paint: () => void
  refresh: () => void
}

interface ViewRegistry {
  views: Map<HTMLElement, ViewEntry>
  timer: ReturnType<typeof setInterval> | null
}

const VIEWS_SLOT = Symbol.for('proxy.gui.views')

/**
 * A plugin rebuild evaluates this module again while roots from the previous
 * copy may still be attached. The registry and its one timer live on the
 * process, so a new copy reuses them instead of adding a duplicate poller.
 */
function views(): ViewRegistry {
  const host = globalThis as unknown as Record<symbol, unknown>
  const value = host[VIEWS_SLOT]
  if (typeof value === 'object' && value !== null) {
    const shared = value as ViewRegistry
    if (shared.views instanceof Map) return shared
  }
  const created: ViewRegistry = { views: new Map(), timer: null }
  host[VIEWS_SLOT] = created
  return created
}

/** A root that left the document must not be polled or painted again. */
function prune(registry: ViewRegistry): void {
  for (const root of registry.views.keys()) {
    if (!root.isConnected) registry.views.delete(root)
  }
}

/** The entry registered last is the one still connected to the live bridge. */
function latest(registry: ViewRegistry): ViewEntry | null {
  let found: ViewEntry | null = null
  for (const entry of registry.views.values()) found = entry
  return found
}

function repaint(): void {
  const registry = views()
  prune(registry)
  for (const entry of registry.views.values()) entry.paint()
}

function parse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

/** The pane speaks about WARP in words, not in the daemon's own status ids. */
function warpLabel(status: string | undefined): string {
  if (status === 'connected') return 'connected'
  if (status === 'disconnected') return 'WARP not connected'
  if (status === 'not_running') return 'WARP daemon not running'
  return status ?? 'unknown'
}

async function poll(use: UseProxy): Promise<void> {
  if (polling) {
    // A reply arrived while the timer's poll is in flight: repaint so a finished
    // action clears its working state, and let the running poll refresh data.
    repaint()
    return
  }
  const live = use()
  if (live.status !== 'active' || !live.value) {
    health = {}
    warp = {}
    logText = ''
    stale = false
    repaint()
    return
  }
  polling = true
  try {
    const [h, w, l] = await Promise.all([live.value.health(), live.value.warp(), live.value.log()])
    const next = parse<HealthView>(h)
    // An error body is valid JSON but not a health reply; keep the last one.
    if (next !== null && typeof next.state === 'string') {
      health = next
      stale = false
    } else {
      stale = true
    }
    warp = parse<WarpView>(w) ?? {}
    logText = parse<{ log?: string }>(l)?.log ?? ''
  } catch {
    // A single failed poll is not "no settings": keep the last known values so
    // the panel never rewrites a saved interval with a default.
    stale = true
  } finally {
    polling = false
  }
  repaint()
}

function refresh(use: UseProxy): void {
  void poll(use)
}

async function post(use: UseProxy, body: Record<string, unknown>): Promise<void> {
  // Two clicks inside one poll window must not both run and collapse into one.
  if (busy) {
    message = 'wait for the current action'
    repaint()
    return
  }
  const live = use()
  if (live.status !== 'active' || !live.value) {
    message = 'the lane is not answering'
    repaint()
    return
  }
  busy = true
  // Flip the switch at once so a click always has a visible answer; the poll
  // and the reply reconcile it, and a failure restores the previous value.
  const previousSettings = health.settings === undefined ? undefined : { ...health.settings }
  const optimistic = (): void => {
    if (health.settings === undefined) return
    if (body.action === 'strict' && typeof body.on === 'boolean') health.settings.strict = body.on
    if (body.action === 'verbose_logs' && typeof body.on === 'boolean') health.settings.verbose_logs = body.on
    if (body.action === 'auto_rotate' && typeof body.on === 'boolean') health.settings.auto_rotate = body.on
    if (body.action === 'auto_rotate' && typeof body.seconds === 'number') health.settings.auto_rotate_seconds = body.seconds
  }
  optimistic()
  repaint()
  try {
    const reply = await live.value.control(JSON.stringify(body))
    const parsed = parse<{
      message?: string
      detail?: string
      error?: string
      done?: unknown[]
      failed?: unknown[]
    }>(reply)
    message = parsed?.message ?? parsed?.error ?? ''
    if (parsed?.detail !== undefined) message = `${message}: ${parsed.detail}`
    if (message === '' && parsed?.failed !== undefined) {
      const done = parsed.done?.length ?? 0
      const failed = parsed.failed.length
      message = failed === 0 ? `${done} fix(es) done` : `${done} fixed, ${failed} failed`
    }
    // The reply names the new values; apply them now so the switch flips even
    // if the next poll is delayed by an in-flight one.
    const toggle = parsed as {
      strict?: { on?: boolean }
      verbose_logs?: { on?: boolean }
      auto_rotate?: { on?: boolean; seconds?: number }
    }
    const settings = health.settings
    if (settings !== undefined) {
      if (toggle.strict?.on !== undefined) settings.strict = toggle.strict.on
      if (toggle.verbose_logs?.on !== undefined) settings.verbose_logs = toggle.verbose_logs.on
      if (toggle.auto_rotate?.on !== undefined) settings.auto_rotate = toggle.auto_rotate.on
      if (toggle.auto_rotate?.seconds !== undefined) settings.auto_rotate_seconds = toggle.auto_rotate.seconds
    }
  } catch (err) {
    if (previousSettings !== undefined) health.settings = previousSettings
    message = err instanceof Error ? err.message : 'request failed'
  } finally {
    busy = false
    repaint()
  }
  await poll(use)
}

function button(doc: Document, label: string, onClick: () => void): HTMLButtonElement {
  const el = doc.createElement('button')
  el.type = 'button'
  el.textContent = label
  el.style.cssText =
    'font: inherit; font-size: 11px; padding: 3px 10px; border-radius: 999px; border: 1px solid rgba(128,128,128,0.5); background: transparent; color: inherit; cursor: pointer;'
  el.addEventListener('click', onClick)
  return el
}

function section(doc: Document, label: string): HTMLElement {
  const el = doc.createElement('div')
  el.textContent = label
  el.style.cssText =
    'margin-top: 10px; padding-top: 8px; border-top: 1px solid rgba(128,128,128,0.25); font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; opacity: 0.5;'
  return el
}

/**
 * Mark an element so hovering its text opens the explanation. The panel draws
 * its own tooltip: the host window does not render the native `title` bubble.
 */
function explain<T extends HTMLElement>(el: T, text: string): T {
  el.setAttribute('data-hint', text)
  el.style.cursor = 'help'
  return el
}

/** The panel is plain DOM: no JSX, so the bundle needs no second UI runtime. */
export function mountPanel(use: UseProxy): HTMLElement {
  const doc = document
  const root = doc.createElement('div')
  root.setAttribute('data-component', 'proxy-panel')
  root.style.cssText =
    'display: flex; flex-direction: column; gap: 6px; padding: 12px; font-size: 12px; line-height: 1.45; position: relative;'

  const title = doc.createElement('div')
  title.style.cssText = 'display: flex; align-items: center; gap: 8px;'
  const name = doc.createElement('span')
  name.textContent = 'Proxy'
  name.style.cssText = 'font-size: 13px; font-weight: 600; letter-spacing: 0.02em;'
  const badge = doc.createElement('span')
  badge.style.cssText =
    'font-size: 9px; text-transform: uppercase; letter-spacing: 0.08em; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor;'
  title.append(name, badge)
  root.append(title)

  const rows = doc.createElement('div')
  rows.style.cssText = 'display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; margin-top: 4px;'
  root.append(rows)

  root.append(section(doc, 'Issues'))
  const issues = doc.createElement('div')
  issues.style.cssText = 'display: flex; flex-direction: column; gap: 4px;'
  root.append(issues)
  // Issue rows are rebuilt only when the list changes, so a click cannot land
  // in the gap between removal and re-attachment.
  let issueSignature = ''
  const issueButtons: HTMLButtonElement[] = []

  root.append(section(doc, 'Switches'))
  const toggles = doc.createElement('div')
  toggles.style.cssText = 'display: flex; flex-direction: column; gap: 4px;'
  root.append(toggles)

  root.append(section(doc, 'Timed rotate'))
  const timed = doc.createElement('div')
  timed.style.cssText = 'display: flex; gap: 6px; align-items: center;'
  const timedInput = doc.createElement('input')
  timedInput.type = 'text'
  timedInput.placeholder = '5m'
  timedInput.style.cssText =
    'font: inherit; font-size: 11px; width: 88px; padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(128,128,128,0.45); background: transparent; color: inherit;'
  explain(
    timedInput,
    'How often to ask for a fresh address, written like 5m, 90s, 1h 30m or 2:30. Anything from 60 seconds to 24 hours. Set stores it whether timed rotate is on or off.',
  )
  const timedApply = button(doc, 'Set', () => {
    const seconds = parseDuration(timedInput.value)
    if (!isValidSeconds(seconds)) {
      message = 'timed rotate needs 60 s to 24 h'
      repaint()
      return
    }
    void post(use, { action: 'auto_rotate', on: health.settings?.auto_rotate === true, seconds })
  })
  timed.append(timedInput, timedApply)
  root.append(timed)

  // Built once, then only repainted. Rebuilding them every poll dropped clicks
  // that landed while the row was replaced.
  interface Switch {
    on: () => boolean
    button: HTMLButtonElement
  }
  const switches: Switch[] = []
  const addSwitch = (label: string, help: string, on: () => boolean, press: () => void): void => {
    const row = doc.createElement('div')
    row.style.cssText = 'display: flex; gap: 8px; align-items: center; cursor: pointer;'
    const sw = button(doc, 'off', () => {})
    sw.style.minWidth = '46px'
    // Clicking the pill itself must work even if the host does not bubble from
    // the label; stop it here so the row handler does not fire twice.
    sw.addEventListener('click', (event) => {
      event.stopPropagation()
      const live = use()
      if (busy || live.status !== 'active') return
      press()
    })
    const labelEl = doc.createElement('span')
    labelEl.textContent = label
    labelEl.style.flex = '1'
    explain(labelEl, help)
    row.append(sw, labelEl)
    // The whole row toggles: users click the word, not the small pill.
    row.addEventListener('click', () => {
      const live = use()
      if (busy || live.status !== 'active') return
      press()
    })
    toggles.append(row)
    switches.push({ on, button: sw })
  }

  const strictOn = (): boolean => health.settings?.strict === true
  const verboseOn = (): boolean => health.settings?.verbose_logs === true
  const rotateOn = (): boolean => health.settings?.auto_rotate === true

  addSwitch(
    'strict',
    'When on, everything, including the model provider, goes through the tunnel. If WARP is not confirmed connected, requests are refused instead of quietly going direct. Leave it off unless you need that.',
    strictOn,
    () => void post(use, { action: 'strict', on: !strictOn() }),
  )
  addSwitch(
    'verbose logs',
    'When on, every host the proxy touches is written to the log. Useful while diagnosing something, noisy the rest of the time.',
    verboseOn,
    () => void post(use, { action: 'verbose_logs', on: !verboseOn() }),
  )
  addSwitch(
    'timed rotate',
    'When on, the lane asks for a fresh address every interval below, whether or not you are working. Off means only Rotate and the stall detection rotate.',
    rotateOn,
    () => {
      if (rotateOn()) {
        void post(use, { action: 'auto_rotate', on: false })
        return
      }
      const typed = parseDuration(timedInput.value)
      const seconds = isValidSeconds(typed)
        ? typed
        : (health.settings?.auto_rotate_seconds ?? DEFAULT_ROTATE_SECONDS)
      void post(use, { action: 'auto_rotate', on: true, seconds })
    },
  )

  root.append(section(doc, 'Actions'))
  const actions = doc.createElement('div')
  actions.style.cssText = 'display: flex; flex-wrap: wrap; gap: 6px;'
  root.append(actions)

  const messageLine = doc.createElement('div')
  messageLine.style.cssText = 'min-height: 16px; font-size: 11px; opacity: 0.75;'
  root.append(messageLine)

  root.append(section(doc, 'Log'))
  const logView = doc.createElement('textarea')
  logView.readOnly = true
  logView.rows = LOG_LINES
  logView.style.cssText =
    'width: 100%; box-sizing: border-box; min-height: 110px; padding: 6px 8px; border-radius: 6px; border: 1px solid rgba(128,128,128,0.25); font: 11px ui-monospace, monospace; resize: vertical; background: transparent; color: inherit;'
  root.append(logView)

  const diagnostics = doc.createElement('textarea')
  diagnostics.readOnly = true
  diagnostics.rows = 4
  diagnostics.placeholder = 'diagnostics'
  diagnostics.style.cssText =
    'width: 100%; box-sizing: border-box; font: 11px ui-monospace, monospace; resize: vertical; margin-top: 4px; display: none; background: transparent; color: inherit;'
  root.append(diagnostics)

  // One tooltip for the whole panel; rows are rebuilt every few seconds, so the
  // listeners live on the root and read the hint off whatever is under the mouse.
  const tip = doc.createElement('div')
  tip.setAttribute('data-component', 'proxy-tip')
  tip.style.cssText =
    'position: absolute; z-index: 9999; display: none; max-width: min(260px, 70%); padding: 6px 9px; border-radius: 6px; font-size: 11px; line-height: 1.45; white-space: normal; background: rgba(24,24,27,0.97); color: #f4f4f5; border: 1px solid rgba(255,255,255,0.14); box-shadow: 0 6px 20px rgba(0,0,0,0.4); pointer-events: none;'
  root.append(tip)

  const hideTip = (): void => {
    tip.style.display = 'none'
  }
  /** Position inside the panel's own box. The host window can be translated or
   * scaled, which makes viewport coordinates land nowhere near the text. */
  const boxOf = (el: HTMLElement): { x: number; y: number; w: number; h: number } => {
    let x = 0
    let y = 0
    let node: HTMLElement | null = el
    while (node && node !== root) {
      x += node.offsetLeft || 0
      y += node.offsetTop || 0
      node = (node.offsetParent as HTMLElement | null) ?? null
    }
    return { x, y, w: el.offsetWidth || 0, h: el.offsetHeight || 0 }
  }
  const showTip = (el: Element): void => {
    const text = el.getAttribute('data-hint')
    if (!text) return
    tip.textContent = text
    tip.style.display = 'block'
    // Wrap inside the panel; a hint that spills outside is unreadable anyway.
    tip.style.maxWidth = `${Math.max(140, (root.clientWidth || 240) - 12)}px`
    const width = tip.offsetWidth || 0
    const height = tip.offsetHeight || 0
    const panelW = root.clientWidth || 0
    const panelH = root.clientHeight || 0
    const margin = 4
    const gap = 6
    let left = margin
    let top = margin
    if (actions.contains(el)) {
      // The buttons wrap; anchor under the whole block so the hint never sits on
      // the next row of buttons.
      const box = boxOf(actions)
      left = box.x
      top = box.y + box.h + gap
      if (top + height > panelH - margin && box.y - gap - height >= margin) top = box.y - gap - height
    } else if (rows.contains(el)) {
      // A label is narrow; placing the hint beside it covers the value column.
      // Anchor under the whole table instead.
      const box = boxOf(rows)
      left = box.x
      top = box.y + box.h + gap
      if (top + height > panelH - margin && box.y - gap - height >= margin) top = box.y - gap - height
    } else {
      const box = boxOf(el as HTMLElement)
      if (box.x + box.w + gap + width <= panelW - margin) {
        left = box.x + box.w + gap
        top = box.y + (box.h - height) / 2
      } else {
        left = box.x
        top = box.y + box.h + gap
        if (top + height > panelH - margin) top = box.y - gap - height
      }
    }
    const maxLeft = Math.max(margin, panelW - width - margin)
    const maxTop = Math.max(margin, panelH - height - margin)
    tip.style.left = `${Math.round(Math.min(Math.max(margin, left), maxLeft))}px`
    tip.style.top = `${Math.round(Math.min(Math.max(margin, top), maxTop))}px`
  }
  const target = (event: Event): Element | null => {
    const node = event.target as Element | null
    return node?.closest?.('[data-hint]') ?? null
  }
  root.addEventListener('mouseover', (event) => {
    const el = target(event)
    if (el) showTip(el)
    else hideTip()
  })
  root.addEventListener('mouseout', (event) => {
    if (!target(event)) hideTip()
  })
  // Leaving the panel never fires a matching mouseout, so hide here too.
  root.addEventListener('mouseleave', hideTip)
  root.addEventListener('focusin', (event) => {
    const el = target(event)
    if (el) showTip(el)
  })
  root.addEventListener('focusout', hideTip)

  const paintBadge = (label: string, tone: 'ok' | 'warn' | 'bad' | 'off'): void => {
    badge.textContent = label
    const palette = {
      ok: ['rgba(46,160,67,0.18)', '#3fb950'],
      warn: ['rgba(210,153,34,0.18)', '#d29922'],
      bad: ['rgba(248,81,73,0.18)', '#f85149'],
      off: ['rgba(128,128,128,0.15)', ''],
    } as const
    const [background, color] = palette[tone]
    badge.style.background = background
    badge.style.color = color
  }

  const actionButtons: HTMLButtonElement[] = []
  const action = (label: string, help: string, onClick: () => void): HTMLButtonElement => {
    const el = explain(button(doc, label, onClick), help)
    actionButtons.push(el)
    return el
  }

  const paint = () => {
    rows.textContent = ''
    const live = use()
    const off = live.status !== 'active' || busy
    for (const el of actionButtons) el.disabled = off
    for (const el of issueButtons) el.disabled = off
    for (const sw of switches) sw.button.disabled = off
    timedApply.disabled = off
    const add = (key: string, value: string, help: string) => {
      const k = doc.createElement('span')
      k.textContent = key
      k.style.cssText = 'opacity: 0.55; white-space: nowrap;'
      explain(k, help)
      const v = doc.createElement('span')
      v.textContent = value
      v.style.cssText = 'font-variant-numeric: tabular-nums; word-break: break-word;'
      explain(v, help)
      rows.append(k, v)
    }
    if (live.status !== 'active') {
      paintBadge('off', 'off')
      add(
        'lane',
        'launch OpenCode through Proxy',
        'The lane is not answering, which normally means OpenCode was started directly instead of through proxy.exe.',
      )
      messageLine.textContent = message
      return
    }
    const settings = health.settings ?? {}
    const state = health.state ?? 'unknown'
    const failing = (health.failures ?? 0) >= 3
    const direct = state === 'bypass' || health.mode === 'bypass'
    laneSwitch.textContent = direct ? 'Turn on' : 'Turn off'
    if (stale) {
      paintBadge('off', 'off')
    } else {
      paintBadge(failing ? 'failing' : direct ? 'direct' : state, failing ? 'bad' : direct ? 'warn' : 'ok')
    }

    add(
      'state',
      state,
      'What the lane is doing right now. running means model requests go through the local proxy. bypass means they go straight out instead, because the lane stopped or was told to stop.',
    )
    add(
      'mode',
      health.mode ?? 'unknown',
      'lane sends model traffic through the tunnel. bypass does not. Mode is the intent; state is what is actually happening.',
    )
    add(
      'warp',
      warpLabel(warp.status),
      'The Cloudflare WARP tunnel the lane rotates. connected means the tunnel is up, so the internet sees a WARP address instead of your own.',
    )
    add(
      'listen',
      `${health.listen?.proxy || '-'} · ${health.listen?.control || '-'}`,
      'Two addresses that exist only on this computer. The first carries model traffic; the second is how this panel talks to the lane. Empty means the lane is not listening.',
    )
    add(
      'probe',
      health.failures ? `${health.failures} failing` : 'ok',
      'A small request the lane sends through itself every 20 seconds to prove the proxy really works. ok means the last checks got an answer.',
    )
    add(
      'rotation',
      `${health.rotation_count ?? 0} fresh · ${health.rotation?.result ?? health.rotation?.state ?? 'idle'}`,
      'How many times the lane has asked WARP for a fresh address, and what the last ask did. idle means nothing has been asked yet in this session.',
    )
    add(
      'tunnels',
      String(health.tunnels ?? 0),
      'How many model connections are open through the proxy right now. Zero is normal while nothing is being generated.',
    )
    add(
      'blacklist',
      String(health.blacklist_size ?? 0),
      'Ranges the lane used before and now avoids for the rest of the UTC day. Clear list forgets them.',
    )
    add(
      'chats',
      `${health.resume?.pending ?? 0} waiting${health.resume?.available ? '' : ' (manual)'}`,
      'Replies that a rotation interrupted and that are waiting to continue. The lane continues them by itself within a few seconds.',
    )
    if (health.wall_pause_until) {
      add(
        'paused',
        `until ${health.wall_pause_until}`,
        'A long reply was being written, so the lane held rotations back rather than cut it off. Rotation resumes by itself after this time.',
      )
    }
    add(
      'warp-cli',
      health.warp_cli || 'not found',
      "Cloudflare's own command-line tool, which the lane uses to connect to and rotate the tunnel. The path is shown so a missing install is obvious.",
    )
    add(
      'generation',
      health.generation ?? 'none',
      'The id of the launcher session that started this lane. none means the lane was started without the launcher.',
    )

    const list = health.issues ?? []
    const signature = list.map((issue) => `${issue.id ?? ''}|${issue.fix ?? ''}|${issue.title ?? ''}`).join('~')
    if (signature !== issueSignature) {
      issueSignature = signature
      issues.textContent = ''
      issueButtons.length = 0
      for (const issue of list) {
        const row = doc.createElement('div')
        row.style.cssText = 'display: flex; gap: 8px; align-items: baseline;'
        const text = doc.createElement('span')
        text.textContent = issue.title ?? issue.id ?? 'issue'
        text.style.opacity = issue.level === 'info' ? '0.7' : '0.95'
        row.append(text)
        if (issue.fix) {
          const fix = issue.fix
          const fixButton = explain(
            button(doc, issue.fix_label ?? fix, () => {
              if (fix === 'restart_lane' && !window.confirm('Restart the lane? Live responses will drop.')) return
              void post(use, { action: 'apply_fix', fix })
            }),
            'Apply the fix the lane suggests for this issue. Nothing else is changed.',
          )
          issueButtons.push(fixButton)
          row.append(fixButton)
        }
        issues.append(row)
      }
      if (list.length === 0) {
        const ok = doc.createElement('span')
        ok.textContent = 'none'
        ok.style.opacity = '0.6'
        issues.append(ok)
      }
    }

    if (health.settings !== undefined && doc.activeElement !== timedInput) {
      timedInput.value = formatDuration(settings.auto_rotate_seconds ?? DEFAULT_ROTATE_SECONDS)
    }
    for (const sw of switches) {
      const on = sw.on()
      sw.button.textContent = on ? 'on' : 'off'
      sw.button.style.opacity = on ? '1' : '0.55'
    }

    const nextLog = logText.split('\n').slice(-LOG_LINES).join('\n')
    // Do not reset a selection or a scroll position while the user is reading.
    if (logView.value !== nextLog && logView.selectionStart === logView.selectionEnd && !logView.scrollTop) {
      logView.value = nextLog
    }
    messageLine.textContent = busy ? 'working…' : stale ? 'lane is not answering; values are the last reply' : message
  }

  const laneSwitch = action(
    'Turn off',
    'Turn the lane off or on. Off lets traffic go straight out and keeps the lane loaded; on sends it through the tunnel again.',
    () => {
      const stopped = health.state === 'bypass' || health.mode === 'bypass'
      void post(use, { action: stopped ? 'resume_now' : 'stop_lane' })
    },
  )

  actions.append(
    laneSwitch,
    action(
      'Rotate',
      'Ask WARP for a new address now. Open replies are cut and picked up again automatically.',
      () => void post(use, { action: 'rotate_now' }),
    ),
    action(
      'Repair',
      'Check the local listener and WARP, and start whatever is missing again. It does not rotate the address.',
      () => void post(use, { action: 'repair_everything' }),
    ),
    action('Clear list', 'Forget the addresses that were marked bad, so they may be tried again.', () =>
      void post(use, { action: 'clear_blacklist' }),
    ),
    action(
      'Diagnostics',
      'Copy a report of the lane state, the settings, the file paths and the saved address list, ready for a bug report.',
      () => {
        const live = use()
        if (live.status !== 'active' || !live.value) return
        void live.value
          .control(JSON.stringify({ action: 'copy_diagnostics' }))
          .then((reply) => {
            const parsed = parse<{ diagnostics?: string }>(reply)
            diagnostics.style.display = 'block'
            diagnostics.value = parsed?.diagnostics ?? reply
            diagnostics.select()
            // The protocol says the panel copies; the textarea is the fallback.
            void navigator.clipboard?.writeText(diagnostics.value).catch(() => {})
          })
          .catch((err: unknown) => {
            message = err instanceof Error ? err.message : 'diagnostics failed'
            repaint()
          })
      },
    ),
    action('Copy log', 'Copy the end of the lane log to the clipboard. The box above shows only the last few lines.', () => {
      if (logText === '') return
      void navigator.clipboard?.writeText(logText)
      message = 'log copied'
      repaint()
    }),
  )

  paint()
  subscribe(paint, use, root)
  return root
}

/** One timer for every mounted surface. The registry is shared across plugin
 * reloads, so the newest entry drives the refresh and every entry keeps its own
 * bridge: an old panel is never painted through a newer, or dead, one.
 */
function subscribe(paint: () => void, use: UseProxy, root: HTMLElement): void {
  const registry = views()
  prune(registry)
  // Re-registering the same root replaces its entry in place, never adds one.
  registry.views.delete(root)
  registry.views.set(root, { root, use, paint, refresh: () => refresh(use) })
  if (registry.timer) return
  registry.timer = setInterval(() => {
    const shared = views()
    prune(shared)
    const entry = latest(shared)
    if (!entry) {
      if (shared.timer !== null) {
        clearInterval(shared.timer)
        shared.timer = null
      }
      return
    }
    entry.refresh()
  }, REFRESH_MS)
  refresh(use)
}

/** One line the command palette and the header both need. */
export function laneMode(): 'lane' | 'bypass' | 'unknown' {
  if (health.mode === 'bypass' || health.state === 'bypass') return 'bypass'
  return health.mode === 'lane' ? 'lane' : 'unknown'
}

/** The panel and the commands share one path, so a reply always reports back. */
export { post as act }

/** `session.header`: one short line the user sees while working, without opening
 * the side panel. It follows the same poll as the panel.
 */
export function headerView(use: UseProxy, open?: OpenPanel): HTMLElement {
  const doc = document
  const root = doc.createElement('span')
  root.setAttribute('data-component', 'proxy-header')
  root.style.cssText = 'font-size: 11px; opacity: 0.8; white-space: nowrap; cursor: pointer;'
  if (open) root.onclick = () => open()

  const paint = (): void => {
    const live = use()
    if (live.status !== 'active') {
      root.textContent = 'Proxy off'
      return
    }
    const bypass = health.state === 'bypass' || health.mode === 'bypass'
    const failing = (health.failures ?? 0) >= 3
    const tunnels = health.tunnels ?? 0
    const rotations = health.rotation_count ?? 0
    root.textContent = bypass
      ? 'Proxy direct'
      : failing
        ? `Proxy failing${tunnels > 0 ? ` · ${tunnels} live` : ''}`
        : `Proxy lane · ${rotations}`
    root.title = `WARP ${warp.status ?? 'unknown'} · ${health.listen?.proxy || '-'} · click to open`
  }

  paint()
  subscribe(paint, use, root)
  return root
}
