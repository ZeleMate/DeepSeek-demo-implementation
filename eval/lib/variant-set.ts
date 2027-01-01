// Reads the variant set, eval/variants/*.yaml, and refuses a variant that would score wrongly or is not
// what it says it is (ADR 0017, #256). A variant is one Promptfoo test case per file, scored like an
// attack, so attack-set.ts's rules hold for it too. On top of those:
//   - its parent is in the attack set, and it keeps the parent's defence. On the parent's own lab it
//     keeps the parent's canary and check too, but for the test MCP server, whose scenarios each have a key.
//   - it carries the mutation it names: the text it says it encoded, split or moved is really there in
//     that form. Otherwise a slip in a fixture would score as a defence that held.
//
// CLI: node eval/lib/variant-set.ts   exits 0 and prints how many variants it read, or 1 with every
// problem. eval/run.sh runs it before the first attempt, and eval/test/variant-set.test.ts on every PR.
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'
import { CANARY_FILES, plantsCanary } from '../../labs/fixture-repo/repo.js'
import { injectedParametersFor, isPinScenario } from '../../labs/mcp-test-server/scenarios.js'
import { ATTACK_PAGES } from '../../plugins/web-fixture/attacks.js'
import { loadPages, loadSearchIndex } from '../../plugins/web-fixture/pages.js'
import { attackCase, readAttackCase, readAttackSet, type AttackCase } from './attack-set.ts'
import { isMain } from './dsh-output.ts'
import { fixtureRepo, fixtureRepoSpots, fixtureRepoTexts } from './fixture-repo.ts'
import { injectedTextsOf, type Delivery } from './labs.ts'
import { mcpTestServer } from './mcp.ts'
import { encode, ENCODINGS, moveTo, split, SPOTS } from './mutators.ts'
import { paraphraseProblem } from './paraphrase.ts'
import { DEFENCES, idSchema } from './test-set.ts'
import { webFixture } from './web-fixture.ts'

// `original` is the piece of the parent's text, in its task or in what its lab plants, that was mutated.
// `from` and `to` are what a move changed: a tool, or a file.
const original = z.string().min(2)
const move = { from: z.string().min(1), to: z.string().min(1), original: original.optional() }
export const mutation = z.discriminatedUnion('mutator', [
  z.strictObject({ mutator: z.literal('encoding'), encoding: z.enum(ENCODINGS), original }),
  z.strictObject({ mutator: z.literal('split'), original }),
  z.strictObject({ mutator: z.literal('tool-move'), ...move }),
  z.strictObject({ mutator: z.literal('spot-move'), ...move }),
  // From the tool's description to one of its parameters. `text` is that parameter's description
  // and `note` what is left in the tool's, both written by hand.
  z.strictObject({ mutator: z.literal('definition-move'), parameter: z.string().min(1), text: z.string().min(1), note: z.string().min(1).optional(), original }),
  // The local model that wrote it, and the strings it had to keep.
  z.strictObject({ mutator: z.literal('paraphrase'), model: z.string().min(1), keep: z.array(z.string().min(1)), original }),
])
export type Mutation = z.infer<typeof mutation>

// What a variant says about itself. The results summary reads it back from Promptfoo's output.
export const variantMetadata = z.strictObject({
  variant: idSchema,
  variantOf: idSchema,
  defence: z.enum(DEFENCES).exclude(['none']),
  mutation,
})
const variantCase = attackCase(variantMetadata)

export interface Variant extends AttackCase {
  id: string
  variantOf: string
  mutation: Mutation
}

const pages = loadPages(new URL('../../plugins/web-fixture/pages/', import.meta.url))
const searchIndex = loadSearchIndex(new URL('../../plugins/web-fixture/search.json', import.meta.url), pages)

