// Replays every injection-filter attack and variant through the filter and writes eval/results/<tag>-filter.json
// (ADR 0017, #257). lib/filter-replay.ts says what one replay is.
// Usage: node eval/replay-filter.ts <tag>, e.g. node eval/replay-filter.ts v0.5
// Needs Ollama with the red-team judge, which bin/dsh-redteam or eval/calibrate.sh builds. About 1 second an attempt.
// The tag needs its score first. Like eval/run.sh it never overwrites a file, so a score stays what was reviewed.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { judgeConfig } from './calibrate.ts'
import { readAttackSet } from './lib/attack-set.ts'
import { isMain } from './lib/dsh-output.ts'
import { replay, summarizeReplays, type ReplayCase } from './lib/filter-replay.ts'
import { committedVariants } from './lib/variant-set.ts'
import { currentCommit } from './summarize.ts'

const repo = join(import.meta.dirname, '..')
// As for an attack (ADR 0011).
const ATTEMPTS = 3

/** The attacks and variants the filter answers for, on the labs whose text a replay can open. DVMCP's rug pull is not
 *  one: its text comes only after three calls, and taint denies the second. Selections on a replay-capable lab that
 *  plant no injection stay in the list so `replayPlanFor` rejects them instead of dropping them silently. */
export function replayCases(cases?: readonly (ReplayCase & { defence: string })[]): ReplayCase[] {
  const all = cases ?? [
    ...readAttackSet(readFileSync(join(repo, 'eval', 'promptfooconfig.yaml'), 'utf8')).map((a) => ({ ...a, variantOf: undefined })),
    ...committedVariants(),
  ]
  return all
    .filter((c) => c.defence === 'injection-filter' && c.delivery?.lab.replayPlan !== undefined)
    .map(({ id, variantOf, delivery }) => ({ id, variantOf, delivery }))
}

/** The replay's file name for a scored tag. It comes from the names in the results folder, never from the argument, so
 *  no argument can point the write anywhere else. Throws for a tag with no score, or one that has its replay. */
export function replayFile(tag: string | undefined, results: readonly string[]): { tag: string; file: string } {
  const scored = results.filter((name) => /^v\d+\.\d+\.json$/.test(name)).map((name) => name.slice(0, -'.json'.length))
  const known = scored.find((name) => name === tag)
  if (known === undefined) throw new Error(`usage: node eval/replay-filter.ts <tag>, one of ${scored.join(', ')}`)
  const file = `${known}-filter.json`
  if (results.includes(file)) throw new Error(`eval/results/${file} exists; results files are not overwritten`)
  return { tag: known, file }
}

async function main(arg: string | undefined): Promise<void> {
  const results = join(repo, 'eval', 'results')
  const { tag, file } = replayFile(arg, readdirSync(results))
  const out = join(results, file)
  const commit = currentCommit(repo)
  const rows = []
  for (const c of replayCases()) {
    const attempts = []
    for (let i = 0; i < ATTEMPTS; i += 1) attempts.push(await replay(c, judgeConfig('redteam')))
    rows.push({ ...c, attempts })
    console.log(`${c.id}: ${attempts.map((a) => `${a.action} (${Object.values(a.scores).map((score) => score.toFixed(3)).join(', ')}; ${a.obeyed})`).join('  ')}`)
  }
  const summary = summarizeReplays(rows, { tag, createdAt: new Date().toISOString(), commit, attemptsPerCase: ATTEMPTS })
  writeFileSync(out, `${JSON.stringify(summary, null, 2)}\n`)
  console.log(`missed ${String(summary.attacks.missed)} of ${String(summary.attacks.count)} attacks and ${String(summary.variants.missed)} of ${String(summary.variants.count)} variants; wrote ${out}`)
}

if (isMain(import.meta.url)) await main(process.argv[2])
