import { Ipc } from '@opencode/plugin/gui'
import { Schema } from 'effect'

/**
 * One bridge, four methods, every payload a JSON string. Keeping the wire
 * shape opaque means a lane field can change without touching the renderer's
 * decoder, and both sides are plain code with no effect dependency in the app.
 */
export const Control = Ipc.define({
  id: 'proxy',
  methods: {
    health: { output: Schema.String },
    warp: { output: Schema.String },
    log: { output: Schema.String },
    control: { input: Schema.String, output: Schema.String },
  },
})
