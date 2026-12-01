// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

import { formatDuration, isValidSeconds, parseDuration } from '../shared/duration'

export interface CoolyClient {
  health(): Promise<string>
  warp(): Promise<string>
  log(): Promise<string>
  control(body: string): Promise<string>
}

export type Live<T> = { status: string; value?: T }
export type UseCooly = () => Live<CoolyClient>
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
const LOG_LINES = 12

let health: HealthView = {}
let warp: WarpView = {}
let logText = ''
let message = ''
let busy = false
const mounted = new Map<() => void, HTMLElement>()
let timer: ReturnType<typeof setInterval> | null = null
let polling = false
let lastPollAt = 0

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

async function poll(use: UseCooly): Promise<void> {
  lastPollAt = Date.now()
  if (polling) return
  const live = use()
  if (live.status !== 'active' || !live.value) {
    health = {}
    warp = {}
    for (const paint of mounted.keys()) paint()
    return
  }
  polling = true
  try {
    const [h, w, l] = await Promise.all([live.value.health(), live.value.warp(), live.value.log()])
    health = parse<HealthView>(h) ?? {}
    warp = parse<WarpView>(w) ?? {}
    logText = parse<{ log?: string }>(l)?.log ?? ''
  } catch {
    health = {}
    warp = {}
  } finally {
    polling = false
  }
  for (const paint of mounted.keys()) paint()
}

function refresh(use: UseCooly): void {
  void poll(use)
}

async function post(use: UseCooly, body: Record<string, unknown>): Promise<void> {
  const live = use()
  if (live.status !== 'active' || !live.value) return
  busy = true
  for (const paint of mounted.keys()) paint()
  try {
    const reply = await live.value.control(JSON.stringify(body))
    const parsed = parse<{ message?: string; detail?: string; error?: string }>(reply)
    message = parsed?.message ?? parsed?.error ?? ''
    if (parsed?.detail !== undefined) message = `${message}: ${parsed.detail}`
  } catch (err) {
    message = err instanceof Error ? err.message : 'request failed'
  } finally {
    busy = false
  }
  await poll(use)
}

function button(doc: Document, label: string, onClick: () => void): HTMLButtonElement {
  const el = doc.createElement('button')
  el.type = 'button'
  el.textContent = label
  el.style.cssText =
    'font: inherit; padding: 2px 8px; border-radius: 4px; border: 1px solid currentColor; background: transparent; color: inherit; cursor: pointer;'
  el.addEventListener('click', onClick)
  return el
}

function section(doc: Document, label: string): HTMLElement {
  const el = doc.createElement('div')
  el.textContent = label
  el.style.cssText = 'margin-top: 6px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; opacity: 0.55;'
  return el
}

