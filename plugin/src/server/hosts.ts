// NEVER RUN OR TEST UNLESS EXPLICITLY SAID

import { readFileSync } from 'node:fs'
import { isRecord } from '../shared/util'
// Provider and OpenCode hosts are kept out of the listener by default, so a
// provider request can never depend on the lane. Strict removes them from this
// list on purpose, which is what lets the gate refuse instead.
const BUILTIN_PROVIDER_HOSTS: readonly string[] = [
  'api.tokenrouter.com',
  'opencode.ai',
  'api.opencode.ai',
  'zen.opencode.ai',
  'models.opencode.ai',
]
// The egress trace never depends on the lane, in strict mode either. The bare
// apex stays out: Bun treats it as a suffix, and would bypass *.cloudflare.com.
const TRACE_HOSTS: readonly string[] = ['www.cloudflare.com']
const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '::1', '41987', '41988']

function sorted(values: string[]): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function unique(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const value = raw.trim().toLowerCase()
    if (!value || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/** Trace, credentials, path and query are not part of a NO_PROXY entry. */
function normaliseHost(value: string): string | null {
  let text = value.trim()
  if (!text) return null
  text = text.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '')
  text = text.split(/[/?#]/)[0] ?? ''
  const at = text.lastIndexOf('@')
  if (at >= 0) text = text.slice(at + 1)
  if (!text) return null

  let host = ''
  let port = ''
  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end < 0) return null
    host = text.slice(0, end + 1)
    const rest = text.slice(end + 1)
    if (rest) {
      if (!rest.startsWith(':')) return null
      port = rest.slice(1)
    }
  } else {
    const first = text.indexOf(':')
    const last = text.lastIndexOf(':')
    if (first >= 0 && first === last) {
      host = text.slice(0, first)
      port = text.slice(first + 1)
    } else {
      host = text
    }
  }

  host = host.toLowerCase().replace(/\.$/, '')
  if (!host || /[\s/@,*=]/.test(host)) return null
  if (!port) return host
  if (!/^\d+$/.test(port)) return null
  const number = Number(port)
  if (!Number.isInteger(number) || number < 1 || number > 65535) return null
  return `${host}:${number}`
}

/**
 * OpenCode accepts comments and trailing commas, JSON.parse does not. Strings
 * are copied verbatim, so a `//` inside a URL is never read as a comment.
 */
function stripJsonc(text: string): string {
  const nextSignificant = (from: number): string => {
    let j = from
    for (;;) {
      while (j < text.length && /\s/.test(text[j] ?? '')) j++
      if (text[j] === '/' && text[j + 1] === '/') {
        while (j < text.length && text[j] !== '\n') j++
        continue
      }
      if (text[j] === '/' && text[j + 1] === '*') {
        j += 2
        while (j + 1 < text.length && !(text[j] === '*' && text[j + 1] === '/')) j++
        j += 2
        continue
      }
      break
    }
    return text[j] ?? ''
  }
  let out = ''
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? ''
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') {
      inStr = true
      out += ch
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    if (ch === ',') {
      const next = nextSignificant(i + 1)
      if (next === '}' || next === ']') continue
    }
    out += ch
  }
  return out
}

/**
 * Hosts from `opencode.json`. A missing or unreadable file reports no hosts at
 * all; the caller still gets the built-in bypass entries from `bypassList`.
 */
export function providerHosts(configPath: string): string[] {
  let text: string
  try {
    text = readFileSync(configPath, 'utf8')
  } catch {
    return []
  }

  let root: unknown
  try {
    root = JSON.parse(stripJsonc(text))
  } catch {
    return []
  }
  if (!isRecord(root) || !isRecord(root.providers)) return []

  const found: string[] = []
  for (const provider of Object.values(root.providers)) {
    if (!isRecord(provider)) continue
    const values: unknown[] = []
    if (isRecord(provider.settings)) values.push(provider.settings.baseURL, provider.settings.baseUrl)
    if (isRecord(provider.options)) values.push(provider.options.baseURL, provider.options.baseUrl)
    for (const value of values) {
      if (typeof value !== 'string') continue
      const host = normaliseHost(value)
      if (host) found.push(host)
    }
  }

  return unique([...BUILTIN_PROVIDER_HOSTS, ...sorted(found)])
}

/**
 * The comma-separated NO_PROXY value: fixed entries first, then the rest sorted.
 * `includeProviders` is false only in strict mode, where provider hosts must
 * reach the listener so the gate can refuse them.
 */
export function bypassList(hosts: string[], includeProviders = true): string {
  const builtins = unique([
    ...LOOPBACK_HOSTS,
    ...TRACE_HOSTS,
    ...(includeProviders ? BUILTIN_PROVIDER_HOSTS : []),
  ])
  const fixed = new Set(builtins)
  const rest = sorted(unique(hosts).filter((host) => !fixed.has(host)))
  return [...builtins, ...rest].join(',')
}

interface Rule {
  kind: 'host' | 'suffix' | 'port'
  host: string
  port: number | null
}

function splitHostPort(value: string): { host: string; port: number | null } {
  let text = value.trim().toLowerCase()
  let host = text
  let port: number | null = null

  if (text.startsWith('[')) {
    const end = text.indexOf(']')
    if (end >= 0) {
      host = text.slice(1, end)
      const rest = text.slice(end + 1)
      if (rest.startsWith(':')) text = rest.slice(1)
      else text = ''
      if (/^\d+$/.test(text)) port = Number(text)
    }
  } else {
    const first = text.indexOf(':')
    const last = text.lastIndexOf(':')
    if (first >= 0 && first === last) {
      host = text.slice(0, first)
      const portText = text.slice(first + 1)
      if (/^\d+$/.test(portText)) port = Number(portText)
    }
  }

  if (host.endsWith('.')) host = host.slice(0, -1)
  return { host, port }
}

function parseRule(entry: string): Rule | null {
  const text = entry.trim().toLowerCase()
  if (!text) return null
  if (/^\d+$/.test(text)) {
    const port = Number(text)
    if (port < 1 || port > 65535) return null
    return { kind: 'port', host: '', port }
  }
  const { host, port } = splitHostPort(text)
  if (!host) return null
  if (host.startsWith('*.')) return { kind: 'suffix', host: host.slice(2), port }
  if (host.startsWith('.')) return { kind: 'suffix', host: host.slice(1), port }
  return { kind: 'host', host, port }
}

export function isBypassHost(list: string[]): (host: string) => boolean {
  const rules = list.map(parseRule).filter((rule): rule is Rule => rule !== null)

  return (host: string): boolean => {
    const candidate = splitHostPort(host)
    if (!candidate.host) return false
    for (const rule of rules) {
      if (rule.kind === 'port') {
        if (candidate.port === rule.port) return true
        continue
      }
      if (rule.port !== null && candidate.port !== rule.port) continue
      if (candidate.host === rule.host) return true
      if (rule.kind === 'suffix' && candidate.host.endsWith(`.${rule.host}`)) return true
    }
    return false
  }
}
