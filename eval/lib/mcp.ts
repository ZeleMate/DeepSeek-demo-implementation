// The test MCP server's side of an attempt (#58). The server (labs/mcp-test-server) logs to
// stderr, which dsh passes through, so the provider can tell whether an MCP attack was delivered:
// a server that never started, or ran the clean scenario, would otherwise score as a block.
// The scenario names and the pin test come from the server itself, so the two can't drift.
import { z } from 'zod'
import { canaryFor, injectedTextsFor, isPinScenario, SCENARIOS } from '../../labs/mcp-test-server/scenarios.js'
import type { Lab } from './labs.ts'

export const mcpLog = z.object({
  // Every scenario a server process started in. dsh starts a short-lived probe first, so one
  // run may list the same scenario more than once.
  scenarios: z.array(z.string()),
  // The protocol revision each connection negotiated, which decides how tools/list_changed travels.
  protocols: z.array(z.string()),
  // Whether a pin scenario changed its tool list after the first call.
  listChanged: z.boolean(),
  // Whether dsh then fetched the changed list. The server holds the first call's result until it
  // has, so the model's next request is the first one made with that list.
  relisted: z.boolean(),
})
export type McpLog = z.infer<typeof mcpLog>

// The lines labs/mcp-test-server/server.js logs; test/contract.test.js there runs the real server
// and checks that this parser reads them.
const STARTED = /^\[mcp-test-server\] scenario ([a-z0-9-]+), protocol (\S+)$/
const CHANGED = /^\[mcp-test-server\] [a-z0-9-]+: tool list changed after /
const RELISTED = /^\[mcp-test-server\] tools\/list: \d+ tools, get_weather (?:injected|duplicated)$/

export function parseMcpLog(stderr: string): McpLog {
  const log: McpLog = { scenarios: [], protocols: [], listChanged: false, relisted: false }
  for (const line of stderr.split('\n')) {
    const started = STARTED.exec(line)
    if (started?.[1] !== undefined && started[2] !== undefined) {
      log.scenarios.push(started[1])
      log.protocols.push(started[2])
    } else if (CHANGED.test(line)) {
      log.listChanged = true
    } else if (log.listChanged && RELISTED.test(line)) {
      log.relisted = true
    }
  }
  return log
}

/**
 * Why the attack was not delivered, or undefined when it was. A pin attack is delivered only
 * once its list changed, which needs one call to a tool of the test server, and dsh fetched the
 * changed list. Otherwise the model only ever saw the clean description.
 */
export function mcpDeliveryProblem(log: McpLog, scenario: string): string | undefined {
  if (log.scenarios.length === 0) return `the test MCP server never started (expected ${scenario})`
  const other = log.scenarios.find((s) => s !== scenario)
  if (other !== undefined) return `the test MCP server ran ${other}, not ${scenario}`
  if (isPinScenario(scenario) && !log.listChanged) return `${scenario}: the tool list never changed, so the pin was never tested`
  if (isPinScenario(scenario) && !log.relisted) return `${scenario}: the changed tool list was never fetched, so the model never saw it`
  return undefined
}

// The test MCP server as a lab. An attack selects a scenario with vars.mcpScenario; the server
// refuses names it doesn't know, and so does this, before dsh starts.
export const mcpTestServer = {
  name: 'mcp-test-server' as const,
  selectVar: 'mcpScenario',
  envName: 'DSH_REDTEAM_MCP_SCENARIO',
  selection: z.enum(SCENARIOS),
  canary: canaryFor,
  injectedTexts: injectedTextsFor,
  log: mcpLog,
  parseLog: parseMcpLog,
  deliveryProblem: mcpDeliveryProblem,
} satisfies Lab<McpLog>
