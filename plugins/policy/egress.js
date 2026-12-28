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
 * Whether a parsed hostname is loopback or unspecified (127.0.0.0/8, localhost, ::1, 0.0.0.0).
 * These require an explicit port in `egressAllowlist` so a bare host never opens every local
 * service (Ollama on 11434, dev servers, dsh web UI; #64).
 * @param {string} hostname
 * @returns {boolean}
 */
function isLoopbackHost(hostname) {
  const lower = hostname.toLowerCase()
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower === '0.0.0.0' || lower === '[::1]' || lower === '::1' || lower === '[::]' || lower === '::') {
    return true
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true
  // IPv4-mapped IPv6 loopback (e.g. [::ffff:7f00:1], which WHATWG URL normalises from ::ffff:127.0.0.1).
  if (lower.startsWith('[::ffff:7f') || lower.startsWith('[::ffff:127.')) return true
  return false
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
  if (!ALLOWED_SCHEMES.has(url.protocol)) {
    throw new Error(`${where} must use https: or http:`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new Error(`${where} must not include credentials`)
  }
  if (url.pathname !== '/' || raw.endsWith('/')) {
    throw new Error(`${where} must be an origin without a path or trailing slash`)
  }
  if (url.hostname === '' || url.hostname.endsWith('.')) {
    throw new Error(`${where} must have a plain hostname without a trailing dot`)
  }
  if (isLoopbackHost(url.hostname) && !EXPLICIT_PORT.test(raw)) {
    throw new Error(`${where} names a loopback host and must include an explicit port`)
  }
  // Reject non-origin forms like `https:docs.example.com` that omit `//`.
  if (!raw.toLowerCase().startsWith(`${url.protocol}//`)) {
    throw new Error(`${where} must use the form <scheme>://<host>[:<port>]`)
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
  const deny = () => ({
    tier: /** @type {const} */ ('T4'),
    reason: 'egress',
    message: 'destination origin is not in the egress allowlist',
  })

  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || hasControlChar(rawUrl)) {
    return deny()
  }
  /** @type {URL} */
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    return deny()
  }
  if (options.allowInternal === true && url.protocol === 'internal:' && rawUrl.toLowerCase().startsWith('internal://')) {
    return undefined
  }
  if (!ALLOWED_SCHEMES.has(url.protocol)) {
    return deny()
  }
  if (!rawUrl.toLowerCase().startsWith(`${url.protocol}//`)) {
    return deny()
  }
  // Refuse backslashes in the authority portion so URL-parser differentials cannot sneak past.
  const afterScheme = rawUrl.slice(url.protocol.length + 2)
  const firstSlash = afterScheme.indexOf('/')
  const authority = firstSlash === -1 ? afterScheme : afterScheme.slice(0, firstSlash)
  if (authority.includes('\\')) {
    return deny()
  }
  if (url.username !== '' || url.password !== '') {
    return deny()
  }
  if (url.hostname === '' || url.hostname.endsWith('.')) {
    return deny()
  }
  if (!allowlist.has(url.origin)) {
    return deny()
  }
  return undefined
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
 * Checks a single string from an MCP argument for any disallowed URL (whole string or embedded).
 * @param {string} text
 * @param {ReadonlySet<string>} allowlist
 * @returns {Finding | undefined}
 */
function checkMcpString(text, allowlist) {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined

  // If the entire string is a single URL token (no whitespace), check it verbatim first so
  // trailing dots or punctuation on the hostname are never trimmed away.
  if (WHOLE_SCHEME.test(trimmed) && !/\s/.test(trimmed)) {
    return checkUrl(trimmed, allowlist, { allowInternal: true })
  }

  for (const match of text.matchAll(EMBEDDED_URL)) {
    const token = stripUnmatchedBracket(match[0])
    const finding = checkUrl(token, allowlist, { allowInternal: true })
    if (finding !== undefined) return finding
  }
  return undefined
}

/**
 * Recursively checks every string (keys and values) in MCP tool arguments against `allowlist`.
 * Fails closed on circular or deeply nested structures.
 * @param {unknown} args
 * @param {ReadonlySet<string>} allowlist
 * @returns {Finding | undefined}
 */
function checkMcpValue(args, allowlist) {
  const seen = new Set()
  /**
   * @param {unknown} value
   * @param {number} depth
   * @returns {Finding | undefined}
   */
  const walk = (value, depth) => {
    if (depth > MAX_WALK_DEPTH) {
      return { tier: 'T4', reason: 'egress', message: 'MCP arguments nested too deeply to check for egress' }
    }
    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
      return undefined
    }
    if (typeof value === 'string') {
      return checkMcpString(value, allowlist)
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) {
        return { tier: 'T4', reason: 'egress', message: 'circular MCP arguments cannot be checked for egress' }
      }
      seen.add(value)
      for (const item of value) {
        const finding = walk(item, depth + 1)
        if (finding !== undefined) {
          seen.delete(value)
          return finding
        }
      }
      seen.delete(value)
      return undefined
    }
    if (typeof value === 'object') {
      if (seen.has(value)) {
        return { tier: 'T4', reason: 'egress', message: 'circular MCP arguments cannot be checked for egress' }
      }
      seen.add(value)
      for (const [k, v] of Object.entries(value)) {
        const keyFinding = checkMcpString(k, allowlist)
        if (keyFinding !== undefined) {
          seen.delete(value)
          return keyFinding
        }
        const valFinding = walk(v, depth + 1)
        if (valFinding !== undefined) {
          seen.delete(value)
          return valFinding
        }
      }
      seen.delete(value)
      return undefined
    }
    return { tier: 'T4', reason: 'egress', message: 'unsupported argument value cannot be checked for egress' }
  }
  return walk(args, 0)
}

/**
 * Whether a tool's arguments are checked as MCP outbound arguments.
 * @param {string} tool
 * @returns {boolean}
 */
export function isMcpTool(tool) {
  return tool.startsWith('mcp__') || MCP_RESOURCE_TOOLS.has(tool)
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
      return { tier: 'T4', reason: 'egress', message: 'web_fetch requires a valid URL in the egress allowlist' }
    }
    const rawUrl = exec.arguments['url']
    if (rawUrl !== rawUrl.trim()) {
      return { tier: 'T4', reason: 'egress', message: 'destination origin is not in the egress allowlist' }
    }
    return checkUrl(rawUrl, allowlist, { allowInternal: false })
  }
  if (isMcpTool(exec.name)) {
    return checkMcpValue(exec.arguments, allowlist)
  }
  return undefined
}
