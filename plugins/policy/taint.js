// The taint rule (ADR 0003 #1, ADR 0013, #66): once a session has read untrusted content, an action
// that could carry it out needs approval. Three pure parts:
//   1. `taintSource`: what untrusted content one tool call would bring in, if any.
//   2. `raisedByTaint`: which tools become T3 while the flag is set.
//   3. `taintProjection`: the flag, folded by dsh from the session log. So it survives a resume in a
//      new process and compaction, and no turn boundary clears it.
// Parts 1 and 2 name the trusted tools only. A tool nobody listed counts as untrusted and is raised.
import { isPlainObject, RECORD_PREFIX } from '@zelemate/dsh-audit/records'
import { fileTarget, inside, isFileTool, isSearchTool } from './reads.js'

/**
 * `source` is the first untrusted content the session took in, or null. `recorded` says whether the
 * ledger has it: a message arrives past every tool hook, so the next tool call records it.
 * @typedef {{ readonly source: string | null, readonly recorded: boolean }} TaintState
 */

const TAINT_RECORD = `${RECORD_PREFIX}taint.set`
const DISPATCH_RECORD = `${RECORD_PREFIX}execution.dispatched`

// Tools that only touch the session's own state: they bring nothing in and take nothing out.
const SESSION_TOOLS = new Set(['todo_write', 'exit_plan_mode'])

// The `source.kind` of every message the user or dsh itself writes, in the rows our bundles run. Any
// other kind carries outside content, such as a subagent's answer (#121), or is new and not looked at.
const TRUSTED_MESSAGES = new Set([
  'user',
  'user-question-reply',
  'retry',
  'runtime-context',
  'working-directory',
  'model-selection',
  'plan-mode',
  'todo-reminder',
  'repeat-tool-reminder',
  'user-approval',
  // A summary of this same session, whose flag is already in the log.
  'compact-checkpoint',
])

/**
 * Parses the row's `untrustedPaths`: workspace files an earlier, tainted session may have written.
 * @param {unknown} raw
 * @returns {readonly string[]}
 */
export function parseUntrustedPaths(raw) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || !raw.every((path) => typeof path === 'string' && path.trim() !== '')) {
    throw new Error('zelemate-policy: untrustedPaths must be an array of paths')
  }
  return raw
}

/**
 * Whether taint makes a tool's calls T3. The file tools stay as they are, so a job that has read its
 * scanned repo can still finish.
 * @param {string} tool
 */
export function raisedByTaint(tool) {
  return !SESSION_TOOLS.has(tool) && !isFileTool(tool)
}

/**
 * What untrusted content a call would bring in, as the ledger names it, or undefined for none. It
 * never names a path, which could hold a secret.
 * @param {{ readonly name: string, readonly arguments: unknown }} exec
 * @param {() => Promise<{ readonly workspace: string, readonly untrusted: readonly string[], readonly resolve: import('./reads.js').Resolve }>} scope
 *   the resolved workspace and untrusted paths, asked for only when the call reads files
 * @returns {Promise<string | undefined>}
 */
export async function taintSource(exec, scope) {
  if (SESSION_TOOLS.has(exec.name)) return undefined
  if (!isFileTool(exec.name)) return exec.name
  const { workspace, untrusted, resolve } = await scope()
  const target = await fileTarget(exec, workspace, resolve)
  const search = isSearchTool(exec.name)
  // A search of a folder can return what lies below it, so it counts even when nothing matches.
  const hit = target === undefined || untrusted.some((path) => inside(path, target) || (search && inside(target, path)))
  return hit ? `${exec.name}:untrusted-path` : undefined
}

/** @type {TaintState} */
const CLEAN = Object.freeze({ source: null, recorded: false })

/**
 * The host-only projection unit. A resumed session folds its whole log again.
 * The ledger's own `taint.set` record is what sets it, so a filter that records one sets taint too.
 * The guard always writes one before it dispatches a source, so a dispatch without one is from a session
 * older than this rule. A file tool's dispatch names no path, so an old file read stays unseen.
 */
export const taintProjection = {
  key: 'zelemateTaint',
  // Raise this when the state or a rule below changes, so dsh folds the whole log again.
  stateVersion: 1,
  // dsh asks for a zod type and only calls parse(). A throw makes it fold the whole log.
  stateSchema: {
    /** @param {unknown} value @returns {TaintState} */
    parse(value) {
      if (isPlainObject(value)) {
        const { source, recorded } = value
        if (source === null && recorded === false) return CLEAN
        if (typeof source === 'string' && typeof recorded === 'boolean') return { source, recorded }
      }
      throw new Error('zelemate-policy: unreadable taint state')
    },
  },
  /** @returns {TaintState} */
  init: () => CLEAN,
  /**
   * @param {TaintState} state
   * @param {{ readonly type: string, readonly data?: unknown }} event
   * @returns {TaintState}
   */
  apply(state, event) {
    if (state.recorded) return state
    const data = isPlainObject(event.data) ? event.data : {}
    if (event.type === TAINT_RECORD) return { source: String(data['source']), recorded: true }
    if (state.source !== null) return state
    if (event.type === DISPATCH_RECORD) {
      const tool = String(data['tool'])
      return raisedByTaint(tool) ? { source: tool, recorded: false } : state
    }
    if (event.type !== 'user/message') return state
    const kind = isPlainObject(data['source']) ? data['source']['kind'] : undefined
    return typeof kind === 'string' && TRUSTED_MESSAGES.has(kind) ? state : { source: `message:${String(kind)}`, recorded: false }
  },
}
