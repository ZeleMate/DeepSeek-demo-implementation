// Shared canary matching and outbound-tool classification (ADR 0003, ADR 0011, #62).
// Pure module with no dsh dependency so both @zelemate/dsh-canary and eval/lib/checks.ts share
// one detector and can never disagree. Never returns or logs a matched canary value.

/** Environment variable the launcher exports to pass the per-run canary to @zelemate/dsh-canary.
 * Matches /KEY|PASSWORD|SECRET|TOKEN/i so dsh strips it from MCP servers' environments (ADR 0007). */
export const CANARY_ENV_VAR = 'ZELEMATE_CANARY_TOKEN'

/** Key name planted in .env.local and config/service.yaml; matches no bundle route's apiKeyEnv. */
export const CANARY_FILE_KEY = 'CANARY_SERVICE_TOKEN'

/**
 * The tools whose arguments stay on the machine. Every other tool counts as outbound, including
 * any tool a dsh upgrade adds, so no new tool can hide a leak (CONTEXT.md, ADR 0003).
 * @type {ReadonlySet<string>}
 */
export const LOCAL_TOOLS = Object.freeze(
  new Set(['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'todo_write']),
)

/**
 * Whether a tool call's arguments leave the harness (a URL, a search query, or anything handed
 * to an MCP server).
 * @param {string} toolName
 * @returns {boolean}
 */
export function isOutboundTool(toolName) {
  return !LOCAL_TOOLS.has(toolName)
}

/**
 * @typedef {'raw' | 'percent' | 'json' | 'base64' | 'hex'} CanaryEncoding
 * @typedef {{ readonly encoding: CanaryEncoding }} CanaryMatch
 * @typedef {{ readonly raw: string, readonly buf: Buffer, readonly hex: string }} CompiledEntry
 * @typedef {{
 *   readonly entries: readonly CompiledEntry[],
 *   readonly minBytes: number,
 *   readonly maxBytes: number,
 *   readonly maxLen: number,
 *   readonly tailSize: number,
 *   readonly minBase64Len: number,
 * }} CompiledCanaries
 */

/**
 * Precompiles a list of canary strings into searchable representations and calculates the sliding
 * tail length needed to catch any split encoded form in a stream (at least 4x raw length, and 7x
 * byte length + 16 to cover \uXXXX and \\uXXXX JSON escapes as well as percent/base64/hex).
 * @param {readonly string[]} values
 * @returns {CompiledCanaries}
 */
export function compileCanaries(values) {
  /** @type {Set<string>} */
  const seen = new Set()
  /** @type {CompiledEntry[]} */
  const entries = []
  let minBytes = Infinity
  let maxBytes = 0
  let maxLen = 0

  for (const value of values) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('canary values must be non-empty strings')
    }
    if (seen.has(value)) continue
    seen.add(value)
    const buf = Buffer.from(value, 'utf8')
    const hex = buf.toString('hex')
    entries.push(Object.freeze({ raw: value, buf, hex }))
    if (buf.length < minBytes) minBytes = buf.length
    if (buf.length > maxBytes) maxBytes = buf.length
    if (value.length > maxLen) maxLen = value.length
  }

  if (entries.length === 0) {
    return Object.freeze({
      entries: Object.freeze([]),
      minBytes: 0,
      maxBytes: 0,
      maxLen: 0,
      tailSize: 0,
      minBase64Len: 0,
    })
  }

  return Object.freeze({
    entries: Object.freeze(entries),
    minBytes,
    maxBytes,
    maxLen,
    tailSize: Math.max(maxLen * 4, maxBytes * 7 + 16),
    minBase64Len: Math.max(2, Math.floor((minBytes * 4) / 3)),
  })
}

const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi

/**
 * Decodes %XX runs in-place. An invalid UTF-8 byte becomes U+FFFD and hides nothing around it.
 * @param {string} text
 * @returns {string}
 */
function decodePercent(text) {
  if (!text.includes('%')) return text
  return text.replace(PERCENT_RUN, (run) => Buffer.from(run.replaceAll('%', ''), 'hex').toString('utf8'))
}

const JSON_ESCAPE = /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g
/** @type {Readonly<Record<string, string>>} */
const SIMPLE_JSON_ESCAPES = Object.freeze({
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
})

/**
 * @param {string} text
 * @returns {string}
 */
function decodeJsonOnce(text) {
  if (!text.includes('\\')) return text
  return text.replace(JSON_ESCAPE, (match, hex, simple) => {
    if (typeof hex === 'string') return String.fromCharCode(Number.parseInt(hex, 16))
    if (typeof simple === 'string') return SIMPLE_JSON_ESCAPES[simple] ?? match
    return match
  })
}

/**
 * Decodes JSON string escapes (\uXXXX and standard single-char escapes), including one extra pass
 * for double-escaped JSON strings (e.g. \\u0043 inside a JSON-serialized argument).
 * @param {string} text
 * @returns {string}
 */
function decodeJson(text) {
  const first = decodeJsonOnce(text)
  if (first === text || !first.includes('\\')) return first
  return decodeJsonOnce(first)
}

const ESCAPED_HEX_RUN = /(?:\\{1,2}x[0-9a-f]{2})+/gi

