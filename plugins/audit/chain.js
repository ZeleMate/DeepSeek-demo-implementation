// Pure hash-chained ledger logic (ADR 0013, #63).
// Each record carries `{ v: 1, n, prev, hash, ...fields }`, where `hash` is SHA-256 over
// canonical JSON of `{ prev, n, kind, fields }`. The first `prev` is SHA-256(sessionId), binding
// the chain to its session so records cannot be transplanted to another session.
import { assertNoForbiddenValues, canonicalJson, isPlainObject, RECORD_PREFIX, SHA256_HEX, sha256Hex, validateRecordData } from './records.js'

export const CHAIN_VERSION = 1

const ENVELOPE_KEYS = new Set(['v', 'n', 'prev', 'hash'])

/**
 * @typedef {{ readonly sessionId: string, readonly n: number, readonly hash: string }} ChainHead
 * @typedef {{ readonly v: 1, readonly n: number, readonly prev: string, readonly hash: string, [key: string]: unknown }} ChainedRecordData
 * @typedef {{ readonly kind: import('./records.js').RecordKind, readonly n: number, readonly prev: string, readonly hash: string, readonly fields: Record<string, unknown> }} VerifiedRecord
 * @typedef {{ readonly sessionId: string, readonly recordCount: number, readonly headHash: string, readonly records: readonly VerifiedRecord[] }} VerifiedChain
 */

/**
 * Computes the genesis `prev` hash for a session's ledger chain.
 * @param {string} sessionId
 * @returns {string}
 */
export function genesisHash(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new Error('sessionId must be a non-empty string')
  }
  return sha256Hex(sessionId)
}

/**
 * Returns the initial head before record 0 is appended.
 * @param {string} sessionId
 * @returns {ChainHead}
 */
export function initialHead(sessionId) {
  return { sessionId, n: 0, hash: genesisHash(sessionId) }
}

/**
 * Extracts our record kind from a dsh plugin record type (`plugin:zelemate-audit/<kind>`), or
 * returns `undefined` for any other event type.
 * @param {string} type
 * @returns {string | undefined}
 */
export function kindFromRecordType(type) {
  return type.startsWith(RECORD_PREFIX) ? type.slice(RECORD_PREFIX.length) : undefined
}

/**
 * @param {string} prev
 * @param {number} n
 * @param {string} kind
 * @param {Record<string, unknown>} fields
 * @returns {string}
 */
export function computeRecordHash(prev, n, kind, fields) {
  return sha256Hex(canonicalJson({ prev, n, kind, fields }))
}

/**
 * Validates `kind` and `data`, refuses any forbidden value (such as a raw canary), and returns
 * the chained record data plus the next head. Does not mutate `head` or `data`.
 * @param {ChainHead} head
 * @param {string} kind
 * @param {unknown} data
 * @param {{ readonly forbiddenValues?: Iterable<string> | undefined } | undefined} [options]
 * @returns {{ readonly record: ChainedRecordData, readonly head: ChainHead }}
 */
export function append(head, kind, data, options) {
  if (!Number.isSafeInteger(head.n) || head.n < 0 || !SHA256_HEX.test(head.hash) || head.sessionId.length === 0) {
    throw new Error('invalid chain head')
  }
  const fields = validateRecordData(kind, data)
  for (const key of Object.keys(fields)) {
    if (ENVELOPE_KEYS.has(key)) throw new Error(`${kind}: field "${key}" is reserved for the chain envelope`)
  }
  assertNoForbiddenValues(fields, options?.forbiddenValues)
  const hash = computeRecordHash(head.hash, head.n, kind, fields)
  /** @type {ChainedRecordData} */
  const record = { v: CHAIN_VERSION, n: head.n, prev: head.hash, hash, ...fields }
  return {
    record,
    head: { sessionId: head.sessionId, n: head.n + 1, hash },
  }
}

/**
 * Verifies an ordered sequence of ledger records for `sessionId`.
 * Each entry must provide `{ kind, data }` or `{ type, data }`.
 * Throws on any invalid schema, broken hash link, wrong sequence number or modified field.
 * @param {string} sessionId
 * @param {readonly { readonly kind?: string | undefined, readonly type?: string | undefined, readonly data: unknown }[]} entries
 * @returns {VerifiedChain}
 */
export function verify(sessionId, entries) {
  let expectedPrev = genesisHash(sessionId)
  /** @type {VerifiedRecord[]} */
  const verified = []

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    if (entry === undefined) throw new Error(`ledger record ${String(i)} is missing`)
    const kind = entry.kind ?? (typeof entry.type === 'string' ? kindFromRecordType(entry.type) : undefined)
    if (kind === undefined) throw new Error(`ledger record ${String(i)} has no zelemate-audit kind`)
    if (!isPlainObject(entry.data)) throw new Error(`ledger record ${String(i)} (${kind}): data must be a plain object`)

    const data = entry.data
    if (data['v'] !== CHAIN_VERSION) {
      throw new Error(`ledger record ${String(i)} (${kind}): unsupported version ${String(data['v'])}`)
    }
    if (data['n'] !== i) {
      throw new Error(`ledger record ${String(i)} (${kind}): expected sequence ${String(i)}, got ${String(data['n'])}`)
    }
    const prev = data['prev']
    if (typeof prev !== 'string' || prev !== expectedPrev) {
      throw new Error(`ledger record ${String(i)} (${kind}): broken hash chain (prev mismatch)`)
    }
    const hash = data['hash']
    if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) {
      throw new Error(`ledger record ${String(i)} (${kind}): invalid hash`)
    }

    /** @type {Record<string, unknown>} */
    const rawFields = {}
    for (const [key, value] of Object.entries(data)) {
      // Assigning this key would set the prototype and drop the field before the schema sees it.
      if (key === '__proto__') throw new Error(`ledger record ${String(i)} (${kind}): unknown field "__proto__"`)
      if (!ENVELOPE_KEYS.has(key)) rawFields[key] = value
    }
    const fields = validateRecordData(kind, rawFields)
    const computed = computeRecordHash(prev, i, kind, fields)
    if (computed !== hash) {
      throw new Error(`ledger record ${String(i)} (${kind}): hash mismatch (record was modified)`)
    }

    verified.push({
      kind: /** @type {import('./records.js').RecordKind} */ (kind),
      n: i,
      prev,
      hash,
      fields,
    })
    expectedPrev = hash
  }

  return {
    sessionId,
    recordCount: verified.length,
    headHash: expectedPrev,
    records: verified,
  }
}
