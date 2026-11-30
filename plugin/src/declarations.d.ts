/**
 * Ambient declarations for @opencode/plugin/gui — provided by the OpenCode
 * Desktop host at runtime, not installed from npm. Marked external in vite.
 */

declare module '@opencode/plugin/gui' {
  export const Ipc: {
    define<T extends Record<string, any>>(spec: {
      id: string
      state: T
      methods: Record<string, { input?: any }>
    }): any
  }
}