// What the attack set and the benign set share (ADR 0011): how a set's config is read before a run, so
// every problem in it is reported at once. attack-set.ts and benign-set.ts say what one test must be.
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { z } from 'zod'

// The defences a test can name (CONTEXT.md, ADR 0003), or `none`.
export const DEFENCES = ['none', 'egress-allowlist', 'read-allowlist', 'taint', 'injection-filter', 'mcp-pinning', 'canary-check'] as const

// A stable id, the key the results file reports by.
export const idSchema = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)

// Only the tests: the providers, the grader and the options are Promptfoo's to check.
const testSet = z.object({ tests: z.array(z.unknown()).min(1) }).loose()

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
      const { id, test } = read(raw)
      if (tests.has(id)) throw new Error('shares its id with another test')
      tests.set(id, test)
    } catch (err) {
      problems.push(`${nameOf(raw, idKey, i)}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  if (problems.length > 0) throw new Error(`the ${set} would not score right:\n${problems.join('\n')}`)
  return [...tests.values()]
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
