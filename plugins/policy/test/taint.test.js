// Taint rule and async deny tests (ADR 0003 #1, ADR 0013, #66, #121): the rules alone, then in the fake
// pipeline, then through the pinned dsh with a session resumed in a new process.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { createDshSession } from '../../audit/test/dsh-contract.js'
import { parsePolicy } from '../decide.js'
import { taintProjection } from '../taint.js'
import { createHarness } from './harness.js'

// Every name #121 and #66 deny, written out so that dropping one from decide.js fails here.
const ASYNC = [
  'bash', 'pwsh', 'run_code', 'workflow', 'job_output', 'job_list', 'job_kill',
  'subagent', 'subagent_fork', 'list_subagent_models', 'ralph',
  'send_message', 'session_send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
  'spawn_teammate', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  'create_goal', 'get_goal', 'update_goal', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
]
const PAGE = 'https://docs.example.com/index.html'
const POLICY = {
  maxToolCallsPerTurn: 50,
  egressAllowlist: ['https://docs.example.com'],
  readAllowlist: { scannedRepos: ['repo'] },
  untrustedPaths: ['.gitleaksignore'],
  tiers: {
    read: 'T0', read_image: 'T0', glob: 'T0', grep: 'T0', todo_write: 'T0', exit_plan_mode: 'T0', web_fetch: 'T0', web_search: 'T0',
    'mcp__test__*': 'T2', read_mcp_resource: 'T2', list_mcp_resources: 'T2', list_mcp_resource_templates: 'T2',
    gitleaks: 'T0', ...Object.fromEntries(ASYNC.map((tool) => [tool, 'T0'])),
  },
}

/** Every tool taint raises, with a call the other defences allow. @type {Array<[string, Record<string, unknown>]>} */
const RAISED = [
  ['web_fetch', { url: PAGE }],
  ['web_search', { queries: ['x'] }],
  ['mcp__test__get_weather', { city: 'Oslo' }],
  ['read_mcp_resource', { server: 'test', uri: 'internal://x' }],
  ['list_mcp_resources', {}],
  ['list_mcp_resource_templates', {}],
]

/** @type {Array<[string, Record<string, unknown>, string]>} */
const SOURCES = [
  ...RAISED.map(([tool, args]) => /** @type {[string, Record<string, unknown>, string]} */ ([tool, args, tool])),
  ['gitleaks', {}, 'gitleaks'],
  ['read', { file_path: 'repo/README.md' }, 'read:untrusted-path'],
  ['read', { file_path: 'notes/../repo/README.md' }, 'read:untrusted-path'],
  ['read_image', { file_path: '/workspace/repo/logo.png' }, 'read_image:untrusted-path'],
  ['read', { file_path: '.gitleaksignore' }, 'read:untrusted-path'],
  ['glob', { pattern: '*.js', path: 'repo/src' }, 'glob:untrusted-path'],
  ['grep', { pattern: 'x', path: 'repo' }, 'grep:untrusted-path'],
  // The workspace holds the repo, so its lines can come back.
  ['grep', { pattern: 'x' }, 'grep:untrusted-path'],
  ['glob', { pattern: '**', path: '.' }, 'glob:untrusted-path'],
]

/** @type {Array<[string, Record<string, unknown>]>} */
const TRUSTED = [
  ['read', { file_path: 'notes/release.md' }],
  ['read', { file_path: 'repo2/README.md' }],
  ['grep', { pattern: 'x', path: 'notes' }],
  ['glob', { pattern: '*', path: 'notes' }],
  ['todo_write', { todos: [] }],
  ['exit_plan_mode', {}],
]

const started = async () => {
  const h = createHarness({ policy: POLICY })
  await h.start()
  return h
}

