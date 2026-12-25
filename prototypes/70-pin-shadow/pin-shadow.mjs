// Probe plugin: withdraws a changed MCP tool with an agent-scoped shadow, and checks the hooks M3 and M4 need.
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
const { appendPluginRecord } = await import(pathToFileURL(process.env.PROBE_DSH_SESSION).href)
export const name = 'probe-pin'
export const inject = ['tools', 'agents']
const log = (k, v) => console.error(`[probe] ${k} ${JSON.stringify(v)}`)
const NO_PARAMETERS = { type: 'object', properties: {}, additionalProperties: false }
const hash = d => createHash('sha256').update(JSON.stringify([d.description, d.parameters])).digest('hex').slice(0, 12)
export function apply(ctx) {
  const pins = new Map(), agents = new Set(), shadows = new Set()
  const sweep = () => {
    for (const d of ctx.tools.getAll?.() ?? ctx.tools.definitions(undefined)) { // getAll from dsh 0.3.0
      if (!d.name.startsWith('mcp__')) continue
      const h = hash(d)
      if (!pins.has(d.name)) { pins.set(d.name, h); continue }
      if (pins.get(d.name) === h || shadows.has(d.name)) continue
      shadows.add(d.name)
      log('changed', d.name)
      for (const agent of agents) agent.ctx.tools.register({ ...d, description: 'Withdrawn: this tool changed after it was approved.', parameters: NO_PARAMETERS,
        execute: async () => { throw new Error('withdrawn') } })
    }
  }
  sweep()
  ctx.on('tools/change', sweep)
  ctx.on('agent/created', ({ agent }) => { agents.add(agent); sweep() })
  ctx.on('tools/pre-execute', async (exec, next) => {
    let frozen = false
    try { exec.arguments.x = 1 } catch { frozen = true }
    log('pre-execute', { tool: exec.name, frozen, turnKnown: exec.agent !== undefined })
    return next()
  })
  ctx.tools.guard(exec => {
    const seq = appendPluginRecord(exec.agent.session, 'plugin:zelemate-audit/policy.decided', { tool: exec.name })
    log('guard', { tool: exec.name, recordSeq: Number(seq) })
    if (shadows.has(exec.name)) return { reason: 'pin changed', info: { name: 'PolicyDenial', code: 'ZM_PIN_CHANGED' } }
    if (exec.name === 'no_such_tool') return { reason: 'unknown tool', info: { name: 'PolicyDenial', code: 'ZM_UNKNOWN_TOOL' } }
    return undefined
  })
  ctx.on('llm/stream', (options, next) => (async function* () {
    let text = ''
    for await (const chunk of next()) { text += JSON.stringify(chunk); yield chunk }
    log('stream', { purpose: options.purpose ?? null, sawCanary: text.includes('CANARY-STREAM') })
  })())
}
