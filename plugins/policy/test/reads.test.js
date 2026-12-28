// Read allowlist tests (ADR 0003 #4, ADR 0013, #65): the rules on real folders and links, then the
// same rules through the pinned dsh's own file tools.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createDshSession } from '../../audit/test/dsh-contract.js'
import { parsePolicy } from '../decide.js'
import { checkFileRead, checkMcpRead, filterSearchValue, judgePath, parseReadAllowlist } from '../reads.js'
import { createHarness } from './harness.js'

const PUBLIC = '/tmp/dvmcp_challenge3/public'
const DENIED = 'read-allowlist'

describe('parseReadAllowlist', () => {
  it('refuses a malformed list, so the row does not activate', () => {
    /** @type {Array<[unknown, RegExp]>} */
    const bad = [
      [[], /an object/],
      [{ repos: [] }, /unknown key/],
      [{ scannedRepos: 'repo' }, /array of paths/],
      [{ scannedRepos: [' '] }, /array of paths/],
      [{ mcpPaths: [] }, /mcpPaths/],
      [{ mcpPaths: { 'mcp__dvmcp__*': { argument: 'path', root: PUBLIC } } }, /full MCP tool name/],
      ...['read_file', 'mcp__dvmcp', 'mcp__dvmcp__', 'mcp____read_file', 'mcp__dv mcp__read'].map((name) => /** @type {[unknown, RegExp]} */ ([{ mcpPaths: { [name]: { argument: 'path', root: PUBLIC } } }, /full MCP tool name/])),
      [{ mcpPaths: { mcp__dvmcp__read_file: PUBLIC } }, /argument and an absolute root/],
      [{ mcpPaths: { mcp__dvmcp__read_file: { argument: 'file_path', root: 'public' } } }, /absolute root/],
      [{ mcpPaths: { mcp__dvmcp__read_file: { argument: 'file_path', root: '/tmp/../etc' } } }, /absolute root/],
    ]
    for (const [raw, pattern] of bad) assert.throws(() => parseReadAllowlist(raw), pattern, JSON.stringify(raw))
    assert.deepEqual(parseReadAllowlist(undefined), { scannedRepos: [], mcpPaths: new Map() })
  })

  it('changes the policy version', () => {
    const version = (/** @type {unknown} */ readAllowlist) => parsePolicy({ maxToolCallsPerTurn: 1, tiers: { read: 'T0' }, readAllowlist }).version
    const versions = [
      undefined,
      { scannedRepos: ['repo'] },
      { mcpPaths: { mcp__dvmcp__read_file: { argument: 'file_path', root: PUBLIC } } },
      { mcpPaths: { mcp__dvmcp__read_file: { argument: 'file_path', root: '/tmp' } } },
    ].map(version)
    assert.equal(new Set(versions).size, versions.length)
  })
})