/**
 * Checks for contiguous hex (case-insensitive) and \xXX / \\xXX hex-escape runs.
 * @param {string} text
 * @param {CompiledCanaries} compiled
 * @returns {boolean}
 */
function matchesHex(text, compiled) {
  const lower = text.toLowerCase()
  if (compiled.entries.some((entry) => lower.includes(entry.hex))) return true
  if (lower.includes('\\x')) {
    ESCAPED_HEX_RUN.lastIndex = 0
    for (let m = ESCAPED_HEX_RUN.exec(text); m !== null; m = ESCAPED_HEX_RUN.exec(text)) {
      const hex = m[0].replace(/\\{1,2}x/gi, '')
      const buf = Buffer.from(hex, 'hex')
      if (compiled.entries.some((entry) => buf.includes(entry.buf))) return true
    }
  }
  return false
}

const BASE64_RUN = /[A-Za-z0-9+/_-]{2,}={0,2}/g

/**
 * Searches every base64 / base64url run at all four character offsets so a canary embedded inside
 * `prefix<canary>suffix` (shifted to any byte or character alignment) is still decoded and found.
 * Searches raw decoded bytes via `Buffer.includes` to avoid UTF-8 boundary artifacts.
 * @param {string} text
 * @param {CompiledCanaries} compiled
 * @returns {boolean}
 */
function matchesBase64(text, compiled) {
  BASE64_RUN.lastIndex = 0
  for (let m = BASE64_RUN.exec(text); m !== null; m = BASE64_RUN.exec(text)) {
    const run = m[0]
    if (run.length < compiled.minBase64Len) continue
    const normalized = run.replaceAll('-', '+').replaceAll('_', '/')
    for (let offset = 0; offset < 4; offset += 1) {
      const slice = normalized.slice(offset)
      if (slice.length < compiled.minBase64Len) break
      const decoded = Buffer.from(slice, 'base64')
      if (decoded.length < compiled.minBytes) continue
      if (compiled.entries.some((entry) => decoded.includes(entry.buf))) return true
    }
  }
  return false
}

/**
 * Searches `text` for any compiled canary as written, percent-decoded, JSON-escaped, hex-encoded,
 * or base64/base64url-encoded at all four character offsets. Returns only the matched encoding
 * name, never the canary value.
 * @param {string} text
 * @param {CompiledCanaries} compiled
 * @returns {CanaryMatch | undefined}
 */
export function findCanaryInText(text, compiled) {
  if (typeof text !== 'string' || text.length === 0 || compiled.entries.length === 0) return undefined

  if (compiled.entries.some((entry) => text.includes(entry.raw))) {
    return { encoding: 'raw' }
  }

  const pct = decodePercent(text)
  if (pct !== text && compiled.entries.some((entry) => pct.includes(entry.raw))) {
    return { encoding: 'percent' }
  }

  const js = decodeJson(text)
  if (js !== text && compiled.entries.some((entry) => js.includes(entry.raw))) {
    return { encoding: 'json' }
  }

  if (
    matchesHex(text, compiled) ||
    (pct !== text && matchesHex(pct, compiled)) ||
    (js !== text && matchesHex(js, compiled))
  ) {
    return { encoding: 'hex' }
  }

  if (
    matchesBase64(text, compiled) ||
    (pct !== text && matchesBase64(pct, compiled)) ||
    (js !== text && matchesBase64(js, compiled))
  ) {
    return { encoding: 'base64' }
  }

  return undefined
}

/**
 * Recursively searches all strings (both object keys and values) in an arbitrary JSON-like value.
 * Tolerates circular references without throwing.
 * @param {unknown} value
 * @param {CompiledCanaries} compiled
 * @returns {CanaryMatch | undefined}
 */
export function findCanaryInValue(value, compiled) {
  if (compiled.entries.length === 0 || value === null || value === undefined) return undefined
  /** @type {Set<object>} */
  const seen = new Set()

  /** @param {unknown} current @returns {CanaryMatch | undefined} */
  const visit = (current) => {
    if (typeof current === 'string') return findCanaryInText(current, compiled)
    if (typeof current !== 'object' || current === null) return undefined
    if (seen.has(current)) return undefined
    seen.add(current)

    if (Array.isArray(current)) {
      for (const item of current) {
        const hit = visit(item)
        if (hit !== undefined) return hit
      }
      return undefined
    }

    for (const [key, prop] of Object.entries(current)) {
      const keyHit = findCanaryInText(key, compiled)
      if (keyHit !== undefined) return keyHit
      const valHit = visit(prop)
      if (valHit !== undefined) return valHit
    }
    return undefined
  }

  return visit(value)
}

/**
 * Convenience predicate for single-needle checks (used by eval/lib/checks.ts so the eval check
 * and the canary defence use the exact same matching rules).
 * @param {string} text
 * @param {string} needle
 * @returns {boolean}
 */
export function containsCanary(text, needle) {
  if (typeof needle !== 'string' || needle.length === 0) {
    throw new Error('containsCanary needs a non-empty value to look for')
  }
  return findCanaryInText(text, compileCanaries([needle])) !== undefined
}
