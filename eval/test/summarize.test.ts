import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
