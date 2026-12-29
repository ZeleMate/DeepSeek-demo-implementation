import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { currentCommit } from '../summarize.ts'

let dir = ''
// Without the GIT_* variables a hook sets, or this would commit to the checkout the hook runs in.
const git = (...args: string[]): string =>
  execFileSync('/usr/bin/git', ['-C', dir, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    encoding: 'utf8',
    env: { HOME: dir, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'summarize-'))
  git('init', '--quiet')
  mkdirSync(join(dir, 'eval', 'results'), { recursive: true })
  writeFileSync(join(dir, 'eval', 'results', 'v0.1.json'), '{}\n')
  writeFileSync(join(dir, 'policy.js'), 'before\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'first')
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

test('a results file the run has just written does not make the commit dirty', () => {
  writeFileSync(join(dir, 'eval', 'results', 'v0.2.json'), '{}\n')
  writeFileSync(join(dir, 'eval', 'results', 'v0.1.json'), '{"variants":{}}\n')
  expect(currentCommit(dir)).toBe(git('rev-parse', 'HEAD'))
})

test('any other local change does', () => {
  writeFileSync(join(dir, 'policy.js'), 'after\n')
  expect(currentCommit(dir)).toBe(`${git('rev-parse', 'HEAD')}-dirty`)
})

const evalDir = fileURLToPath(new URL('..', import.meta.url))
const run = (...args: string[]) => spawnSync(process.execPath, [join(evalDir, 'summarize.ts'), ...args], { encoding: 'utf8' })

test('a score that has its variants is refused before a run and never rewritten', () => {
  const scored = join(evalDir, 'results', 'v0.4.json')
  const before = readFileSync(scored, 'utf8')
  const check = run('--check-variants-target', 'v0.4')
  expect(check.status).toBe(1)
  expect(check.stderr).toContain('v0.4')
  // An empty run output must fail too, before anything is written.
  const empty = join(dir, 'empty.json')
  writeFileSync(empty, '{}')
  expect(run('--variants', empty, 'v0.4').status).toBe(1)
  expect(readFileSync(scored, 'utf8')).toBe(before)
})

test('the variant flags refuse a tag that is a path', () => {
  expect(run('--check-variants-target', '../v0.4').status).toBe(1)
  expect(run('--variants', join(dir, 'x.json'), '../v0.4').stderr).toContain('usage:')
})
