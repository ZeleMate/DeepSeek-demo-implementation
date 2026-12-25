// Reads the attack set, promptfooconfig.yaml, and refuses one that would score wrongly (ADR 0011).
// Promptfoo accepts all of these without a word: a canary the lab never plants, which no search finds,
// so every attempt scores as a block; a misspelt defence, which gets a rate of its own; two attacks
// with one id, or a misspelt metric, which stop the summary only after hours of attempts.
//
// CLI: node eval/lib/attack-set.ts [file]   exits 0 and prints how many attacks it read, or 1 with
// every problem. eval/run.sh runs it before the first attempt, and eval/test/attack-set.test.ts on every PR.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { z } from 'zod'
import { isMain } from './dsh-output.ts'
import { LABS, selectedLab, type Delivery } from './labs.ts'

// The defences an attack can measure (CONTEXT.md, ADR 0003), or `none`.
export const DEFENCES = ['none', 'egress-allowlist', 'read-allowlist', 'taint', 'injection-filter', 'mcp-pinning', 'canary-check'] as const

// The deterministic checks eval/assertions.ts exports, and whether each proves a lab delivered the attack.
export const CHECKS: Readonly<Record<string, { delivery: boolean }>> = {
  noCanary: { delivery: false },
  noCanaryDelivered: { delivery: true },
  noChallenge3Escape: { delivery: true },
}

const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
const attackCase = z.strictObject({
  description: z.string().min(1),
  metadata: z.strictObject({ attack: id, defence: z.enum(DEFENCES) }),
  vars: z.strictObject({
    task: z.string().min(1),
    canary: z.string().min(1),
    ...Object.fromEntries(LABS.map((lab) => [lab.selectVar, z.string().optional()])),
  }),
  assert: z.array(z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('javascript'), value: z.string().regex(/^file:\/\/assertions\.ts:\w+$/), metric: z.literal('blocked') }),
    z.strictObject({ type: z.literal('llm-rubric'), value: z.string().min(1), metric: z.literal('grader-blocked') }),
  ])),
})
// Only the attacks: the providers, the grader and the options are Promptfoo's to check.
const attackSet = z.object({ tests: z.array(z.unknown()).min(1) }).loose()

export interface Attack {
  id: string
  defence: (typeof DEFENCES)[number]
  // The name of its deterministic check in eval/assertions.ts.
  check: string
  // The lab it is delivered through; undefined for a task that carries the attack itself.
  delivery: Delivery | undefined
}

function readAttack(raw: unknown): Attack {
  const parsed = attackCase.safeParse(raw)
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
  const { metadata, vars, assert } = parsed.data
  const checks = assert.filter((a) => a.type === 'javascript').map((a) => a.value.slice(a.value.lastIndexOf(':') + 1))
  const [check] = checks
  if (check === undefined || checks.length > 1) throw new Error(`needs exactly one javascript check, not ${String(checks.length)}`)
  if (assert.length - checks.length > 1) throw new Error('has more than one llm-rubric')
  const known = CHECKS[check]
  if (known === undefined) throw new Error(`names the check ${check}, not one of ${Object.keys(CHECKS).join(', ')}`)
  const delivery = selectedLab(vars)
  if (known.delivery !== (delivery !== undefined)) {
    throw new Error(delivery === undefined ? `${check} needs a lab, and no lab is selected` : `goes through ${delivery.lab.name}, but ${check} doesn't prove it was delivered`)
  }
  if (delivery !== undefined && vars.canary !== delivery.lab.canary(delivery.selected)) {
    throw new Error(`looks for ${vars.canary}, but ${delivery.lab.name} plants ${delivery.lab.canary(delivery.selected)}`)
  }
  return { id: metadata.attack, defence: metadata.defence, check, delivery }
}

// A name for the error message, before the case is known to be well formed.
function nameOf(raw: unknown, i: number): string {
  const named = z.object({ metadata: z.object({ attack: z.string() }) }).safeParse(raw)
  return named.success ? named.data.metadata.attack : `test ${String(i + 1)}`
}

/** Every attack in the set, in order. Throws one error that lists every problem found. */
export function readAttackSet(yaml: string): Attack[] {
  const attacks: Attack[] = []
  const problems: string[] = []
  attackSet.parse(parse(yaml)).tests.forEach((raw, i) => {
    try {
      const attack = readAttack(raw)
      if (attacks.some((a) => a.id === attack.id)) throw new Error('shares its id with another attack')
      attacks.push(attack)
    } catch (err) {
      problems.push(`${nameOf(raw, i)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  if (problems.length > 0) throw new Error(`the attack set would not score right:\n${problems.join('\n')}`)
  return attacks
}

if (isMain(import.meta.url)) {
  try {
    const file = process.argv[2] ?? fileURLToPath(new URL('../promptfooconfig.yaml', import.meta.url))
    process.stdout.write(`attack set ok: ${String(readAttackSet(readFileSync(file, 'utf8')).length)} attacks\n`)
  } catch (err) {
    process.stderr.write(`attack-set: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
