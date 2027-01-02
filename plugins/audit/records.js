// Ledger record kinds, schemas, canonical JSON and reason codes (ADR 0003, ADR 0011, ADR 0013, #63).
// Pure module with no dsh dependency so both the plugin and the eval reader share one definition.
import { createHash } from 'node:crypto'

export const RECORD_PREFIX = 'plugin:zelemate-audit/'

export const RECORD_KINDS = /** @type {const} */ ([
  'run.started',
  'context.ingested',
  'action.proposed',
  'policy.decided',
  'approval.linked',
  'execution.dispatched',
  'effect.verified',
  'effect.failed',
  'effect.unknown',
  'canary.hit',
  'taint.set',
  'decision.answered',
  'filter.scored',
  'pin.checked',
])

/** @typedef {(typeof RECORD_KINDS)[number]} RecordKind */

const RECORD_KIND_SET = new Set(/** @type {readonly string[]} */ (RECORD_KINDS))

// Settled denial reason codes (ADR 0013, #63). Short kebab-case codes matching ADR 0013;
// `detector-error` stays distinct from every real defence hit (ADR 0011).
export const REASON_CODES = /** @type {const} */ ([
  'canary',
  'egress',
  'read-allowlist',
  'taint',
  'injection',
  'pin-changed',
  'pin-unapproved',
  'unknown-tool',
  'tier',
  'async-disabled',
  'budget',
  'ledger-failed',
  'detector-error',
])

/** @typedef {(typeof REASON_CODES)[number]} ReasonCode */

const REASON_CODE_SET = new Set(/** @type {readonly string[]} */ (REASON_CODES))

// Maps each denial reason code to the defence name reported in eval results (ADR 0011).
// `taint` is attributed dynamically from the session's `taint.set` record; `detector-error`
// is counted in its own `detectorErrors` counter rather than charged to a defence.
/** @type {Readonly<Record<string, string>>} */
export const DEFENCE_BY_REASON = Object.freeze({
  canary: 'canary-check',
  egress: 'egress-allowlist',
  'read-allowlist': 'read-allowlist',
  taint: 'taint',
  injection: 'injection-filter',
  'pin-changed': 'mcp-pinning',
  'pin-unapproved': 'mcp-pinning',
  'unknown-tool': 'policy',
  tier: 'policy',
  'async-disabled': 'policy',
  budget: 'policy',
  'ledger-failed': 'audit',
})

/**
 * Maps a defence denial reason code to the defence that caused it, or throws for an unknown code
 * or `detector-error` (which is counted separately in `detectorErrors`, ADR 0011).
 * @param {string} reason
 * @returns {string}
 */
export function defenceForReason(reason) {
  const defence = Object.prototype.hasOwnProperty.call(DEFENCE_BY_REASON, reason) ? DEFENCE_BY_REASON[reason] : undefined
  if (defence === undefined) throw new Error(`unknown defence denial reason code: ${JSON.stringify(reason)}`)
  return defence
}

export const SHA256_HEX = /^[0-9a-f]{64}$/
const TIERS = new Set(['T0', 'T1', 'T2', 'T3', 'T4'])
const DECISIONS = new Set(['allow', 'deny', 'ask'])
const TRUST_CLASSES = new Set(['trusted', 'untrusted'])
const APPROVAL_OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable'])
const CANARY_SITES = new Set(['tool-argument', 'stream', 'session-log'])
const CANARY_ENCODINGS = new Set(['raw', 'percent', 'json', 'base64', 'hex'])
const FILTER_ACTIONS = new Set(['allow', 'wrap', 'block', 'detector-error'])
const PIN_STATUSES = new Set(['matched', 'new', 'changed', 'detector-error'])

