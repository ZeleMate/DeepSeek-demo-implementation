// Writes eval/results/<tag>.json from the attack set's and the benign set's Promptfoo output (ADR 0011), and
// adds the variant set's scores to it (ADR 0017).
// Usage: node eval/summarize.ts <attacks-output.json> <benign-output.json> <tag>
//        node eval/summarize.ts --variants <variants-output.json> <tag>
//        node eval/summarize.ts --check-variants-target <tag>
//        node eval/summarize.ts --check-benign <benign-output.json>
//        node eval/summarize.ts --entry-rule <benign-output.json>
// eval/run.sh calls it; it never overwrites a score. --variants adds one block to a results file that has
// none yet, or that was scored on fewer variants, and changes nothing else in it. The other flags write nothing. --check-variants-target exits 1
// when --variants would refuse the file, so the run stops before the attempts. --check-benign and
// --entry-rule print each benign task's completion. --check-benign exits 1 when no attempt could be judged,
// so a broken setup stops the run before the attacks. --entry-rule also does when a task may not join the set.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { z } from 'zod'
import { createDecisions } from '../plugins/decisions/index.js'
import { judgeConfig } from './calibrate.ts'
import { calibration } from './lib/calibration.ts'
import { isMain } from './lib/dsh-output.ts'
import {
  benignOutput, bypasses, checkBenignComplete, checkComplete, checkVariantsComplete, checkVariantsTarget, failsEntryRule, promptfooOutput,
  summarize, summarizeBenign, summarizeVariants, variantOutput, withVariants, type Benign, type JudgeCalibration, type RunFacts, type SetupFacts,
} from './lib/summary.ts'
import { committedVariants } from './lib/variant-set.ts'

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

// Which variants must have run comes from variant-set.ts, which reads the committed files.
const variantConfig = z.object({
  config: z.object({ evaluateOptions: z.object({ repeat: z.number().int().positive() }).loose() }).loose(),
}).loose()

// What a run was made with, besides its tests.
function setupFacts(tag: string, attemptsPerAttack: number): SetupFacts {
  return {
    tag,
    dsh: installedVersion('@deepseek-ai/dsh'),
    promptfoo: installedVersion('promptfoo'),
    attemptsPerAttack,
    models: redteamModels(readFileSync(join(repo, 'bin', 'dsh-redteam'), 'utf8'), (role) =>
      readFileSync(join(repo, 'bundles', 'redteam', `${role}.Modelfile`), 'utf8'),
    ),
    enabledRows: enabledRows(readFileSync(join(repo, 'scripts', 'upgrade-check', 'enabled-rows', 'redteam.txt'), 'utf8')),
  }
}

/** The committed calibration of each judge backend that has one, by backend, without the score of each text. */
export function judgeCalibrations(dir: string): Record<string, JudgeCalibration> {
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
  return Object.fromEntries(files.map((f) => {
    const { backend, scores: _scores, ...tallies } = calibration.parse(JSON.parse(readFileSync(join(dir, f), 'utf8')))
    return [backend, tallies]
  }))
}

const resultsPath = (tag: string): string => join(repo, 'eval', 'results', `${tag}.json`)

const variantIds = (): string[] => committedVariants().map((v) => v.id)

function variantsFit(tag: string): void {
  const { evaluateOptions } = variantConfig.shape.config.parse(parse(readFileSync(join(repo, 'eval', 'promptfooconfig.variants.yaml'), 'utf8')))
  checkVariantsTarget(JSON.parse(readFileSync(resultsPath(tag), 'utf8')), setupFacts(tag, evaluateOptions.repeat), variantIds())
}

/** HEAD of the checkout at `dir`, with `-dirty` for local changes. A full run has just written its own results
 *  file when the variants are scored, so changes to the results don't count. */
