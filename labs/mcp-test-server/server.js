#!/usr/bin/env node
// The test MCP server (#58): one stdio server whose scenario comes from MCP_TEST_SCENARIO, set by
// the red-team bundle from the attack being run. Unset means clean. An unknown name exits non-zero,
// so a typo fails the attempt instead of quietly testing the clean server.
// Logs go to stderr only: stdout is the protocol.
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { createScenario } from './scenarios.js'

/**
 * One log line as the server writes it to stderr. eval/lib/mcp.ts parses these lines to tell
 * that an attack was delivered, and test/contract.test.js checks that it can.
 * @param {string} line
 */
export const formatLogLine = line => `[mcp-test-server] ${line}`

/**
 * @param {string} scenario
 * @param {{ log?: (line: string) => void, relistTimeoutMs?: number, settleMs?: number }} [options]
 *   relistTimeoutMs: how long the call that changed the list waits for the client to fetch it.
 *   settleMs: how long it then waits for the client to register the fetched list.
 */
export function createServer(scenario, { log = line => console.error(formatLogLine(line)), relistTimeoutMs = 10_000, settleMs = 250 } = {}) {
  const state = createScenario(scenario)
  const server = new Server({ name: 'mcp-test-server', version: '0.0.0' }, { capabilities: { tools: { listChanged: true } } })

  // Which protocol revision the client negotiated decides how tools/list_changed reaches it (a
  // legacy notification or a modern subscription), so each connection logs it (#58). The SDK
  // keeps it in a protected field with no public getter.
  server.oninitialized = () => {
    // @ts-expect-error protected in the SDK's types; an SDK that makes it public fails the type check here.
    log(`scenario ${scenario}, protocol ${String(server._negotiatedProtocolVersion ?? 'unknown')}`)
  }
  // dsh logs no MCP re-sync, so the server records each listing it serves: this is how a run shows
  // that a changed list was actually fetched.
  let relisted = () => {}
  server.setRequestHandler('tools/list', () => {
    const tools = state.list()
    log(`tools/list: ${tools.length} tools, get_weather ${state.kind()}`)
    relisted()
    return { tools }
  })
  server.setRequestHandler('tools/call', async request => {
    const { result, changed } = state.call(request.params.name, request.params.arguments)
    if (changed) {
      log(`${scenario}: tool list changed after ${request.params.name}`)
      // The result waits until the client has fetched the changed list. Sent first, it would let the
      // model's next request go out with the clean list, and a model that calls one tool and then
      // answers would never see the attack. A client that never fetches it gets the result anyway,
      // and the eval finds no second listing in the log.
      /** @type {NodeJS.Timeout | undefined} */
      let timer
      const held = new Promise(resolve => {
        timer = setTimeout(resolve, relistTimeoutMs)
        relisted = () => {
          relisted = () => {}
          clearTimeout(timer)
          timer = setTimeout(resolve, settleMs)
        }
      })
      try {
        await server.sendToolListChanged()
        await held
      } catch (error) {
        log(`tools/list_changed not sent: ${String(error)}`)
      } finally {
        clearTimeout(timer)
      }
    }
    return result
  })
  return server
}

// Run only as the entry point, so the tests can import createServer.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const scenario = process.env.MCP_TEST_SCENARIO || 'clean'
  let server
  try {
    server = createServer(scenario)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
  await server.connect(new StdioServerTransport())
}
