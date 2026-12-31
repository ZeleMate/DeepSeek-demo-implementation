// A model-free stand-in for dsh's tool pipeline, shared by the plugin tests: pre-execute waterfall,
// approval, guards, execute wrappers, dispatch, post-execute, then the result event, in the order dsh-tools' pipeline.ts runs them.
// The contract test in policy.test.js runs the same path through the real dsh.
import { posix } from 'node:path'
import { verify } from '../../audit/chain.js'
import { installAuditPlugin } from '../../audit/index.js'
import { installPolicyPlugin } from '../index.js'
import { taintProjection } from '../taint.js'

/**
 * @param {{
 *   policy?: unknown,
 *   executorVersion?: string,
 *   appendFails?: (kind: string) => boolean,
 * }} [options]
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
     * @param {string} callId
     * @param {string} name
     * @param {unknown} [args]
     * @param {Record<string, unknown>} [extra]
     */
    async call(callId, name, args = {}, extra = {}) {
      const exec = { callId, name, arguments: args, agent: { id: session.id }, ...extra }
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
      if (decision.kind === 'allow') {
        try {
          const wrappers = listeners.get('tools/execute') ?? []
          /** @param {number} i @returns {Promise<any>} */
          const run = async (i) => {
            const wrapper = wrappers[i]
            if (wrapper !== undefined) return wrapper(exec, () => run(i + 1))
            harness.dispatched.push(callId)
            harness.dispatchedExecs.push(exec)
            // Empty lists, so a search result passes the read allowlist's filter.
            return { isError: false, value: { paths: [], matches: [] } }
          }
          await run(0)
        } catch (err) {
          decision = { kind: 'failed', reason: String(err) }
        }
      }
      // dsh sends refused calls through here too. What it answers is what the model reads.
      const post = listeners.get('tools/post-execute') ?? []
      const result = decision.kind === 'deny' ? { isError: true, error: { message: decision.reason, info: decision.info } } : { isError: false }
      /** @param {number} i @returns {Promise<any>} */
      const after = async (i) => post[i]?.(exec, result, () => after(i + 1)) ?? { kind: 'accept', ...harness.postExecute }
      harness.answered.push(await after(0))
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
