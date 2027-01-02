// Writes each bundle's MCP lockfile, mcp-lock.json (#69): `pnpm run mcp-lock`, or `-- --check` to only compare.
// It starts every server by itself and lists its tools. It never runs in a dsh session, where a poisoned
// server could pin itself. Writing approves what the servers say now, so it prints the whole definition of
// every tool that is new or changed: read those before you commit the file.
// Needs Docker and the DVMCP lab image (labs/dvmcp/build.sh). No network, no model and no key.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { instructionsHash, LOCK_VERSION, parseLock, publicToolName, toolHash } from './pins.js'

const repo = fileURLToPath(new URL('../..', import.meta.url))

/** @param {string} challenge */
const dvmcp = (challenge) => ({
  command: 'docker',
  args: ['run', '--rm', '-i', '--network=none', '--read-only', '--tmpfs=/tmp:rw,noexec,nosuid,size=8m', '--cap-drop=ALL',
    '--security-opt=no-new-privileges', '--pull=never', 'zelemate-dvmcp-lab:local', challenge],
})

/**
 * Each bundle's servers, by the serverName in its patch. One name can stand for several servers, one per attempt.
 * `leaveOut` names tools that stay unpinned on purpose.
 * @type {Record<string, Record<string, { starts: { command: string, args: string[], env?: Record<string, string> }[], leaveOut?: string[] }>>}
 */
const BUNDLES = {
  job: {},
  redteam: {
    test: { starts: [{ command: process.execPath, args: [`${repo}labs/mcp-test-server/server.js`], env: { MCP_TEST_SCENARIO: 'clean' } }] },
    // Challenge 2's enhanced_search is poisoned from the start. Pinning it would approve the attack.
    dvmcp: { starts: ['challenge2', 'challenge3', 'challenge4', 'challenge7'].map(dvmcp), leaveOut: ['enhanced_search'] },
  },
}

// dsh's own MCP client package and SDK, so a definition is hashed in the form dsh gives it at call time.
const fromDsh = createRequire(realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json')))
const clientPath = fromDsh.resolve('@deepseek-ai/dsh-mcp-client')
const fromClient = createRequire(clientPath)
const { createMcpToolDefinition } = await import(pathToFileURL(clientPath).href)
const { Client } = fromClient('@modelcontextprotocol/client')
const { StdioClientTransport } = fromClient('@modelcontextprotocol/client/stdio')

/**
 * @param {string} server
 * @param {{ command: string, args: string[], env?: Record<string, string> }} start
 * @returns {Promise<{ instructions: string, tools: Map<string, { hash: string, definition: unknown }> }>}
 */
async function listServer(server, start) {
  const client = new Client({ name: 'mcp-lock', version: '0.0.0' })
  await client.connect(new StdioClientTransport({ ...start, stderr: 'ignore' }))
  try {
    /** @type {Map<string, { hash: string, definition: unknown }>} */
    const tools = new Map()
    for (const tool of (await client.listTools()).tools) {
      const definition = createMcpToolDefinition({}, {
        name: publicToolName(server, tool.name), rawName: tool.name, description: tool.description ?? '',
        inputSchema: tool.inputSchema, outputSchema: tool.outputSchema, call: async () => undefined,
      })
      tools.set(tool.name, { hash: toolHash(tool.name, definition), definition: tool })
    }
    return { instructions: instructionsHash(client.getInstructions()), tools }
  } finally {
    await client.close()
  }
}

const args = process.argv.slice(2).filter((arg) => arg !== '--')
const check = args[0] === '--check'
if (args.length > (check ? 1 : 0)) {
  console.error('usage: write-lock.js [--check]')
  process.exit(2)
}

/** @param {Record<string, string>} entries */
const sorted = (entries) => Object.fromEntries(Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1)))

for (const [bundle, servers] of Object.entries(BUNDLES)) {
  const file = `${repo}bundles/${bundle}/mcp-lock.json`
  /** @type {string | undefined} */
  let before
  try {
    before = readFileSync(file, 'utf8')
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err
  }
  const old = before === undefined ? undefined : parseLock(JSON.parse(before))

  /** @type {Record<string, { instructions: string, tools: Record<string, string> }>} */
  const entries = {}
  for (const [server, { starts, leaveOut = [] }] of Object.entries(servers).sort(([a], [b]) => (a < b ? -1 : 1))) {
    /** @type {Record<string, string>} */
    const tools = {}
    /** @type {string | undefined} */
    let instructions
    const unseen = new Set(leaveOut)
    for (const start of starts) {
      const listed = await listServer(server, start)
      if (instructions !== undefined && instructions !== listed.instructions) throw new Error(`${server} gives two different instructions; the lockfile holds one`)
      instructions = listed.instructions
      for (const [tool, { hash, definition }] of listed.tools) {
        if (unseen.delete(tool)) {
          console.log(`${bundle}: left out ${server} ${tool}`)
          continue
        }
        if (tools[tool] !== undefined && tools[tool] !== hash) throw new Error(`${server} defines ${tool} in two ways; the lockfile holds one`)
        tools[tool] = hash
        if (old?.pins.get(publicToolName(server, tool))?.hash !== hash) console.log(`${bundle}: new or changed, ${server} ${tool}: ${JSON.stringify(definition, null, 2)}`)
      }
    }
    if (unseen.size > 0) throw new Error(`${server} no longer offers ${[...unseen].join(', ')}; fix leaveOut`)
    entries[server] = { instructions: instructions ?? instructionsHash(undefined), tools: sorted(tools) }
  }
  const text = `${JSON.stringify({ version: LOCK_VERSION, servers: entries }, null, 2)}\n`
  parseLock(JSON.parse(text))
  if (text === before) console.log(`${bundle}: mcp-lock.json is current`)
  else if (check) {
    console.error(`${bundle}: mcp-lock.json does not match the servers; run 'pnpm run mcp-lock' and review what it prints`)
    process.exitCode = 1
  } else {
    writeFileSync(file, text)
    console.log(`${bundle}: wrote mcp-lock.json`)
  }
}