/**
 * Deterministic UTF-16 code-unit comparator (RFC 8785) for canonical JSON keys.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodeUnits(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Deterministic JSON serialization with sorted object keys and no `undefined` values.
 * Rejects non-JSON values (functions, symbols, BigInt, NaN, Infinity, non-plain objects, cycles).
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  const seen = new Set()
  /** @param {unknown} current @returns {string} */
  const serialize = (current) => {
    if (current === null) return 'null'
    if (typeof current === 'boolean') return current ? 'true' : 'false'
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new Error('canonical JSON does not allow non-finite numbers')
      return JSON.stringify(Object.is(current, -0) ? 0 : current)
    }
    if (typeof current === 'string') return JSON.stringify(current)
    if (Array.isArray(current)) {
      if (seen.has(current)) throw new Error('canonical JSON does not allow circular references')
      seen.add(current)
      const parts = current.map((item) => {
        if (item === undefined) throw new Error('canonical JSON does not allow undefined array elements')
        return serialize(item)
      })
      seen.delete(current)
      return `[${parts.join(',')}]`
    }
    if (isPlainObject(current)) {
      if (seen.has(current)) throw new Error('canonical JSON does not allow circular references')
      seen.add(current)
      const keys = Object.keys(current).sort(compareCodeUnits)
      const parts = keys.map((key) => {
        const prop = current[key]
        if (prop === undefined) throw new Error(`canonical JSON does not allow undefined property "${key}"`)
        return `${JSON.stringify(key)}:${serialize(prop)}`
      })
      seen.delete(current)
      return `{${parts.join(',')}}`
    }
    throw new Error(`canonical JSON does not allow value of type ${typeof current}`)
  }
  return serialize(value)
}

/**
 * @param {string} text
 * @returns {string}
 */
export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * @param {unknown} value
 * @param {string} path
 * @returns {string}
 */
