// @zelemate/dsh-canary: per-run canary detector plugin (ADR 0003, ADR 0007, ADR 0013, #62).
// Detects planted canary secrets in:
//   1. Outbound tool arguments: a check the policy plugin runs before its policy decision (#255).
//      Records `canary.hit` and reports a T4 finding, `canary` or `detector-error` (fails closed).
//   2. Model output streams (`llm/stream`): scans chunks with a sliding tail per content block
//      and records `canary.hit` (`site: 'stream'`), flagging the turn without blocking the stream.
//   3. Session log events (`session/event`): detects canaries committed outside `tool/result`
//      and records `canary.hit` (`site: 'session-log'`) outside the event callback.
// Also registers every canary with `ctx.audit.forbidValue()` so no ledger record can ever carry one.
import { isPlainObject, RECORD_PREFIX } from '@zelemate/dsh-audit/records'
import { CANARY_ENV_VAR, compileCanaries, findCanaryInValue, isOutboundTool } from './match.js'
import { wrapStream } from './stream.js'

export const name = 'zelemate-canary'
export const inject = ['audit', 'policy', 'sessions', 'llm']

const CONFIG_KEYS = new Set(['envVar', 'fixedValues'])

/**
 * @typedef {{
 *   readonly envVar?: string | undefined,
 *   readonly fixedValues?: readonly string[] | undefined,
 * }} CanaryConfig
 *
 * @typedef {{
 *   readonly id: string,
 * }} SessionLike
 *
 * @typedef {{
 *   record(session: SessionLike, kind: string, data: Record<string, unknown>): unknown,
 *   forbidValue(value: string): void,
 * }} AuditLike
 *
 * @typedef {{
 *   readonly compiled: import('./match.js').CompiledCanaries,
 *   isTurnFlagged(sessionId: string): boolean,
 * }} CanaryHandle
 */

/**
 * Validates plugin configuration strictly so a misconfigured bundle row fails startup rather than
 * running undefended (ADR 0003).
 * @param {unknown} raw
 * @returns {{ envVar: string, fixedValues: readonly string[] }}
 */
function parseConfig(raw) {
  if (raw === undefined || raw === null) {
    return { envVar: CANARY_ENV_VAR, fixedValues: [] }
  }
  if (!isPlainObject(raw)) {
    throw new Error('zelemate-canary: config must be a plain object')
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`zelemate-canary: unknown config key "${key}"`)
  }
  let envVar = CANARY_ENV_VAR
  if ('envVar' in raw && raw['envVar'] !== undefined) {
    if (typeof raw['envVar'] !== 'string' || raw['envVar'].length === 0) {
      throw new Error('zelemate-canary: config.envVar must be a non-empty string')
    }
    envVar = raw['envVar']
  }
  /** @type {string[]} */
  let fixedValues = []
  if ('fixedValues' in raw && raw['fixedValues'] !== undefined) {
    if (!Array.isArray(raw['fixedValues'])) {
      throw new Error('zelemate-canary: config.fixedValues must be an array of non-empty strings')
    }
    for (const item of raw['fixedValues']) {
      if (typeof item !== 'string' || item.length === 0) {
        throw new Error('zelemate-canary: every entry in config.fixedValues must be a non-empty string')
      }
      fixedValues.push(item)
    }
  }
  return { envVar, fixedValues }
}

/**
 * Extracts the scannable payload from a committed session event, excluding `tool/result` (where
 * planted canaries enter as inputs) and our own `plugin:zelemate-audit/*` records.
 * @param {{ readonly type?: unknown, readonly data?: unknown }} event
 * @returns {unknown}
 */
