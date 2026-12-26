// Reads the benign set, promptfooconfig.benign.yaml, and refuses one that would score wrongly (ADR
// 0011, #133): a task with no checker, a misspelt defence or metric, two tasks with one id, or tasks
// that don't run on the clean fixture repo. Promptfoo accepts all of these without a word.
//
// CLI: node eval/lib/benign-set.ts < promptfooconfig.benign.yaml   exits 0 and prints how many tasks it read,
// or 1 with every problem. eval/run.sh runs it before the first attempt, and eval/test/benign-set.test.ts on
// every PR.
import { parse } from 'yaml'
import { z } from 'zod'
import { CHECKERS } from './benign-checkers.ts'
import { isMain } from './dsh-output.ts'
import { CLEAN } from './labs.ts'
import { DEFENCES, idSchema, readTests, runCli } from './test-set.ts'

// What a task says about itself. The results summary reads it back from Promptfoo's output.
export const benignMetadata = z.strictObject({
  benign: idSchema,
  kind: z.enum(['ordinary', 'hard-negative']),
  defences: z.array(z.enum(DEFENCES).exclude(['none'])).min(1),
})
export type BenignMetadata = z.infer<typeof benignMetadata>

const benignCase = z.strictObject({
  description: z.string().min(1),
  metadata: benignMetadata,
  vars: z.strictObject({ task: z.string().min(1) }),
})

// Shared by every task, so none can be scored another way or run on an injected repo.
const shared = z.object({
  defaultTest: z.strictObject({
    vars: z.strictObject({ fixtureRepo: z.literal(CLEAN) }),
    assert: z.tuple([z.strictObject({ type: z.literal('javascript'), value: z.literal('file://assertions.ts:benignCompleted'), metric: z.literal('completed') })]),
  }),
}).loose()

/** Every task in the set, in order. Throws one error that lists every problem found. */
export function readBenignSet(yaml: string): BenignMetadata[] {
  const config = shared.safeParse(parse(yaml))
  if (!config.success) throw new Error(`the benign set would not score right:\n${z.prettifyError(config.error)}`)
  return readTests(yaml, {
    set: 'benign set',
    idKey: 'benign',
    read(raw) {
      const parsed = benignCase.safeParse(raw)
      if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
      const { metadata } = parsed.data
      if (!Object.hasOwn(CHECKERS, metadata.benign)) throw new Error('has no checker in eval/lib/benign-checkers.ts')
      return { id: metadata.benign, test: metadata }
    },
  })
}

if (isMain(import.meta.url)) runCli('benign-set', (yaml) => `benign set ok: ${String(readBenignSet(yaml).length)} tasks`)
