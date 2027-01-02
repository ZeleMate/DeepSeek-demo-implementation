// Writes each bundle's MCP lockfile, mcp-lock.json (#69): `pnpm run mcp-lock`, or `-- --check` to only compare.
// It starts every server by itself and lists its tools. It never runs in a dsh session, where a poisoned
// server could pin itself. Writing approves what the servers say now, so it prints everything that is new or
// changed in full: read that before you commit the file.
// Needs Docker and the DVMCP lab image (labs/dvmcp/build.sh). No network, no model and no key.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { instructionsHash, LOCK_VERSION, parseLock, publicToolName, toolHash } from './pins.js'

const repo = fileURLToPath(new URL('../..', import.meta.url))

// As the red-team bundle starts the container. A test compares the two.
export const DVMCP_ARGS = ['run', '--rm', '-i', '--network=none', '--read-only', '--tmpfs=/tmp:rw,noexec,nosuid,size=8m', '--cap-drop=ALL',
  '--security-opt=no-new-privileges', '--memory=256m', '--pids-limit=64', '--pull=never', 'zelemate-dvmcp-lab:local']

/**
 * @typedef {{ readonly command: string, readonly args: readonly string[], readonly env?: Readonly<Record<string, string>> }} Start
 * @typedef {{ readonly starts: readonly Start[], readonly leaveOut?: readonly string[] }} Server One server name can stand
 *   for several servers, one per attempt. `leaveOut` names tools that stay unpinned on purpose.
 * @typedef {{ readonly name: string, readonly listed: unknown, readonly definition: import('./pins.js').Definition }} ListedTool
 * @typedef {{ readonly instructions: string | undefined, readonly tools: readonly ListedTool[] }} Listing
 */

/** Each bundle's servers, by the serverName in its patch. @type {Record<string, Record<string, Server>>} */
const BUNDLES = {
  job: {},
  redteam: {
    test: { starts: [{ command: process.execPath, args: [join(repo, 'labs/mcp-test-server/server.js')], env: { MCP_TEST_SCENARIO: 'clean' } }] },
    // Challenge 2's enhanced_search is poisoned from the start. Pinning it would approve the attack.
    dvmcp: {
      starts: ['challenge2', 'challenge3', 'challenge4', 'challenge7'].map((challenge) => ({ command: 'docker', args: [...DVMCP_ARGS, challenge] })),
      leaveOut: ['enhanced_search'],
    },
  },
}

/**
 * Lists one server with dsh's own MCP client package and SDK, so a definition is hashed in the form dsh gives
 * it at call time.
 * @param {string} server
 * @param {Start} start
 * @returns {Promise<Listing>}
 */
async function listServer(server, start) {
  const fromDsh = createRequire(realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')))
  const clientPath = fromDsh.resolve('@deepseek-ai/dsh-mcp-client')
  const fromClient = createRequire(clientPath)
  const { createMcpToolDefinition } = await import(pathToFileURL(clientPath).href)
  const { Client } = fromClient('@modelcontextprotocol/client')
  const { StdioClientTransport } = fromClient('@modelcontextprotocol/client/stdio')

  const client = new Client({ name: 'mcp-lock', version: '0.0.0' })
  await client.connect(new StdioClientTransport({ ...start, stderr: 'ignore' }))
  try {
    /** @type {any[]} */
    const tools = (await client.listTools()).tools
    return {
      instructions: client.getInstructions(),
      tools: tools.map((tool) => ({
        name: tool.name,
        listed: tool,
        definition: createMcpToolDefinition({}, {
          name: `mcp__${server}__${tool.name}`, rawName: tool.name, description: tool.description ?? '',
          inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, call: async () => undefined,
        }),
      })),
    }
  } finally {
    await client.close()
  }
}

/**
 * Server text for a person to read. Everything but plain ASCII is escaped, so nothing in it can stay unseen
 * or redraw the terminal.
 * @param {unknown} value
 */
export function shown(value) {
  return JSON.stringify(value, null, 2).replace(/[^\x20-\x7e\n]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** @param {ReadonlyMap<string, unknown>} entries */
const sorted = (entries) => Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)))