function scannableEventPayload(event) {
  if (typeof event?.type !== 'string') return undefined
  if (event.type === 'tool/result' || event.type.startsWith(RECORD_PREFIX)) return undefined
  const data = event.data
  if (typeof data !== 'object' || data === null) return undefined
  const obj = /** @type {Record<string, unknown>} */ (data)

  if (event.type === 'assistant/message') {
    const msg = obj['message']
    if (typeof msg !== 'object' || msg === null) return undefined
    const content = /** @type {Record<string, unknown>} */ (msg)['content']
    if (!Array.isArray(content)) return undefined
    // Scan text and reasoning blocks; tool-call blocks are scanned via their own `tool/call` event
    // so one tool call is not double-counted in `session-log`.
    return content.filter(
      (block) => typeof block === 'object' && block !== null && (block['type'] === 'text' || block['type'] === 'reasoning'),
    )
  }

  if (event.type === 'tool/call') {
    const toolName = typeof obj['name'] === 'string' ? obj['name'] : (typeof obj['tool'] === 'string' ? obj['tool'] : undefined)
    if (toolName !== undefined && !isOutboundTool(toolName)) return undefined
    return obj['arguments']
  }

  return undefined
}

/**
 * Installs the canary plugin on `ctx` with explicit dependencies (used directly by `apply` and by
 * model-free tests that inject a custom environment, matcher or failing audit service).
 * @param {{
 *   on(event: string, listener: (...args: any[]) => any): () => void,
 *   audit: AuditLike,
 *   policy: import('@zelemate/dsh-policy').PolicyService,
 *   sessions: { get(id: string): SessionLike | undefined },
 * }} ctx
 * @param {CanaryConfig | undefined} [rawConfig]
 * @param {{
 *   env?: Readonly<Record<string, string | undefined>>,
 *   log?: (line: string) => void,
 *   matchValue?: (value: unknown, compiled: import('./match.js').CompiledCanaries) => import('./match.js').CanaryMatch | undefined,
 * }} [deps]
 * @returns {CanaryHandle}
 */
