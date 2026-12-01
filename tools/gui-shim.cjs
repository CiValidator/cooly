// Loads the built GUI bundle with a stand-in host and prints what it registers.
// Read-only: it never starts OpenCode, WARP or the lane.
const Module = require('module')
const path = require('path')

const registrations = []
const gui = {
  Plugin: { define: (d) => d },
  Panel: { name: 'Panel' },
  ComposerPill: { name: 'ComposerPill' },
  Command: { name: 'Command' },
  MenuItem: { name: 'MenuItem' },
  Slot: { name: 'Slot' },
  Ipc: { define: (s) => s },
}
const ctx = {
  id: 'cooly',
  use: () => () => ({ status: 'inactive' }),
  sessions: { current: () => ({}) },
  layout: { open: () => {}, state: () => 'closed' },
  add: (reg, item) => {
    registrations.push({ reg: reg.name, item: typeof item === 'function' ? item() : item })
  },
  provide: () => {},
}

const original = Module._load
Module._load = function (request, parent, isMain) {
  if (request === '@opencode/plugin/gui') return gui
  if (request === 'effect') return { Schema: { String: {}, Boolean: {}, Unknown: {} } }
  return original.call(this, request, parent, isMain)
}

const target = path.resolve(__dirname, '..', 'plugin', 'dist', 'gui.cjs')
const mod = require(target)
const def = mod.default || mod
if (typeof def.setup !== 'function') {
  console.error('FAIL: gui bundle has no setup')
  process.exit(1)
}
def.setup(ctx)
const ids = registrations.map((r) => `${r.reg}:${r.item.id || r.item.at || '?'}`)
console.log(JSON.stringify({ hasMain: typeof def.main === 'function', regs: ids }))
const want = ['Panel:cooly', 'MenuItem:cooly', 'ComposerPill:cooly', 'Slot:session.header', 'Command:open', 'Command:repair', 'Command:rotate', 'Command:direct']
for (const id of want) {
  if (!ids.includes(id)) {
    console.error(`FAIL: missing ${id}`)
    process.exit(1)
  }
}
