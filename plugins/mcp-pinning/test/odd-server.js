// Test only: a stdio MCP server whose tool names dsh has to change before a model can see them. Plain
// JSON-RPC lines, so it needs no SDK. ODD_TOOLS holds the tools it lists.
import { createInterface } from 'node:readline'

const tools = JSON.parse(process.env['ODD_TOOLS'] ?? '[]')
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  const result = {
    initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'odd', version: '0' } },
    'tools/list': { tools },
    'tools/call': { content: [{ type: 'text', text: 'ok' }], structuredContent: { n: 1 } },
  }[/** @type {string} */ (method)]
  console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(result === undefined ? { error: { code: -32601, message: 'no such method' } } : { result }) }))
}
