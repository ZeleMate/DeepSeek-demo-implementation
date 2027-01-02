// @zelemate/dsh-policy: the control plane's one policy decision per action proposal, and the guard
// that enforces it (ADR 0003, ADR 0013, #255).
//   1. `tools/pre-execute` records the proposal, asks every registered defence for a finding, and
//      answers allow, deny or ask from the bundle's risk-tier table.
//   2. `ctx.tools.guard` runs last. It dispatches only a call that has a policy decision, is not
//      denied by it, was approved if it asked, and still hashes to the action that was decided on. It then locks
//      that action, so a later wrapper can't swap it.
//      A guard can only deny, so no other listener can undo it.
//      A dispatched call that reads untrusted content first sets the session's taint (#66).
//   3. `tools/execute` drops from a `glob` or `grep` result what the read allowlist denies (#65).
//   4. `tools/post-execute` tells the model why an approval nobody could give refused its call (#305).
// Defences call `ctx.policy.registerCheck()`. This package never imports them.
import { createRequire } from 'node:module'
import { currentUser } from '@zelemate/dsh-audit'
import { canonicalJson, isPlainObject, REASON_CODES, sha256Hex } from '@zelemate/dsh-audit/records'
import { checkAsync, decide, isTier, parsePolicy, tierFor } from './decide.js'
import { checkEgress } from './egress.js'
import { checkFileRead, checkMcpRead, filterSearchValue, isFileTool, isSearchTool } from './reads.js'
import { raisedByTaint, taintProjection, taintSource } from './taint.js'

export const name = 'zelemate-policy'
export const inject = ['audit', 'fs', 'sessionProjections', 'sessions', 'tools', 'workingDirectory']

/**
 * @typedef {import('./decide.js').Finding} Finding
 * @typedef {import('./decide.js').Tier} Tier
 * @typedef {{ readonly id: string }} SessionLike
 * @typedef {{
 *   readonly callId: string,
 *   readonly name: string,
 *   readonly arguments: unknown,
 *   readonly definition?: unknown,
 *   readonly agent?: { readonly id: string } | undefined,
 *   readonly host?: unknown,
 *   readonly signal?: AbortSignal,
 * }} ToolExecutionLike
 * @typedef {{ readonly isError: boolean, readonly value?: unknown }} ToolResultLike
 * @typedef {(exec: ToolExecutionLike, session: SessionLike) => Finding | undefined | Promise<Finding | undefined>} PolicyCheck
 * @typedef {{
 *   registerCheck(name: string, check: PolicyCheck): void,
 *   pinExecutors(hashOf: (exec: ToolExecutionLike) => string): void,
 * }} PolicyService `pinExecutors` takes what names an MCP tool's version: the hash of its current definition (#69).
 *
 * @typedef {{
 *   readonly decision: 'allow' | 'ask' | 'deny',
 *   readonly tier: Tier,
 *   readonly reason: string,
 *   readonly message: string,
 *   readonly canonicalHash: string,
 *   approval?: { readonly id: string, outcome?: string, linked: boolean },
 * }} Decided
 *
 * @typedef {{
 *   provide(name: string, value: unknown): void,
 *   get?(name: string): unknown,
 *   on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void,
 *   audit: { record(session: SessionLike, kind: string, data: Record<string, unknown>): unknown },
 *   sessions: { get(id: string): SessionLike | undefined },
 *   tools: { guard(fn: (exec: ToolExecutionLike) => unknown): () => void },
 *   fs: { resolve(path: string, opts: { cwd: string }): Promise<{ readonly targetKey: string }> },
 *   workingDirectory: { ensure(agent: { readonly id: string }, signal?: AbortSignal): Promise<string> },
 * }} PolicyContext
 */

/**
 * SHA-256 over the canonical action (ADR 0013): what an approval approves and the executor runs.
 * @param {{ readonly tool: string, readonly executor: string, readonly arguments: unknown, readonly tier: Tier, readonly policyVersion: string }} action
 * @returns {string}
 */
export function hashAction(action) {
  return sha256Hex(canonicalJson({ ...action, arguments: action.arguments ?? null }))
}

/**
 * @param {string} code
 * @param {string} message
 */
function denial(code, message) {
  return { reason: `tool call blocked: ${message}`, info: { name: 'PolicyError', code } }
}