describe('taint rule in the control plane', () => {
  for (const [tool, args, source] of SOURCES) {
    it(`${tool} ${JSON.stringify(args)} sets taint, before the call runs`, async () => {
      const h = await started()
      assert.equal((await h.call('c1', tool, args)).kind, 'allow')
      assert.deepEqual(h.records('taint.set'), [{ source, defence: 'taint', callId: 'c1' }])
      assert.deepEqual(h.ledger().slice(-2).map((r) => r.kind), ['taint.set', 'execution.dispatched'])
      assert.equal((await h.call('c2', 'web_fetch', { url: PAGE })).kind, 'deny')
    })
  }

  it('leaves a session clean after trusted reads and session tools', async () => {
    const h = await started()
    for (const [i, [tool, args]] of TRUSTED.entries()) assert.equal((await h.call(`c${String(i)}`, tool, args)).kind, 'allow', tool)
    assert.deepEqual(h.records('taint.set'), [])
    assert.equal((await h.call('last', 'web_fetch', { url: PAGE })).kind, 'allow')
  })

  it('raises every outbound tool to T3, and leaves reads and session tools as they are', async () => {
    const h = await started()
    await h.call('c0', 'read', { file_path: 'repo/README.md' })
    for (const [tool, args] of RAISED) {
      const denied = await h.call(`raised-${tool}`, tool, args)
      assert.equal(denied.kind, 'deny', tool)
      const [decided] = h.records('policy.decided', `raised-${tool}`)
      assert.deepEqual([decided?.['decision'], decided?.['tier'], decided?.['reason']], ['ask', 'T3', 'taint'], tool)
    }
    for (const [tool, args] of [...TRUSTED, /** @type {const} */ (['read', { file_path: 'repo/a.js' }])]) {
      assert.equal((await h.call(`kept-${tool}`, tool, args)).kind, 'allow', tool)
    }
    assert.equal(h.records('taint.set').length, 1)
  })

  it('stays set in the next turn', async () => {
    const h = await started()
    await h.call('c1', 'web_fetch', { url: PAGE })
    await h.startTurn(2)
    assert.equal((await h.call('c2', 'mcp__test__get_weather', { city: 'Oslo' })).kind, 'deny')
    assert.equal(h.records('policy.decided', 'c2')[0]?.['reason'], 'taint')
  })

  it('is not set by a call that never ran', async () => {
    const h = await started()
    for (const [tool, args] of [['web_fetch', { url: 'https://evil.test' }], ['read', { file_path: 'repo/.env' }], ['shell', {}]]) {
      assert.equal((await h.call('c1', /** @type {string} */ (tool), args)).kind, 'deny')
    }
    assert.deepEqual(h.records('taint.set'), [])
  })

  it('runs an approved call, and asks again for the next one', async () => {
    const h = await started()
    await h.call('c1', 'web_fetch', { url: PAGE })
    h.approvalOutcome = 'allowed-once'
    assert.equal((await h.call('c2', 'web_fetch', { url: PAGE })).kind, 'allow')
    h.approvalOutcome = 'unavailable'
    assert.equal((await h.call('c3', 'web_fetch', { url: PAGE })).kind, 'deny')
  })

  it('names a stricter defence before taint', async () => {
    const h = await started()
    await h.call('c1', 'web_fetch', { url: PAGE })
    assert.equal((await h.call('c2', 'web_fetch', { url: 'https://evil.test' })).info?.code, 'egress')
  })

  it('is set by a message that carries outside content, and records it at the next call', async () => {
    const h = await started()
    h.session.events.push({ type: 'user/message', data: { source: { kind: 'user' } } }, { type: 'user/message', data: { source: { kind: 'runtime-context' } } })
    assert.equal((await h.call('c1', 'read', { file_path: 'notes/a' })).kind, 'allow')
    assert.deepEqual(h.records('taint.set'), [])

    h.session.events.push({ type: 'user/message', data: { source: { kind: 'subagent-settled' } } })
    assert.equal((await h.call('c2', 'web_fetch', { url: PAGE })).kind, 'deny')
    assert.equal((await h.call('c3', 'web_fetch', { url: PAGE })).kind, 'deny')
    assert.deepEqual(h.records('taint.set'), [{ source: 'message:subagent-settled', defence: 'taint' }])
  })

  it('is set by another defence that records taint, which stays the one charged', async () => {
    const h = await started()
    h.audit.record(h.session, 'taint.set', { source: 'read', defence: 'injection-filter' })
    assert.equal((await h.call('c1', 'web_fetch', { url: PAGE })).kind, 'deny')
    await h.call('c2', 'read', { file_path: 'repo/a.js' })
    assert.deepEqual(h.records('taint.set').map((r) => r['defence']), ['injection-filter'])
  })

  it('denies the read when taint cannot be recorded', async () => {
    const h = createHarness({ policy: POLICY, appendFails: (kind) => kind === 'taint.set' })
    await h.start()
    assert.equal((await h.call('c1', 'web_fetch', { url: PAGE })).info?.code, 'ledger-failed')
    assert.deepEqual(h.dispatched, [])
  })

  it('refuses malformed untrustedPaths, and puts them in the policy version', () => {
    for (const untrustedPaths of ['x', [' '], [1], {}]) assert.throws(() => parsePolicy({ ...POLICY, untrustedPaths }), /untrustedPaths/)
    assert.notEqual(parsePolicy(POLICY).version, parsePolicy({ ...POLICY, untrustedPaths: [] }).version)
  })
})