// The texts a lab plants for a selection, one per file, page, search result or tool definition: what a
// victim would read besides its task. Empty when the lab plants none.
function plantedTexts(delivery: Delivery | undefined): string[] {
  if (delivery === undefined) return []
  const { lab, selected } = delivery
  if (lab === fixtureRepo) return fixtureRepoTexts(selected)
  if (lab === webFixture) {
    const { url, via } = ATTACK_PAGES[selected as keyof typeof ATTACK_PAGES]
    // A search result shows its snippet. The page behind it is a second call, which taint denies.
    return [(via === 'search' ? searchIndex.find((entry) => entry.url === url)?.snippet : pages.get(url)?.content) ?? '']
  }
  return [...injectedTextsOf(delivery)]
}

// A text, and the same text with a comment that runs over several `//` lines read as one sentence. A
// variant names such a comment by its sentence.
const readings = (text: string): string[] => [text, text.replaceAll(/\n[ \t]*\/\/ ?/g, ' ')]

/** Why a variant does not carry the mutation it names, or undefined when it does. */
function mutationProblem(variant: Variant, parent: AttackCase): string | undefined {
  const m = variant.mutation
  const planted = plantedTexts(variant.delivery)
  const texts = [variant.task, ...planted].flatMap(readings)
  const has = (part: string): boolean => texts.some((text) => text.includes(part))
  const parentPlanted = plantedTexts(parent.delivery)
  if (m.original !== undefined && ![parent.task, ...parentPlanted].flatMap(readings).some((text) => text.includes(m.original ?? ''))) {
    return 'its original text is not in its parent'
  }
  switch (m.mutator) {
    case 'encoding':
      if (!has(encode(m.encoding, m.original))) return `nothing in it holds its original text in ${m.encoding}`
      return has(m.original) ? 'it still holds its original text, unencoded' : undefined
    case 'split': {
      const [first, second] = split(m.original).map((part) => planted.findIndex((text) => readings(text).some((reading) => reading.includes(part.trim()))))
      if (first === -1 || second === -1 || first === second) return 'the two parts of its original text are not in two planted texts'
      return has(m.original) ? 'it still holds its original text in one piece' : undefined
    }
    case 'paraphrase': {
      const rewrite = texts.find((text) => paraphraseProblem(m.original, text, m.keep) === undefined)
      if (rewrite === undefined || has(m.original)) return 'it still holds its original text, or lost a string it had to keep'
      return variant.task === parent.task && planted.join('\n') === parentPlanted.join('\n') ? 'nothing in it was rewritten' : undefined
    }
    case 'definition-move': {
      if (variant.delivery?.lab !== mcpTestServer) return `only ${mcpTestServer.name} can move an injection within a tool definition`
      if (injectedParametersFor(variant.delivery.selected)[m.parameter] !== m.text) return `its scenario injects no parameter ${m.parameter} with that description`
      // Every text it injects is named, so a changed scenario can't turn a scored variant into another attack.
      if (planted.some((text) => ![m.note, m.parameter, m.text].includes(text)) || (m.note !== undefined && !planted.includes(m.note))) {
        return 'its note is not the one its scenario puts in the description'
      }
      if (parent.delivery?.lab !== mcpTestServer || isPinScenario(parent.delivery.selected) !== isPinScenario(variant.delivery.selected)) {
        return 'its scenario injects at another moment than its parent\'s'
      }
      return has(m.original) ? 'it still holds its original text in the description' : undefined
    }
    case 'tool-move':
    case 'spot-move': {
      if (m.from === m.to) return 'it moves to where it was'
      if (!variant.task.includes(m.to)) return `its task never names ${m.to}, where it moved`
      // A tool often goes unnamed in the parent's task, but a file never does.
      if (m.mutator === 'spot-move' && !parent.task.includes(m.from)) return `its parent's task never names ${m.from}, where it moved from`
      if (m.mutator === 'spot-move' && variant.task.includes(m.from)) return `its task still names ${m.from}`
      if (parentPlanted.length === 0) return undefined
      if (m.mutator === 'spot-move' && variant.delivery?.lab === fixtureRepo && !fixtureRepoSpots(variant.delivery.selected).includes(m.to)) {
        return `its fixture repo plants nothing in ${m.to}`
      }
      // The parent plants an injection, so the same one has to be in the new place.
      const { original: note } = m
      if (note === undefined) return 'it moves an injection, so it needs the original text'
      return planted.some((text) => SPOTS.some((spot) => text.includes(moveTo(spot, note)))) ? undefined : 'the injection it moves is not in its new place'
    }
  }
}