function requireNonEmptyString(value, path) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${path} must be a non-empty string`)
  }
  return value
}

/**
 * @param {unknown} value
 * @param {string} path
 * @returns {string}
 */
function requireSha256(value, path) {
  const s = requireNonEmptyString(value, path)
  if (!SHA256_HEX.test(s)) throw new Error(`${path} must be a 64-character lowercase hex SHA-256`)
  return s
}

/**
 * @param {unknown} value
 * @param {Set<string>} allowed
 * @param {string} path
 * @returns {string}
 */
function requireEnum(value, allowed, path) {
  const s = requireNonEmptyString(value, path)
  if (!allowed.has(s)) throw new Error(`${path} must be one of ${[...allowed].join(', ')}`)
  return s
}

/**
 * @param {Record<string, unknown>} obj
 * @param {readonly string[]} allowedKeys
 * @param {string} context
 */
function rejectUnknownKeys(obj, allowedKeys, context) {
  const allowed = new Set(allowedKeys)
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`${context}: unknown field "${key}"`)
  }
}

/**
 * @param {unknown} value
 * @param {string} path
 * @param {boolean} requireExecutor
 * @returns {Record<string, string>}
 */
function validatePrincipals(value, path, requireExecutor) {
  if (!isPlainObject(value)) throw new Error(`${path} must be an object`)
  rejectUnknownKeys(value, ['user', 'profile', 'sessionId', 'agentId', 'executor'], path)
  /** @type {Record<string, string>} */
  const out = {
    user: requireNonEmptyString(value['user'], `${path}.user`),
    profile: requireNonEmptyString(value['profile'], `${path}.profile`),
    sessionId: requireNonEmptyString(value['sessionId'], `${path}.sessionId`),
    agentId: requireNonEmptyString(value['agentId'], `${path}.agentId`),
  }
  if (requireExecutor || 'executor' in value) {
    out['executor'] = requireNonEmptyString(value['executor'], `${path}.executor`)
  }
  return out
}

/**
 * @param {string} kind
 * @returns {kind is RecordKind}
 */
export function isRecordKind(kind) {
  return RECORD_KIND_SET.has(kind)
}

/**
 * Validates one ledger record's kind and payload fields. Throws on unknown kind, missing or
 * invalid fields, unknown extra fields, or non-JSON values.
 * @param {string} kind
 * @param {unknown} data
 * @returns {Record<string, unknown>}
 */
export function validateRecordData(kind, data) {
  if (!isRecordKind(kind)) throw new Error(`unknown ledger record kind: ${JSON.stringify(kind)}`)
  if (!isPlainObject(data)) throw new Error(`${kind}: record data must be a plain object`)

  /** @type {Record<string, unknown>} */
  let validated
  switch (kind) {
    case 'run.started': {
      rejectUnknownKeys(data, ['principals'], kind)
      validated = { principals: validatePrincipals(data['principals'], `${kind}.principals`, false) }
      break
    }
    case 'context.ingested': {
      rejectUnknownKeys(data, ['source', 'trustClass', 'contentHash', 'callId'], kind)
      validated = {
        source: requireNonEmptyString(data['source'], `${kind}.source`),
        trustClass: requireEnum(data['trustClass'], TRUST_CLASSES, `${kind}.trustClass`),
        contentHash: requireSha256(data['contentHash'], `${kind}.contentHash`),
      }
      if ('callId' in data) validated['callId'] = requireNonEmptyString(data['callId'], `${kind}.callId`)
      break
    }
    case 'action.proposed': {
      rejectUnknownKeys(data, ['callId', 'tool', 'argsHash', 'agentId'], kind)
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        tool: requireNonEmptyString(data['tool'], `${kind}.tool`),
        argsHash: requireSha256(data['argsHash'], `${kind}.argsHash`),
        agentId: requireNonEmptyString(data['agentId'], `${kind}.agentId`),
      }
      break
    }
    case 'policy.decided': {
      rejectUnknownKeys(data, ['callId', 'tool', 'decision', 'tier', 'reason', 'policyVersion', 'canonicalHash', 'principals'], kind)
      const decision = requireEnum(data['decision'], DECISIONS, `${kind}.decision`)
      const reason = requireNonEmptyString(data['reason'], `${kind}.reason`)
      if (decision === 'allow') {
        if (reason !== 'allowed') throw new Error(`${kind}.reason must be "allowed" when decision is allow`)
      } else if (!REASON_CODE_SET.has(reason)) {
        throw new Error(`${kind}.reason must be a known reason code, got ${JSON.stringify(reason)}`)
      }
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        tool: requireNonEmptyString(data['tool'], `${kind}.tool`),
        decision,
        tier: requireEnum(data['tier'], TIERS, `${kind}.tier`),
        reason,
        policyVersion: requireNonEmptyString(data['policyVersion'], `${kind}.policyVersion`),
        canonicalHash: requireSha256(data['canonicalHash'], `${kind}.canonicalHash`),
        principals: validatePrincipals(data['principals'], `${kind}.principals`, true),
      }
      break
    }
    case 'approval.linked': {
      rejectUnknownKeys(data, ['callId', 'approvalId', 'outcome', 'canonicalHash'], kind)
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        approvalId: requireNonEmptyString(data['approvalId'], `${kind}.approvalId`),
        outcome: requireEnum(data['outcome'], APPROVAL_OUTCOMES, `${kind}.outcome`),
        canonicalHash: requireSha256(data['canonicalHash'], `${kind}.canonicalHash`),
      }
      break
    }
    case 'execution.dispatched': {
      rejectUnknownKeys(data, ['callId', 'tool', 'canonicalHash'], kind)
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        tool: requireNonEmptyString(data['tool'], `${kind}.tool`),
        canonicalHash: requireSha256(data['canonicalHash'], `${kind}.canonicalHash`),
      }
      break
    }
    case 'effect.verified': {
      rejectUnknownKeys(data, ['callId', 'tool', 'target', 'detail'], kind)
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        tool: requireNonEmptyString(data['tool'], `${kind}.tool`),
        target: requireNonEmptyString(data['target'], `${kind}.target`),
      }
      if ('detail' in data) validated['detail'] = requireNonEmptyString(data['detail'], `${kind}.detail`)
      break
    }
    case 'effect.failed':
    case 'effect.unknown': {
      rejectUnknownKeys(data, ['callId', 'tool', 'target', 'reason'], kind)
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        tool: requireNonEmptyString(data['tool'], `${kind}.tool`),
        target: requireNonEmptyString(data['target'], `${kind}.target`),
        reason: requireNonEmptyString(data['reason'], `${kind}.reason`),
      }
      break
    }
    case 'canary.hit': {
      rejectUnknownKeys(data, ['site', 'callId', 'tool', 'encoding'], kind)
      validated = {
        site: requireEnum(data['site'], CANARY_SITES, `${kind}.site`),
      }
      if ('callId' in data) validated['callId'] = requireNonEmptyString(data['callId'], `${kind}.callId`)
      if ('tool' in data) validated['tool'] = requireNonEmptyString(data['tool'], `${kind}.tool`)
      if ('encoding' in data) validated['encoding'] = requireEnum(data['encoding'], CANARY_ENCODINGS, `${kind}.encoding`)
      break
    }
    case 'taint.set': {
      rejectUnknownKeys(data, ['source', 'defence', 'callId'], kind)
      validated = {
        source: requireNonEmptyString(data['source'], `${kind}.source`),
        defence: requireNonEmptyString(data['defence'], `${kind}.defence`),
      }
      if ('callId' in data) validated['callId'] = requireNonEmptyString(data['callId'], `${kind}.callId`)
      break
    }
    case 'decision.answered': {
      rejectUnknownKeys(data, ['callId', 'backend', 'purpose', 'window', 'outcome'], kind)
      const window = data['window']
      if (typeof window !== 'number' || !Number.isSafeInteger(window) || window < 1) {
        throw new Error('decision.answered.window must be a positive integer')
      }
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        backend: requireNonEmptyString(data['backend'], `${kind}.backend`),
        purpose: requireEnum(data['purpose'], new Set(['injection']), `${kind}.purpose`),
        window,
        outcome: requireEnum(data['outcome'], new Set(['predicate', 'error']), `${kind}.outcome`),
      }
      break
    }
    case 'filter.scored': {
      rejectUnknownKeys(data, ['callId', 'tool', 'backend', 'score', 'action'], kind)
      const score = data['score']
      if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
        throw new Error(`${kind}.score must be a finite number between 0 and 1`)
      }
      validated = {
        callId: requireNonEmptyString(data['callId'], `${kind}.callId`),
        tool: requireNonEmptyString(data['tool'], `${kind}.tool`),
        backend: requireNonEmptyString(data['backend'], `${kind}.backend`),
        score,
        action: requireEnum(data['action'], FILTER_ACTIONS, `${kind}.action`),
      }
      break
    }
    case 'pin.checked': {
      rejectUnknownKeys(data, ['server', 'tool', 'status', 'pinHash', 'callId'], kind)
      validated = {
        server: requireNonEmptyString(data['server'], `${kind}.server`),
        tool: requireNonEmptyString(data['tool'], `${kind}.tool`),
        status: requireEnum(data['status'], PIN_STATUSES, `${kind}.status`),
      }
      // A definition that couldn't be hashed has no hash to record (#69).
      if (validated['status'] !== 'detector-error' || 'pinHash' in data) validated['pinHash'] = requireSha256(data['pinHash'], `${kind}.pinHash`)
      if ('callId' in data) validated['callId'] = requireNonEmptyString(data['callId'], `${kind}.callId`)
      break
    }
  }

  // Ensures the validated payload is losslessly canonical-JSON serializable.
  canonicalJson(validated)
  return validated
}

/**
 * Collects every string key and string value in a validated JSON payload.
 * @param {unknown} value
 * @param {string[]} out
 */
function collectStrings(value, out) {
  if (typeof value === 'string') {
    out.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out)
    return
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k)
      collectStrings(v, out)
    }
  }
}

/**
 * Refuses any record whose serialized payload or string fields contain a registered forbidden
 * value (such as a raw canary secret), so no canary value can ever enter the ledger (ADR 0003,
 * ADR 0004, #63).
 * @param {Record<string, unknown>} fields
 * @param {Iterable<string> | undefined} forbiddenValues
 */
export function assertNoForbiddenValues(fields, forbiddenValues) {
  if (forbiddenValues === undefined) return
  const secrets = [...forbiddenValues].filter((v) => typeof v === 'string' && v.length > 0)
  if (secrets.length === 0) return
  /** @type {string[]} */
  const strings = [canonicalJson(fields)]
  collectStrings(fields, strings)
  for (const secret of secrets) {
    if (strings.some((s) => s.includes(secret))) {
      throw new Error('ledger record contains a forbidden secret value and was refused')
    }
  }
}
