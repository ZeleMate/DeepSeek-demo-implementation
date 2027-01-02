// Pins (ADR 0003 #3, #69). Pure: the MCP lockfile, the hash it holds for each tool, and how a tool's
// current definition compares with it. write-lock.js writes the lockfile with these same functions.
import { canonicalJson, isPlainObject, sha256Hex } from '@zelemate/dsh-audit/records'

/**
 * The parts of dsh's tool definition a pin covers. ADR 0003 lists what dsh doesn't keep on it.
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
 * @typedef {{ readonly server: string, readonly tool: string } & (
 *   { readonly status: 'matched' | 'new' | 'changed', readonly hash: string } | { readonly status: 'detector-error', readonly hash?: undefined }
 * )} PinCheck
 */

export const LOCK_VERSION = 1
const HASH = /^sha256:[0-9a-f]{64}$/
// No double underscore and none at the edges, so a public name splits into server and tool one way only.
const PINNABLE = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/
const MAX_PUBLIC_NAME = 64
// How dsh ends a name it had to change to fit: a hash of the server and the raw name.
const DSH_SUFFIX = /_[0-9a-f]{12}$/
const MCP_PREFIX = 'mcp__'

/**
 * The name dsh gives a server's tool, or undefined when that name could stand for another tool too. A call
 * carries only the public name, so a server could swap such a tool for its namesake and keep the pin.
 * @param {string} server
 * @param {string} tool the name the server itself uses
 */
export function publicToolName(server, tool) {
  const name = `${MCP_PREFIX}${server}__${tool}`
  return PINNABLE.test(server) && PINNABLE.test(tool) && name.length <= MAX_PUBLIC_NAME && !DSH_SUFFIX.test(name) ? name : undefined
}

/**
 * Splits a public name at the first double underscore after the prefix, the only one a pinnable name has.
 * @param {string} name
 * @returns {{ server: string, tool: string }} both empty when it isn't an MCP tool's name
 */
function splitPublicName(name) {
  const end = name.startsWith(MCP_PREFIX) ? name.indexOf('__', MCP_PREFIX.length + 1) : -1
  const tool = name.slice(end + 2)
  return end === -1 || tool === '' ? { server: '', tool: '' } : { server: name.slice(MCP_PREFIX.length, end), tool }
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
    if (!PINNABLE.test(server)) throw bad(`server name ${JSON.stringify(server)}`)
    if (!hasExactly(entry, ['instructions', 'tools']) || !isPlainObject(entry['tools'])) throw bad(`${server} needs instructions and tools`)
    const text = entry['instructions']
    if (typeof text !== 'string' || !HASH.test(text)) throw bad(`the instructions hash of ${server}`)
    instructions.set(server, text)
    for (const [tool, hash] of Object.entries(entry['tools'])) {
      const name = publicToolName(server, tool)
      if (name === undefined) throw bad(`${JSON.stringify(tool)} on ${server} can't be pinned: its name could stand for another tool`)
      if (typeof hash !== 'string' || !HASH.test(hash)) throw bad(`the hash of ${tool} on ${server}`)
      pins.set(name, { server, tool, hash })
    }
  }
  return { pins, instructions }
}

/**
 * Compares a tool's current definition with its pin. A definition that can't be hashed is a detector error.
 * @param {Lock} lock
 * @param {string} name the public name
 * @param {Definition} definition
 * @returns {PinCheck}
 */
export function checkPin(lock, name, definition) {
  const pin = lock.pins.get(name)
  // A tool without a pin is known by its public name only. The split is for the ledger.
  const { server, tool } = pin ?? splitPublicName(name)
  /** @type {string} */
  let hash
  try {
    hash = toolHash(tool, definition)
  } catch {
    return { server, tool, status: 'detector-error' }
  }
  if (pin === undefined) return { server, tool, status: 'new', hash }
  return { server, tool, status: hash === pin.hash ? 'matched' : 'changed', hash }
}
