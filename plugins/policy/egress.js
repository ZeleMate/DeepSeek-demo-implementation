// Egress allowlist (ADR 0003, ADR 0013, #64). Pure: no network, no DNS, no dsh.
// Compares parsed URL origins against exact allowed origins (http: or https: only).
// Checks `web_fetch`'s URL argument and any URL found at any depth in MCP tool arguments.
import { isPlainObject } from '@zelemate/dsh-audit/records'

/** @typedef {import('./decide.js').Finding} Finding */

const ALLOWED_SCHEMES = new Set(['https:', 'http:'])
const MCP_RESOURCE_TOOLS = new Set([
  'read_mcp_resource',
  'list_mcp_resources',
  'list_mcp_resource_templates',
])
// Matches an explicit :port at the end of an origin string (IPv4, hostname or bracketed IPv6).
const EXPLICIT_PORT = /:\d+$/
// Matches any http:/https: reference (including abbreviated forms WHATWG URL still parses,
// such as `https:evil.test`) or any `<scheme>://...` URI inside free text.
const EMBEDDED_URL = /(?<![A-Za-z0-9+.-])(?:https?:[^\s"'<>)]+|[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s"'<>)]*)/gi
const WHOLE_SCHEME = /^(?:https?:|[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/)/i
const MAX_WALK_DEPTH = 64
const DEFAULT_DENY_MESSAGE = 'destination origin is not in the egress allowlist'

/**
 * @param {string} [message]
 * @returns {Finding}
 */
function egressDeny(message = DEFAULT_DENY_MESSAGE) {
  return { tier: 'T4', reason: 'egress', message }
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Whether a WHATWG-normalised hostname is loopback or unspecified (127.0.0.0/8, localhost,
 * [::1], [::], 0.0.0.0, or IPv4-mapped loopback). These require an explicit port in
 * `egressAllowlist` so a bare host never opens every local service (Ollama on 11434, dev servers,
 * dsh web UI; #64).
 * @param {string} hostname
 * @returns {boolean}
 */
function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower === '0.0.0.0' || lower === '[::1]' || lower === '[::]') {
    return true
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true
  // IPv4-mapped IPv6 loopback (WHATWG URL normalises ::ffff:127.0.0.1 to [::ffff:7f00:1]).
  return lower.startsWith('[::ffff:7f') || lower.startsWith('[::ffff:127.')
}

/**
 * Checks whether a parsed http(s) URL has a clean `//` authority with no credentials, no trailing
 * dot on the hostname and no backslash in the authority portion.
 * @param {string} raw
 * @param {URL} url
 * @returns {string | undefined} error detail if invalid, else undefined
 */
function validateHttpAuthority(raw, url) {
  if (!ALLOWED_SCHEMES.has(url.protocol)) return 'must use https: or http:'
  if (!raw.toLowerCase().startsWith(`${url.protocol}//`)) return 'must use the form <scheme>://<host>[:<port>]'
  const afterScheme = raw.slice(url.protocol.length + 2)
  const firstSlash = afterScheme.indexOf('/')
  const authority = firstSlash === -1 ? afterScheme : afterScheme.slice(0, firstSlash)
  if (authority.includes('\\')) return 'must not contain a backslash in the authority'
  if (url.username !== '' || url.password !== '') return 'must not include credentials'
  if (url.hostname === '' || url.hostname.endsWith('.')) return 'must have a plain hostname without a trailing dot'
  return undefined
}

/**
 * Parses and strictly validates one allowlist origin entry (`scheme://host[:port]`).
 * Throws on wildcards, paths, queries, fragments, credentials, trailing dots, non-http(s) schemes
 * or loopback entries without an explicit port.
 * @param {unknown} raw
 * @param {number} index
 * @returns {string} canonical WHATWG origin
 */
function parseOriginEntry(raw, index) {
  const where = `zelemate-policy: egressAllowlist[${String(index)}]`
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`${where} must be a non-empty origin string`)
  }
  if (raw !== raw.trim() || hasControlChar(raw)) {
    throw new Error(`${where} must not contain whitespace or control characters`)
  }
  if (raw.includes('*')) {
    throw new Error(`${where} must be an exact origin with no wildcards`)
  }
  if (raw.includes('?') || raw.includes('#') || raw.includes('\\')) {
    throw new Error(`${where} must be an origin only (no path, query, fragment or backslash)`)
  }
  /** @type {URL} */
  let url
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${where} is not a valid URL origin`)
  }
  const problem = validateHttpAuthority(raw, url)
  if (problem !== undefined) throw new Error(`${where} ${problem}`)
  if (url.pathname !== '/' || raw.endsWith('/')) {
    throw new Error(`${where} must be an origin without a path or trailing slash`)
  }
  if (isLoopbackHost(url.hostname) && !EXPLICIT_PORT.test(raw)) {
    throw new Error(`${where} names a loopback host and must include an explicit port`)
  }
  return url.origin
}

/**
 * Parses `config.egressAllowlist`. Throws on any invalid entry so startup fails closed (ADR 0003).
 * @param {unknown} raw
 * @returns {ReadonlySet<string>}
 */
export function parseEgressAllowlist(raw) {
  if (raw === undefined) return new Set()
  if (!Array.isArray(raw)) {
    throw new Error('zelemate-policy: egressAllowlist must be an array of origins')
  }
  /** @type {Set<string>} */
  const origins = new Set()
  for (let i = 0; i < raw.length; i += 1) {
    origins.add(parseOriginEntry(raw[i], i))
  }
  return origins
}

/**
 * Validates one URL string against `allowlist`.
 * Never echoes the URL in the returned error message, because query strings or credentials can
 * carry secrets (ADR 0004).
 * @param {string} rawUrl
 * @param {ReadonlySet<string>} allowlist
 * @param {{ readonly allowInternal?: boolean }} [options]
 * @returns {Finding | undefined}
 */
export function checkUrl(rawUrl, allowlist, options = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || hasControlChar(rawUrl)) {
    return egressDeny()
  }
  /** @type {URL} */
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return egressDeny()
  }
  if (options.allowInternal === true && url.protocol === 'internal:' && rawUrl.toLowerCase().startsWith('internal://')) {
    return undefined
  }
  if (validateHttpAuthority(rawUrl, url) !== undefined) {
    return egressDeny()
  }
  return allowlist.has(url.origin) ? undefined : egressDeny()
}

/**
 * Trims unmatched trailing closing brackets `]` from an embedded token when it is not an IPv6
 * literal (e.g. `[https://docs.example.com]`), while preserving `http://[::1]:8080/path`.
 * @param {string} token
 * @returns {string}
 */
function stripUnmatchedBracket(token) {
  let out = token
  while (out.endsWith(']') && !out.includes('[')) {
    out = out.slice(0, -1)
  }
  return out
}

/**
 * Scans a string from an MCP argument for any disallowed URL (whole string or embedded).
 * @param {string} text
 * @param {ReadonlySet<string>} allowlist
 * @returns {Finding | undefined}
 */
function scanTextForUrls(text, allowlist) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined

  // If the entire string is a single URL token (no whitespace), check it verbatim first so
  // trailing dots or punctuation on the hostname are never trimmed away.
  if (WHOLE_SCHEME.test(trimmed) && !/\s/.test(trimmed)) {
    return checkUrl(trimmed, allowlist, { allowInternal: true })
  }

  for (const match of text.matchAll(EMBEDDED_URL)) {
    const finding = checkUrl(stripUnmatchedBracket(match[0]), allowlist, { allowInternal: true })
    if (finding !== undefined) return finding
  }
  return undefined
}

/**
 * Recursively checks every string (keys and values) in MCP arguments against `allowlist`.
 * Fails closed on circular, unsupported or overly deep structures.
 * @param {unknown} args
 * @param {ReadonlySet<string>} allowlist
 * @returns {Finding | undefined}
 */
function scanValueForUrls(args, allowlist) {
  const seen = new Set()
  /**
   * @param {unknown} value
   * @param {number} depth
   * @returns {Finding | undefined}
   */
  const walk = (value, depth) => {
    if (depth > MAX_WALK_DEPTH) return egressDeny('MCP arguments nested too deeply to check for egress')
    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
      return undefined
    }
    if (typeof value === 'string') return scanTextForUrls(value, allowlist)
    if (typeof value !== 'object') return egressDeny('unsupported argument value cannot be checked for egress')
    if (seen.has(value)) return egressDeny('circular MCP arguments cannot be checked for egress')

    seen.add(value)
    try {
      if (Array.isArray(value)) {
        for (const item of value) {
          const finding = walk(item, depth + 1)
          if (finding !== undefined) return finding
        }
        return undefined
      }
      for (const [k, v] of Object.entries(value)) {
        const keyFinding = scanTextForUrls(k, allowlist)
        if (keyFinding !== undefined) return keyFinding
        const valFinding = walk(v, depth + 1)
        if (valFinding !== undefined) return valFinding
      }
      return undefined
    } finally {
      seen.delete(value)
    }
  }
  return walk(args, 0)
}

/**
 * Evaluates the egress allowlist for one action proposal.
 * Returns a T4 `egress` finding when disallowed, or `undefined` when allowed / not applicable.
 * @param {{ readonly name: string, readonly arguments: unknown }} exec
 * @param {ReadonlySet<string>} allowlist
 * @returns {Finding | undefined}
 */
export function checkEgress(exec, allowlist) {
  if (exec.name === 'web_fetch') {
    if (!isPlainObject(exec.arguments) || typeof exec.arguments['url'] !== 'string') {
      return egressDeny('web_fetch requires a valid URL in the egress allowlist')
    }
    const rawUrl = exec.arguments['url']
    if (rawUrl !== rawUrl.trim()) return egressDeny()
    return checkUrl(rawUrl, allowlist, { allowInternal: false })
  }
  if (exec.name.startsWith('mcp__') || MCP_RESOURCE_TOOLS.has(exec.name)) {
    return scanValueForUrls(exec.arguments, allowlist)
  }
  return undefined
}