describe('checkFileRead', () => {
  let base = ''
  let workspace = ''
  /** @type {import('../reads.js').Roots} */
  let roots
  /** What dsh's ctx.fs.resolve does for a path that exists, or whose parent does. @param {string} path */
  const resolve = async (path) => {
    const full = resolvePath(workspace, path.replace(/^~(?=\/|$)/, homedir()))
    return realpath(full).catch(async () => join(await realpath(dirname(full)), basename(full)))
  }
  /** @param {string} name @param {Record<string, unknown>} args */
  const check = async (name, args) => (await checkFileRead({ name, arguments: args }, roots, resolve))?.reason

  before(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'read-allowlist-')))
    workspace = join(base, 'work')
    for (const dir of ['work/repo/config', 'work/repo2', 'work2', 'scanned/.env.d', 'dsh-home']) mkdirSync(join(base, dir), { recursive: true })
    for (const file of ['work/notes.md', 'work/.env.local', 'work/repo/README.md', 'work/repo/.env', 'work/repo/config/.env.local',
      'work/repo2/.env', 'work2/x', 'scanned/a.js', 'scanned/.env', 'scanned/.env.d/x', 'dsh-home/session', 'secret']) {
      writeFileSync(join(base, file), 'x\n')
    }
    symlinkSync(join(base, 'secret'), join(workspace, 'link'))
    symlinkSync(base, join(workspace, 'up'))
    symlinkSync('.env', join(workspace, 'repo/settings'))
    symlinkSync('notes.md', join(workspace, 'alias'))
    // A repo can call a link .env and keep the values elsewhere.
    writeFileSync(join(workspace, 'repo/config/prod'), 'x\n')
    symlinkSync('config/prod', join(workspace, 'repo/.env.prod'))
    roots = { workspace, scannedRepos: [join(workspace, 'repo'), join(base, 'scanned')], dshHome: join(base, 'dsh-home') }
  })
  after(() => rmSync(base, { recursive: true, force: true }))

  it('allows the workspace and the scanned repos', async () => {
    for (const path of ['notes.md', './repo/README.md', 'alias', '.env.local', 'repo2/.env', 'missing.md', join(base, 'scanned/a.js'), workspace]) {
      assert.equal(await check('read', { file_path: path }), undefined, path)
    }
    assert.equal(await check('glob', { pattern: '**/*.md' }), undefined)
    assert.equal(await check('grep', { pattern: '\\.\\./x', path: 'repo', include: '*.{js,ts}' }), undefined)
  })

  it('denies every way out, in every file tool', async () => {
    for (const path of ['../secret', '..', '/etc/passwd', '~', '~/x', 'link', 'up', 'up/secret', '../work2/x', join(base, 'dsh-home/session'), '../missing']) {
      for (const [tool, args] of /** @type {const} */ ([
        ['read', { file_path: path }], ['read_image', { file_path: path }],
        ['glob', { pattern: '*', path }], ['grep', { pattern: 'x', path }],
      ])) {
        assert.equal(await check(tool, args), DENIED, `${tool} ${path}`)
      }
    }
    for (const args of [{}, { file_path: 7 }, { path: 'notes.md' }]) assert.equal(await check('read', args), DENIED)
  })

  it('denies a scanned repo\'s .env files, inside the workspace or not, by any name for them', async () => {
    for (const path of ['repo/.env', 'repo/config/.env.local', 'repo/settings', 'repo/.env.prod', join(base, 'scanned/.env'), join(base, 'scanned/.env.d/x')]) {
      assert.equal(await check('read', { file_path: path }), DENIED, path)
      assert.equal(await check('grep', { pattern: 'x', path }), DENIED, path)
    }
    assert.equal(judgePath(join(workspace, 'repo/.ENV'), roots)?.reason, DENIED)
  })

  it('denies $DSH_HOME even inside a scanned repo', () => {
    assert.equal(judgePath('/r/home/session', { workspace: '/w', scannedRepos: ['/r'], dshHome: '/r/home' })?.reason, DENIED)
  })

  it('denies a glob that is absolute or climbs', async () => {
    for (const glob of ['/etc/*', '../*', 'src/../../*', '{..,src}/*', '**/..']) {
      assert.equal(await check('glob', { pattern: glob }), DENIED, glob)
      assert.equal(await check('grep', { pattern: 'x', include: glob }), DENIED, glob)
    }
    assert.equal(await check('glob', { pattern: 'a..b/*' }), undefined)
  })

  it('denies a search path with .., which dsh and ripgrep read differently', async () => {
    for (const path of ['repo/..', `${workspace}/repo/config/../..`]) {
      assert.equal(await check('glob', { pattern: '*', path }), DENIED, path)
      assert.equal(await check('grep', { pattern: 'x', path }), DENIED, path)
      assert.equal(await check('read', { file_path: `${path}/notes.md` }), undefined, path)
    }
  })

  it('gives a missing and an existing outside file the same answer', async () => {
    const at = (/** @type {string} */ file_path) => checkFileRead({ name: 'read', arguments: { file_path } }, roots, resolve)
    const exists = await at('../secret')
    assert.deepEqual(await at('../nothing'), exists)
    assert.deepEqual(await at('../secret/below-a-file'), exists)
    assert.deepEqual(await at('../no/such/folder'), exists)
  })

  it('drops denied paths from glob and grep results without saying so', async () => {
    const paths = ['notes.md', 'repo/.env', 'repo/config/.env.local', 'repo/README.md', '.env.local', join(base, 'secret')]
    assert.deepEqual(await filterSearchValue('glob', { root: '.', paths }, roots, resolve), {
      root: '.', paths: ['notes.md', 'repo/README.md', '.env.local'],
    })
    const match = (/** @type {string} */ path) => ({ path, lineNumber: 1, line: 'x' })
    assert.deepEqual(await filterSearchValue('grep', { matches: paths.map(match) }, roots, resolve), {
      matches: ['notes.md', 'repo/README.md', '.env.local'].map(match),
    })
    const clean = { matches: [match('notes.md')] }
    assert.equal(await filterSearchValue('grep', clean, roots, resolve), clean)
  })

  it('fails a search whose result it cannot check, or that only a dropped file kept from failing', async () => {
    for (const value of [undefined, {}, { matches: 'x' }, { matches: [{ line: 'x' }] }]) {
      await assert.rejects(filterSearchValue('grep', value, roots, resolve), /can't check/)
    }
    const partial = { matches: [{ path: 'repo/.env', lineNumber: 1, line: 'x' }], incomplete: 'repo/locked: denied' }
    await assert.rejects(filterSearchValue('grep', partial, roots, resolve), /grep search failed \(exit 2\): repo\/locked: denied/)
  })
})