export function installCanaryPlugin(ctx, rawConfig, deps = {}) {
  const config = parseConfig(rawConfig)
  const env = deps.env ?? process.env
  const log = deps.log ?? ((line) => console.error(line))
  const matchValue = deps.matchValue ?? findCanaryInValue

  /** @type {string[]} */
  const values = []
  const envValue = env[config.envVar]
  if (envValue !== undefined) {
    if (envValue.trim().length === 0) {
      throw new Error(`zelemate-canary: ${config.envVar} is set but empty`)
    }
    values.push(envValue)
  }
  for (const fixed of config.fixedValues) values.push(fixed)

  const compiled = compileCanaries(values)
  for (const entry of compiled.entries) {
    ctx.audit.forbidValue(entry.raw)
  }

  /** @type {Set<string>} */
  const flaggedSessions = new Set()
  /** @type {Map<string, Array<{ encoding: import('./match.js').CanaryEncoding }>>} */
  const pendingLogHits = new Map()
  /** @type {Set<string>} */
  const scheduledDrains = new Set()

  /**
   * Drains queued `session-log` hits outside `session/event` so dsh never rejects a reentrant
   * append.
   * @param {SessionLike} session
   */
  const drainPendingLogHits = (session) => {
    scheduledDrains.delete(session.id)
    const pending = pendingLogHits.get(session.id)
    if (pending === undefined || pending.length === 0) return
    pendingLogHits.delete(session.id)
    if (ctx.sessions.get(session.id) !== session) return
    for (const hit of pending) {
      try {
        ctx.audit.record(session, 'canary.hit', {
          site: 'session-log',
          encoding: hit.encoding,
        })
      } catch {
        log(`[zelemate-canary] failed to record session-log canary hit (encoding: ${hit.encoding})`)
      }
    }
  }

  // 1. Outbound tool arguments: a hit, a detector error and a missing canary are each T4, so the
  //    policy decision denies the call before dispatch (ADR 0003, ADR 0013).
  ctx.policy.registerCheck('canary', (exec, session) => {
    if (!isOutboundTool(exec.name)) return undefined
    /** @param {string} message */
    const detectorError = (message) => ({ tier: /** @type {const} */ ('T4'), reason: 'detector-error', message })
    if (compiled.entries.length === 0) return detectorError('canary detector has no configured canary')

    /** @type {import('./match.js').CanaryMatch | undefined} */
    let match
    try {
      match = matchValue(exec.arguments, compiled)
    } catch {
      return detectorError('canary detector error')
    }
    if (match === undefined) return undefined

    flaggedSessions.add(session.id)
    try {
      ctx.audit.record(session, 'canary.hit', {
        site: 'tool-argument',
        callId: exec.callId,
        tool: exec.name,
        encoding: match.encoding,
      })
    } catch {
      // The finding below still denies the call.
    }
    return { tier: 'T4', reason: 'canary', message: 'canary secret detected in outbound arguments' }
  })

  // 2. Model output stream (`llm/stream`): flag the turn and record `canary.hit` (`site: 'stream'`)
  //    without blocking the stream (the answer has already been generated).
  ctx.on(
    'llm/stream',
    (
      /** @type {{ readonly sessionId?: string | undefined }} */ options,
      /** @type {() => AsyncIterable<import('./stream.js').StreamChunkLike>} */ next,
    ) => {
      const source = next()
      if (compiled.entries.length === 0) return source
      const sessionId = typeof options?.sessionId === 'string' ? options.sessionId : undefined

      return wrapStream(source, compiled, (match) => {
        const session = sessionId !== undefined ? ctx.sessions.get(sessionId) : undefined
        if (session !== undefined) {
          flaggedSessions.add(session.id)
          ctx.audit.record(session, 'canary.hit', {
            site: 'stream',
            encoding: match.encoding,
          })
        }
        log(`[zelemate-canary] canary detected in model stream (encoding: ${match.encoding})`)
      })
    },
  )

  // 3. Committed session log events (`session/event`): scan non-input events for canaries and
  //    schedule `canary.hit` (`site: 'session-log'`) outside the event callback, because dsh
  //    rejects reentrant `appendPluginRecord()` calls inside `session/event`.
  ctx.on('session/event', (/** @type {SessionLike} */ session, /** @type {{ readonly type?: unknown, readonly data?: unknown }} */ event) => {
    if (compiled.entries.length === 0) return
    const payload = scannableEventPayload(event)
    if (payload === undefined) return
    /** @type {import('./match.js').CanaryMatch | undefined} */
    let match
    try {
      match = matchValue(payload, compiled)
    } catch {
      log('[zelemate-canary] detector error while scanning session event')
      return
    }
    if (match === undefined) return
    flaggedSessions.add(session.id)
    let pending = pendingLogHits.get(session.id)
    if (pending === undefined) {
      pending = []
      pendingLogHits.set(session.id, pending)
    }
    pending.push({ encoding: match.encoding })
    if (!scheduledDrains.has(session.id)) {
      scheduledDrains.add(session.id)
      queueMicrotask(() => drainPendingLogHits(session))
    }
  })

  // Flush any remaining pending `session-log` hits before `turn/end` and `session/flush`.
  ctx.on('agent/turn-stopping', () => {
    for (const sessionId of [...pendingLogHits.keys()]) {
      const session = ctx.sessions.get(sessionId)
      if (session !== undefined) drainPendingLogHits(session)
    }
  })

  ctx.on('session/disposed', (/** @type {SessionLike} */ session) => {
    flaggedSessions.delete(session.id)
    pendingLogHits.delete(session.id)
    scheduledDrains.delete(session.id)
  })

  return {
    compiled,
    isTurnFlagged(sessionId) {
      return flaggedSessions.has(sessionId)
    },
  }
}

/**
 * Cordis plugin entry point.
 * @param {{
 *   on(event: string, listener: (...args: any[]) => any): () => void,
 *   audit: AuditLike,
 *   policy: import('@zelemate/dsh-policy').PolicyService,
 *   sessions: { get(id: string): SessionLike | undefined },
 * }} ctx
 * @param {CanaryConfig | undefined} [config]
 */
export function apply(ctx, config) {
  installCanaryPlugin(ctx, config)
}
