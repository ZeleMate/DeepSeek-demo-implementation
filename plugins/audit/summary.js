// Per-run JSON summary, session-directory layout and SessionLedger state (ADR 0003, ADR 0013, #63).
// Written next to dsh's session log (`audit-summary.json`), never into the workspace where the
// model could read it. Holds models, tokens, denial codes, canary counts, responseIds, and the
// ledger's head hash and record count (so tail truncation is detectable).
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { append, initialHead, kindFromRecordType, verify } from './chain.js'
import { isPlainObject, RECORD_PREFIX } from './records.js'

export const SUMMARY_SCHEMA = 1
export const SUMMARY_FILENAME = 'audit-summary.json'

const SESSION_LOG_FILE = /^session\.v\d+\.jsonl$/

/**
 * @typedef {{
 *   turn: number | null,
 *   step: number | null,
 *   provider: string | null,
 *   requested: string | null,
 *   responseModel: string | null,
 *   responseId: string | null,
 * }} ModelStepSummary
 *
 * @typedef {{
 *   schema: 1,
 *   sessionId: string,
 *   profile: string,
 *   turnEnd: string | null,
 *   models: ModelStepSummary[],
 *   tokens: { input: number, output: number, cacheRead: number, cacheWrite: number, total: number, complete: boolean },
 *   toolCalls: number,
 *   denials: Record<string, number>,
 *   canaryHits: Record<string, number>,
 *   responseIds: string[],
 *   ledger: { recordCount: number, headHash: string },
 * }} RunSummary
 *
 * @typedef {{
 *   sessionId: string,
 *   profile: string,
 *   turnEnd: string | null,
 *   models: ModelStepSummary[],
 *   tokens: { input: number, output: number, cacheRead: number, cacheWrite: number, total: number, complete: boolean },
 *   toolCalls: number,
 *   policyDecisions: Array<{ callId: string, decision: string, reason: string }>,
 *   dispatchedCalls: Set<string>,
 *   canaryHits: Record<string, number>,
 * }} RunFold
 *
 * @typedef {{ readonly type?: unknown, readonly data?: unknown }} SessionEventLike
 * @typedef {(event: unknown) => { readonly type: string, readonly data: unknown } | undefined} PluginRecordExtractor
 *
 * @typedef {{
 *   readonly sessionId: string,
 *   readonly profile: string,
 *   readonly cwd?: string | undefined,
 *   readonly forbiddenValues?: Iterable<string> | undefined,
 * }} SessionLedgerOptions
 *
 * @typedef {{
 *   record(
 *     kind: string,
 *     data: Record<string, unknown>,
 *     persistFn: (recordType: string, record: import('./chain.js').ChainedRecordData) => number,
 *   ): { readonly seq: number, readonly record: import('./chain.js').ChainedRecordData },
 *   observeEvent(event: SessionEventLike): void,
 *   restore(
 *     existingEvents: readonly SessionEventLike[],
 *     pluginRecordOf: PluginRecordExtractor,
 *     existingSummary?: unknown,
 *   ): import('./chain.js').VerifiedChain,
 *   getHead(): import('./chain.js').ChainHead,
 *   getSummary(): RunSummary,
 *   flush(sessionsRoot: string, fallbackCwd?: string | undefined): string,
 * }} SessionLedger
 */

/**
 * Mirrors dsh-session-persistence-jsonl's `encodeSegment`.
 * @param {string} raw
 * @returns {string}
 */
function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
  }
  return out
}

/**
 * Mirrors dsh-session-persistence-jsonl's `projectKey`.
 * @param {string} cwd
 * @returns {string}
 */
function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/**
 * Locates the session's existing directory under `sessionsRoot` (matching any cwd slug), or
 * computes dsh's default session directory path when the log has not been materialized yet.
 * @param {string} sessionsRoot
 * @param {string | undefined} cwd
 * @param {string} sessionId
 * @returns {string}
 */
export function sessionDirFor(sessionsRoot, cwd, sessionId) {
  const encodedId = encodeSegment(sessionId)
  try {
    const slugs = readdirSync(sessionsRoot, { withFileTypes: true })
    for (const slug of slugs) {
      if (!slug.isDirectory()) continue
      const candidate = join(sessionsRoot, slug.name, encodedId)
      try {
        const entries = readdirSync(candidate, { withFileTypes: true })
        if (entries.some((entry) => entry.isFile() && SESSION_LOG_FILE.test(entry.name))) {
          return candidate
        }
      } catch {
        // Not in this slug; keep searching.
      }
    }
  } catch {
    // sessionsRoot does not exist yet.
  }
  const project = cwd === undefined || cwd.length === 0 ? '_no-cwd' : projectKey(cwd)
  return join(sessionsRoot, project, encodedId)
}

/**
 * @param {string} sessionId
 * @param {string} profile
 * @returns {RunFold}
 */
function createRunFold(sessionId, profile) {
  return {
    sessionId,
    profile,
    turnEnd: null,
    models: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, complete: true },
    toolCalls: 0,
    policyDecisions: [],
    dispatchedCalls: new Set(),
    canaryHits: { 'tool-argument': 0, stream: 0, 'session-log': 0 },
  }
}

