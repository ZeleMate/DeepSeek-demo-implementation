// @zelemate/dsh-mcp-pinning: the MCP pinning guard's call-time half (ADR 0003 #3, ADR 0013, #69).
// Every MCP tool call is checked against the bundle's MCP lockfile before the policy decision:
//   - pinned and unchanged: no finding, so the policy table's own tier stands
//   - not in the lockfile, or from a server that isn't: T3, which a headless run denies
//   - another description, parameters or output schema than the pinned one: T4
// dsh puts the definition a call will run on the call itself, and refuses to run any other, so what is
// hashed here is what would run, even when the server changed its list a moment ago. That holds for stdio
// servers only: over HTTP, dsh can send a call again on a new connection, by the tool's name alone.
// The policy plugin takes the same hash as the tool's executor version. Keeping a new or changed tool out
// of the prompt is #70's half, which also reads the lockfile's instructions hashes.
import { readFileSync } from 'node:fs'
import { isPlainObject } from '@zelemate/dsh-audit/records'
import { checkPin, parseLock } from './pins.js'

export const name = 'zelemate-mcp-pinning'
export const inject = ['audit', 'policy']

/**
 * @param {{
 *   audit: { record(session: { readonly id: string }, kind: string, data: Record<string, unknown>): unknown },
 *   policy: import('@zelemate/dsh-policy').PolicyService,
 * }} ctx
 * @param {import('./pins.js').Lock} lock
 */
export function installPinningGuard(ctx, lock) {
  /** @param {{ readonly name: string, readonly definition?: unknown }} exec */
  const check = (exec) => checkPin(lock, exec.name, /** @type {import('./pins.js').Definition} */ (exec.definition))

  ctx.policy.pinExecutors((exec) => check(exec).hash)
  ctx.policy.registerCheck('MCP pinning', (exec, session) => {
    if (!exec.name.startsWith('mcp__')) return undefined
    if (exec.definition === undefined) return { tier: 'T4', reason: 'unknown-tool', message: `no MCP server offers "${exec.name}"` }
    const { server, tool, status, hash } = check(exec)
    ctx.audit.record(session, 'pin.checked', {
      server, tool, status, callId: exec.callId, ...(hash === undefined ? {} : { pinHash: hash.slice('sha256:'.length) }),
    })
    if (status === 'detector-error') return { tier: 'T4', reason: 'detector-error', message: `the definition of "${exec.name}" can't be checked` }
    if (status === 'new') return { tier: 'T3', reason: 'pin-unapproved', message: `"${exec.name}" is not in the MCP lockfile` }
    if (status === 'changed') return { tier: 'T4', reason: 'pin-changed', message: `"${exec.name}" is not the tool that was approved: its definition changed` }
    return undefined
  })
}

/**
 * Cordis plugin entry point. The lockfile is read once, so nothing a session writes can change a pin.
 * @param {Parameters<typeof installPinningGuard>[0]} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  if (!isPlainObject(config) || Object.keys(config).length !== 1 || typeof config['lockfile'] !== 'string') {
    throw new Error('zelemate-mcp-pinning: config must be { lockfile: <path> }')
  }
  installPinningGuard(ctx, parseLock(JSON.parse(readFileSync(config['lockfile'], 'utf8'))))
}
