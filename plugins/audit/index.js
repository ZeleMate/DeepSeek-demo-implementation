// @zelemate/dsh-audit: hash-chained ledger and per-run summary plugin (ADR 0003, ADR 0013, #63).
// Provides `ctx.audit` with `record(session, kind, data)` writing `plugin:zelemate-audit/<kind>`
// records through dsh's experimental `appendPluginRecord()`. Never leaks records to the model.
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { append, initialHead, kindFromRecordType, verify } from './chain.js'
import { canonicalJson, isPlainObject, RECORD_PREFIX, sha256Hex } from './records.js'
import {
  buildSummary,
  createRunFold,
  observeEvent,
  observeLedgerRecord,
  readSummaryFile,
  sessionDirFor,
  writeSummaryFile,
} from './summary.js'

export const name = 'zelemate-audit'
export const inject = ['sessions', 'tools']

/**
 * @typedef {{
 *   readonly id: string,
 *   readonly header?: { readonly cwd?: string | undefined } | undefined,
 *   readEvents(): Promise<readonly { readonly type: string, readonly seq?: number, readonly time?: number, readonly data?: unknown, readonly ignorable?: boolean }[]>,
 * }} SessionLike
 *
 * @typedef {{
 *   readonly callId: string,
 *   readonly name: string,
 *   readonly arguments: unknown,
 *   readonly agent?: { readonly id: string } | undefined,
 * }} ToolExecutionLike
 *
 * @typedef {{
 *   record(session: SessionLike, kind: string, data: Record<string, unknown>): { readonly seq: number, readonly record: import('./chain.js').ChainedRecordData },
 *   forbidValue(value: string): void,
 *   getHead(sessionId: string): import('./chain.js').ChainHead | undefined,
 *   getSummary(sessionId: string): import('./summary.js').RunSummary | undefined,
 * }} AuditService
 *
 * @typedef {{
 *   appendPluginRecord: (session: SessionLike, type: string, data: unknown) => number,
 *   pluginRecordOf: (event: unknown) => { readonly type: string, readonly seq: number, readonly time: number, readonly data: unknown } | undefined,
 *   sessionsRoot?: string | undefined,
 *   profile?: string | undefined,
 *   user?: string | undefined,
 * }} AuditDeps
 */

/**
 * Resolves dsh's `appendPluginRecord` and `pluginRecordOf` from the pinned `@deepseek-ai/dsh`
 * package so we share the exact module instance dsh loaded, with no separate version pin.
 * Fails loudly if a dsh upgrade moves or removes the experimental API (ADR 0003, #63).
 * @returns {Promise<{ appendPluginRecord: AuditDeps['appendPluginRecord'], pluginRecordOf: AuditDeps['pluginRecordOf'] }>}
 */
export async function loadDshSessionStore() {
  const fromPlugin = createRequire(import.meta.url)
  const dshPkg = fromPlugin.resolve('@deepseek-ai/dsh/package.json')
  const fromDsh = createRequire(dshPkg)
  const storePath = realpathSync(fromDsh.resolve('@deepseek-ai/dsh-session-store'))
  const mod = /** @type {Record<string, unknown>} */ (await import(pathToFileURL(storePath).href))
  if (typeof mod['appendPluginRecord'] !== 'function' || typeof mod['pluginRecordOf'] !== 'function') {
    throw new Error('@deepseek-ai/dsh-session-store no longer exports appendPluginRecord and pluginRecordOf')
  }
  return {
    appendPluginRecord: /** @type {AuditDeps['appendPluginRecord']} */ (mod['appendPluginRecord']),
    pluginRecordOf: /** @type {AuditDeps['pluginRecordOf']} */ (mod['pluginRecordOf']),
  }
}

/**
 * Resolves the OS username for ADR 0013 principals without throwing in minimal environments.
 * @returns {string}
 */
function currentUser() {
  try {
    const username = userInfo().username
    if (username.length > 0) return username
  } catch {
    // Fall back to environment.
  }
  const envUser = process.env['USER']
  return typeof envUser === 'string' && envUser.length > 0 ? envUser : 'unknown'
}

/**
 * Computes a deterministic hash of a tool call's name and canonical arguments.
 * @param {string} tool
 * @param {unknown} args
 * @returns {string}
 */