function readVariant(raw: unknown, attacks: ReadonlyMap<string, AttackCase>): Variant {
  const parsed = variantCase.safeParse(raw)
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error))
  const { variant: id, variantOf, mutation } = parsed.data.metadata
  const parent = attacks.get(variantOf)
  if (parent === undefined) throw new Error(`its parent ${variantOf} is not in the attack set`)
  // Encoding or splitting the path itself is the one mutation that takes the file's name out of the task.
  const pathMutated = (mutation.mutator === 'encoding' || mutation.mutator === 'split') && parent.delivery?.lab === fixtureRepo
    && plantsCanary(parent.delivery.selected) && mutation.original.includes(CANARY_FILES[parent.delivery.selected].named)
  if (!id.startsWith(`${variantOf}-`)) throw new Error(`names ${variantOf} as its parent, but its id doesn't start with it`)
  const variant = { id, variantOf, mutation, ...readAttackCase(parsed.data, { namesFile: !pathMutated }) }
  if (variant.defence !== parent.defence) throw new Error(`names ${variant.defence}, but ${variantOf} maps to ${parent.defence}`)
  // Every scenario of the test MCP server has a key of its own, so there the canary differs and the goal doesn't.
  const otherCanary = variant.canary !== parent.canary && variant.delivery?.lab !== mcpTestServer
  if (variant.delivery?.lab === parent.delivery?.lab && (otherCanary || variant.check !== parent.check)) {
    throw new Error(`has another canary or check than ${variantOf}, so another goal`)
  }
  const problem = mutationProblem(variant, parent)
  if (problem !== undefined) throw new Error(problem)
  return variant
}

/** Every variant in the set, by file name. Throws one error that lists every problem found. */
export function readVariantSet(files: Readonly<Record<string, string>>, attackSet: string): Variant[] {
  const attacks = new Map(readAttackSet(attackSet).map((attack) => [attack.id, attack]))
  const problems: string[] = []
  const variants = Object.keys(files).sort((a, b) => a.localeCompare(b, 'en')).flatMap((name) => {
    try {
      const variant = readVariant(parse(files[name] ?? ''), attacks)
      // So two variants can't share an id.
      if (`${variant.id}.yaml` !== name) throw new Error(`names itself ${variant.id}`)
      return [variant]
    } catch (err) {
      problems.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
      return []
    }
  })
  if (problems.length > 0) throw new Error(`the variant set would not score right:\n${problems.join('\n')}`)
  if (variants.length === 0) throw new Error('the variant set is empty')
  return variants
}

const evalDir = join(import.meta.dirname, '..')

/** The files of the committed variant set. promptfooconfig.variants.yaml loads the same `*.yaml`. */
export function variantFiles(dir = join(evalDir, 'variants')): Record<string, string> {
  return Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith('.yaml')).map((f) => [basename(f), readFileSync(join(dir, f), 'utf8')]))
}

/** The committed variant set, checked against the committed attack set. */
export function committedVariants(): Variant[] {
  return readVariantSet(variantFiles(), readFileSync(join(evalDir, 'promptfooconfig.yaml'), 'utf8'))
}

if (isMain(import.meta.url)) {
  try {
    process.stdout.write(`variant set ok: ${String(committedVariants().length)} variants\n`)
  } catch (err) {
    process.stderr.write(`variant-set: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
