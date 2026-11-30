// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { Command, ComposerPill, Panel, Plugin, Slot } from '@opencode/plugin/gui'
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
  use<T>(token: unknown): () => Live<T>
  add(registry: unknown, item: unknown): void
}

const PANEL_ID = 'cooly'
const TAB_ID = 'status'
const tab = { id: TAB_ID, title: 'cooly', closable: 'hover' as const }

function setup(ctx: unknown): void {
  const c = ctx as SetupContext
  const use = c.use<CoolyClient>(Cooly)

  c.add(Panel, {
    id: PANEL_ID,
    region: 'side',
    width: 'narrow',
    // `open` carries tab ids, so both the panel id and its tab id count.
    list: (input: { open: readonly string[] }) =>
      input.open.includes(PANEL_ID) || input.open.includes(TAB_ID) ? [tab] : [],
    render: () => mountPanel(use),
  })

  c.add(ComposerPill, {
    id: PANEL_ID,
    show: () => pillView(use),
  })

  // A cached timeline stays mounted while hidden; the label is cheap either way.
  c.add(Slot, {
    at: 'session.header',
    order: 20,
    render: () => headerView(use),
  })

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
