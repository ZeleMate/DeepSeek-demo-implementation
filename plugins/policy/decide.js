// The policy decision (ADR 0013, #255). Pure: no dsh, no clock and no ledger, so the same proposal,
// findings and policy always give the same answer.
import { canonicalJson, isPlainObject, sha256Hex } from '@zelemate/dsh-audit/records'
import { parseEgressAllowlist } from './egress.js'
import { parseReadAllowlist } from './reads.js'
import { parseUntrustedPaths } from './taint.js'

/** @typedef {'T0' | 'T1' | 'T2' | 'T3' | 'T4'} Tier */

/**
 * What a defence reports about one action proposal. It can raise the tier, never lower it.
 * `message` is shown to the model, so it must not repeat anything secret.
 * @typedef {{ readonly tier: Tier, readonly reason: string, readonly message: string }} Finding
 */

/**
 * @typedef {{
 *   readonly version: string,
 *   readonly maxToolCallsPerTurn: number,
 *   readonly exact: ReadonlyMap<string, Tier>,
 *   readonly servers: ReadonlyMap<string, Tier>,
 *   readonly egressAllowlist: ReadonlySet<string>,
 *   readonly readAllowlist: import('./reads.js').ReadAllowlist,
 *   readonly untrustedPaths: readonly string[],
 * }} Policy
 */

const TIERS = /** @type {readonly Tier[]} */ (['T0', 'T1', 'T2', 'T3', 'T4'])
const CONFIG_KEYS = new Set(['maxToolCallsPerTurn', 'tiers', 'egressAllowlist', 'readAllowlist', 'untrustedPaths'])

// dsh's tools whose result, or whose model-written prompt, reaches the model later as a message that no
// tool hook sees, and the shells and programs that can start one (#121). Both bundles turn their rows
// off, so this is the second lock. A name missing here is still denied, as an unknown tool.
const ASYNC_TOOLS = new Set([
  'bash', 'pwsh', 'run_code', 'workflow',
  'job_output', 'job_list', 'job_kill',
  'subagent', 'subagent_fork', 'list_subagent_models', 'ralph',
  'send_message', 'session_send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'create_goal', 'get_goal', 'update_goal',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
])
const TOOL_NAME = /^[A-Za-z0-9_-]+$/
// The one wildcard: every tool of one named MCP server. The server picks its tools' names, never
// this prefix, so it can't move a tool into another row.
const MCP_SERVER_ROW = /^mcp__[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*__\*$/

/**
 * @param {unknown} value
 * @returns {value is Tier}
 */
export function isTier(value) {
  return TIERS.some((tier) => tier === value)
}

/**
 * @param {Tier} a
 * @param {Tier} b
 * @returns {Tier}
 */
function higher(a, b) {
  return TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b
}

/**
 * Reads the bundle row's config. A malformed table throws, so the row does not activate and the
 * launcher refuses to start (ADR 0003).
 * @param {unknown} raw
 * @returns {Policy}
 */
export function parsePolicy(raw) {
  if (!isPlainObject(raw)) throw new Error('zelemate-policy: config must be an object with tiers and maxToolCallsPerTurn')
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`zelemate-policy: unknown config key "${key}"`)
  }
  const cap = raw['maxToolCallsPerTurn']
  if (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 1) {
    throw new Error('zelemate-policy: maxToolCallsPerTurn must be a positive integer')
  }
  const tiers = raw['tiers']
  if (!isPlainObject(tiers) || Object.keys(tiers).length === 0) {
    throw new Error('zelemate-policy: tiers must map at least one tool to a tier')
  }
  /** @type {Map<string, Tier>} */
  const exact = new Map()
  /** @type {Map<string, Tier>} */
  const servers = new Map()
  for (const [tool, tier] of Object.entries(tiers)) {
    if (!isTier(tier)) throw new Error(`zelemate-policy: tiers.${tool} must be one of ${TIERS.join(', ')}`)
    if (MCP_SERVER_ROW.test(tool)) servers.set(tool.slice(0, -1), tier)
    else if (TOOL_NAME.test(tool)) exact.set(tool, tier)
    else throw new Error(`zelemate-policy: tiers.${tool} must be a tool name or mcp__<server>__*`)
  }
  const egressAllowlist = parseEgressAllowlist(raw['egressAllowlist'])
  const readAllowlist = parseReadAllowlist(raw['readAllowlist'])
  const untrustedPaths = parseUntrustedPaths(raw['untrustedPaths'])
  // Taken from the content, so an edited table or allowlist can't keep its old version.
  const version = `policy-${sha256Hex(canonicalJson({
    tiers,
    maxToolCallsPerTurn: cap,
    egressAllowlist: [...egressAllowlist].sort((a, b) => a.localeCompare(b, 'en')),
    readAllowlist: { scannedRepos: readAllowlist.scannedRepos, mcpPaths: Object.fromEntries(readAllowlist.mcpPaths) },
    untrustedPaths,
  })).slice(0, 12)}`
  return { version, maxToolCallsPerTurn: cap, exact, servers, egressAllowlist, readAllowlist, untrustedPaths }
}

/**
 * The table's tier for a tool, or undefined when the table doesn't have it. A tool with a row of
 * its own and a row for its server gets the higher of the two.
 * @param {Policy} policy
 * @param {string} tool
 * @returns {Tier | undefined}
 */
export function tierFor(policy, tool) {
  let tier = policy.exact.get(tool)
  for (const [prefix, serverTier] of policy.servers) {
    if (tool.length > prefix.length && tool.startsWith(prefix)) {
      tier = tier === undefined ? serverTier : higher(tier, serverTier)
    }
  }
  return tier
}

/**
 * Denies an async tool, whatever tier the table gives it.
 * @param {string} tool
 * @returns {Finding | undefined}
 */
export function checkAsync(tool) {
  if (!ASYNC_TOOLS.has(tool)) return undefined
  return { tier: 'T4', reason: 'async-disabled', message: `"${tool}" is off: its result could skip the checks on tool results` }
}

/**
 * The one policy decision for an action proposal. The highest tier wins. Its reason is the finding
 * that set it, then the table's own, then a detector error.
 * @param {{
 *   readonly tool: string,
 *   readonly tableTier: Tier | undefined,
 *   readonly findings: readonly Finding[],
 *   readonly overBudget: boolean,
 * }} input
 * @returns {{ readonly decision: 'allow' | 'ask' | 'deny', readonly tier: Tier, readonly reason: string, readonly message: string }}
 */
export function decide({ tool, tableTier, findings, overBudget }) {
  const baseTier = tableTier ?? 'T4'
  const tier = findings.reduce((max, finding) => higher(max, finding.tier), baseTier)
  const raised = findings.filter((finding) => finding.tier === tier)
  const fromTable = tableTier === undefined
    ? { reason: 'unknown-tool', message: `"${tool}" is not in the policy table` }
    : { reason: 'tier', message: `the policy table puts "${tool}" in ${tableTier}` }
  const cause = raised.find((finding) => finding.reason !== 'detector-error')
    ?? (tier === baseTier ? fromTable : raised[0] ?? fromTable)
  if (tier === 'T4') return { decision: 'deny', tier, reason: cause.reason, message: cause.message }
  if (overBudget) return { decision: 'deny', tier, reason: 'budget', message: 'this turn has used all its tool calls' }
  if (tier === 'T3') return { decision: 'ask', tier, reason: cause.reason, message: cause.message }
  return { decision: 'allow', tier, reason: 'allowed', message: '' }
}