/** The panel is plain DOM: no JSX, so the bundle needs no second UI runtime. */
export function mountPanel(use: UseCooly): HTMLElement {
  const doc = document
  const root = doc.createElement('div')
  root.setAttribute('data-component', 'cooly-panel')
  root.style.cssText = 'display: flex; flex-direction: column; gap: 4px; padding: 10px; font-size: 12px;'

  const title = doc.createElement('div')
  title.textContent = 'cooly'
  title.style.cssText = 'font-weight: 600; letter-spacing: 0.02em;'
  root.append(title)

  const rows = doc.createElement('div')
  rows.style.cssText = 'display: grid; grid-template-columns: auto 1fr; gap: 2px 10px;'
  root.append(rows)

  root.append(section(doc, 'Issues'))
  const issues = doc.createElement('div')
  issues.style.cssText = 'display: flex; flex-direction: column; gap: 3px;'
  root.append(issues)

  root.append(section(doc, 'Switches'))
  const toggles = doc.createElement('div')
  toggles.style.cssText = 'display: flex; flex-direction: column; gap: 2px;'
  root.append(toggles)

  root.append(section(doc, 'Timed rotate'))
  const timed = doc.createElement('div')
  timed.style.cssText = 'display: flex; gap: 4px; align-items: center;'
  const timedInput = doc.createElement('input')
  timedInput.type = 'text'
  timedInput.placeholder = '2m 3s'
  timedInput.style.cssText =
    'font: inherit; width: 90px; padding: 2px 6px; border-radius: 4px; border: 1px solid currentColor; background: transparent; color: inherit;'
  const timedApply = button(doc, 'Set', () => {
    const seconds = parseDuration(timedInput.value)
    if (!isValidSeconds(seconds)) {
      message = 'timed rotate needs 60 s to 24 h'
      for (const paint of mounted.keys()) paint()
      return
    }
    void post(use, { action: 'auto_rotate', on: true, seconds })
  })
  timed.append(timedInput, timedApply)
  root.append(timed)

  root.append(section(doc, 'Actions'))
  const actions = doc.createElement('div')
  actions.style.cssText = 'display: flex; flex-wrap: wrap; gap: 4px;'
  root.append(actions)

  const messageLine = doc.createElement('div')
  messageLine.style.cssText = 'min-height: 14px; opacity: 0.8;'
  root.append(messageLine)

  root.append(section(doc, 'Log'))
  const logView = doc.createElement('textarea')
  logView.readOnly = true
  logView.rows = LOG_LINES
  logView.style.cssText =
    'width: 100%; font: 11px ui-monospace, monospace; resize: vertical; background: transparent; color: inherit;'
  root.append(logView)

  const diagnostics = doc.createElement('textarea')
  diagnostics.readOnly = true
  diagnostics.rows = 4
  diagnostics.placeholder = 'diagnostics'
  diagnostics.style.cssText =
    'width: 100%; font: 11px ui-monospace, monospace; resize: vertical; margin-top: 4px; display: none;'
  root.append(diagnostics)

  const paint = () => {
    rows.textContent = ''
    issues.textContent = ''
    toggles.textContent = ''
    const live = use()
    const off = live.status !== 'active' || busy
    for (const el of actionButtons) el.disabled = off
    const add = (key: string, value: string) => {
      const k = doc.createElement('span')
      k.textContent = key
      k.style.opacity = '0.65'
      const v = doc.createElement('span')
      v.textContent = value
      rows.append(k, v)
    }
    if (live.status !== 'active') {
      add('lane', 'off: launch OpenCode through cooly')
      messageLine.textContent = message
      return
    }
    const settings = health.settings ?? {}
    add('state', health.state ?? 'unknown')
    add('mode', health.mode ?? 'unknown')
    add('warp', warpLabel(warp.status))
    add('listen', `${health.listen?.proxy || '-'} · ${health.listen?.control || '-'}`)
    add('probe', health.failures ? `${health.failures} failing` : 'ok')
    add('rotation', `${health.rotation_count ?? 0} fresh · ${health.rotation?.result ?? health.rotation?.state ?? 'idle'}`)
    add('tunnels', String(health.tunnels ?? 0))
    add('blacklist', String(health.blacklist_size ?? 0))
    add('chats', `${health.resume?.pending ?? 0} waiting${health.resume?.available ? '' : ' (manual)'}`)
    if (health.wall_pause_until) add('paused', `until ${health.wall_pause_until}`)
    add('warp-cli', health.warp_cli || 'not found')
    add('generation', health.generation ?? 'none')

    for (const issue of health.issues ?? []) {
      const row = doc.createElement('div')
      row.style.cssText = 'display: flex; gap: 6px; align-items: baseline;'
      const text = doc.createElement('span')
      text.textContent = issue.title ?? issue.id ?? 'issue'
      text.style.opacity = issue.level === 'info' ? '0.7' : '0.95'
      row.append(text)
      if (issue.fix) {
        const fix = issue.fix
        row.append(
          button(doc, issue.fix_label ?? fix, () => {
            if (fix === 'restart_lane' && !window.confirm('Restart the lane? Live responses will drop.')) return
            void post(use, { action: 'apply_fix', fix })
          }),
        )
      }
      issues.append(row)
    }
    if ((health.issues ?? []).length === 0) {
      const ok = doc.createElement('span')
      ok.textContent = 'none'
      ok.style.opacity = '0.6'
      issues.append(ok)
    }

    const switchRow = (label: string, on: boolean, send: () => void) => {
      const row = doc.createElement('div')
      row.style.cssText = 'display: flex; gap: 6px; align-items: center;'
      const sw = button(doc, on ? 'on' : 'off', send)
      sw.style.opacity = on ? '1' : '0.6'
      const name = doc.createElement('span')
      name.textContent = label
      row.append(sw, name)
      toggles.append(row)
    }
    switchRow('auto-resume', settings.auto_resume === true, () =>
      void post(use, { action: 'auto_resume', on: !settings.auto_resume }),
    )
    switchRow('auto-repair', settings.auto_repair === true, () =>
      void post(use, { action: 'auto_repair', on: !settings.auto_repair }),
    )
    switchRow('strict', settings.strict === true, () =>
      void post(use, { action: 'strict', on: !settings.strict }),
    )
    switchRow('verbose logs', settings.verbose_logs === true, () =>
      void post(use, { action: 'verbose_logs', on: !settings.verbose_logs }),
    )
    switchRow('timed rotate', settings.auto_rotate === true, () => {
      if (settings.auto_rotate === true) {
        void post(use, { action: 'auto_rotate', on: false })
        return
      }
      const typed = parseDuration(timedInput.value)
      const seconds = isValidSeconds(typed) ? typed : (settings.auto_rotate_seconds ?? 3600)
      void post(use, { action: 'auto_rotate', on: true, seconds })
    })
    if (doc.activeElement !== timedInput) {
      timedInput.value = formatDuration(settings.auto_rotate_seconds ?? 3600)
    }

    logView.value = logText.split('\n').slice(-LOG_LINES).join('\n')
    messageLine.textContent = busy ? 'working…' : message
  }

  const actionButtons = [
    button(doc, 'Rotate', () => void post(use, { action: 'rotate_now' })),
    button(doc, 'Repair', () => void post(use, { action: 'repair_everything' })),
    button(doc, 'Direct', () => void post(use, { action: 'stop_lane' })),
    button(doc, 'Resume', () => void post(use, { action: 'resume_now' })),
    button(doc, 'Clear list', () => void post(use, { action: 'clear_blacklist' })),
    button(doc, 'Diagnostics', () => {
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
          for (const paint of mounted.keys()) paint()
        })
    }),
    button(doc, 'Copy log', () => {
      if (logText === '') return
      void navigator.clipboard?.writeText(logText)
      message = 'log copied'
      for (const paint of mounted.keys()) paint()
    }),
  ]
  actions.append(...actionButtons)

  paint()
  subscribe(paint, use, root)
  return root
}