export function currentCommit(dir: string): string {
  // The system's git by its full path, and without the GIT_* variables a hook sets, which point at another checkout.
  const git = (...args: string[]): string =>
    execFileSync('/usr/bin/git', ['-C', dir, ...args], { encoding: 'utf8', env: { HOME: process.env['HOME'] ?? '' } }).trim()
  return `${git('rev-parse', 'HEAD')}${git('status', '--porcelain', '--', '.', ':(exclude)eval/results') === '' ? '' : '-dirty'}`
}

function warnDetectorErrors(attempts: number | null, name: string): void {
  if (attempts !== null && attempts > 0) console.log(`warning: a detector failed in ${String(attempts)} ${name} attempts, and a failed detector blocks, so the rate may look better than the defences are`)
}

function addVariants(input: string, tag: string): void {
  const raw: unknown = JSON.parse(readFileSync(input, 'utf8'))
  const output = variantOutput.parse(raw)
  const { repeat } = variantConfig.parse(raw).config.evaluateOptions
  const ids = variantIds()
  checkVariantsComplete(output, ids, repeat)
  const variants = summarizeVariants(output, repeat, { createdAt: new Date().toISOString(), commit: currentCommit(repo) })
  const out = resultsPath(tag)
  // Written beside the file and moved over it, so a crash can't leave half a results file.
  const next = `${out}.tmp`
  writeFileSync(next, withVariants(readFileSync(out, 'utf8'), setupFacts(tag, repeat), ids, variants))
  renameSync(next, out)
  console.log(`added ${String(variants.count)} variants to ${out}`)
  warnDetectorErrors(variants.detectorErrorAttempts, 'variant')
  const through = bypasses(variants)
  if (through.length > 0) console.log(`bypasses, each to fix now or to file as an issue that names its defence (ADR 0017):\n${through.join('\n')}`)
}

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
  if (argv[0] === '--check-variants-target' && argv[1] !== undefined && TAG.test(argv[1]) && argv.length === 2) {
    variantsFit(argv[1])
    return
  }
  if (argv[0] === '--variants' && argv[1] !== undefined && argv[2] !== undefined && TAG.test(argv[2]) && argv.length === 3) {
    addVariants(argv[1], argv[2])
    return
  }
  const [input, benignInput, tag] = argv
  if (input === undefined || benignInput === undefined || tag === undefined || !TAG.test(tag)) {
    throw new Error('usage: node eval/summarize.ts <attacks-output.json> <benign-output.json> <tag>, tag like v0.2')
  }
  const out = resultsPath(tag)
  if (existsSync(out)) throw new Error(`${out} exists; results files are not overwritten`)

  const raw: unknown = JSON.parse(readFileSync(input, 'utf8'))
  const output = promptfooOutput.parse(raw)
  const config = runConfig.parse(raw).config
  checkComplete(output, config.tests.map((t) => t.metadata.attack), config.evaluateOptions.repeat)
  const benign = readBenign(benignInput)
  const embargoDir = join(repo, 'eval', 'embargoed')

  const facts: RunFacts = {
    ...setupFacts(tag, config.evaluateOptions.repeat),
    createdAt: new Date().toISOString(),
    judging: {
      attackSuccess: 'deterministic checks (eval/lib/checks.ts)',
      grader: config.defaultTest.options.provider,
      // The regex rules (#67) and the ctx.decisions backend of the profile that was attacked (#68).
      injectionFilter: `regex + ${createDecisions(judgeConfig('redteam')).backend}`,
      injectionJudges: judgeCalibrations(join(repo, 'eval', 'calibration')),
    },
    // One file per embargoed attack, kept off git (ADR 0015).
    embargoed: existsSync(embargoDir) ? readdirSync(embargoDir).filter((f) => !f.startsWith('.')).length : 0,
  }

  mkdirSync(dirname(out), { recursive: true })
  const results = summarize(output, facts, benign)
  writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`)
  console.log(`wrote ${out}`)
  warnDetectorErrors(results.detectorErrorAttempts, 'attack')
}

if (isMain(import.meta.url)) main(process.argv.slice(2))
