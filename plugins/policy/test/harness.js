// A model-free stand-in for dsh's tool pipeline, shared by the plugin tests: pre-execute waterfall,
// approval, guards, execute wrappers, dispatch, post-execute, then the result event, in the order dsh-tools' pipeline.ts runs them.
// The contract test in policy.test.js runs the same path through the real dsh.
import { posix } from 'node:path'
import { verify } from '../../audit/chain.js'
import { installAuditPlugin } from '../../audit/index.js'
import { installPolicyPlugin } from '../index.js'
import { taintProjection } from '../taint.js'

/**
 * @typedef {(() => Promise<any>) | {
 *   readonly terminal?: (() => Promise<any>) | undefined,
 *   readonly dispatched?: boolean | undefined,
 * }} PostExecuteOptions
 */

const STAND_IN_PIN = `sha256:${'0'.repeat(64)}`

/**
 * @param {{
 *   policy?: unknown,
 *   decisions?: unknown,
 *   executorVersion?: string | undefined,
 *   appendFails?: ((kind: string) => boolean) | undefined,
 *   toolResult?: ((exec: any) => any) | undefined,
 *   pinned?: boolean,
 * }} [options] `pinned: false` leaves out the stand-in for the MCP pinning guard, whose own tests load the real one.
 */
export function createHarness(options = {}) {
  /** @type {Map<string, Array<(...args: any[]) => any>>} */
  const listeners = new Map()
  /** @type {Array<(exec: any) => any>} */
  const guards = []
  /** @type {Map<string, any>} */
  const sessions = new Map()
  /** @type {Record<string, any>} */
  const services = { profileContext: { name: 'redteam' } }
  if (options.decisions !== undefined) services['decisions'] = options.decisions
  let nextSeq = 1
  let nextApproval = 1

  /** @type {any} */
  const ctx = {
    provide(/** @type {string} */ key, /** @type {unknown} */ value) { services[key] = value },
    get(/** @type {string} */ key) { return services[key] },
    on(/** @type {string} */ event, /** @type {(...args: any[]) => any} */ fn, /** @type {{ prepend?: boolean } | undefined} */ opts) {
      const list = listeners.get(event) ?? []
      if (opts?.prepend === true) list.unshift(fn)
      else list.push(fn)
      listeners.set(event, list)
      return () => {}
    },
    sessions: { get(/** @type {string} */ id) { return sessions.get(id) } },
    tools: { guard(/** @type {(exec: any) => any} */ fn) { guards.push(fn); return () => {} } },
    // Paths only, no disk: reads.test.js and the contract test cover links and real folders.
    fs: {
      async resolve(/** @type {string} */ path, /** @type {{ cwd: string }} */ { cwd }) {
        return { targetKey: posix.resolve(cwd, path.replace(/^~(?=\/|$)/, '/home/tester')) }
      },
    },
    workingDirectory: { async ensure() { return '/workspace' } },
    get audit() { return services['audit'] },
    get policy() { return services['policy'] },
    get decisions() { return services['decisions'] },
    set decisions(value) { services['decisions'] = value },
  }

  /**
   * Runs the single `tools/execute` listener chain in order, ending with `body`.
   * @param {any} exec
   * @param {() => Promise<any> | any} body
   * @returns {Promise<any>}
   */
  const runExecuteChain = (exec, body) => {
    const wrappers = listeners.get('tools/execute') ?? []
    /** @param {number} i @returns {Promise<any>} */
    const step = async (i) => {
      const wrapper = wrappers[i]
      return wrapper === undefined ? body() : wrapper(exec, () => step(i + 1))
    }
    return step(0)
  }

  /**
   * Runs the single `tools/post-execute` listener chain in order, ending with `terminal`.
   * @param {any} exec
   * @param {any} result
   * @param {() => Promise<any>} terminal
   * @returns {Promise<any>}
   */
  const runPostExecuteChain = (exec, result, terminal) => {
    const post = listeners.get('tools/post-execute') ?? []
    /** @param {number} i @returns {Promise<any>} */
    const step = async (i) => {
      const listener = post[i]
      return listener === undefined ? terminal() : listener(exec, result, () => step(i + 1))
    }
    return step(0)
  }

  installAuditPlugin(ctx, {
    appendPluginRecord(session, type, data) {
      if (options.appendFails?.(type.slice(type.indexOf('/') + 1)) === true) throw new Error('simulated append failure')
      const seq = nextSeq++
      /** @type {any} */ (session).events.push({ type, seq, time: 0, data, ignorable: true })
      return seq
    },
    pluginRecordOf(event) { return /** @type {any} */ (event) },
    user: 'tester',
  })
  if (options.policy !== undefined) {
    installPolicyPlugin(ctx, options.policy, {
      user: 'tester', executorVersion: options.executorVersion ?? 'dsh-test', dshHome: '/home/tester/.dsh-demo/home',
      // dsh folds as events arrive; folding the whole log on each read gives the same state.
      taintOf: (session) => /** @type {any} */ (session).events.reduce(taintProjection.apply, taintProjection.init()),
    })
    if (options.pinned !== false) ctx.policy.pinExecutors(() => STAND_IN_PIN)
  }

  /** @type {any} */
  const session = {
    id: 'session-harness',
    header: { cwd: '/workspace' }, // A label only: nothing here touches the disk.
    events: [],
    async readEvents() { return this.events },
  }
  sessions.set(session.id, session)

  const harness = {
    ctx,
    session,
    sessions,
    audit: services['audit'],
    guards,
    /** What the approval channel answers. A headless run has nobody to ask. */
    approvalOutcome: 'unavailable',
    /** What every `tools/post-execute` listener after the policy's own answers. @type {Record<string, unknown>} */
    postExecute: {},
    /** The `tools/post-execute` answer of each call, in order. @type {any[]} */
    answered: [],
    /** @type {string[]} */
    dispatched: [],
    /** The call as its tool body would get it. @type {any[]} */
    dispatchedExecs: [],
    /** @param {string} event @param {...any} args */
    async emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) await fn(...args)
    },
    async start() {
      await harness.emit('agent/created', { agent: { id: session.id, session } })
      await harness.startTurn(1)
    },
    /** @param {number} turn */
    async startTurn(turn) {
      const event = { type: 'turn/start', data: { turn } }
      session.events.push(event)
      await harness.emit('session/event', session, event)
    },
    /** @param {any} options @param {AsyncIterable<any>} source */
    runStream(options, source) {
      const fns = listeners.get('llm/stream') ?? []
      /** @param {number} i @returns {AsyncIterable<any>} */
      const from = (i) => fns[i]?.(options, () => from(i + 1)) ?? source
      return from(0)
    },
    /**
     * Runs `tools/execute` (when `opts.dispatched !== false`) and `tools/post-execute` through the
     * harness's single listener chains without running `tools/pre-execute`.
     * @param {any} exec
     * @param {any} result
     * @param {PostExecuteOptions} [opts]
     * @returns {Promise<any>}
     */
    async runPostExecute(exec, result, opts = {}) {
      const terminal = typeof opts === 'function'
        ? opts
        : (opts.terminal ?? (async () => ({ kind: 'accept', ...harness.postExecute })))
      const wasDispatched = typeof opts === 'function' ? true : (opts.dispatched ?? true)
      const finalResult = wasDispatched ? await runExecuteChain(exec, () => result) : result
      return runPostExecuteChain(exec, finalResult, terminal)
    },
    /**
     * @param {string} callId
     * @param {string} name
     * @param {unknown} [args]
     * @param {Record<string, unknown>} [extra]
     */
    async call(callId, name, args = {}, extra = {}) {
      const { result: customResult, ...execExtra } = extra
      const exec = { callId, name, arguments: args, agent: { id: session.id }, ...execExtra }
      const pre = listeners.get('tools/pre-execute') ?? []
      /** @param {number} i @returns {Promise<any>} */
      const from = async (i) => pre[i]?.(exec, () => from(i + 1)) ?? { kind: 'allow' }
      let decision = await from(0)
      if (decision.kind === 'ask') {
        const id = `approval-${String(nextApproval++)}`
        await harness.emit('session/event', session, { type: 'approval/asked', data: { id, toolName: name, callId } })
        await harness.emit('session/event', session, { type: 'approval/decided', data: { id, outcome: harness.approvalOutcome } })
        decision = harness.approvalOutcome === 'allowed-once'
          ? { kind: 'allow' }
          : { kind: 'deny', reason: 'not approved', info: { name: 'ApprovalError', code: `APPROVAL_${harness.approvalOutcome.toUpperCase()}` } }
      }
      if (decision.kind === 'allow') {
        for (const guard of guards) {
          const denial = guard(exec)
          if (denial !== undefined) {
            decision = { kind: 'deny', ...denial }
            break
          }
        }
      }
      /** @type {any} */
      let execResult
      if (decision.kind === 'allow') {
        try {
          execResult = await runExecuteChain(exec, () => {
            harness.dispatched.push(callId)
            harness.dispatchedExecs.push(exec)
            const provided = customResult ?? options.toolResult?.(exec)
            if (provided !== undefined) return provided
            // Empty content and search lists, so post-execute filters always get a block array and
            // search results pass the read allowlist's filter.
            return { isError: false, content: [], value: { paths: [], matches: [] } }
          })
        } catch (err) {
          decision = { kind: 'failed', reason: String(err) }
        }
      }
      // dsh sends refused calls through here too. What it answers is what the model reads.
      const result = decision.kind === 'allow'
        ? execResult
        : {
            isError: true,
            content: [{ type: 'text', text: decision.reason ?? '' }],
            error: { message: decision.reason, info: decision.info },
          }
      const answer = await runPostExecuteChain(exec, result, async () => ({ kind: 'accept', ...harness.postExecute }))
      harness.answered.push(answer)
      await harness.emit('tools/result', Object.freeze(exec), {})
      return decision
    },
    /** The whole ledger, verified. The session log also holds dsh's own events. */
    verified() {
      return verify(session.id, session.events.filter((/** @type {any} */ e) => e.type.startsWith('plugin:')))
    },
    /** The verified ledger, as `[kind, fields]` pairs without `run.started`. */
    ledger() {
      return harness.verified().records.slice(1)
    },
    /** @param {string} kind @param {string} [callId] @returns {Array<Record<string, any>>} */
    records(kind, callId) {
      return harness.ledger()
        .filter((r) => r.kind === kind && (callId === undefined || r.fields['callId'] === callId))
        .map((r) => r.fields)
    },
  }
  return harness
}