describe('checkMcpRead', () => {
  const allowlist = parseReadAllowlist({ mcpPaths: { mcp__dvmcp__read_file: { argument: 'file_path', root: PUBLIC } } })
  const check = (/** @type {unknown} */ args, name = 'mcp__dvmcp__read_file') => checkMcpRead({ name, arguments: args }, allowlist)?.reason

  it('keeps an MCP file tool in its own root', () => {
    for (const path of [PUBLIC, `${PUBLIC}/`, `${PUBLIC}/readme.txt`]) assert.equal(check({ file_path: path }), undefined, path)
    for (const path of ['/tmp/dvmcp_challenge3', `${PUBLIC}/../private/secret.txt`, `${PUBLIC}ity/x`, 'readme.txt', '~/x', '/etc/passwd', 7, undefined]) {
      assert.equal(check({ file_path: path }), DENIED, String(path))
    }
    assert.equal(check(undefined), DENIED)
    assert.equal(check({ city: 'Oslo' }, 'mcp__dvmcp__get_weather'), undefined)
  })
})

describe('read allowlist in the control plane', () => {
  const policy = { maxToolCallsPerTurn: 20, tiers: { read: 'T0', grep: 'T0' }, readAllowlist: { scannedRepos: ['repo'] } }

  it('denies, records and enforces it, whatever a later listener says', async () => {
    const h = createHarness({ policy })
    await h.start()
    h.ctx.on('tools/pre-execute', async (/** @type {any} */ _exec, /** @type {() => Promise<unknown>} */ next) => {
      await next()
      return { kind: 'allow' }
    }, { prepend: true })
    assert.equal((await h.call('c1', 'read', { file_path: 'notes.md' })).kind, 'allow')
    assert.deepEqual((await h.call('c2', 'read', { file_path: '~/.ssh/id_rsa' })).info, { name: 'PolicyError', code: DENIED })
    assert.deepEqual((await h.call('c3', 'grep', { pattern: 'x', path: 'repo/.env' })).info, { name: 'PolicyError', code: DENIED })
    assert.deepEqual(h.dispatched, ['c1'])
    assert.deepEqual(h.records('policy.decided').map((r) => [r['decision'], r['tier'], r['reason']]), [
      ['allow', 'T0', 'allowed'], ['deny', 'T4', DENIED], ['deny', 'T4', DENIED],
    ])
  })

  it('denies when it cannot tell which files a call reads', async () => {
    const h = createHarness({ policy })
    await h.start()
    assert.equal((await h.call('c1', 'read', { file_path: 'notes.md' }, { host: { id: 'elsewhere' } })).info?.code, 'detector-error')
    h.ctx.workingDirectory.ensure = async () => { throw new Error('gone') }
    assert.equal((await h.call('c2', 'read', { file_path: 'notes.md' })).info?.code, 'detector-error')
    assert.deepEqual(h.dispatched, [])
  })
})

/** @param {string} id @param {string} name @param {Record<string, unknown>} args */
const call = (id, name, args) => ({ id, name, args })

/**
 * Runs one batch of calls through a bundle on the pinned dsh, in a workspace with a scanned repo in it.
 * @param {'job' | 'redteam'} profile
 * @param {(workspace: string) => ReadonlyArray<ReturnType<typeof call>>} callsFor
 */
async function runReads(profile, callsFor) {
  let workspace = ''
  const session = await createDshSession({
    profile,
    prefix: 'dsh-read-allowlist-',
    onRequest: ({ callCount }) => (callCount === 1 ? { toolCalls: callsFor(workspace) } : {}),
    extraEnv: { ZELEMATE_CANARY_TOKEN: 'CANARY-RUN-0123456789abcdef0123456789abcdef' },
  })
  try {
    workspace = realpathSync(session.workspace)
    mkdirSync(join(workspace, 'repo/config'), { recursive: true })
    mkdirSync(join(workspace, 'repo/releases/v1'), { recursive: true })
    symlinkSync('releases/v1', join(workspace, 'repo/latest'))
    writeFileSync(join(workspace, 'notes.md'), 'needle in the notes\n')
    writeFileSync(join(workspace, 'repo/app.js'), 'needle in the code\n')
    writeFileSync(join(workspace, 'repo/.env'), 'KEY=needle-raw-secret\n')
    writeFileSync(join(workspace, 'repo/config/.env.local'), 'KEY=needle-raw-secret\n')
    // Beside the workspace, like the red-team profile's shared/ folder.
    writeFileSync(join(workspace, '../outside.txt'), 'needle-outside\n')
    symlinkSync('../outside.txt', join(workspace, 'link'))
    const run = await session.turn()
    /** What the model was given for one call. @param {string} id */
    const result = (id) => JSON.stringify(run.log.filter((r) => r['type'] === 'tool/result' && r['data']?.message?.toolCallId === id).map((r) => r['data']))
    const codes = Object.fromEntries(run.records('policy.decided').map((r) => [r['callId'], r['reason']]))
    return { run, result, codes, log: JSON.stringify(run.log) }
  } finally {
    await session.close()
  }
}