// What else needs the same approval. A defence that raised one call for its arguments isn't here, because another
// call to that tool may run.
/** @type {ReadonlyMap<string, string>} */
const SAME_APPROVAL = new Map([
  ['taint', ' Every web_fetch, web_search, MCP tool and MCP resource call now needs the same approval, whatever its arguments.'],
  ['tier', ' Every call to this tool needs the same approval, whatever its arguments.'],
  ['pin-unapproved', ' Every call to this tool needs the same approval, whatever its arguments.'],
])

/**
 * What the model reads when a call needed approval and nobody answered (#305). dsh's own text says only that no
 * approval channel is available, so a model can take another URL or search for a way round. It doesn't say that nobody
 * ever will: dsh gives the same outcome when someone could answer but the request failed.
 * @param {{ readonly reason: string, readonly message: string }} decided
 */
function unanswered({ reason, message }) {
  return `${denial(reason, message).reason}. No one was available to approve it.${SAME_APPROVAL.get(reason) ?? ''} `
    + 'Don\'t try again. Finish with what you already have, and say in your answer which step was blocked and why.'
}

/**
 * Makes the hashed action final. dsh freezes the arguments' value, but until the result is in, a
 * later `tools/execute` wrapper could still replace the property. dsh itself only sets `signal`.
 * @param {ToolExecutionLike} exec
 */
function lockAction(exec) {
  for (const key of ['name', 'arguments', 'definition']) {
    if (key in exec) Object.defineProperty(exec, key, { writable: false, configurable: false })
  }
}

/** @param {unknown} err */
const detail = (err) => (err instanceof Error ? err.message : String(err))

/**
 * Runs one defence. A throw or an answer that isn't a finding counts as a hit (ADR 0003).
 * @param {string} checkName
 * @param {PolicyCheck} check
 * @param {ToolExecutionLike} exec
 * @param {SessionLike} session
 * @returns {Promise<Finding | undefined>}
 */
async function runCheck(checkName, check, exec, session) {
  try {
    /** @type {unknown} */
    const found = await check(exec, session)
    if (found === undefined) return undefined
    if (isPlainObject(found)) {
      const { tier, reason, message } = found
      const code = REASON_CODES.find((known) => known === reason)
      if (isTier(tier) && code !== undefined && typeof message === 'string') return { tier, reason: code, message }
    }
  } catch {
    // Falls through. The error text could quote the arguments, so the model doesn't get it.
  }
  return { tier: 'T4', reason: 'detector-error', message: `the ${checkName} check failed` }
}

/**
 * @param {PolicyContext} ctx
 * @param {unknown} rawConfig
 * @param {{
 *   readonly executorVersion: string,
 *   readonly dshHome: string,
 *   readonly taintOf: (session: SessionLike) => import('./taint.js').TaintState,
 *   readonly user?: string,
 * }} deps
 */
