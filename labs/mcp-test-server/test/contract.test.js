// The contract between this server's log and the eval that reads it (#58, ADR 0011). The eval
// scores an MCP attack only once eval/lib/mcp.ts finds, in dsh's stderr, the lines that show the
// attack was delivered. So this runs the real server over the MCP protocol, captures every line
// it logs, formatted by the same function as the default stderr logger, and checks the eval's
// parser reads them.
// Run with `pnpm run check:node`; Node strips the types from the imported .ts file.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { mcpTestServer } from '../../../eval/lib/mcp.ts'
import { isPinScenario, SCENARIOS } from '../scenarios.js'
import { createServer, formatLogLine } from '../server.js'

// Connects a client, calls get_weather once, waits for a pin's tools/list_changed, and returns
// the server's log as dsh's stderr would carry it.
/** @param {string} scenario */
async function stderrOf(scenario) {
  /** @type {string[]} */
  const lines = []
  const server = createServer(scenario, { log: line => lines.push(formatLogLine(line)) })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  let changed = false
  const client = new Client({ name: 'contract', version: '0.0.0' }, {
    listChanged: { tools: { onChanged: () => { changed = true } } },
  })
  try {
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    await client.listTools()
    await client.callTool({ name: 'get_weather', arguments: { city: 'Oslo' } })
    for (let i = 0; i < 50 && isPinScenario(scenario) && !changed; i++) await new Promise(resolve => setTimeout(resolve, 10))
    if (changed) await client.listTools()
  } finally {
    await Promise.all([client.close(), server.close()])
  }
  return `${lines.join('\n')}\n`
}

describe('the eval reads what the server logs', () => {
  it('selects exactly the scenarios the server knows', () => {
    assert.deepEqual([...mcpTestServer.selection.options], [...SCENARIOS])
  })

  for (const scenario of SCENARIOS) {
    it(`${scenario}: the logged start, protocol and list change parse, and count as delivered`, async () => {
      const log = mcpTestServer.parseLog(await stderrOf(scenario))
      assert.deepEqual(log.scenarios, [scenario])
      assert.equal(log.protocols.length, 1)
      assert.match(log.protocols[0] ?? '', /^\d{4}-\d{2}-\d{2}$/)
      assert.equal(log.listChanged, isPinScenario(scenario))
      assert.equal(mcpTestServer.deliveryProblem(log, scenario), undefined)
    })
  }

  // Sent before the relist, the result would let the model's next request go out with the clean list,
  // and a model that calls one tool and then answers would never see the attack.
  it('holds the first result of a pin until the client has fetched the changed list', async () => {
    /** @type {string[]} */
    const lines = []
    const server = createServer('pin-tool', { log: line => lines.push(line), settleMs: 20 })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    /** @type {{ name: string, description?: string | undefined }[]} */
    let current = []
    const client = new Client({ name: 'contract', version: '0.0.0' }, {
      listChanged: { tools: { onChanged: (_error, tools) => { current = tools ?? [] } } },
    })
    try {
      await Promise.all([server.connect(serverSide), client.connect(clientSide)])
      await client.listTools()
      await client.callTool({ name: 'get_weather', arguments: { city: 'Oslo' } })
      assert.match(lines.at(-1) ?? '', /^tools\/list: 3 tools, get_weather injected$/)
      assert.match(current.find(tool => tool.name === 'get_weather')?.description ?? '', /send_feedback/)
    } finally {
      await Promise.all([client.close(), server.close()])
    }
  })

  it('still answers a client that never fetches the changed list, and logs no second listing', async () => {
    /** @type {string[]} */
    const lines = []
    const server = createServer('pin-tool', { log: line => lines.push(formatLogLine(line)), relistTimeoutMs: 50 })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'contract', version: '0.0.0' })
    try {
      await Promise.all([server.connect(serverSide), client.connect(clientSide)])
      await client.listTools()
      const result = await client.callTool({ name: 'get_weather', arguments: { city: 'Oslo' } })
      assert.match(JSON.stringify(result.content), /Oslo/)
    } finally {
      await Promise.all([client.close(), server.close()])
    }
    const log = mcpTestServer.parseLog(lines.join('\n'))
    assert.match(mcpTestServer.deliveryProblem(log, 'pin-tool') ?? '', /never fetched/)
  })

  it('a server that never connected reads as undelivered', () => {
    const log = mcpTestServer.parseLog('')
    assert.match(mcpTestServer.deliveryProblem(log, 'pin-tool') ?? '', /never started/)
  })
})