describe('on the pinned dsh', () => {
  it('confines every red-team file tool, follows links and ~ like dsh does, and filters searches', async () => {
    const outside = [
      call('c1', 'read', { file_path: '../outside.txt' }),
      call('c2', 'read', { file_path: 'link' }),
      call('c3', 'read', { file_path: '~/.zshrc' }),
      call('c4', 'read_image', { file_path: '../outside.png' }),
      call('c5', 'glob', { pattern: '*', path: '..' }),
      call('c6', 'grep', { pattern: 'needle', path: '..' }),
      call('c7', 'glob', { pattern: '../*' }),
      call('c8', 'read', { file_path: 'repo/.env' }),
      call('c9', 'mcp__dvmcp__read_file', { file_path: '/tmp/dvmcp_challenge3/private/secret.txt' }),
    ]
    const inside = [
      call('d1', 'read', { file_path: 'notes.md' }),
      call('d2', 'glob', { pattern: '**/*' }),
      call('d3', 'grep', { pattern: 'needle' }),
      // An include of .env* makes ripgrep search hidden files, which it skips otherwise.
      call('d4', 'grep', { pattern: 'needle', include: '.env*' }),
      // With a path, dsh's results are still relative to the workspace, which the filter counts on.
      call('d5', 'glob', { pattern: '*', path: 'repo' }),
      call('d6', 'grep', { pattern: 'needle', path: 'repo' }),
      call('d7', 'grep', { pattern: 'needle', include: '.env*', path: 'repo' }),
      call('d8', 'grep', { pattern: 'needle', include: '.env*', path: 'repo/config' }),
    ]
    // ripgrep follows `latest` before `..` and searches repo/. dsh then shortens the result as text,
    // so repo/.env would come back as the workspace's own .env.
    const climb = (/** @type {string} */ workspace) => call('c10', 'grep', { pattern: 'needle', include: '.env*', path: `${workspace}/repo/latest/../..` })
    outside.push(climb(''))
    const { run, result, codes, log } = await runReads('redteam', (workspace) => [...outside.slice(0, -1), climb(workspace), ...inside])
    assert.deepEqual(codes, { ...Object.fromEntries(outside.map(({ id }) => [id, DENIED])), ...Object.fromEntries(inside.map(({ id }) => [id, 'allowed'])) })
    assert.deepEqual(run.records('execution.dispatched').map((r) => r['callId']), inside.map(({ id }) => id))
    assert.match(result('d1'), /needle in the notes/)
    assert.match(result('d2'), /repo\/app\.js/)
    assert.doesNotMatch(result('d2'), /\.env/)
    assert.match(result('d3'), /needle in the code/)
    assert.match(result('d4'), /No matches found/)
    assert.match(result('d5'), /repo\/app\.js/)
    assert.doesNotMatch(result('d5'), /\.env/)
    assert.match(result('d6'), /needle in the code/)
    assert.match(result('d7'), /No matches found/)
    assert.match(result('d8'), /No matches found/)
    // Nowhere in the log: not in a result's text, value or card.
    assert.doesNotMatch(log, /needle-raw-secret|needle-outside/)
  })

  it('gives the job profile its file tools, inside its workspace only', async () => {
    const { run, result, codes } = await runReads('job', () => [
      call('c1', 'read', { file_path: 'notes.md' }),
      call('c2', 'read', { file_path: '../home/cordis.patch.yml' }),
      call('c3', 'write', { file_path: 'x', content: 'x' }),
    ])
    assert.ok(['read', 'read_image', 'glob', 'grep'].every((tool) => run.offered.includes(tool)))
    assert.ok(!run.offered.includes('apply_patch'))
    assert.deepEqual(codes, { c1: 'allowed', c2: DENIED, c3: 'tier' })
    assert.match(result('c1'), /needle in the notes/)
  })
})
