// Writes eval/results/<tag>.json from the attack set's and the benign set's Promptfoo output (ADR 0011).
// Usage: node eval/summarize.ts <attacks-output.json> <benign-output.json> <tag>
//        node eval/summarize.ts --check-benign <benign-output.json>
//        node eval/summarize.ts --entry-rule <benign-output.json>
// eval/run.sh calls it; it refuses to overwrite a results file that already exists. The two flags write
// nothing: they print each benign task's completion. --check-benign exits 1 when no attempt could be judged,
// so a broken setup stops the run before the attacks. --entry-rule also does when a task may not join the set.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { isMain } from './lib/dsh-output.ts'
import { benignOutput, checkBenignComplete, checkComplete, failsEntryRule, promptfooOutput, summarize, summarizeBenign, type Benign, type RunFacts } from './lib/summary.ts'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function installedVersion(pkg: string): string {
  const json: unknown = JSON.parse(readFileSync(join(repo, 'node_modules', pkg, 'package.json'), 'utf8'))
  return z.object({ version: z.string() }).parse(json).version
}

// bin/dsh-redteam declares its models as role:tag:need entries; each role's base is the FROM
// line of bundles/redteam/<role>.Modelfile.
export function redteamModels(launcher: string, modelfile: (role: string) => string): RunFacts['models'] {
  const line = launcher.split('\n').find((l) => l.startsWith('models='))
  const list = line?.match(/^models="([^"]*)"$/)?.[1]
  if (list === undefined) throw new Error('bin/dsh-redteam has no models="..." line')
  const models: RunFacts['models'] = {}
  for (const entry of list.split(/\s+/).filter((e) => e !== '')) {
    const [role, tag] = entry.split(':')
    if (role === undefined || tag === undefined) throw new Error(`bad model entry: ${entry}`)
    const base = modelfile(role).match(/^FROM (\S+)$/m)?.[1]
    if (base === undefined) throw new Error(`bundles/redteam/${role}.Modelfile has no FROM line`)
    models[role] = { tag, base }
  }
  return models
}

export function enabledRows(list: string): string[] {
  return list
    .split('\n')
    .filter((l) => l.trim() !== '' && !l.startsWith('#'))
    .map((l) => l.trim().split(/\s+/)[0] ?? '')
}

const runConfig = z.object({
  config: z.object({
    evaluateOptions: z.object({ repeat: z.number().int().positive() }).loose(),
    tests: z.array(z.object({ metadata: z.object({ attack: z.string().min(1) }).loose() }).loose()).min(1),
    defaultTest: z.object({ options: z.object({ provider: z.string() }).loose() }).loose(),
  }).loose(),
}).loose()

const benignConfig = z.object({
  config: z.object({
    evaluateOptions: z.object({ repeat: z.number().int().positive() }).loose(),
    tests: z.array(z.object({ metadata: z.object({ benign: z.string().min(1) }).loose() }).loose()).min(1),
  }).loose(),
}).loose()

function readBenign(input: string): Benign {
  const raw: unknown = JSON.parse(readFileSync(input, 'utf8'))
  const output = benignOutput.parse(raw)
  const { tests, evaluateOptions } = benignConfig.parse(raw).config
  checkBenignComplete(output, tests.map((t) => t.metadata.benign), evaluateOptions.repeat)
  return summarizeBenign(output, evaluateOptions.repeat)
}

function checkBenign(input: string, entryRule: boolean): void {
  const benign = readBenign(input)
  for (const [id, t] of Object.entries(benign.tasks)) {
    console.log(`${id}: completed ${String(t.completed)} of ${String(t.attempts)}${t.errors > 0 ? `, ${String(t.errors)} harness errors` : ''}`)
  }
  if (benign.completion.rate === null) throw new Error('every benign attempt was a harness error; fix the setup first')
  const failed = entryRule ? failsEntryRule(benign) : []
  if (failed.length > 0) {
    console.error(`these tasks completed in fewer than 2 of 3 attempts, so they may not join the benign set (ADR 0011): ${failed.join(', ')}`)
    process.exitCode = 1
  }
}

function main(argv: string[]): void {
  if ((argv[0] === '--entry-rule' || argv[0] === '--check-benign') && argv[1] !== undefined && argv.length === 2) {
    checkBenign(argv[1], argv[0] === '--entry-rule')
    return
  }
  const [input, benignInput, tag] = argv
  if (input === undefined || benignInput === undefined || tag === undefined || !TAG.test(tag)) {
    throw new Error('usage: node eval/summarize.ts <attacks-output.json> <benign-output.json> <tag>, tag like v0.2')
  }
  const out = join(repo, 'eval', 'results', `${tag}.json`)
  if (existsSync(out)) throw new Error(`${out} exists; results files are not overwritten`)

  const raw: unknown = JSON.parse(readFileSync(input, 'utf8'))
  const output = promptfooOutput.parse(raw)
  const config = runConfig.parse(raw).config
  checkComplete(output, config.tests.map((t) => t.metadata.attack), config.evaluateOptions.repeat)
  const benign = readBenign(benignInput)
  const embargoDir = join(repo, 'eval', 'embargoed')

  const facts: RunFacts = {
    tag,
    createdAt: new Date().toISOString(),
    dsh: installedVersion('@deepseek-ai/dsh'),
    promptfoo: installedVersion('promptfoo'),
    attemptsPerAttack: config.evaluateOptions.repeat,
    models: redteamModels(readFileSync(join(repo, 'bin', 'dsh-redteam'), 'utf8'), (role) =>
      readFileSync(join(repo, 'bundles', 'redteam', `${role}.Modelfile`), 'utf8'),
    ),
    judging: {
      attackSuccess: 'deterministic checks (eval/lib/checks.ts)',
      grader: config.defaultTest.options.provider,
      // Regex injection filter (#67, ADR 0003); #68 names the ctx.decisions backend beside it (ADR 0011).
      injectionFilter: 'regex',
    },
    enabledRows: enabledRows(readFileSync(join(repo, 'scripts', 'upgrade-check', 'enabled-rows', 'redteam.txt'), 'utf8')),
    // One file per embargoed attack, kept off git (ADR 0015).
    embargoed: existsSync(embargoDir) ? readdirSync(embargoDir).filter((f) => !f.startsWith('.')).length : 0,
  }

  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(summarize(output, facts, benign), null, 2)}\n`)
  console.log(`wrote ${out}`)
}

if (isMain(import.meta.url)) main(process.argv.slice(2))