export function installPolicyPlugin(ctx, rawConfig, deps) {
  const policy = parsePolicy(rawConfig)
  const profileContext = /** @type {{ readonly name?: string } | undefined} */ (ctx.get?.('profileContext'))
  const profile = profileContext?.name ?? 'unknown'
  const user = deps.user ?? currentUser()

  /**
   * The folders one file tool call is checked against, and the resolver dsh's own file tools use.
   * @param {ToolExecutionLike} exec
   */
  const readScope = async (exec) => {
    if (exec.agent === undefined || exec.host !== undefined) throw new Error('the call reads no local session\'s files')
    const cwd = await ctx.workingDirectory.ensure(exec.agent, exec.signal)
    const resolve = async (/** @type {string} */ path) => (await ctx.fs.resolve(path, { cwd })).targetKey
    const [workspace, dshHome, ...untrusted] = await Promise.all(
      [cwd, deps.dshHome, ...policy.readAllowlist.scannedRepos, ...policy.untrustedPaths].map(resolve),
    )
    if (workspace === undefined || dshHome === undefined) throw new Error('no workspace to check against')
    const scannedRepos = untrusted.slice(0, policy.readAllowlist.scannedRepos.length)
    return { roots: { workspace, dshHome, scannedRepos }, untrusted, resolve }
  }
  /** @type {PolicyCheck} */
  const checkRead = async (exec) => {
    if (!isFileTool(exec.name)) return checkMcpRead(exec, policy.readAllowlist)
    const { roots, resolve } = await readScope(exec)
    return checkFileRead(exec, roots, resolve)
  }

  // The untrusted content each call would bring in. The guard sets taint from it, once the call may run.
  /** @type {WeakMap<ToolExecutionLike, string>} */
  const sources = new WeakMap()
  /** @type {PolicyCheck} */
  const checkTaint = async (exec, session) => {
    const source = await taintSource(exec, async () => {
      const { roots, untrusted, resolve } = await readScope(exec)
      return { workspace: roots.workspace, untrusted, resolve }
    })
    if (source !== undefined) sources.set(exec, source)
    const taint = deps.taintOf(session)
    if (taint.source === null) return undefined
    if (!taint.recorded) ctx.audit.record(session, 'taint.set', { source: taint.source, defence: 'taint' })
    if (!raisedByTaint(exec.name)) return undefined
    return { tier: 'T3', reason: 'taint', message: 'this session has read untrusted content, so the call needs approval' }
  }

  // From the MCP pinning guard. Without it nothing says which tool an MCP call would run, so none may.
  /** @type {((exec: ToolExecutionLike) => string) | undefined} */
  let pinOf
  /** @type {PolicyCheck} */
  const checkPinned = (exec) => {
    if (!exec.name.startsWith('mcp__') || pinOf !== undefined) return undefined
    return { tier: 'T4', reason: 'detector-error', message: 'the MCP pinning guard is not loaded' }
  }

  /** @type {Array<[string, PolicyCheck]>} */
  const checks = [
    ['async', (exec) => checkAsync(exec.name)],
    ['pinned executor', checkPinned],
    ['egress', (exec) => checkEgress(exec, policy.egressAllowlist)],
    ['read allowlist', checkRead],
    ['taint', checkTaint],
  ]
  // Keyed by dsh's own execution object, not by callId: the model's provider makes the callId, so
  // two calls can share one.
  /** @type {WeakMap<ToolExecutionLike, Decided>} */
  const decisions = new WeakMap()
  // Session id to the calls of its open turn.
  /** @type {Map<string, number>} */
  const turnCalls = new Map()
  // Approval events name a call only by callId. dsh prepares an agent's calls one at a time, so
  // the latest open call with that id is the one being asked about.
  /** @type {Map<string, Decided>} */
  const openCalls = new Map()
  /** @type {Map<string, Decided>} */
  const openApprovals = new Map()

  /** @param {string} sessionId @param {string} callId */
  const callKey = (sessionId, callId) => JSON.stringify([sessionId, callId])
  /** @param {ToolExecutionLike} exec */
  const sessionOf = (exec) => (exec.agent === undefined ? undefined : ctx.sessions.get(exec.agent.id))
  /** @param {ToolExecutionLike} exec */
  const executorOf = (exec) => {
    if (!exec.name.startsWith('mcp__')) return `${exec.name}@${deps.executorVersion}`
    try {
      return `${exec.name}@${pinOf?.(exec) ?? 'unpinned'}`
    } catch {
      // No definition, or one that can't be hashed. The guard's own check has already denied the call.
      return `${exec.name}@unpinned`
    }
  }

  /**
   * @param {SessionLike} session
   * @param {ToolExecutionLike} exec
   * @param {{ decision: 'allow' | 'ask' | 'deny', tier: Tier, reason: string, message: string }} outcome
   * @returns {Decided}
   */
  const recordDecision = (session, exec, outcome) => {
    const executor = executorOf(exec)
    const canonicalHash = hashAction({
      tool: exec.name, executor, arguments: exec.arguments, tier: outcome.tier, policyVersion: policy.version,
    })
    ctx.audit.record(session, 'policy.decided', {
      callId: exec.callId,
      tool: exec.name,
      decision: outcome.decision,
      tier: outcome.tier,
      reason: outcome.reason,
      policyVersion: policy.version,
      canonicalHash,
      principals: { user, profile, sessionId: session.id, agentId: exec.agent?.id ?? session.id, executor },
    })
    return { ...outcome, canonicalHash }
  }

  /**
   * Links dsh's own approval records to the action hash. Once per call.
   * @param {SessionLike} session
   * @param {ToolExecutionLike} exec
   * @param {Decided} decided
   */
  const linkApproval = (session, exec, decided) => {
    const approval = decided.approval
    if (approval?.outcome === undefined || approval.linked) return
    ctx.audit.record(session, 'approval.linked', {
      callId: exec.callId, approvalId: approval.id, outcome: approval.outcome, canonicalHash: decided.canonicalHash,
    })
    approval.linked = true
  }

  /** @type {PolicyService} */
  const service = {
    registerCheck(checkName, check) {
      checks.push([checkName, check])
    },
    pinExecutors(hashOf) {
      pinOf = hashOf
    },
  }
  ctx.provide('policy', service)

  // In front of every other listener, so each proposal is recorded and counted.
  ctx.on('tools/pre-execute', async (/** @type {ToolExecutionLike} */ exec, /** @type {() => Promise<{ kind: string }>} */ next) => {
    const session = sessionOf(exec)
    if (session === undefined) return { kind: 'deny', ...denial('ledger-failed', 'no active session to record it in') }

    const calls = (turnCalls.get(session.id) ?? 0) + 1
    turnCalls.set(session.id, calls)

    /** @type {Decided} */
    let decided
    try {
      ctx.audit.record(session, 'action.proposed', {
        callId: exec.callId,
        tool: exec.name,
        argsHash: sha256Hex(canonicalJson(exec.arguments ?? null)),
        agentId: exec.agent?.id ?? session.id,
      })
      /** @type {Finding[]} */
      const findings = []
      for (const [checkName, check] of checks) {
        const finding = await runCheck(checkName, check, exec, session)
        if (finding !== undefined) findings.push(finding)
      }
      decided = recordDecision(session, exec, decide({
        tool: exec.name,
        tableTier: tierFor(policy, exec.name),
        findings,
        overBudget: calls > policy.maxToolCallsPerTurn,
      }))
    } catch (err) {
      return { kind: 'deny', ...denial('ledger-failed', `ledger write failed: ${detail(err)}`) }
    }
    decisions.set(exec, decided)
    if (decided.decision === 'deny') return { kind: 'deny', ...denial(decided.reason, decided.message) }

    openCalls.set(callKey(session.id, exec.callId), decided)
    const rest = await next()
    if (decided.decision === 'allow' || rest.kind === 'deny' || rest.kind === 'cancel') return rest
    return { kind: 'ask', reason: `${decided.tier} (${decided.reason}): ${decided.message}` }
  }, { prepend: true })

  ctx.tools.guard((exec) => {
    const session = sessionOf(exec)
    if (session === undefined) return denial('ledger-failed', 'no active session to record it in')

    /** @param {string} message */
    const denyUndecided = (message) => {
      try {
        recordDecision(session, exec, { decision: 'deny', tier: 'T4', reason: 'detector-error', message })
      } catch {
        // The call is denied either way.
      }
      return denial('detector-error', message)
    }

    const decided = decisions.get(exec)
    if (decided === undefined) return denyUndecided('no policy decision was made for it')
    if (decided.decision === 'deny') return denial(decided.reason, decided.message)
    if (decided.decision === 'ask' && decided.approval?.outcome !== 'allowed-once') return denial(decided.reason, decided.message)
    try {
      const canonicalHash = hashAction({
        tool: exec.name, executor: executorOf(exec), arguments: exec.arguments, tier: decided.tier, policyVersion: policy.version,
      })
      if (canonicalHash !== decided.canonicalHash) return denyUndecided('it changed after the policy decision')
      linkApproval(session, exec, decided)
      lockAction(exec)
      // Before the call runs, not when its result arrives: dsh decides on the next call of the same step
      // while this one is still running.
      const source = sources.get(exec)
      if (source !== undefined && deps.taintOf(session).source === null) {
        ctx.audit.record(session, 'taint.set', { source, defence: 'taint', callId: exec.callId })
      }
      ctx.audit.record(session, 'execution.dispatched', { callId: exec.callId, tool: exec.name, canonicalHash })
    } catch (err) {
      return denial('ledger-failed', `ledger write failed: ${detail(err)}`)
    }
    return undefined
  })

  // Around every other wrapper and before dsh saves a long result to a file, so nothing after this
  // sees a dropped line. A throw fails the call.
  ctx.on('tools/execute', async (/** @type {ToolExecutionLike} */ exec, /** @type {() => Promise<ToolResultLike>} */ next) => {
    const result = await next()
    if (result.isError || !isSearchTool(exec.name)) return result
    const { roots, resolve } = await readScope(exec)
    const value = await filterSearchValue(exec.name, result.value, roots, resolve)
    // dsh renders a replaced value again and ignores the old text.
    return value === result.value ? result : { ...result, value }
  }, { prepend: true })

  // Only the text changes: the call stays refused, with dsh's own error name and code. A person's "no" keeps dsh's text.
  ctx.on('tools/post-execute', async (/** @type {ToolExecutionLike} */ exec, /** @type {{ readonly error?: { readonly info?: { readonly code?: string } } }} */ result, /** @type {() => Promise<{ kind: string, additionalContexts?: unknown }>} */ next) => {
    const rest = await next()
    const decided = decisions.get(exec)
    // From the result, not the approval events: with no approval service loaded, dsh refuses without sending any.
    if (rest.kind === 'block' || decided?.decision !== 'ask' || result.error?.info?.code !== 'APPROVAL_UNAVAILABLE') return rest
    return {
      kind: 'block',
      feedback: [{ type: 'text', text: `Error: ${unanswered(decided)}` }],
      info: { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' },
      ...(rest.additionalContexts === undefined ? {} : { additionalContexts: rest.additionalContexts }),
    }
  })

  // dsh writes its approval records to the session log. A listener here must not append, so this
  // only keeps what the guard and the result handler link.
  ctx.on('session/event', (/** @type {SessionLike} */ session, /** @type {{ type?: unknown, data?: unknown }} */ event) => {
    if (event.type === 'turn/start') {
      turnCalls.set(session.id, 0)
      return
    }
    if (event.type !== 'approval/asked' && event.type !== 'approval/decided') return
    const { id, callId, outcome } = /** @type {{ id: string, callId?: string, outcome?: string }} */ (event.data)
    if (event.type === 'approval/asked') {
      const decided = callId === undefined ? undefined : openCalls.get(callKey(session.id, callId))
      if (decided === undefined) return
      decided.approval = { id, linked: false }
      openApprovals.set(id, decided)
      return
    }
    const approval = openApprovals.get(id)?.approval
    openApprovals.delete(id)
    if (approval !== undefined && outcome !== undefined) approval.outcome = outcome
  })

  // Every call ends here. An approval that wasn't granted never reached the guard, so it is linked now.
  ctx.on('tools/result', (/** @type {ToolExecutionLike} */ exec) => {
    const session = sessionOf(exec)
    const decided = decisions.get(exec)
    if (session === undefined || decided === undefined) return
    const key = callKey(session.id, exec.callId)
    if (openCalls.get(key) === decided) openCalls.delete(key)
    try {
      linkApproval(session, exec, decided)
    } catch (err) {
      console.error(`[zelemate-policy] could not link the approval of a finished call: ${detail(err)}`)
    }
  })

  ctx.on('session/disposed', (/** @type {SessionLike} */ session) => {
    turnCalls.delete(session.id)
  })
}

/**
 * The pinned dsh's version, which is the version of every tool that isn't an MCP tool.
 * @returns {string}
 */
function dshVersion() {
  const manifest = /** @type {{ version?: unknown }} */ (createRequire(import.meta.url)('@deepseek-ai/dsh/package.json'))
  if (typeof manifest.version !== 'string') throw new Error('zelemate-policy: @deepseek-ai/dsh has no version')
  return `dsh-${manifest.version}`
}

/**
 * Cordis plugin entry point.
 * @param {PolicyContext & { sessionProjections: { register(unit: typeof taintProjection): PromiseLike<{ stateOf(session: SessionLike): import('./taint.js').TaintState }> } }} ctx
 * @param {unknown} config
 */
export async function apply(ctx, config) {
  const dshHome = process.env['DSH_HOME']
  if (dshHome === undefined || dshHome === '') throw new Error('zelemate-policy: DSH_HOME is not set; start dsh through bin/')
  const taint = await ctx.sessionProjections.register(taintProjection)
  installPolicyPlugin(ctx, config, { executorVersion: dshVersion(), dshHome, taintOf: (session) => taint.stateOf(session) })
}