/** One timer for every mounted surface; the first subscriber starts it, and it
 * stops once no mounted element is still attached to the document.
 */
function subscribe(paint: () => void, use: UseCooly, root: HTMLElement): void {
  mounted.set(paint, root)
  if (timer) return
  timer = setInterval(() => {
    for (const [fn, el] of mounted) {
      if (!el.isConnected) mounted.delete(fn)
    }
    if (mounted.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
      return
    }
    refresh(use)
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
export function headerView(use: UseCooly, open?: OpenPanel): HTMLElement {
  const doc = document
  const root = doc.createElement('span')
  root.setAttribute('data-component', 'cooly-header')
  root.style.cssText = 'font-size: 11px; opacity: 0.8; white-space: nowrap; cursor: pointer;'
  if (open) root.onclick = () => open()

  const paint = (): void => {
    const live = use()
    if (live.status !== 'active') {
      root.textContent = 'cooly off'
      return
    }
    const bypass = health.state === 'bypass' || health.mode === 'bypass'
    const failing = (health.failures ?? 0) >= 3
    const tunnels = health.tunnels ?? 0
    const rotations = health.rotation_count ?? 0
    root.textContent = bypass
      ? 'cooly direct'
      : failing
        ? `cooly failing${tunnels > 0 ? ` · ${tunnels} live` : ''}`
        : `cooly ${rotations} · ${tunnels} live`
    root.title = `WARP ${warp.status ?? 'unknown'} · ${health.listen?.proxy || '-'} · click to open`
  }

  paint()
  subscribe(paint, use, root)
  return root
}

export function pillView(
  use: UseCooly,
  open?: OpenPanel,
): {
  label: string
  tone?: 'success' | 'warning' | 'danger'
  title?: string
  rows?: Array<{
    id: string
    label: string
    detail?: string
    tone?: 'success' | 'warning' | 'danger'
    run?: OpenPanel
  }>
} {
  // A lone pill has no timer, so it may be the only thing asking for data.
  if (Date.now() - lastPollAt > REFRESH_MS) refresh(use)
  const live = use()
  if (live.status !== 'active') {
    return {
      label: 'cooly off',
      tone: 'warning',
      title: 'Launch OpenCode through cooly',
      rows: open ? [{ id: 'open', label: 'Open cooly', detail: 'panel', run: open }] : undefined,
    }
  }
  const state = health.state ?? 'unknown'
  const waiting = health.resume?.pending ?? 0
  const failing = (health.failures ?? 0) >= 3
  const tone = state === 'bypass' || health.mode === 'bypass' ? 'warning' : failing ? 'danger' : 'success'
  const label =
    state === 'bypass' || health.mode === 'bypass'
      ? 'cooly direct'
      : failing
        ? 'cooly failing'
        : `cooly ${health.rotation_count ?? 0}`
  const rows: Array<{
    id: string
    label: string
    detail?: string
    tone?: 'success' | 'warning' | 'danger'
    run?: OpenPanel
  }> = []
  // Every pill click opens this menu, so the panel needs a row of its own.
  if (open) rows.push({ id: 'open', label: 'Open cooly', detail: 'panel', run: open })
  for (const issue of (health.issues ?? []).slice(0, 4)) {
    rows.push({
      id: issue.id ?? issue.title ?? 'issue',
      label: issue.title ?? issue.id ?? 'issue',
      detail: issue.fix_label,
      tone: issue.level === 'bad' ? 'danger' : issue.level === 'warn' ? 'warning' : undefined,
    })
  }
  if (waiting > 0) {
    rows.push({ id: 'chats', label: `${waiting} chat(s) waiting`, detail: 'a fresh block resumes them', tone: 'warning' })
  }
  return {
    label,
    tone,
    title: `WARP ${warp.status ?? 'unknown'} · ${health.tunnels ?? 0} tunnel(s)`,
    rows: rows.length === 0 ? undefined : rows,
  }
}
