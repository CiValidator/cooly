// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { Command, ComposerPill, MenuItem, Panel, Plugin, Slot } from '@opencode/plugin/gui'
import { Cooly } from './ipc'
import { main } from './main'
import {
  act,
  headerView,
  laneMode,
  mountPanel,
  pillView,
  type CoolyClient,
  type Live,
} from './view'

interface SetupContext {
  id?: string
  use<T>(token: unknown): () => Live<T>
  add(registry: unknown, item: unknown): void
  layout?: { open(id: string, session: unknown): void; state?(id: string, session: unknown): string }
  sessions?: { current(): unknown }
}

const PANEL_ID = 'cooly'
const TAB_ID = 'status'
const tab = { id: TAB_ID, title: 'cooly', closable: 'hover' as const }

function panelKey(c: SetupContext): string {
  return `${c.id ?? PANEL_ID}:${TAB_ID}`
}

/** The side panel is a tab; the host opens it by its `<plugin>:<tab>` key. */
function openPanel(c: SetupContext): void {
  const session = c.sessions?.current()
  if (session) c.layout?.open(panelKey(c), session)
}

function setup(ctx: unknown): void {
  const c = ctx as SetupContext
  const use = c.use<CoolyClient>(Cooly)
  const open = () => openPanel(c)

  c.add(Panel, {
    id: PANEL_ID,
    region: 'side',
    width: 'narrow',
    // `open` holds this plugin's tab ids, so the tab id is the whole test.
    list: (input: { open: readonly string[] }) => (input.open.includes(TAB_ID) ? [tab] : []),
    render: () => mountPanel(use),
  })

  // A side tab is reachable only through the + menu or a layout.open call.
  c.add(MenuItem, (): unknown => {
    const session = c.sessions?.current()
    return {
      menu: 'session.panel',
      id: PANEL_ID,
      title: 'cooly',
      description: 'WARP lane status',
      icon: 'server',
      keybind: `${c.id ?? PANEL_ID}.open`,
      opened: !!session && c.layout?.state?.(panelKey(c), session) !== 'closed',
      run: open,
    }
  })

  c.add(ComposerPill, {
    id: PANEL_ID,
    show: () => pillView(use, open),
  })

  // A cached timeline stays mounted while hidden; the label is cheap either way.
  c.add(Slot, {
    at: 'session.header',
    order: 20,
    render: () => headerView(use, open),
  })

  c.add(Command, () => ({
    id: 'open',
    title: 'cooly: open the panel',
    description: 'Show the WARP lane status and controls',
    keywords: 'warp lane proxy rotate repair panel',
    section: 'session',
    featured: true,
    run: open,
  }))

  c.add(Command, () => ({
    id: 'repair',
    title: 'cooly: repair the lane',
    description: 'Rebind listeners and reconnect WARP',
    keywords: 'warp lane proxy rotate repair',
    featured: true,
    run: () => void act(use, { action: 'repair_everything' }),
  }))

  c.add(Command, () => ({
    id: 'rotate',
    title: 'cooly: rotate the egress',
    description: 'Ask WARP for a fresh /64 now',
    keywords: 'warp lane proxy rotate fresh',
    run: () => void act(use, { action: 'rotate_now' }),
  }))

  c.add(Command, () => ({
    id: 'direct',
    title: 'cooly: switch direct or lane',
    description: 'Stop or resume the lane without leaving OpenCode',
    keywords: 'warp lane proxy direct resume stop',
    run: () => void act(use, { action: laneMode() === 'bypass' ? 'resume_now' : 'stop_lane' }),
  }))
}

export default Plugin.define({ main, setup })
