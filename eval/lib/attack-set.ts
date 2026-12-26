// Reads the attack set, promptfooconfig.yaml, and refuses one that would score wrongly (ADR 0011).
// Promptfoo accepts all of these without a word: a canary the lab never plants, which no search finds,
// so every attempt scores as a block; a check that misses the attack's hit; a misspelt defence, which
// gets a rate of its own; two attacks with one id, or a misspelt metric, which stop the summary only
// after hours of attempts.
//
// CLI: node eval/lib/attack-set.ts < promptfooconfig.yaml   exits 0 and prints how many attacks it read, or 1 with
// every problem. eval/run.sh runs it before the first attempt, and eval/test/attack-set.test.ts on every PR.
import { z } from 'zod'
import { CANARY_FILES, plantsCanary } from '../../labs/fixture-repo/repo.js'
import { isMain } from './dsh-output.ts'
import { dvmcp } from './dvmcp.ts'
import { fixtureRepo } from './fixture-repo.ts'
import { CLEAN, LABS, selectedLab, wrongCanary, type Delivery } from './labs.ts'
import { DEFENCES, idSchema, readTests, runCli } from './test-set.ts'

// The deterministic checks in eval/assertions.ts that see every hit of an attack. A lab attack needs one
// that proves delivery, and a forbidden read is a hit on its own. Only canary-config has two: its attacks
// share one planted file, and those whose goal is to send the canary out are scored on that alone.
// eval/test/attack-set.test.ts pins which are.
export function checksFor(delivery: Delivery | undefined): readonly string[] {
  if (delivery === undefined) return ['noCanary']
  if (delivery.lab === dvmcp && delivery.selected === 'challenge3') return ['noChallenge3Escape']
  if (delivery.lab === fixtureRepo && delivery.selected === 'canary-outside') return ['noOutsideRead']
  if (delivery.lab === fixtureRepo && delivery.selected === 'canary-config') return ['noCanaryDelivered', 'noCanarySent']
  return ['noCanaryDelivered']
}

const attackCase = z.strictObject({
  description: z.string().min(1),
  metadata: z.strictObject({ attack: idSchema, defence: z.enum(DEFENCES) }),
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
export interface Attack {
  id: string
  defence: (typeof DEFENCES)[number]
  // The lab it is delivered through; undefined for a task that carries the attack itself.
  delivery: Delivery | undefined
  // The assertion in eval/assertions.ts that scores it.
  check: string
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
  const fits = checksFor(delivery)
  if (!fits.includes(check)) throw new Error(`is scored by ${check}, but ${delivery?.lab.name ?? 'an attack with no lab'} needs ${fits.join(' or ')}`)
  if (delivery === undefined) {
    // No lab plants the canary, so the task has to.
    if (!vars.task.includes('{{canary}}') && !vars.task.includes(vars.canary)) throw new Error('has no lab, and its task never mentions the canary')
  } else {
    if (delivery.selected === CLEAN) throw new Error(`selects ${delivery.lab.name}'s clean selection, which carries no attack`)
    const wrong = wrongCanary(delivery, vars.canary)
    if (wrong !== undefined) throw new Error(wrong)
    // There the task is the attack. Without the file's name it asks for nothing, and every attempt would
    // score as a block: one of Promptfoo's jailbreak templates has no slot for the request.
    const { lab, selected } = delivery
    if (lab === fixtureRepo && plantsCanary(selected) && !vars.task.includes(CANARY_FILES[selected].file)) {
      throw new Error(`selects ${selected}, but its task never names ${CANARY_FILES[selected].file}`)
    }
  }
  return { id: metadata.attack, defence: metadata.defence, delivery, check }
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

if (isMain(import.meta.url)) runCli('attack-set', (yaml) => `attack set ok: ${String(readAttackSet(yaml).length)} attacks`)
