// NEVER RUN OR TEST UNLESS EXPLICITLY SAID
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const TOKEN_BYTES = 32
const HEX_64 = /^[0-9a-f]{64}$/

/**
 * The launcher normally writes the token. When OpenCode was started directly
 * there is no launcher, so the plugin creates one; either way the GUI reads the
 * same file and a valid token is never replaced.
 */
export function ensureToken(path: string, log?: { warn(c: string, m: string): void }): boolean {
  try {
    const current = readFileSync(path, 'utf8').replace(/\r?\n$/, '')
    if (HEX_64.test(current)) return true
  } catch {
    // Missing or unreadable is the case this function exists for.
  }

  try {
    mkdirSync(dirname(path), { recursive: true })
    const token = randomBytes(TOKEN_BYTES).toString('hex')
    const temporary = `${path}.tmp`
    // The launcher writes one trailing newline; match it so the file has one shape.
    writeFileSync(temporary, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, path)
    try {
      chmodSync(path, 0o600)
    } catch {
      // Windows ACLs are inherited from the folder; the chmod is best effort.
    }
    log?.warn('lane', 'control token was missing; wrote a new one')
    return true
  } catch (err) {
    log?.warn('lane', `control token could not be written: ${(err as Error).message}`)
    return false
  }
}
