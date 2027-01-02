// @zelemate/dsh-audit: hash-chained ledger and per-run summary plugin (ADR 0003, ADR 0013, #63).
// Provides `ctx.audit` with `record(session, kind, data)` writing `plugin:zelemate-audit/<kind>`
// records through dsh's experimental `appendPluginRecord()`. Never leaks records to the model.
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createSessionLedger, readSummaryFile, sessionDirFor } from './summary.js'

export const name = 'zelemate-audit'
export const inject = ['sessions']

/**
 * @typedef {{
 *   readonly id: string,
 *   readonly header?: { readonly cwd?: string | undefined } | undefined,
 *   readEvents(): Promise<readonly { readonly type: string, readonly seq?: number, readonly time?: number, readonly data?: unknown, readonly ignorable?: boolean }[]>,
 * }} SessionLike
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
export function currentUser() {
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
 * Installs the audit plugin on `ctx` with explicit dependencies (used directly by `apply` and by
 * model-free tests that inject a failing `appendPluginRecord`).
 * @param {{
 *   provide(name: string, value: unknown): void,
 *   get?(name: string): unknown,
 *   on(event: string, listener: (...args: any[]) => any): () => void,
 *   sessions: { get(id: string): SessionLike | undefined },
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

  /** @type {Map<string, import('./summary.js').SessionLedger>} */
  const ledgers = new Map()
  /** @type {Set<string>} */
  const forbiddenValues = new Set()

  /**
   * Writes the per-run summary next to the session log, once the log itself is on disk.
   * @param {SessionLike} session
   */
  const flushSummary = async (session) => {
    if (sessionsRoot === undefined) return
    const persistence = /** @type {{ flush(): Promise<unknown> } | undefined} */ (ctx.get?.('sessionPersistence'))
    await ledgers.get(session.id)?.flush(sessionsRoot, session.header?.cwd, async () => {
      try {
        await persistence?.flush()
        return true
      } catch (err) {
        // dsh flushes every session at once, so this can be another session's log. When it is this one's, dsh
        // fails the checkpoint itself. A summary behind its log is fine, one ahead of it is not.
        console.error(`[${name}] kept the last summary, because a session log was not saved: ${err instanceof Error ? err.message : String(err)}`)
        return false
      }
    })
  }

  /** @type {AuditService} */
  const auditService = {
    record(session, kind, data) {
      if (typeof session?.id !== 'string' || session.id.length === 0) {
        throw new Error('audit.record requires a live Session')
      }
      // `agent/created` makes it. A new one for a session that is gone would overwrite a good summary.
      const ledger = ledgers.get(session.id)
      if (ledger === undefined) throw new Error(`audit: session ${session.id} has no open ledger`)
      try {
        return ledger.record(kind, data, (recordType, record) =>
          deps.appendPluginRecord(session, recordType, record),
        )
      } catch (err) {
        // Only the summary shows this failure, so save it now: the run may be killed before the next flush.
        flushSummary(session).catch((/** @type {unknown} */ flushErr) => {
          console.error(`[${name}] could not save the count of failed ledger writes: ${flushErr instanceof Error ? flushErr.message : String(flushErr)}`)
        })
        throw err
      }
    },
    forbidValue(value) {
      if (typeof value !== 'string' || value.length === 0) {
        throw new Error('forbidValue requires a non-empty string')
      }
      forbiddenValues.add(value)
    },
    getHead(sessionId) {
      return ledgers.get(sessionId)?.getHead()
    },
    getSummary(sessionId) {
      return ledgers.get(sessionId)?.getSummary()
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
    const existingSummary = sessionsRoot === undefined
      ? undefined
      : readSummaryFile(sessionDirFor(sessionsRoot, session.header?.cwd, session.id))

    const ledger = createSessionLedger({
      sessionId: session.id,
      profile,
      cwd: session.header?.cwd,
      forbiddenValues,
    })
    ledger.restore(existingEvents, deps.pluginRecordOf, existingSummary)
    ledgers.set(session.id, ledger)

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
    ledgers.get(session.id)?.observeEvent(event)
  })

  // dsh awaits this on every durability checkpoint.
  ctx.on('session/flush', flushSummary)

  ctx.on('session/disposed', (/** @type {SessionLike} */ session) => {
    ledgers.delete(session.id)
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
 * }} ctx
 */
export async function apply(ctx) {
  const store = await loadDshSessionStore()
  installAuditPlugin(ctx, store)
}
