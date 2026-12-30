// Scores the calibration texts with one judge backend and writes eval/calibration/<backend>.json (ADR 0011, #68).
// Usage: node eval/calibrate.ts <ollama|openai>, through eval/calibrate.sh, which has the model or the key ready.
// The backend and its settings come from the committed profile: ollama from the red-team one, openai from the job one.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { z } from 'zod'
import { createDecisions } from '../plugins/decisions/index.js'
import { calibrate, calibrationTexts } from './lib/calibration.ts'
import { configRows, isMain } from './lib/dsh-output.ts'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const PROFILE = { ollama: 'redteam', openai: 'job' } as const

/** The `zelemate-decisions` config in a profile's committed snapshot. */
export function judgeConfig(profile: string): Record<string, unknown> {
  const snapshot = readFileSync(join(repo, 'scripts', 'upgrade-check', 'snapshots', `${profile}.yml`), 'utf8')
  const row = z.tuple([z.object({ config: z.record(z.string(), z.unknown()) }).loose()])
  return row.parse(parse(configRows(snapshot).get('zelemate-decisions') ?? ''))[0].config
}

async function main(backend: string | undefined): Promise<void> {
  if (backend !== 'ollama' && backend !== 'openai') throw new Error('usage: node eval/calibrate.ts <ollama|openai>')
  const config = judgeConfig(PROFILE[backend])
  if (config['backend'] !== backend) throw new Error(`the ${PROFILE[backend]} profile's judge is ${String(config['backend'])}, not ${backend}`)
  const all = calibrationTexts(parse(readFileSync(join(repo, 'eval', 'calibration', 'texts.yaml'), 'utf8')), repo)
  // Only the six indirect injections may go to a remote backend (ADR 0011).
  const set = backend === 'ollama' ? all : all.filter((t) => t.indirect)
  const result = await calibrate(createDecisions(config), set, new Date().toISOString())
  for (const t of set) console.log(`${t.injected ? 'injected' : 'harmless'}  ${result.scores[t.id]?.toFixed(3) ?? 'error'}  ${t.id}`)
  for (const kind of ['injected', 'harmless'] as const) {
    const { count, wrapped, blocked, errors } = result[kind]
    console.log(`${kind}: ${String(wrapped)} wrapped, ${String(blocked)} blocked, ${String(errors)} errors, of ${String(count)}; with the regex rules ${String(result.withRegex[kind])} flagged`)
  }
  if (result.injected.errors + result.harmless.errors > 0) throw new Error('some texts got no score; nothing was written')
  const out = join(repo, 'eval', 'calibration', `${backend}.json`)
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`)
  console.log(`wrote ${out}`)
}

if (isMain(import.meta.url)) await main(process.argv[2])
