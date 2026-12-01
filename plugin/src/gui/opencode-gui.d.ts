declare module '@opencode/plugin/gui' {
  export const Plugin: {
    define<T extends { setup?: unknown; main?: unknown }>(plugin: T): T
  }

  export const Panel: unknown
  export const ComposerPill: unknown
  export const Command: unknown
  export const MenuItem: unknown
  export const Slot: unknown
  export const TitlebarItem: unknown

  export const Ipc: {
    define<T extends { id: string }>(spec: T): T
  }

  export interface IpcClient {
    state(): unknown
    on(name: string, fn: (value: unknown) => void): () => void
    [method: string]: unknown
  }

  export type Live<T> =
    | { status: 'active'; value: T }
    | { status: 'pending' | 'inactive'; value?: undefined }

  export interface UseContext {
    use<T>(token: unknown): () => Live<T>
    add<T>(registry: unknown, item: T): void
    options: Record<string, unknown>
  }
}

declare module 'effect' {
  export const Schema: {
    String: unknown
    Boolean: unknown
    Unknown: unknown
  }
}
