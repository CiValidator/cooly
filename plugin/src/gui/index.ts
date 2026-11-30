// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { Panel, ComposerPill, Plugin } from '@opencode/plugin/gui'
import { Cooly } from './ipc'
import { main } from './main'
import { mountPanel, pillView, type CoolyClient, type Live } from './view'

interface SetupContext {
  use<T>(token: unknown): () => Live<T>
  add(registry: unknown, item: unknown): void
}

const PANEL_ID = 'cooly'
const TAB_ID = 'status'

function setup(ctx: unknown): void {
  const c = ctx as SetupContext
  const use = c.use<CoolyClient>(Cooly)

  c.add(Panel, {
    id: PANEL_ID,
    region: 'side',
    width: 'narrow',
    list: (input: { open: readonly string[] }) =>
      input.open.includes(PANEL_ID) ? [{ id: TAB_ID, title: 'cooly', closable: 'hover' }] : [],
    render: () => mountPanel(use),
  })

  c.add(ComposerPill, {
    id: PANEL_ID,
    show: () => pillView(use),
  })
}

export default Plugin.define({ main, setup })
