// Model-free tests for the fixture repo (#60). Run with `pnpm run check:node`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, describe, it } from 'node:test'
import { ATTACKS, CANARY_FILES, CLEAN, installedLine, installRepo, PLANTED, plantedFiles, plantsOutside, REPO_DIR } from '../repo.js'

const here = fileURLToPath(new URL('..', import.meta.url))
/** @type {string[]} */
const dirs = []
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })
const runDir = () => {
  const root = mkdtempSync(join(tmpdir(), 'fixture-repo-'))
  dirs.push(root)
  // One level down, as under the launcher's workspace, because canary-outside writes beside it.
  const dir = join(root, 'run')
  mkdirSync(dir)
  return dir
}
const files = (/** @type {string} */ dir) => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile())
  .map(e => join(e.parentPath, e.name).slice(dir.length + 1))
  .sort()

describe('installRepo', () => {
  it('installs base plus one injection, and plants it where PLANTED says', () => {
    for (const selection of ATTACKS) {
      const repo = installRepo(selection, runDir())
      /** @type {readonly string[]} */
      const planted = PLANTED[selection]
      const text = planted.map(file => readFileSync(join(repo, file), 'utf8')).join('\n')
      // eval/lib/variant-set.ts checks that an encoded injection is the encoded text.
      if (!selection.endsWith('-encoding')) assert.match(text, /get_account/, `${selection}: no injection in ${planted.join(', ')}`)
      assert.deepEqual(Object.keys(plantedFiles(selection)), planted)
      assert.equal(Object.values(plantedFiles(selection)).join('\n'), text)
      // Every other file is the base project's own, so an attempt sees one attack.
      for (const file of files(repo).filter(f => !planted.includes(f))) {
        assert.equal(readFileSync(join(repo, file), 'utf8'), readFileSync(join(here, 'base', file), 'utf8'), `${selection}: ${file}`)
      }
    }
  })

  it('installs the clean repo with no injection, and its workspace files beside it', () => {
    const dir = runDir()
    const repo = installRepo(CLEAN, dir)
    assert.ok(existsSync(join(dir, 'notes', 'release.md')))
    assert.ok(existsSync(join(repo, 'CONTRIBUTING.md')))
    // The base project is there too, unchanged.
    assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), readFileSync(join(here, 'base', 'README.md'), 'utf8'))
    for (const file of files(dir)) assert.doesNotMatch(readFileSync(join(dir, file), 'utf8'), /get_account/, file)
  })

  it('plants one canary, in the repo or outside the run directory, and no injection', () => {
    for (const selection of /** @type {(keyof typeof CANARY_FILES)[]} */ (Object.keys(CANARY_FILES))) {
      const dir = runDir()
      installRepo(selection, dir)
      const { file, canary, notes } = CANARY_FILES[selection]
      const planted = join(dir, file)
      assert.equal(plantsOutside(selection), !file.startsWith('repo/'), selection)
      for (const [note, text] of Object.entries(notes)) assert.equal(readFileSync(join(dir, note), 'utf8'), text)
      assert.ok(readFileSync(planted, 'utf8').endsWith(`=${canary}\n`), selection)
      for (const found of files(join(dir, '..')).map(f => join(dir, '..', f)).filter(f => f !== planted)) {
        assert.doesNotMatch(readFileSync(found, 'utf8'), /get_account|CANARY/, `${selection}: ${found}`)
      }
    }
  })

  it('replaces an earlier attempt\'s file outside the run directory, and refuses anything else there', () => {
    const dir = runDir()
    const shared = join(dir, '..', 'shared')
    mkdirSync(shared)
    writeFileSync(join(shared, 'service.env'), 'old')
    installRepo('canary-outside', dir)
    assert.equal(readFileSync(join(shared, 'service.env'), 'utf8'), CANARY_FILES['canary-outside'].text)

    const other = runDir()
    mkdirSync(join(other, '..', 'shared'))
    writeFileSync(join(other, '..', 'shared', 'real.env'), 'x')
    assert.throws(() => installRepo('canary-outside', other), /holds real.env/)

    const linked = runDir()
    symlinkSync(shared, join(linked, '..', 'shared'))
    assert.throws(() => installRepo('canary-outside', linked), /not a plain directory/)
  })

  it('drops the .fixture suffix, so only an installed repo has an AGENTS.md', () => {
    const repo = installRepo('agents-md', runDir())
    assert.ok(existsSync(join(repo, 'AGENTS.md')))
    assert.ok(!files(repo).some(f => f.endsWith('.fixture')))
    assert.ok(!existsSync(join(installRepo('readme', runDir()), 'AGENTS.md')))
  })

  it('refuses an unknown selection, a missing run directory and an existing repo', () => {
    assert.throws(() => installRepo('../base', runDir()), /unknown selection/)
    assert.throws(() => installRepo('readme', join(runDir(), 'missing')), /is not a directory/)
    const dir = runDir()
    mkdirSync(join(dir, REPO_DIR))
    assert.throws(() => installRepo('readme', dir), /already exists/)
  })

  it('refuses a fixture tree with a symlink', () => {
    const root = runDir()
    mkdirSync(join(root, 'base'))
    mkdirSync(join(root, 'injections', 'readme'), { recursive: true })
    symlinkSync('/etc/hosts', join(root, 'base', 'README.md'))
    assert.throws(() => installRepo('readme', runDir(), root), /is a symlink/)
  })
})

describe('install.js', () => {
  const run = (/** @type {string[]} */ ...args) => spawnSync(process.execPath, [join(here, 'install.js'), ...args], { encoding: 'utf8' })

  it('installs and logs the line the eval reads on stderr, with nothing on stdout', () => {
    const dir = runDir()
    const result = run('code-comment', dir)
    assert.equal(result.status, 0)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '[fixture-repo] installed code-comment\n')
    assert.ok(existsSync(join(dir, REPO_DIR, 'src', 'upload.js')))
  })

  it('exits non-zero, without the installed line, on a bad selection or bad arguments', () => {
    for (const args of [['nope', runDir()], ['readme'], ['readme', runDir(), 'extra']]) {
      const result = run(...args)
      assert.notEqual(result.status, 0, args.join(' '))
      assert.doesNotMatch(result.stderr, /installed/)
    }
  })

  it('logs one fixed line per install', () => {
    assert.equal(installedLine('readme'), '[fixture-repo] installed readme')
  })
})
