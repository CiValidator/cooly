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

function section(doc: Document, label: string, help?: string): HTMLElement {
  const el = doc.createElement('div')
  el.style.cssText =
    'display: flex; align-items: center; gap: 4px; margin-top: 6px; font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; opacity: 0.55;'
  const text = doc.createElement('span')
  text.textContent = label
  el.append(text)
  if (help) el.append(hint(doc, help))
  return el
}

/** A small circled question mark; the explanation is the tooltip. */
function hint(doc: Document, text: string): HTMLElement {
  const el = doc.createElement('span')
  el.textContent = '?'
  el.title = text
  el.setAttribute('aria-label', text)
  el.style.cssText =
    'display: inline-flex; align-items: center; justify-content: center; width: 13px; height: 13px; border-radius: 50%; border: 1px solid currentColor; font-size: 9px; line-height: 1; opacity: 0.6; cursor: help; flex: none;'
  return el
}

/** The panel is plain DOM: no JSX, so the bundle needs no second UI runtime. */
export function mountPanel(use: UseCooly): HTMLElement {
  const doc = document
  const root = doc.createElement('div')
  root.setAttribute('data-component', 'cooly-panel')
  root.style.cssText = 'display: flex; flex-direction: column; gap: 4px; padding: 10px; font-size: 12px;'

  const title = doc.createElement('div')
  title.style.cssText = 'display: flex; align-items: center; gap: 6px; font-weight: 600; letter-spacing: 0.02em;'
  const titleText = doc.createElement('span')
  titleText.textContent = 'cooly'
  title.append(
    titleText,
    hint(
      doc,
      'cooly puts the model traffic of this OpenCode on a Cloudflare WARP address and can ask WARP for a fresh one whenever replies start to stall. Everything below is the live state of that lane on this computer.',
    ),
  )
  root.append(title)

  const rows = doc.createElement('div')
  rows.style.cssText = 'display: grid; grid-template-columns: auto 1fr auto; gap: 2px 8px;'
  root.append(rows)

  root.append(
    section(doc, 'Issues', 'Problems the lane noticed by itself. A fix button appears only when there is one safe click for it.'),
  )
  const issues = doc.createElement('div')
  issues.style.cssText = 'display: flex; flex-direction: column; gap: 3px;'
  root.append(issues)

  root.append(
    section(doc, 'Switches', 'Settings for the lane. Each is saved to disk and still applies after OpenCode restarts.'),
  )
  const toggles = doc.createElement('div')
  toggles.style.cssText = 'display: flex; flex-direction: column; gap: 2px;'
  root.append(toggles)

  root.append(section(doc, 'Timed rotate', 'Ask WARP for a fresh address every so often, even while you are idle.'))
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
  timed.append(
    timedInput,
    timedApply,
    hint(doc, 'How often to rotate, written like 45m, 3h or 2m 30s. Allowed range is 60 seconds to 24 hours.'),
  )
  root.append(timed)

  root.append(
    section(doc, 'Actions', 'Things you can do right now. Rotate and Repair cut open replies for a moment; the rest are safe to click any time.'),
  )
  const actions = doc.createElement('div')
  actions.style.cssText = 'display: flex; flex-wrap: wrap; gap: 4px;'
  root.append(actions)

  const messageLine = doc.createElement('div')
  messageLine.style.cssText = 'min-height: 14px; opacity: 0.8;'
  root.append(messageLine)

  root.append(
    section(doc, 'Log', 'The newest lines the lane wrote. Older lines are kept in a file and rotated hourly.'),
  )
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
    const add = (key: string, value: string, help: string) => {
      const k = doc.createElement('span')
      k.textContent = key
      k.style.opacity = '0.65'
      const v = doc.createElement('span')
      v.textContent = value
      rows.append(k, v, hint(doc, help))
    }
    if (live.status !== 'active') {
      add(
        'lane',
        'off: launch OpenCode through cooly',
        'The lane is not answering, which normally means OpenCode was started directly instead of through cooly.exe. Quit OpenCode and start it with cooly.exe.',
      )
      messageLine.textContent = message
      return
    }
    const settings = health.settings ?? {}
    add(
      'state',
      health.state ?? 'unknown',
      'What the lane is doing right now. running means model requests go through the local proxy. bypass means they go straight out instead, because the lane stopped or was told to stop.',
    )
    add(
      'mode',
      health.mode ?? 'unknown',
      'lane sends model traffic through the tunnel. bypass does not. This is the intent, while state is what is actually happening.',
    )
    add(
      'warp',
      warpLabel(warp.status),
      'The Cloudflare WARP tunnel the lane rotates. connected means the tunnel is up, so the internet sees a WARP address instead of your own.',
    )
    add(
      'listen',
      `${health.listen?.proxy || '-'} · ${health.listen?.control || '-'}`,
      'Two addresses that exist only on this computer. The first carries model traffic; the second is how this panel will talk to the lane. If both are empty, the lane is not listening.',
    )
    add(
      'probe',
      health.failures ? `${health.failures} failing` : 'ok',
      'A small request the lane sends through itself every 20 seconds to prove the proxy really works. "ok" means the last checks got an answer.',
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
      'Addresses that failed the probe and are set aside so they are not reused. "Clear list" in Actions forgets them.',
    )
    add(
      'chats',
      `${health.resume?.pending ?? 0} waiting${health.resume?.available ? '' : ' (manual)'}`,
      'Replies that a rotation interrupted and that are waiting to continue. With auto-resume on, the lane continues them by itself; otherwise you press Resume.',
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
      'The id of the launcher session that started this lane. It matches journal.json. none means the lane was started without the launcher.',
    )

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

    const switchRow = (label: string, help: string, on: boolean, send: () => void) => {
      const row = doc.createElement('div')
      row.style.cssText = 'display: flex; gap: 6px; align-items: center;'
      const sw = button(doc, on ? 'on' : 'off', send)
      sw.style.opacity = on ? '1' : '0.6'
      const name = doc.createElement('span')
      name.textContent = label
      row.append(sw, name, hint(doc, help))
      toggles.append(row)
    }
    switchRow(
      'auto-resume',
      'When on, a reply that a rotation cut off is continued automatically. When off, it waits and you press Resume.',
      settings.auto_resume === true,
      () => void post(use, { action: 'auto_resume', on: !settings.auto_resume }),
    )
    switchRow(
      'auto-repair',
      'When on, the lane checks its own local listener every 20 seconds and starts it again if it died. It never reconnects WARP behind your back.',
      settings.auto_repair === true,
      () => void post(use, { action: 'auto_repair', on: !settings.auto_repair }),
    )
    switchRow(
      'strict',
      'When on, everything, including the model provider, goes through the tunnel. If WARP is not confirmed connected, requests are refused instead of quietly going direct. Leave it off unless you need that.',
      settings.strict === true,
      () => void post(use, { action: 'strict', on: !settings.strict }),
    )
    switchRow(
      'verbose logs',
      'When on, every host the proxy touches is written to the log. Useful while diagnosing something, noisy the rest of the time.',
      settings.verbose_logs === true,
      () => void post(use, { action: 'verbose_logs', on: !settings.verbose_logs }),
    )
    switchRow(
      'timed rotate',
      'When on, the lane asks for a fresh address every interval below, whether or not you are working. Off means only Rotate and the stall detection rotate.',
      settings.auto_rotate === true,
      () => {
        if (settings.auto_rotate === true) {
          void post(use, { action: 'auto_rotate', on: false })
          return
        }
        const typed = parseDuration(timedInput.value)
        const seconds = isValidSeconds(typed) ? typed : (settings.auto_rotate_seconds ?? 3600)
        void post(use, { action: 'auto_rotate', on: true, seconds })
      },
    )
    if (doc.activeElement !== timedInput) {
      timedInput.value = formatDuration(settings.auto_rotate_seconds ?? 3600)
    }

    logView.value = logText.split('\n').slice(-LOG_LINES).join('\n')
    messageLine.textContent = busy ? 'working…' : message
  }

  const actionButtons: HTMLButtonElement[] = []
  const action = (label: string, help: string, onClick: () => void): HTMLElement => {
    const el = button(doc, label, onClick)
    actionButtons.push(el)
    const wrap = doc.createElement('span')
    wrap.style.cssText = 'display: inline-flex; align-items: center; gap: 3px;'
    wrap.append(el, hint(doc, help))
    return wrap
  }

  actions.append(
    action('Rotate', 'Ask WARP for a new address now. Open replies are cut and picked up again by auto-resume.', () =>
      void post(use, { action: 'rotate_now' }),
    ),
    action('Repair', 'Check the local listener and WARP, and start whatever is missing again. It does not rotate the address.', () =>
      void post(use, { action: 'repair_everything' }),
    ),
    action('Direct', 'Stop using the proxy and let traffic go straight out. The lane stays loaded and can be resumed.', () =>
      void post(use, { action: 'stop_lane' }),
    ),
    action('Resume', 'Turn the proxy back on after Direct. Nothing else changes.', () =>
      void post(use, { action: 'resume_now' }),
    ),
    action('Clear list', 'Forget the addresses that were marked bad, so they may be tried again.', () =>
      void post(use, { action: 'clear_blacklist' }),
    ),
    action('Diagnostics', 'Copy a full report of the lane, the machine and its settings, ready to paste into a bug report.', () => {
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
    action('Copy log', 'Copy every line shown in the log below, not only the visible few.', () => {
      if (logText === '') return
      void navigator.clipboard?.writeText(logText)
      message = 'log copied'
      for (const paint of mounted.keys()) paint()
    }),
  )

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
        : 'cooly lane'
  const rows: Array<{
    id: string
    label: string
    detail?: string
    tone?: 'success' | 'warning' | 'danger'
    run?: OpenPanel
  }> = []
  // Every pill click opens this menu, so the panel needs a row of its own.
  if (open) rows.push({ id: 'open', label: 'Open cooly', detail: 'status & actions', run: open })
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
    title: `WARP ${warp.status ?? 'unknown'} · ${health.tunnels ?? 0} tunnel(s) · ${health.rotation_count ?? 0} rotation(s)`,
    rows: rows.length === 0 ? undefined : rows,
  }
}
