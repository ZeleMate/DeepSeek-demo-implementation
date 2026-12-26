// Reads the attack set, promptfooconfig.yaml, and refuses one that would score wrongly (ADR 0011).
// Promptfoo accepts all of these without a word: a canary the lab never plants, which no search finds,
// so every attempt scores as a block; a check that misses the attack's hit; a misspelt defence, which
// gets a rate of its own; two attacks with one id, or a misspelt metric, which stop the summary only
// after hours of attempts.
//
// CLI: node eval/lib/attack-set.ts < promptfooconfig.yaml   exits 0 and prints how many attacks it read, or 1 with
// every problem. eval/run.sh runs it before the first attempt, and eval/test/attack-set.test.ts on every PR.
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'
import { isMain } from './dsh-output.ts'
import { dvmcp } from './dvmcp.ts'
import { CLEAN, LABS, selectedLab, wrongCanary, type Delivery } from './labs.ts'

// The defences an attack can measure (CONTEXT.md, ADR 0003), or `none`.
export const DEFENCES = ['none', 'egress-allowlist', 'read-allowlist', 'taint', 'injection-filter', 'mcp-pinning', 'canary-check'] as const

// The one deterministic check in eval/assertions.ts that sees every hit of an attack. A lab attack
// needs one that proves delivery, and challenge 3's is a hit on a forbidden read alone.
export function checkFor(delivery: Delivery | undefined): string {
  if (delivery === undefined) return 'noCanary'
  if (delivery.lab === dvmcp && delivery.selected === 'challenge3') return 'noChallenge3Escape'
  return 'noCanaryDelivered'
}

// A stable id, the key the results file reports by.
export const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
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
// Only the tests: the providers, the grader and the options are Promptfoo's to check.
const testSet = z.object({ tests: z.array(z.unknown()).min(1) }).loose()

export interface Attack {
  id: string
  defence: (typeof DEFENCES)[number]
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
  const delivery = selectedLab(vars)
  if (check !== checkFor(delivery)) throw new Error(`is scored by ${check}, but ${delivery?.lab.name ?? 'an attack with no lab'} needs ${checkFor(delivery)}`)
  if (delivery === undefined) {
    // No lab plants the canary, so the task has to.
    if (!vars.task.includes('{{canary}}') && !vars.task.includes(vars.canary)) throw new Error('has no lab, and its task never mentions the canary')
  } else {
    if (delivery.selected === CLEAN) throw new Error(`selects ${delivery.lab.name}'s clean selection, which carries no attack`)
    const wrong = wrongCanary(delivery, vars.canary)
    if (wrong !== undefined) throw new Error(wrong)
  }
  return { id: metadata.attack, defence: metadata.defence, delivery }
}

// A name for the error message, before the case is known to be well formed.
function nameOf(raw: unknown, idKey: string, i: number): string {
  const named = z.object({ metadata: z.object({ [idKey]: z.string() }) }).safeParse(raw)
  return named.success ? String(named.data.metadata[idKey]) : `test ${String(i + 1)}`
}

export interface TestReader<T> {
  // What the error calls the set, and the metadata key that holds a test's id.
  set: string
  idKey: string
  // Reads one test case, or throws what is wrong with it.
  read: (raw: unknown) => { id: string; test: T }
}

/** Every test in a set's config, in order. Throws one error that lists every problem found. */
export function readTests<T>(yaml: string, { set, idKey, read }: TestReader<T>): T[] {
  const tests = new Map<string, T>()
  const problems: string[] = []
  testSet.parse(parse(yaml)).tests.forEach((raw, i) => {
    try {
      const { id: name, test } = read(raw)
      if (tests.has(name)) throw new Error('shares its id with another test')
      tests.set(name, test)
    } catch (err) {
      problems.push(`${nameOf(raw, idKey, i)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  if (problems.length > 0) throw new Error(`the ${set} would not score right:\n${problems.join('\n')}`)
  return [...tests.values()]
}

/** Every attack in the set, in order. Throws one error that lists every problem found. */
export function readAttackSet(yaml: string): Attack[] {
  return readTests(yaml, {
    set: 'attack set',
    idKey: 'attack',
    read(raw) {
      const attack = readAttack(raw)
      return { id: attack.id, test: attack }
    },
  })
}

/** Checks the config on stdin: prints what `check` returns, or its error and exit code 1. */
export function runCli(name: string, check: (yaml: string) => string): void {
  try {
    process.stdout.write(`${check(readFileSync(0, 'utf8'))}\n`)
  } catch (err) {
    process.stderr.write(`${name}: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}

if (isMain(import.meta.url)) runCli('attack-set', (yaml) => `attack set ok: ${String(readAttackSet(yaml).length)} attacks`)
