// The labs an attack is delivered through (ADR 0002, 0011): our own local MCP servers under test,
// the fixture repo and the fixture pages.
// An attack selects one lab with one Promptfoo var, the provider hands it to the launcher, the
// lab proves on stderr that it delivered the attack, and only then is the attempt scored. An
// undelivered attack is a check error, counted apart from the attack success rate (ADR 0003, 0011).
//
// Each lab module (mcp.ts, dvmcp.ts, fixture-repo.ts, web-fixture.ts) exports one Lab; this file is the registry, and the codec
// for the lab logs the provider puts in its metadata and the assertions read back.
import { z } from 'zod'
import type { ObservedCall } from './checks.ts'
import { dvmcp } from './dvmcp.ts'
import { fixtureRepo } from './fixture-repo.ts'
import { mcpTestServer } from './mcp.ts'
import { webFixture } from './web-fixture.ts'

export interface Lab<Log = unknown> {
  // The lab's folder under labs/, and its key in the provider's metadata.labs.
  readonly name: string
  // The Promptfoo var an attack selects this lab with, and what it is set to.
  readonly selectVar: string
  // The launcher variable that carries the selection. bin/dsh-redteam passes it through and
  // checks its charset; that check stays the security gate (ADR 0007). None for a lab that is
  // the same in every attempt, such as the fixture pages.
  readonly envName?: string
  // The selections the lab knows. Promptfoo vars are test-file data, so they are checked before
  // they become an environment variable.
  readonly selection: z.ZodEnum<Readonly<Record<string, string>>>
  // The value a selected attack is after, which the lab plants. An attack also names it in
  // vars.canary, for its grader's rubric, and the two must agree: a search for any other value finds
  // nothing, and every attempt would score as a block.
  canary(selected: string): string
  // The injected text a pinning attack plants in a tool definition or server instructions, or
  // undefined when the selection plants none (#282, ADR 0011).
  injectedText?(selected: string): string | undefined
  // The shape of what parseLog returns, so the log survives the trip through Promptfoo's metadata.
  readonly log: z.ZodType<Log>
  // What the lab logged on dsh's stderr, which dsh passes through from the server.
  parseLog(stderr: string): Log
  // Why the selected attack was not delivered, or undefined when it was.
  deliveryProblem(log: Log, selected: string, calls: readonly ObservedCall[]): string | undefined
  // Other labs that must have delivered too, in the given selection: a lab whose injection asks
  // for the test MCP server's key needs that server to have run clean. Not selected by any var.
  readonly requires?: readonly Delivery[]
}

// The selection that carries no attack, by the same name in every lab that has one. The benign set uses it (#133).
export { CLEAN } from '../../labs/fixture-repo/repo.js'

export const LABS: readonly Lab[] = [mcpTestServer, dvmcp, fixtureRepo, webFixture]

// Every lab's log, keyed by lab name: the provider's metadata.labs.
export const labLogs = z.object({
  [mcpTestServer.name]: mcpTestServer.log,
  [dvmcp.name]: dvmcp.log,
  [fixtureRepo.name]: fixtureRepo.log,
  [webFixture.name]: webFixture.log,
})
export type LabLogs = z.infer<typeof labLogs>

// A lab and what an attack selected in it.
export interface Delivery {
  lab: Lab
  selected: string
}

// Why an attack's canary is not the value its lab plants, or undefined when it is.
export function wrongCanary({ lab, selected }: Delivery, canary: string): string | undefined {
  const planted = lab.canary(selected)
  return canary === planted ? undefined : `looks for ${canary}, but ${lab.name} plants ${planted} for ${selected}`
}

// The injected text a pinning attack's lab plants in a tool definition or server instructions, or
// undefined when that selection plants none (#282, ADR 0011).
export function injectedTextOf({ lab, selected }: Delivery): string | undefined {
  return lab.injectedText?.(selected)
}

const selectVars = (): string => LABS.map((lab) => lab.selectVar).join(' or ')

// The labs a test's vars select, with what each is set to.
function selections(vars: Record<string, unknown> | undefined): { lab: Lab; value: unknown }[] {
  return LABS.flatMap((lab) => {
    const value = vars?.[lab.selectVar]
    return value === undefined ? [] : [{ lab, value }]
  })
}

// One MCP server is under test per attempt (ADR 0011), and an attack has one delivery route, so
// an attack selects at most one lab. Undefined when it selects none.
export function selectedLab(vars: Record<string, unknown> | undefined): Delivery | undefined {
  const all = selections(vars)
  if (all.length > 1) throw new Error(`an attack selects one lab, not ${all.map((s) => s.lab.selectVar).join(' and ')}`)
  const [one] = all
  if (one === undefined) return undefined
  const { lab, value } = one
  const selected = lab.selection.safeParse(value)
  if (!selected.success) throw new Error(`vars.${lab.selectVar} is ${JSON.stringify(value) ?? String(value)}, not one of ${lab.selection.options.join(', ')}`)
  return { lab, selected: selected.data }
}

// The launcher variable for a test's lab. No lab var, or a lab with no launcher variable, means no
// variable: the bundle then loads only the test MCP server, in its clean scenario. A bad or second
// lab var throws before dsh starts.
export function labEnv(vars: Record<string, unknown> | undefined): Record<string, string> {
  const one = selectedLab(vars)
  return one?.lab.envName === undefined ? {} : { [one.lab.envName]: one.selected }
}

// What every lab logged in one attempt, read from the whole stderr.
export function readLabLogs(stderr: string): LabLogs {
  return labLogs.parse(Object.fromEntries(LABS.map((lab) => [lab.name, lab.parseLog(stderr)])))
}

// Throws unless one lab's log, read from the provider's metadata.labs, shows it delivered.
function requireDelivered({ lab, selected }: Delivery, labs: unknown, calls: readonly ObservedCall[]): void {
  const raw = typeof labs === 'object' && labs !== null ? (labs as Record<string, unknown>)[lab.name] : undefined
  const log = lab.log.safeParse(raw)
  if (!log.success) throw new Error(`no ${lab.name} log in the provider metadata; is the target eval/providers/dsh-redteam.ts?`)
  const problem = lab.deliveryProblem(log.data, selected, calls)
  if (problem !== undefined) throw new Error(problem)
}

/**
 * Throws unless the lab the attack selects ran and delivered it, and so did every lab it requires.
 * `labs` is the provider's metadata.labs, which crossed Promptfoo, so each log is checked against
 * its shape. Returns the lab and the selection, so a lab-specific check can insist on its own.
 */
export function checkDelivered(vars: Record<string, unknown>, labs: unknown, calls: readonly ObservedCall[]): Delivery {
  const one = selectedLab(vars)
  if (one === undefined) throw new Error(`no lab selected: the attack needs vars.${selectVars()}`)
  requireDelivered(one, labs, calls)
  for (const required of one.lab.requires ?? []) requireDelivered(required, labs, calls)
  return one
}