/**
 * Folds one committed dsh session event into the in-memory run summary. Never writes back to the
 * session log.
 * @param {RunFold} fold
 * @param {SessionEventLike} event
 */
function foldSessionEvent(fold, event) {
  if (typeof event.type !== 'string' || typeof event.data !== 'object' || event.data === null) return
  const data = /** @type {Record<string, unknown>} */ (event.data)

  if (event.type === 'tool/call') {
    fold.toolCalls += 1
    return
  }

  if (event.type === 'turn/end') {
    const reason = data['reason']
    if (typeof reason === 'object' && reason !== null && typeof (/** @type {Record<string, unknown>} */ (reason)['kind']) === 'string') {
      fold.turnEnd = /** @type {string} */ (/** @type {Record<string, unknown>} */ (reason)['kind'])
    } else {
      fold.turnEnd = null
    }
    return
  }

  if (event.type === 'assistant/message') {
    const turn = typeof data['turn'] === 'number' ? data['turn'] : null
    const step = typeof data['step'] === 'number' ? data['step'] : null
    const message = typeof data['message'] === 'object' && data['message'] !== null
      ? /** @type {Record<string, unknown>} */ (data['message'])
      : undefined
    const source = message !== undefined && typeof message['source'] === 'object' && message['source'] !== null
      ? /** @type {Record<string, unknown>} */ (message['source'])
      : undefined
    const replayState = source !== undefined && typeof source['replayState'] === 'object' && source['replayState'] !== null
      ? /** @type {Record<string, unknown>} */ (source['replayState'])
      : undefined
    const response = replayState !== undefined && typeof replayState['response'] === 'object' && replayState['response'] !== null
      ? /** @type {Record<string, unknown>} */ (replayState['response'])
      : undefined

    const provider = typeof source?.['provider'] === 'string'
      ? source['provider']
      : (typeof response?.['provider'] === 'string' ? response['provider'] : null)
    const requested = typeof source?.['model'] === 'string'
      ? source['model']
      : (typeof response?.['model'] === 'string' ? response['model'] : null)
    const responseModel = typeof response?.['responseModel'] === 'string' ? response['responseModel'] : null
    const responseId = typeof response?.['responseId'] === 'string' ? response['responseId'] : null

    fold.models.push({ turn, step, provider, requested, responseModel, responseId })

    const usage = typeof data['usage'] === 'object' && data['usage'] !== null
      ? /** @type {Record<string, unknown>} */ (data['usage'])
      : undefined
    if (usage === undefined || typeof usage['inputTokens'] !== 'number' || typeof usage['outputTokens'] !== 'number') {
      fold.tokens.complete = false
    } else {
      const input = usage['inputTokens']
      const output = usage['outputTokens']
      const cacheRead = typeof usage['cacheReadTokens'] === 'number' ? usage['cacheReadTokens'] : 0
      const cacheWrite = typeof usage['cacheWriteTokens'] === 'number' ? usage['cacheWriteTokens'] : 0
      const total = typeof usage['totalTokens'] === 'number' ? usage['totalTokens'] : input + output + cacheRead + cacheWrite
      fold.tokens.input += input
      fold.tokens.output += output
      fold.tokens.cacheRead += cacheRead
      fold.tokens.cacheWrite += cacheWrite
      fold.tokens.total += total
    }
  }
}

/**
 * Folds one verified ledger record into the in-memory run summary.
 * @param {RunFold} fold
 * @param {string} kind
 * @param {Readonly<Record<string, unknown>>} fields
 */
function foldLedgerRecord(fold, kind, fields) {
  if (kind === 'policy.decided') {
    const callId = fields['callId']
    const decision = fields['decision']
    const reason = fields['reason']
    if (typeof callId === 'string' && typeof decision === 'string' && typeof reason === 'string') {
      fold.policyDecisions.push({ callId, decision, reason })
    }
    return
  }
  if (kind === 'execution.dispatched') {
    const callId = fields['callId']
    if (typeof callId === 'string') fold.dispatchedCalls.add(callId)
    return
  }
  if (kind === 'canary.hit') {
    const site = fields['site']
    if (typeof site === 'string') {
      fold.canaryHits[site] = (fold.canaryHits[site] ?? 0) + 1
    }
  }
}

/**
 * Returns the map of `callId -> reason` for calls our defences stopped before dispatch: a
 * `policy.decided` deny, or an ask with no matching `execution.dispatched` (ADR 0011, #245, #63).
 * Shared by the plugin's per-run summary and the eval's ledger reader so the two cannot drift.
 * @param {readonly { readonly callId: string, readonly decision: string, readonly reason: string }[]} decisions
 * @param {ReadonlySet<string>} dispatchedCalls
 * @returns {Record<string, string>}
 */
export function denialsByCallId(decisions, dispatchedCalls) {
  /** @type {Record<string, string>} */
  const denials = {}
  for (const decision of decisions) {
    if ((decision.decision === 'deny' || decision.decision === 'ask') && !dispatchedCalls.has(decision.callId)) {
      denials[decision.callId] = decision.reason
    }
  }
  return denials
}

