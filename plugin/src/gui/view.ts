// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

export interface CoolyClient {
  health(): Promise<string>
  warp(): Promise<string>
  control(body: string): Promise<string>
}

export type Live<T> = { status: string; value?: T }
export type UseCooly = () => Live<CoolyClient>

interface HealthView {
  state?: string
  mode?: string
  generation?: string | null
  failures?: number
  last_success?: string | null
  rotation?: { state?: string; source?: string | null; result?: string | null; last_at?: string | null }
  issues?: Array<{ title?: string; level?: string }>
}

interface WarpView {
  status?: string
  detail?: string | null
}

const REFRESH_MS = 3000

let health: HealthView = {}
let warp: WarpView = {}
const mounted = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | null = null
let polling = false

function parse<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T
  } catch {
    return null
  }
}

async function poll(use: UseCooly): Promise<void> {
  if (polling) return
  const live = use()
  if (live.status !== 'active' || !live.value) {
    health = {}
    warp = {}
    for (const paint of mounted) paint()
    return
  }
  polling = true
  try {
    const [h, w] = await Promise.all([live.value.health(), live.value.warp()])
    health = parse<HealthView>(h) ?? {}
    warp = parse<WarpView>(w) ?? {}
  } catch {
    health = {}
    warp = {}
  } finally {
    polling = false
  }
  for (const paint of mounted) paint()
}

function send(use: UseCooly, action: string, extra: Record<string, unknown> = {}): void {
  const live = use()
  if (live.status !== 'active' || !live.value) return
  void live.value.control(JSON.stringify({ action, ...extra })).then(() => poll(use))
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

/** The panel is plain DOM: no JSX, so the bundle needs no second UI runtime. */
export function mountPanel(use: UseCooly): HTMLElement {
  const doc = document
  const root = doc.createElement('div')
  root.setAttribute('data-component', 'cooly-panel')
  root.style.cssText = 'display: flex; flex-direction: column; gap: 6px; padding: 10px; font-size: 12px;'

  const title = doc.createElement('div')
  title.textContent = 'cooly'
  title.style.cssText = 'font-weight: 600; letter-spacing: 0.02em;'
  root.append(title)

  const rows = doc.createElement('div')
  rows.style.cssText = 'display: grid; grid-template-columns: auto 1fr; gap: 2px 10px;'
  root.append(rows)

  const actions = doc.createElement('div')
  actions.style.cssText = 'display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px;'
  root.append(actions)

  const diagnostics = doc.createElement('textarea')
  diagnostics.readOnly = true
  diagnostics.rows = 4
  diagnostics.placeholder = 'copy diagnostics'
  diagnostics.style.cssText =
    'width: 100%; font: 11px ui-monospace, monospace; resize: vertical; margin-top: 4px; display: none;'
  root.append(diagnostics)

  const paint = () => {
    rows.textContent = ''
    const live = use()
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
      return
    }
    add('state', health.state ?? 'unknown')
    add('mode', health.mode ?? 'unknown')
    add('warp', warp.status ?? 'unknown')
    add('probe', health.failures ? `${health.failures} failing` : 'ok')
    add('rotation', health.rotation?.result ?? health.rotation?.state ?? 'idle')
    add('generation', health.generation ?? 'none')
    const issue = health.issues?.[0]?.title
    if (issue) add('issue', issue)
  }

  actions.append(
    button(doc, 'Rotate', () => send(use, 'rotate_now')),
    button(doc, 'Repair', () => send(use, 'repair_everything')),
    button(doc, 'Direct', () => send(use, 'stop_lane')),
    button(doc, 'Resume', () => send(use, 'resume_now')),
    button(doc, 'Diagnostics', () => {
      const live = use()
      if (live.status !== 'active' || !live.value) return
      void live.value.control(JSON.stringify({ action: 'copy_diagnostics' })).then(reply => {
        const parsed = parse<{ diagnostics?: string }>(reply)
        diagnostics.style.display = 'block'
        diagnostics.value = parsed?.diagnostics ?? reply
        diagnostics.select()
      })
    }),
  )

  paint()
  mounted.add(paint)
  if (!timer) {
    timer = setInterval(() => void poll(use), REFRESH_MS)
    void poll(use)
  }
  return root
}

export function pillView(use: UseCooly): { label: string; tone?: 'success' | 'warning' | 'danger'; title?: string } {
  const live = use()
  if (live.status !== 'active') return { label: 'cooly off', tone: 'warning', title: 'Launch OpenCode through cooly' }
  const state = health.state ?? 'unknown'
  if (state === 'bypass' || health.mode === 'bypass') return { label: 'cooly direct', tone: 'warning' }
  if ((health.failures ?? 0) >= 3) return { label: 'cooly failing', tone: 'danger' }
  return { label: 'cooly live', tone: 'success' }
}
