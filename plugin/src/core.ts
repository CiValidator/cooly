/**
 * Shared plumbing for the plugin: paths, files, child processes, tracing.
 *
 * The plugin bundle loads in OpenCode's Electron main process (has Node) and
 * in renderer windows (no Node). Nothing here touches Node at module scope —
 * each helper requires the module it needs when called, and only the main
 * process ever calls the Node-dependent ones.
 */

export const PROXY_PORT = 41987
export const CONTROL_PORT = 41988

/** Node access for the main process only. */
export function nodeRequire(id: string): any {
  // @ts-ignore - provided by the desktop host's CommonJS wrapper
  return require(id)
}

export interface Dirs {
  root: string
  lane: string
  log: string
  listenerLog: string
  pidFile: string
  stateFile: string
  serviceFile: string
  opencodeLog: string
  opencodeDb: string
}

let cachedDirs: Dirs | undefined

export function dirs(): Dirs {
  if (cachedDirs) return cachedDirs
  const path = nodeRequire('node:path')
  const os = nodeRequire('node:os')
  const env = (globalThis as any).process?.env ?? {}
  const home = env.USERPROFILE ?? os.homedir()
  const base = env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')
  const root = path.join(base, 'openunltd')
  const lane = path.join(root, 'lane')
  const share = path.join(home, '.local', 'share', 'opencode')
  cachedDirs = {
    root,
    lane,
    log: path.join(lane, 'plugin.log'),
    listenerLog: path.join(lane, 'listener.log'),
    pidFile: path.join(lane, 'listener.pid'),
    stateFile: path.join(lane, 'state.json'),
    serviceFile: path.join(home, '.config', 'opencode', 'service.json'),
    opencodeLog: path.join(share, 'log', 'opencode.log'),
    opencodeDb: path.join(share, 'opencode.db'),
  }
  return cachedDirs
}

function fs(): any {
  return nodeRequire('node:fs')
}

export function exists(file: string): boolean {
  try {
    return fs().existsSync(file)
  } catch {
    return false
  }
}

export function mkdirp(dir: string): boolean {
  try {
    fs().mkdirSync(dir, { recursive: true })
    return true
  } catch {
    return false
  }
}

export function readText(file: string): string {
  try {
    return fs().readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readText(file)) as T
  } catch {
    return undefined
  }
}

/** Write through a temp file so a reader never sees half a document. */
export function writeJson(file: string, value: unknown): boolean {
  const path = nodeRequire('node:path')
  const tmp = `${file}.${process.pid}.tmp`
  try {
    fs().writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
    fs().renameSync(tmp, file)
    return true
  } catch {
    try {
      fs().unlinkSync(tmp)
    } catch {
      // the temp file may never have been created
    }
    return false
  }
}

export function writeText(file: string, text: string): boolean {
  try {
    mkdirp(nodeRequire('node:path').dirname(file))
    fs().writeFileSync(file, text, 'utf8')
    return true
  } catch {
    return false
  }
}

export function remove(file: string): boolean {
  try {
    fs().unlinkSync(file)
    return true
  } catch (error: any) {
    return error?.code === 'ENOENT'
  }
}

export function touch(file: string): void {
  try {
    mkdirp(nodeRequire('node:path').dirname(file))
    const fd = fs().openSync(file, 'a')
    fs().closeSync(fd)
    const stamp = new Date()
    fs().utimesSync(file, stamp, stamp)
  } catch {
    // a missing marker only costs one extra retry
  }
}

export function fileAge(file: string): number {
  try {
    return Math.max(0, Date.now() / 1000 - fs().statSync(file).mtimeMs / 1000)
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

export interface RunResult {
  code: number
  out: string
}

const MAX_OUTPUT = 128 * 1024

/** Run a command to completion, killing it if it hangs. Never rejects. */
export function run(
  file: string,
  args: string[],
  timeoutMs = 20_000,
): Promise<RunResult> {
  const { spawn } = nodeRequire('node:child_process')
  return new Promise((resolve) => {
    let done = false
    let out = ''
    let timer: any
    const finish = (code: number) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, out })
    }
    try {
      const child = spawn(file, args, { windowsHide: true })
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // already gone
        }
        finish(-1)
      }, timeoutMs)
      const collect = (chunk: any) => {
        if (out.length < MAX_OUTPUT) out += String(chunk)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      child.once('error', (error: any) => {
        out += String(error?.message ?? error)
        finish(-1)
      })
      child.once('exit', (code: number | null) => finish(code ?? -1))
    } catch (error: any) {
      out = String(error?.message ?? error)
      finish(-1)
    }
  })
}

/** A detached child that outlives the call but not the app. Never throws. */
export function spawnDetached(
  file: string,
  args: string[],
  cwd?: string,
): number {
  const { spawn } = nodeRequire('node:child_process')
  try {
    const child = spawn(file, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd,
    })
    child.once('error', (error: any) =>
      mark(`spawn failed: ${error?.message ?? error}`),
    )
    child.unref()
    return typeof child.pid === 'number' ? child.pid : 0
  } catch (error: any) {
    mark(`spawn threw: ${error?.message ?? error}`)
    return 0
  }
}

const MAX_LOG_BYTES = 512 * 1024

/** One-line trace, so a control that silently did nothing is visible in a file. */
export function mark(line: string): void {
  try {
    const d = dirs()
    mkdirp(d.lane)
    try {
      if (fs().statSync(d.log).size > MAX_LOG_BYTES)
        fs().renameSync(d.log, `${d.log}.1`)
    } catch {
      // no log yet
    }
    fs().appendFileSync(d.log, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // tracing must never break the plugin
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}