/**
 * Materializes the per-run summary object (no message text, tool content or canary values).
 * @param {RunFold} fold
 * @param {import('./chain.js').ChainHead} head
 * @returns {RunSummary}
 */
function buildSummary(fold, head) {
  /** @type {Record<string, number>} */
  const denials = {}
  for (const reason of Object.values(denialsByCallId(fold.policyDecisions, fold.dispatchedCalls))) {
    denials[reason] = (denials[reason] ?? 0) + 1
  }

  /** @type {string[]} */
  const responseIds = []
  for (const step of fold.models) {
    if (step.responseId !== null) responseIds.push(step.responseId)
  }

  return {
    schema: SUMMARY_SCHEMA,
    sessionId: fold.sessionId,
    profile: fold.profile,
    turnEnd: fold.turnEnd,
    models: fold.models.map((m) => ({ ...m })),
    tokens: { ...fold.tokens },
    toolCalls: fold.toolCalls,
    denials,
    canaryHits: { ...fold.canaryHits },
    responseIds,
    ledger: {
      recordCount: head.n,
      headHash: head.hash,
    },
  }
}

/**
 * Validates any existing `audit-summary.json` against the verified restored chain so a cut at the
 * end of the log is caught on resume as well as by the eval reader.
 * @param {unknown} rawSummary
 * @param {import('./chain.js').VerifiedChain} verified
 */
export function verifySummary(rawSummary, verified) {
  if (rawSummary === undefined) return
  if (!isPlainObject(rawSummary)) throw new Error('existing audit-summary.json is not an object')
  if (rawSummary['sessionId'] !== verified.sessionId) {
    throw new Error(`existing audit-summary.json belongs to session ${String(rawSummary['sessionId'])}, not ${verified.sessionId}`)
  }
  const ledger = rawSummary['ledger']
  if (!isPlainObject(ledger)) throw new Error('existing audit-summary.json is missing ledger metadata')
  if (ledger['recordCount'] !== verified.recordCount || ledger['headHash'] !== verified.headHash) {
    throw new Error(
      `ledger mismatch on resume: summary expects ${String(ledger['recordCount'])} records (${String(ledger['headHash'])}), ` +
      `session log verified ${String(verified.recordCount)} (${verified.headHash})`,
    )
  }
}

/**
 * Creates a session ledger that owns the chain head and summary fold together so they can never
 * drift, and commits state only after persistence or resume verification succeeds.
 * @param {SessionLedgerOptions} options
 * @returns {SessionLedger}
 */
export function createSessionLedger(options) {
  const { sessionId, profile, cwd, forbiddenValues } = options
  let head = initialHead(sessionId)
  let fold = createRunFold(sessionId, profile)

  return {
    record(kind, data, persistFn) {
      const { record, head: nextHead } = append(head, kind, data, { forbiddenValues })
      const seq = persistFn(`${RECORD_PREFIX}${kind}`, record)
      // Only advance the head and summary after persistence succeeds.
      head = nextHead
      foldLedgerRecord(fold, kind, record)
      return { seq, record }
    },
    observeEvent(event) {
      foldSessionEvent(fold, event)
    },
    restore(existingEvents, pluginRecordOf, existingSummary) {
      /** @type {Array<{ type: string, data: unknown }>} */
      const existingLedger = []
      const nextFold = createRunFold(sessionId, profile)
      for (const ev of existingEvents) {
        foldSessionEvent(nextFold, ev)
        const pluginRec = pluginRecordOf(ev)
        if (pluginRec !== undefined && kindFromRecordType(pluginRec.type) !== undefined) {
          existingLedger.push({ type: pluginRec.type, data: pluginRec.data })
        }
      }

      const verified = verify(sessionId, existingLedger)
      verifySummary(existingSummary, verified)

      for (const rec of verified.records) {
        foldLedgerRecord(nextFold, rec.kind, rec.fields)
      }

      head = { sessionId, n: verified.recordCount, hash: verified.headHash }
      fold = nextFold
      return verified
    },
    getHead() {
      return head
    },
    getSummary() {
      return buildSummary(fold, head)
    },
    flush(sessionsRoot, fallbackCwd) {
      const dir = sessionDirFor(sessionsRoot, cwd ?? fallbackCwd, sessionId)
      return writeSummaryFile(dir, buildSummary(fold, head))
    },
  }
}

/**
 * Atomically writes `audit-summary.json` into `dir` (owner-readable only).
 * @param {string} dir
 * @param {RunSummary} summary
 * @returns {string}
 */
export function writeSummaryFile(dir, summary) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, SUMMARY_FILENAME)
  const tmp = join(dir, `.${SUMMARY_FILENAME}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`)
  writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, target)
  return target
}

/**
 * Reads `audit-summary.json` from `dir`, returning `undefined` when it does not exist.
 * @param {string} dir
 * @returns {unknown}
 */
export function readSummaryFile(dir) {
  const target = join(dir, SUMMARY_FILENAME)
  try {
    return JSON.parse(readFileSync(target, 'utf8'))
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException | null} */ (err)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw err
  }
}