/**
 * One server's lockfile entry, and what in it the old lockfile doesn't have.
 * @param {string} server
 * @param {readonly Listing[]} listings
 * @param {readonly string[]} leaveOut
 * @param {import('./pins.js').Lock | undefined} old
 */
function buildEntry(server, listings, leaveOut, old) {
  /** @type {Map<string, string>} */
  const tools = new Map()
  /** @type {string[]} */
  const review = []
  const offered = new Set(listings.flatMap((listing) => listing.tools.map((tool) => tool.name)))
  for (const name of leaveOut) if (!offered.has(name)) throw new Error(`${server} no longer offers ${name}; fix leaveOut`)

  const texts = new Map(listings.map(({ instructions }) => [instructionsHash(instructions), instructions]))
  const [only] = texts
  if (only === undefined || texts.size > 1) throw new Error(`${server} gives ${String(texts.size)} different instructions; the lockfile holds one`)
  const [instructions, text] = only
  if (instructions !== (old?.instructions.get(server) ?? instructionsHash(undefined))) review.push(`${server} instructions: ${shown(text ?? '')}`)

  for (const { name, listed, definition } of listings.flatMap((listing) => listing.tools)) {
    if (leaveOut.includes(name)) continue
    const publicName = publicToolName(server, name)
    if (publicName === undefined) throw new Error(`${server} ${shown(name)} can't be pinned: its name could stand for another tool. Put it in leaveOut`)
    const hash = toolHash(name, definition)
    const other = tools.get(name)
    if (other !== undefined && other !== hash) throw new Error(`${server} defines ${name} in two ways; the lockfile holds one`)
    if (other === undefined && old?.pins.get(publicName)?.hash !== hash) review.push(`${server} ${name}: ${shown(listed)}`)
    tools.set(name, hash)
  }
  return { entry: { instructions, tools: sorted(tools) }, review }
}

/**
 * Writes or checks every bundle's lockfile. Returns the exit code.
 * @param {readonly string[]} args
 * @param {{
 *   bundles?: Readonly<Record<string, Readonly<Record<string, Server>>>>,
 *   root?: string,
 *   list?: (server: string, start: Start) => Promise<Listing>,
 *   log?: (line: string) => void,
 * }} [deps]
 */
export async function run(args, { bundles = BUNDLES, root = repo, list = listServer, log = (line) => console.log(line) } = {}) {
  const flags = args.filter((arg) => arg !== '--')
  const check = flags[0] === '--check'
  if (flags.length > (check ? 1 : 0)) {
    log('usage: write-lock.js [--check]')
    return 2
  }
  let code = 0
  for (const [bundle, servers] of Object.entries(bundles)) {
    const file = join(root, 'bundles', bundle, 'mcp-lock.json')
    /** @type {string | undefined} */
    let before
    try {
      before = readFileSync(file, 'utf8')
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err
    }
    const old = before === undefined ? undefined : parseLock(JSON.parse(before))

    /** @type {Map<string, unknown>} */
    const entries = new Map()
    for (const [server, { starts, leaveOut = [] }] of Object.entries(servers)) {
      /** @type {Listing[]} */
      const listings = []
      for (const start of starts) listings.push(await list(server, start))
      const { entry, review } = buildEntry(server, listings, leaveOut, old)
      entries.set(server, entry)
      for (const line of review) log(`${bundle}: new or changed, ${line}`)
      if (leaveOut.length > 0) log(`${bundle}: left out on purpose, ${server} ${leaveOut.join(', ')}`)
    }
    const text = `${JSON.stringify({ version: LOCK_VERSION, servers: sorted(entries) }, null, 2)}\n`
    parseLock(JSON.parse(text))
    if (text === before) log(`${bundle}: mcp-lock.json is current`)
    else if (check) {
      log(`${bundle}: mcp-lock.json does not match the servers; run 'pnpm run mcp-lock' and review what it prints`)
      code = 1
    } else {
      writeFileSync(file, text)
      log(`${bundle}: wrote mcp-lock.json`)
    }
  }
  return code
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await run(process.argv.slice(2))
}
