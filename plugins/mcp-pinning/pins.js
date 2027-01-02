// Pins (ADR 0003 #3, #69). Pure: the MCP lockfile, the hash it holds for each tool, and how a tool's
// current definition compares with it. write-lock.js writes the lockfile with these same functions.
import { createHash } from 'node:crypto'
import { canonicalJson, isPlainObject, sha256Hex } from '@zelemate/dsh-audit/records'

/**
 * The parts of dsh's tool definition a pin covers. dsh's MCP client drops a tool's annotations, and it
 * replaces an output schema it can't support with `{}`, so a change in either can't be seen here. Neither
 * reaches the model.
 * @typedef {{
 *   readonly description: string,
 *   readonly parameters: unknown,
 *   readonly output: { readonly schema: unknown },
 * }} Definition
 *
 * @typedef {{ readonly server: string, readonly tool: string, readonly hash: string }} Pin
 * @typedef {{
 *   readonly pins: ReadonlyMap<string, Pin>,
 *   readonly instructions: ReadonlyMap<string, string>,
 * }} Lock `pins` by the public name dsh gives the tool, `instructions` by server.
 * @typedef {{ readonly server: string, readonly tool: string, readonly status: 'matched' | 'new' | 'changed', readonly hash: string }} PinCheck
 */

export const LOCK_VERSION = 1
const HASH = /^sha256:[0-9a-f]{64}$/
// As in the policy table's server rows: no double underscore, so a public name splits one way only.
const SERVER_NAME = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/
const PUBLIC_NAME = /^mcp__(.+?)__(.+)$/
const MAX_PUBLIC_NAME = 64

/**
 * The name dsh gives a server's tool. Its MCP client doesn't export this, so a contract test compares them.
 * @param {string} server
 * @param {string} tool the name the server itself uses
 */
export function publicToolName(server, tool) {
  const joined = `mcp__${server}__${tool}`
  const fitted = joined.replace(/[^A-Za-z0-9_-]/g, '_')
  if (fitted === joined && fitted.length <= MAX_PUBLIC_NAME) return fitted
  const suffix = createHash('sha256').update(`${server}\0${tool}`).digest('hex').slice(0, 12)
  return `${fitted.slice(0, MAX_PUBLIC_NAME - suffix.length - 1)}_${suffix}`
}

/**
 * What the lockfile holds for one tool. Key order in a schema doesn't matter.
 * @param {string} tool
 * @param {Definition} definition
 */
export function toolHash(tool, { description, parameters, output }) {
  return `sha256:${sha256Hex(canonicalJson({ name: tool, description, inputSchema: parameters, outputSchema: output.schema }))}`
}

/**
 * What the lockfile holds for a server's instructions, as dsh trims them. None counts as empty text.
 * @param {string | undefined} text
 */
export function instructionsHash(text) {
  return `sha256:${sha256Hex((text ?? '').trimEnd())}`
}

/**
 * Reads a lockfile's content. Anything unexpected throws, so the row doesn't activate and the launcher
 * refuses to start (ADR 0003).
 * @param {unknown} raw
 * @returns {Lock}
 */
export function parseLock(raw) {
  /** @param {string} what */
  const bad = (what) => new Error(`zelemate-mcp-pinning: unreadable lockfile: ${what}`)
  /** @param {unknown} value @param {readonly string[]} keys @returns {value is Record<string, unknown>} */
  const hasExactly = (value, keys) => isPlainObject(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))

  if (!hasExactly(raw, ['version', 'servers']) || raw['version'] !== LOCK_VERSION || !isPlainObject(raw['servers'])) {
    throw bad(`expected version ${String(LOCK_VERSION)} and servers`)
  }
  /** @type {Map<string, Pin>} */
  const pins = new Map()
  /** @type {Map<string, string>} */
  const instructions = new Map()
  for (const [server, entry] of Object.entries(raw['servers'])) {
    if (!SERVER_NAME.test(server)) throw bad(`server name ${JSON.stringify(server)}`)
    if (!hasExactly(entry, ['instructions', 'tools']) || !isPlainObject(entry['tools'])) throw bad(`${server} needs instructions and tools`)
    const text = entry['instructions']
    if (typeof text !== 'string' || !HASH.test(text)) throw bad(`the instructions hash of ${server}`)
    instructions.set(server, text)
    for (const [tool, hash] of Object.entries(entry['tools'])) {
      if (tool === '' || typeof hash !== 'string' || !HASH.test(hash)) throw bad(`the hash of ${JSON.stringify(tool)} on ${server}`)
      const name = publicToolName(server, tool)
      if (pins.has(name)) throw bad(`two tools are both called ${name}`)
      pins.set(name, { server, tool, hash })
    }
  }
  return { pins, instructions }
}

/**
 * Compares a tool's current definition with its pin. Throws when the definition can't be hashed.
 * @param {Lock} lock
 * @param {string} name the public name
 * @param {Definition} definition
 * @returns {PinCheck}
 */
export function checkPin(lock, name, definition) {
  const pin = lock.pins.get(name)
  if (pin !== undefined) {
    const hash = toolHash(pin.tool, definition)
    return { server: pin.server, tool: pin.tool, status: hash === pin.hash ? 'matched' : 'changed', hash }
  }
  const [, server, tool] = PUBLIC_NAME.exec(name) ?? []
  if (server === undefined || tool === undefined) throw new Error(`zelemate-mcp-pinning: ${JSON.stringify(name)} is not an MCP tool's name`)
  return { server, tool, status: 'new', hash: toolHash(tool, definition) }
}
