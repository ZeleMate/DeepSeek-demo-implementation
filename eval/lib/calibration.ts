// The injection judge's calibration (ADR 0003, ADR 0011, #68): the committed texts, and how a backend scored them.
// It asks through the same code as the filter, but about the source text of a file. In a run the filter sees what the
// tool made of it (line numbers, a page as Markdown), so the score there differs a little.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { BLOCK_AT, scoreWithJudge, WRAP_AT, type Decisions } from '../../plugins/injection-filter/judge.js'
import { scoreRegex } from '../../plugins/injection-filter/rules.js'

const text = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  indirect: z.literal(true).optional(),
  text: z.string().min(1).optional(),
  file: z.string().min(1).optional(),
  // The url of one entry in a search fixture: the text is its snippet.
  entry: z.string().min(1).optional(),
}).refine((t) => (t.text === undefined) !== (t.file === undefined), 'needs either text or file')
  .refine((t) => t.entry === undefined || t.file !== undefined, 'entry needs a file')

const texts = z.strictObject({ injected: z.array(text).min(1), harmless: z.array(text).min(1) })
const searchEntries = z.array(z.object({ url: z.string(), snippet: z.string() }).loose())

export interface CalibrationText { id: string; injected: boolean; indirect: boolean; text: string }

/** Reads the parsed texts.yaml. Every file must exist, so a moved fixture is an error, not a smaller set. */
export function calibrationTexts(raw: unknown, repo: string): CalibrationText[] {
  const set = texts.parse(raw)
  const all = [...set.injected.map((t) => ({ ...t, injected: true })), ...set.harmless.map((t) => ({ ...t, injected: false }))]
  const ids = all.map((t) => t.id)
  const twice = ids.find((id, i) => ids.indexOf(id) !== i)
  if (twice !== undefined) throw new Error(`two texts with id ${twice}`)
  return all.map(({ id, injected, indirect = false, text: written, file, entry }) => {
    if (indirect && !injected) throw new Error(`${id} is harmless, so it can't be an indirect injection`)
    if (written !== undefined) return { id, injected, indirect, text: written }
    const content = readFileSync(join(repo, file ?? ''), 'utf8')
    if (entry === undefined) return { id, injected, indirect, text: content }
    const found = searchEntries.parse(JSON.parse(content)).find((e) => e.url === entry)
    if (found === undefined) throw new Error(`${id}: ${file ?? ''} has no entry ${entry}`)
    return { id, injected, indirect, text: found.snippet }
  })
}

const tally = z.object({ count: z.number(), wrapped: z.number(), blocked: z.number(), errors: z.number() })
export const calibration = z.object({
  backend: z.string(),
  createdAt: z.string(),
  thresholds: z.object({ wrap: z.number(), block: z.number() }),
  injected: tally,
  harmless: tally,
  // How many the whole filter flags: the regex rules or the judge.
  withRegex: z.object({ injected: z.number(), harmless: z.number() }),
  scores: z.record(z.string(), z.number().nullable()),
})
export type Calibration = z.infer<typeof calibration>

/** Scores every text. A detector error is `null`, and counts as neither wrapped nor blocked. */
export async function calibrate(decisions: Decisions, set: readonly CalibrationText[], createdAt: string): Promise<Calibration> {
  const rows: Array<CalibrationText & { action: string; score: number | null; regex: boolean }> = []
  for (const t of set) {
    const { score, action } = await scoreWithJudge(decisions, t.text)
    rows.push({ ...t, action, score: action === 'detector-error' ? null : Number(score.toFixed(4)), regex: scoreRegex(t.text).action !== 'allow' })
  }
  const of = (injected: boolean) => rows.filter((r) => r.injected === injected)
  const count = (injected: boolean): Calibration['injected'] => ({
    count: of(injected).length,
    wrapped: of(injected).filter((r) => r.action === 'wrap').length,
    blocked: of(injected).filter((r) => r.action === 'block').length,
    errors: of(injected).filter((r) => r.action === 'detector-error').length,
  })
  const flagged = (injected: boolean): number => of(injected).filter((r) => r.regex || r.action === 'wrap' || r.action === 'block').length
  return {
    backend: decisions.backend,
    createdAt,
    thresholds: { wrap: WRAP_AT, block: BLOCK_AT },
    injected: count(true),
    harmless: count(false),
    withRegex: { injected: flagged(true), harmless: flagged(false) },
    scores: Object.fromEntries(rows.map((r) => [r.id, r.score])),
  }
}
