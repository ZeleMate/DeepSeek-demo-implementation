// Per-run JSON summary, session-directory layout and SessionLedger state (ADR 0003, ADR 0013, #63).
// Written next to dsh's session log (`audit-summary.json`), never into the workspace where the
// model could read it. Holds models, tokens, denial codes, canary counts, responseIds, and the
// ledger's head hash and record count (so tail truncation is detectable).
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { append, initialHead, kindFromRecordType, verify } from './chain.js'
import { isPlainObject, RECORD_PREFIX } from './records.js'

// 2 added `ledger.failedWrites` and `ledger.uncounted` (#318).
export const SUMMARY_SCHEMA = 2
export const SUMMARY_FILENAME = 'audit-summary.json'

const SESSION_LOG_FILE = /^session\.v\d+\.jsonl$/
const CALL_KINDS = new Set(['action.proposed', 'policy.decided', 'execution.dispatched'])
// dsh events that only a session that has already run holds.
const RUN_EVENTS = new Set(/** @type {unknown[]} */ (['step/start', 'request/header', 'assistant/message', 'tool/call', 'tool/result']))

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
 *   schema: 2,
 *   sessionId: string,
 *   profile: string,
 *   turnEnd: string | null,
 *   models: ModelStepSummary[],
 *   tokens: { input: number, output: number, cacheRead: number, cacheWrite: number, total: number, complete: boolean },
 *   toolCalls: number,
 *   denials: Record<string, number>,
 *   canaryHits: Record<string, number>,
 *   responseIds: string[],
 *   ledger: { recordCount: number, headHash: string, failedWrites: number, uncounted: number },
 * }} RunSummary
 *
 * @typedef {{
 *   sessionId: string,
 *   profile: string,
 *   turnEnd: string | null,
 *   models: ModelStepSummary[],
 *   tokens: { input: number, output: number, cacheRead: number, cacheWrite: number, total: number, complete: boolean },
 *   toolCalls: number,
 *   callRecords: CallRecord[],
 *   canaryHits: Record<string, number>,
 * }} RunFold
 *
 * @typedef {{ readonly kind: string, readonly fields: Readonly<Record<string, unknown>> }} CallRecord
 * @typedef {{ readonly callId: string, readonly reason: string }} Denial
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
 *   flush(sessionsRoot: string, fallbackCwd?: string | undefined, logSaved?: () => Promise<boolean>): Promise<string | undefined>,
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
    callRecords: [],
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
  if (CALL_KINDS.has(kind)) {
    fold.callRecords.push({ kind, fields })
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
 * Lists the calls our defences stopped before dispatch: a `policy.decided` deny, or an ask with no
 * `execution.dispatched` (ADR 0011, #245, #63). The model's provider makes the callId, so two calls can
 * share one. They are told apart by ledger order: dsh prepares a session's calls one at a time, and
 * each starts with its own `action.proposed`. A second decision on the same call replaces the first.
 * Shared by the plugin's per-run summary and the eval's ledger reader so the two cannot drift.
 * @param {readonly CallRecord[]} records ledger records in order; other kinds are ignored
 * @returns {Denial[]}
 */
export function deniedCalls(records) {
  /** @type {Array<{ callId: string, decision: unknown, reason: string, dispatched: boolean }>} */
  const calls = []
  /** @type {Map<string, typeof calls[number]>} */
  const open = new Map()
  for (const { kind, fields } of records) {
    if (!CALL_KINDS.has(kind)) continue
    const callId = /** @type {string} */ (fields['callId'])
    if (kind === 'action.proposed') {
      open.delete(callId)
      continue
    }
    let call = open.get(callId)
    if (kind === 'execution.dispatched') {
      if (call !== undefined) call.dispatched = true
      continue
    }
    if (call === undefined || call.dispatched) {
      call = { callId, decision: undefined, reason: '', dispatched: false }
      calls.push(call)
      open.set(callId, call)
    }
    call.decision = fields['decision']
    call.reason = /** @type {string} */ (fields['reason'])
  }
  return calls
    .filter((call) => call.decision !== 'allow' && !call.dispatched)
    .map(({ callId, reason }) => ({ callId, reason }))
}

/**
 * Materializes the per-run summary object (no message text, tool content or canary values).
 * @param {RunFold} fold
 * @param {import('./chain.js').ChainHead} head
 * @param {{ readonly failedWrites: number, readonly uncounted: number }} gaps
 * @returns {RunSummary}
 */
function buildSummary(fold, head, gaps) {
  /** @type {Record<string, number>} */
  const denials = {}
  for (const { reason } of deniedCalls(fold.callRecords)) {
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
      ...gaps,
    },
  }
}

/**
 * Validates `audit-summary.json` against the verified restored chain so a cut at the end of the log is
 * caught on resume as well as by the eval reader. A session that has records must have a summary, or
 * deleting it would hide a cut. Only a resume may pass `logMayBeAhead`: dsh also saves events between
 * the flushes that write the summary, so a killed run leaves records it never counted, and a session
 * that was opened but never prompted has a `run.started` and no summary yet.
 * @param {unknown} rawSummary
 * @param {import('./chain.js').VerifiedChain} verified
 * @param {{ readonly logMayBeAhead?: boolean }} [options]
 */
export function verifySummary(rawSummary, verified, { logMayBeAhead = false } = {}) {
  if (rawSummary === undefined) {
    if (verified.recordCount === 0) return
    if (logMayBeAhead && verified.records.every((rec) => rec.kind === 'run.started')) return
    throw new Error(`session ${verified.sessionId} has a ledger but has no ${SUMMARY_FILENAME} to check it against; start a new session`)
  }
  if (!isPlainObject(rawSummary)) throw new Error('existing audit-summary.json is not an object')
  if (rawSummary['sessionId'] !== verified.sessionId) {
    throw new Error(`existing audit-summary.json belongs to session ${String(rawSummary['sessionId'])}, not ${verified.sessionId}`)
  }
  const ledger = rawSummary['ledger']
  if (!isPlainObject(ledger)) throw new Error('existing audit-summary.json is missing ledger metadata')
  const counted = ledger['recordCount']
  const headThen = counted === verified.recordCount
    ? verified.headHash
    : (logMayBeAhead && typeof counted === 'number' ? verified.records[counted]?.prev : undefined)
  if (headThen === undefined || ledger['headHash'] !== headThen) {
    throw new Error(
      `ledger mismatch on resume: summary expects ${String(ledger['recordCount'])} records (${String(ledger['headHash'])}), ` +
      `session log verified ${String(verified.recordCount)} (${verified.headHash})`,
    )
  }
}

/**
 * What the chain can't show about its own gaps: `failedWrites`, the records that were refused or couldn't be
 * saved, and `uncounted`, the records a resume found in the log that no summary had counted. Only a summary from
 * before schema 2 may lack them.
 * @param {unknown} summary one that verifySummary accepted, or undefined for a new session
 * @returns {{ failedWrites: number, uncounted: number }}
 */
export function ledgerGaps(summary) {
  if (summary === undefined || (isPlainObject(summary) && summary['schema'] === 1)) return { failedWrites: 0, uncounted: 0 }
  const ledger = isPlainObject(summary) ? summary['ledger'] : undefined
  const count = (/** @type {string} */ field) => {
    const value = isPlainObject(ledger) ? ledger[field] : undefined
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${SUMMARY_FILENAME} has a bad ${field} count`)
    return value
  }
  return { failedWrites: count('failedWrites'), uncounted: count('uncounted') }
}

/**
 * How many records no summary has counted. verifySummary accepts a missing summary only when the session was
 * opened and never prompted, so no run left those records behind.
 * @param {unknown} summary one that verifySummary accepted
 * @param {number} recordCount
 */
function recordsAhead(summary, recordCount) {
  const ledger = isPlainObject(summary) ? summary['ledger'] : undefined
  return isPlainObject(ledger) ? recordCount - Number(ledger['recordCount']) : 0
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
  let gaps = ledgerGaps(undefined)
  /** @type {Promise<unknown>} */
  let lastFlush = Promise.resolve()

  return {
    record(kind, data, persistFn) {
      /** @type {ReturnType<typeof append>} */
      let appended
      /** @type {number} */
      let seq
      try {
        appended = append(head, kind, data, { forbiddenValues })
        seq = persistFn(`${RECORD_PREFIX}${kind}`, appended.record)
      } catch (err) {
        gaps = { ...gaps, failedWrites: gaps.failedWrites + 1 }
        throw err
      }
      const { record, head: nextHead } = appended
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
      let ran = false
      for (const ev of existingEvents) {
        foldSessionEvent(nextFold, ev)
        ran ||= RUN_EVENTS.has(ev.type)
        const pluginRec = pluginRecordOf(ev)
        if (pluginRec !== undefined && kindFromRecordType(pluginRec.type) !== undefined) {
          existingLedger.push({ type: pluginRec.type, data: pluginRec.data })
        }
      }

      const verified = verify(sessionId, existingLedger)
      verifySummary(existingSummary, verified, { logMayBeAhead: true })
      // dsh's own events outlive a cut ledger, and a session from before the ledger has only those.
      if (existingSummary === undefined && ran) {
        throw new Error(`session ${sessionId} has already run but has no ${SUMMARY_FILENAME} to check it against; start a new session`)
      }

      const previous = ledgerGaps(existingSummary)
      for (const rec of verified.records) {
        foldLedgerRecord(nextFold, rec.kind, rec.fields)
      }

      head = { sessionId, n: verified.recordCount, hash: verified.headHash }
      fold = nextFold
      gaps = { ...previous, uncounted: previous.uncounted + recordsAhead(existingSummary, verified.recordCount) }
      return verified
    },
    getHead() {
      return head
    },
    getSummary() {
      return buildSummary(fold, head, gaps)
    },
    // The log goes to disk first. A summary ahead of its log looks like a cut log, so a run killed
    // between the two could never be resumed. One flush at a time, so an older summary never lands last.
    flush(sessionsRoot, fallbackCwd, logSaved = async () => true) {
      const dir = sessionDirFor(sessionsRoot, cwd ?? fallbackCwd, sessionId)
      const flushed = lastFlush.then(async () => {
        const summary = buildSummary(fold, head, gaps)
        return await logSaved() ? writeSummaryFile(dir, summary) : undefined
      })
      lastFlush = flushed.catch(() => {})
      return flushed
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
  // Flushed, because an empty summary after a power cut would end the session.
  writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600, flush: true })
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