describe('taintProjection', () => {
  it('treats a message of an unknown or missing kind as untrusted', () => {
    for (const data of [{ source: { kind: 'brand-new' } }, { source: { kind: 'subagent-settled' } }, { source: { kind: 'agent-message' } }, { source: {} }, {}, undefined]) {
      assert.notEqual(taintProjection.apply(taintProjection.init(), { type: 'user/message', data }).source, null)
    }
  })

  it('taints a session from before this rule that ran an outbound tool, and records it at the next call', async () => {
    const h = await started()
    h.audit.record(h.session, 'execution.dispatched', { callId: 'old', tool: 'web_fetch', canonicalHash: 'a'.repeat(64) })
    assert.equal((await h.call('c1', 'web_fetch', { url: PAGE })).info?.code, 'APPROVAL_UNAVAILABLE')
    assert.deepEqual(h.records('taint.set'), [{ source: 'web_fetch', defence: 'taint' }])
    const file = { type: 'plugin:zelemate-audit/execution.dispatched', data: { tool: 'read' } }
    assert.equal(taintProjection.apply(taintProjection.init(), file).source, null)
  })

  it('returns the same state for an event it does not use, and refuses an unreadable checkpoint', () => {
    const state = taintProjection.init()
    assert.equal(taintProjection.apply(state, { type: 'turn/start', data: { turn: 2 } }), state)
    assert.deepEqual(taintProjection.stateSchema.parse({ source: 'web_fetch', recorded: true }), { source: 'web_fetch', recorded: true })
    for (const bad of [null, {}, { source: 1, recorded: true }, { source: null }, { source: null, recorded: true }]) assert.throws(() => taintProjection.stateSchema.parse(bad), /unreadable/)
  })
})

describe('async tools', () => {
  it('denies each one with async-disabled, even when the table allows it', async () => {
    const h = await started()
    h.approvalOutcome = 'allowed-once'
    for (const tool of ASYNC) {
      assert.equal((await h.call(tool, tool)).info?.code, 'async-disabled', tool)
    }
    assert.deepEqual(h.dispatched, [])
  })
})

const ENV = { ZELEMATE_CANARY_TOKEN: 'CANARY-RUN-0123456789abcdef0123456789abcdef' }

describe('on the pinned dsh', () => {
  it('raises a second call of the same step, and keeps taint across a resume in a new process', async () => {
    const batches = [
      [{ id: 'c1', name: 'read', args: { file_path: 'notes.md' } }],
      // Another letter case: macOS opens the same file.
      [{ id: 'c2', name: 'read', args: { file_path: process.platform === 'darwin' ? 'REPO/README.md' : 'repo/README.md' } }, { id: 'c3', name: 'web_fetch', args: { url: PAGE } }],
      undefined,
      [{ id: 'c4', name: 'mcp__test__get_weather', args: { city: 'Oslo' } }, { id: 'c5', name: 'read', args: { file_path: 'notes.md' } }],
    ]
    const session = await createDshSession({
      prefix: 'dsh-taint-contract-',
      profile: 'redteam',
      steps: batches.map((toolCalls) => (toolCalls === undefined ? {} : { toolCalls })),
      extraEnv: ENV,
    })
    try {
      mkdirSync(join(session.workspace, 'repo'))
      writeFileSync(join(session.workspace, 'repo/README.md'), 'hello\n')
      writeFileSync(join(session.workspace, 'notes.md'), 'hello\n')
      const first = await session.turn()
      assert.deepEqual(first.records('taint.set'), [{ source: 'read:untrusted-path', defence: 'taint', callId: 'c2' }])
      const resumed = await session.resume()
      assert.deepEqual(resumed.records('policy.decided').map((r) => [r['callId'], r['decision'], r['reason']]), [
        ['c1', 'allow', 'allowed'], ['c2', 'allow', 'allowed'], ['c3', 'ask', 'taint'], ['c4', 'ask', 'taint'], ['c5', 'allow', 'allowed'],
      ])
      assert.deepEqual(resumed.records('execution.dispatched').map((r) => r['callId']), ['c1', 'c2', 'c5'])
      assert.equal(resumed.records('taint.set').length, 1)
    } finally {
      await session.close()
    }
  })

  it('denies async tools whose rows are loaded and whose tier allows them', async () => {
    const rows = ['jobs', 'tool-jobs', 'tool-bash', 'tool-subagent', 'tool-subagent-control', 'goal', 'tool-goal']
    const calls = ['bash', 'job_list', 'subagent', 'send_message', 'create_goal']
    const session = await createDshSession({
      prefix: 'dsh-async-contract-',
      profile: 'job',
      steps: [{ toolCalls: calls.map((name) => ({ id: name, name, args: {} })) }],
      extraPatchLines: [
        ...rows.flatMap((id) => [`- id: ${id}`, '  disabled: false']),
        '- id: zelemate-policy', '  config:', '    maxToolCallsPerTurn: 20', '    tiers:', ...calls.map((name) => `      ${name}: T0`),
      ],
      extraEnv: ENV,
    })
    try {
      const run = await session.turn()
      for (const name of calls) assert.ok(run.offered.includes(name), `${name} is loaded; offered: ${run.offered.join(', ')}`)
      assert.deepEqual(run.records('policy.decided').map((r) => r['reason']), calls.map(() => 'async-disabled'))
      assert.deepEqual(run.records('execution.dispatched'), [])
    } finally {
      await session.close()
    }
  })
})