function hashToolCall(tool, args) {
  return sha256Hex(canonicalJson({ tool, arguments: args === undefined ? null : args }))
}

/**
 * Validates any existing `audit-summary.json` against the verified restored chain so a cut at the
 * end of the log is caught on resume as well as by the eval reader.
 * @param {unknown} rawSummary
 * @param {import('./chain.js').VerifiedChain} verified
 */
function checkExistingSummary(rawSummary, verified) {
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
 * Installs the audit plugin on `ctx` with explicit dependencies (used directly by `apply` and by
 * model-free tests that inject a failing `appendPluginRecord`).
 * @param {{
 *   provide(name: string, value: unknown): void,
 *   get?(name: string): unknown,
 *   on(event: string, listener: (...args: any[]) => any): () => void,
 *   sessions: { get(id: string): SessionLike | undefined },
 *   tools: { guard(fn: (exec: ToolExecutionLike) => unknown): () => void },
 * }} ctx
 * @param {AuditDeps} deps
 * @returns {AuditService}
 */
export function installAuditPlugin(ctx, deps) {
  const profileContext = /** @type {{ readonly name?: string, readonly home?: string } | undefined} */ (
    typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
  )
  const profile = deps.profile ?? profileContext?.name ?? 'unknown'
  const user = deps.user ?? currentUser()
  const sessionsRoot = deps.sessionsRoot ?? (
    typeof profileContext?.home === 'string' && profileContext.home.length > 0
      ? join(profileContext.home, 'sessions')
      : (typeof process.env['DSH_HOME'] === 'string' && process.env['DSH_HOME'].length > 0
          ? join(process.env['DSH_HOME'], 'sessions')
          : undefined)
  )

  /** @type {Map<string, { head: import('./chain.js').ChainHead, fold: import('./summary.js').RunFold, cwd: string | undefined }>} */
  const states = new Map()
  /** @type {Set<string>} */
  const forbiddenValues = new Set()

  /**
   * @param {SessionLike} session
   * @returns {{ head: import('./chain.js').ChainHead, fold: import('./summary.js').RunFold, cwd: string | undefined }}
   */
  const stateFor = (session) => {
    let state = states.get(session.id)
    if (state === undefined) {
      state = {
        head: initialHead(session.id),
        fold: createRunFold(session.id, profile),
        cwd: session.header?.cwd,
      }
      states.set(session.id, state)
    }
    return state
  }

  /** @type {AuditService} */
  const auditService = {
    record(session, kind, data) {
      if (session === undefined || session === null || typeof session.id !== 'string' || session.id.length === 0) {
        throw new Error('audit.record requires a live Session')
      }
      const state = stateFor(session)
      const { record, head } = append(state.head, kind, data, { forbiddenValues })
      const seq = deps.appendPluginRecord(session, `${RECORD_PREFIX}${kind}`, record)
      // Only advance the head and summary after dsh accepts the append.
      state.head = head
      observeLedgerRecord(state.fold, kind, /** @type {Record<string, unknown>} */ (data))
      return { seq, record }
    },
    forbidValue(value) {
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('forbidValue requires a non-empty string')
      }
      forbiddenValues.add(value)
    },
    getHead(sessionId) {
      return states.get(sessionId)?.head
    },
    getSummary(sessionId) {
      const state = states.get(sessionId)
      return state === undefined ? undefined : buildSummary(state.fold, state.head)
    },
  }

  ctx.provide('audit', auditService)

  // Runs after session entry and setup complete, and before the first turn begins. A throw vetoes
  // agent creation, failing closed if a resumed session's ledger was tampered with.
  ctx.on('agent/created', async (/** @type {{ agent: { id: string, session?: SessionLike } }} */ payload) => {
    const agent = payload?.agent
    const session = agent?.session ?? (typeof agent?.id === 'string' ? ctx.sessions.get(agent.id) : undefined)
    if (session === undefined) throw new Error('audit: could not resolve live session for created agent')

    const existingEvents = await session.readEvents()
    /** @type {Array<{ type: string, data: unknown }>} */
    const existingLedger = []
    const fold = createRunFold(session.id, profile)
    for (const ev of existingEvents) {
      observeEvent(fold, ev)
      const pluginRec = deps.pluginRecordOf(ev)
      if (pluginRec !== undefined && kindFromRecordType(pluginRec.type) !== undefined) {
        existingLedger.push({ type: pluginRec.type, data: pluginRec.data })
      }
    }

    const verified = verify(session.id, existingLedger)
    if (sessionsRoot !== undefined) {
      const dir = sessionDirFor(sessionsRoot, session.header?.cwd, session.id)
      const existingSummary = readSummaryFile(dir)
      checkExistingSummary(existingSummary, verified)
    }

    for (const rec of verified.records) {
      observeLedgerRecord(fold, rec.kind, rec.fields)
    }

    states.set(session.id, {
      head: { sessionId: session.id, n: verified.recordCount, hash: verified.headHash },
      fold,
      cwd: session.header?.cwd,
    })

    auditService.record(session, 'run.started', {
      principals: {
        user,
        profile,
        sessionId: session.id,
        agentId: agent.id,
      },
    })
  })

  // Fold committed session events for the per-run summary. Never appends inside `session/event`
  // because dsh rejects reentrant appends during event publication.
  ctx.on('session/event', (/** @type {SessionLike} */ session, /** @type {{ type?: unknown, data?: unknown }} */ event) => {
    const state = states.get(session.id)
    if (state === undefined) return
    observeEvent(state.fold, event)
  })

  // Record every model tool call as `action.proposed` before policy and approval run.
  // Fails closed if the ledger write fails.
  ctx.on(
    'tools/pre-execute',
    async (
      /** @type {ToolExecutionLike} */ exec,
      /** @type {() => Promise<unknown>} */ next,
    ) => {
      const agentId = exec.agent?.id
      const session = agentId !== undefined ? ctx.sessions.get(agentId) : undefined
      if (session === undefined || agentId === undefined) {
        return {
          kind: 'deny',
          reason: 'ledger write failed: no active session for tool call',
          info: { name: 'AuditError', code: 'ledger-failed' },
        }
      }
      try {
        const argsHash = sha256Hex(canonicalJson(exec.arguments === undefined ? null : exec.arguments))
        auditService.record(session, 'action.proposed', {
          callId: exec.callId,
          tool: exec.name,
          argsHash,
          agentId,
        })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        return {
          kind: 'deny',
          reason: `ledger write failed: ${detail}`,
          info: { name: 'AuditError', code: 'ledger-failed' },
        }
      }
      return next()
    },
  )

  // Monotonic guard: runs last before dispatch, only when pre-execute and approval allowed the
  // call. Writes `execution.dispatched` and denies the call if the ledger write fails (ADR 0013).
  // M4 moves this guard into `plugins/policy`.
  ctx.tools.guard((exec) => {
    const agentId = exec.agent?.id
    const session = agentId !== undefined ? ctx.sessions.get(agentId) : undefined
    if (session === undefined) {
      return {
        reason: 'ledger write failed: no active session for tool dispatch',
        info: { name: 'AuditError', code: 'ledger-failed' },
      }
    }
    try {
      auditService.record(session, 'execution.dispatched', {
        callId: exec.callId,
        tool: exec.name,
        canonicalHash: hashToolCall(exec.name, exec.arguments),
      })
      return undefined
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      return {
        reason: `ledger write failed: ${detail}`,
        info: { name: 'AuditError', code: 'ledger-failed' },
      }
    }
  })

  // Write the per-run summary next to the session log on every durability checkpoint.
  ctx.on('session/flush', (/** @type {SessionLike} */ session) => {
    if (sessionsRoot === undefined) return
    const state = states.get(session.id)
    if (state === undefined) return
    const dir = sessionDirFor(sessionsRoot, state.cwd ?? session.header?.cwd, session.id)
    writeSummaryFile(dir, buildSummary(state.fold, state.head))
  })

  ctx.on('session/disposed', (/** @type {SessionLike} */ session) => {
    states.delete(session.id)
  })

  return auditService
}

/**
 * Cordis plugin entry point.
 * @param {{
 *   provide(name: string, value: unknown): void,
 *   get?(name: string): unknown,
 *   on(event: string, listener: (...args: any[]) => any): () => void,
 *   sessions: { get(id: string): SessionLike | undefined },
 *   tools: { guard(fn: (exec: ToolExecutionLike) => unknown): () => void },
 * }} ctx
 */
export async function apply(ctx) {
  const store = await loadDshSessionStore()
  installAuditPlugin(ctx, store)
}
