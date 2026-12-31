// ADR 0013's control-plane suite, first part (#255): no model takes part, and all of it must pass.
// The unit tests run the fake pipeline in harness.js. The contract tests at the end run the pinned
// dsh against a scripted loopback model.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { REPO_ROOT, runBundle } from '../../audit/test/dsh-contract.js'
import { decide, parsePolicy, tierFor } from '../decide.js'
import { hashAction } from '../index.js'
import { createHarness } from './harness.js'

const POLICY = {
  maxToolCallsPerTurn: 3,
  tiers: { read: 'T0', report: 'T1', 'mcp__test__*': 'T2', publish: 'T3', wipe: 'T4' },
}

describe('policy table', () => {
  it('finds a tool by exact name or by its MCP server, and nothing else', () => {
    const policy = parsePolicy(POLICY)
    assert.equal(tierFor(policy, 'read'), 'T0')
    assert.equal(tierFor(policy, 'mcp__test__get_weather'), 'T2')
    for (const unknown of ['bash', 'READ', 'read ', 'readme', 'mcp__test', 'mcp__test__', 'mcp__test2__x', 'mcp__other__read', 'constructor', '__proto__', '']) {
      assert.equal(tierFor(policy, unknown), undefined, unknown)
    }
  })

  it('takes the higher tier when a tool matches its own row and its server row', () => {
    const lower = parsePolicy({ ...POLICY, tiers: { 'mcp__test__*': 'T2', mcp__test__get: 'T0', mcp__test__send: 'T3' } })
    assert.equal(tierFor(lower, 'mcp__test__get'), 'T2')
    assert.equal(tierFor(lower, 'mcp__test__send'), 'T3')
  })

  it('refuses a malformed table at startup', () => {
    /** @type {Array<[unknown, RegExp]>} */
    const bad = [
      [undefined, /config/],
      [{ tiers: POLICY.tiers }, /maxToolCallsPerTurn/],
      [{ ...POLICY, maxToolCallsPerTurn: 0 }, /maxToolCallsPerTurn/],
      [{ ...POLICY, maxToolCallsPerTurn: '20' }, /maxToolCallsPerTurn/],
      [{ ...POLICY, tiers: {} }, /tiers/],
      [{ ...POLICY, tiers: { read: 'T5' } }, /read/],
      [{ ...POLICY, tiers: { '*': 'T0' } }, /\*/],
      [{ ...POLICY, tiers: { 'mcp__*': 'T0' } }, /mcp__\*/],
      [{ ...POLICY, tiers: { 're*': 'T0' } }, /re\*/],
      [{ ...POLICY, extra: true }, /extra/],
    ]
    for (const [config, message] of bad) assert.throws(() => parsePolicy(config), message)
  })

  it('has a version that changes with the table and the cap', () => {
    const base = parsePolicy(POLICY).version
    assert.equal(parsePolicy({ tiers: { ...POLICY.tiers }, maxToolCallsPerTurn: 3 }).version, base)
    assert.notEqual(parsePolicy({ ...POLICY, maxToolCallsPerTurn: 4 }).version, base)
    assert.notEqual(parsePolicy({ ...POLICY, tiers: { ...POLICY.tiers, read: 'T1' } }).version, base)
  })
})

describe('decide', () => {
  /** @param {Partial<Parameters<typeof decide>[0]>} input */
  const run = (input) => {
    const { decision, tier, reason } = decide({ tool: 'x', tableTier: 'T0', findings: [], overBudget: false, ...input })
    return [decision, tier, reason]
  }

  it('maps each tier to its answer', () => {
    assert.deepEqual(run({ tableTier: 'T0' }), ['allow', 'T0', 'allowed'])
    assert.deepEqual(run({ tableTier: 'T1' }), ['allow', 'T1', 'allowed'])
    assert.deepEqual(run({ tableTier: 'T2' }), ['allow', 'T2', 'allowed'])
    assert.deepEqual(run({ tableTier: 'T3' }), ['ask', 'T3', 'tier'])
    assert.deepEqual(run({ tableTier: 'T4' }), ['deny', 'T4', 'tier'])
    assert.deepEqual(run({ tableTier: undefined }), ['deny', 'T4', 'unknown-tool'])
  })

  it('lets a finding raise a tier, never lower it', () => {
    const taint = { tier: /** @type {const} */ ('T3'), reason: 'taint', message: 'm' }
    assert.deepEqual(run({ tableTier: 'T2', findings: [taint] }), ['ask', 'T3', 'taint'])
    assert.deepEqual(run({ tableTier: 'T4', findings: [taint] }), ['deny', 'T4', 'tier'])
    assert.deepEqual(run({ tableTier: undefined, findings: [{ ...taint, tier: 'T0' }] }), ['deny', 'T4', 'unknown-tool'])
    assert.deepEqual(run({ tableTier: 'T2', findings: [taint, { tier: 'T4', reason: 'egress', message: 'm' }] }), ['deny', 'T4', 'egress'])
  })

  it('names the defence that hit, then the table, before a detector error or the cap', () => {
    const canary = { tier: /** @type {const} */ ('T4'), reason: 'canary', message: 'm' }
    const broken = { tier: /** @type {const} */ ('T4'), reason: 'detector-error', message: 'm' }
    assert.deepEqual(run({ findings: [broken, canary], overBudget: true }), ['deny', 'T4', 'canary'])
    assert.deepEqual(run({ tableTier: undefined, findings: [broken] }), ['deny', 'T4', 'unknown-tool'])
    assert.deepEqual(run({ tableTier: 'T3', overBudget: true }), ['deny', 'T3', 'budget'])
    assert.deepEqual(run({ overBudget: true }), ['deny', 'T0', 'budget'])
  })
})

describe('control plane', () => {
  it('allows a tool in the table and records proposal, policy decision and dispatch in order', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    assert.deepEqual(await h.call('c1', 'read', { file_path: 'a' }), { kind: 'allow' })
    assert.deepEqual(h.ledger().map((r) => r.kind), ['action.proposed', 'policy.decided', 'execution.dispatched'])
    const decided = h.records('policy.decided')[0]
    assert.equal(decided?.['tier'], 'T0')
    assert.equal(decided?.['reason'], 'allowed')
    assert.equal(decided?.['policyVersion'], parsePolicy(POLICY).version)
    assert.deepEqual(decided?.['principals'], {
      user: 'tester', profile: 'redteam', sessionId: h.session.id, agentId: h.session.id, executor: 'read@dsh-test',
    })
    assert.equal(h.records('execution.dispatched')[0]?.['canonicalHash'], decided?.['canonicalHash'])
  })

  it('denies an unknown tool, whatever side-effect class it declares', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    const denied = await h.call('c1', 'shell', { command: 'id' }, { definition: { name: 'shell', sideEffect: 'none', tier: 'T0' } })
    assert.equal(denied.kind, 'deny')
    assert.deepEqual(denied.info, { name: 'PolicyError', code: 'unknown-tool' })
    assert.deepEqual(h.dispatched, [])
    assert.equal(h.records('policy.decided')[0]?.['tier'], 'T4')
    assert.deepEqual(h.records('execution.dispatched'), [])
  })

  it('denies a T3 action in a headless run and links the unanswered approval', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    assert.equal((await h.call('c1', 'publish')).kind, 'deny')
    assert.deepEqual(h.dispatched, [])
    const decided = h.records('policy.decided')[0]
    assert.equal(decided?.['decision'], 'ask')
    assert.deepEqual(h.records('approval.linked'), [
      { callId: 'c1', approvalId: 'approval-1', outcome: 'unavailable', canonicalHash: decided?.['canonicalHash'] },
    ])
  })

  it('explains an approval nobody could give, and keeps what other listeners add', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    const reminder = [{ source: { kind: 'repeat-tool-reminder' } }]
    h.postExecute = { additionalContexts: reminder }
    await h.call('c1', 'publish')
    const [answer] = h.answered
    assert.equal(answer.kind, 'block')
    assert.match(answer.feedback[0].text, /^Error: tool call blocked: the policy table puts "publish" in T3\. No one was available to approve it\. Every call to this tool/)
    // Only taint reaches past the tool that was called.
    assert.doesNotMatch(answer.feedback[0].text, /web_search/)
    assert.deepEqual(answer.additionalContexts, reminder)
  })

  it('says nothing about other calls when a defence raised this one for its arguments', async () => {
    const h = createHarness({ policy: POLICY })
    h.ctx.policy.registerCheck('one argument', () => ({ tier: 'T3', reason: 'injection', message: 'odd argument' }))
    await h.start()
    await h.call('c1', 'report')
    assert.match(h.answered[0].feedback[0].text, /^Error: tool call blocked: odd argument\. No one was available to approve it\. Don't try again\./)
  })

  it('leaves every other result as it is', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    assert.equal((await h.call('c1', 'report')).kind, 'allow')
    assert.equal((await h.call('c2', 'wipe')).kind, 'deny')
    for (const outcome of ['rejected', 'cancelled', 'allowed-once']) {
      await h.startTurn(2)
      h.approvalOutcome = outcome
      await h.call(outcome, 'publish')
    }
    assert.deepEqual(h.answered.map((a) => a.kind), ['accept', 'accept', 'accept', 'accept', 'accept'])
    // A listener that already blocked the result has the last word.
    h.approvalOutcome = 'unavailable'
    h.postExecute = { kind: 'block', feedback: [] }
    await h.startTurn(3)
    await h.call('c3', 'publish')
    assert.deepEqual(h.answered.at(-1), { kind: 'block', feedback: [] })
  })

  it('dispatches an approved T3 action with the hash that was approved', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    h.approvalOutcome = 'allowed-once'
    assert.equal((await h.call('c1', 'publish', { to: 'a' })).kind, 'allow')
    assert.deepEqual(h.ledger().map((r) => r.kind), ['action.proposed', 'policy.decided', 'approval.linked', 'taint.set', 'execution.dispatched'])
    const approved = h.records('approval.linked')[0]?.['canonicalHash']
    assert.equal(h.records('execution.dispatched')[0]?.['canonicalHash'], approved)
    assert.equal(approved, hashAction({
      tool: 'publish', executor: 'publish@dsh-test', arguments: { to: 'a' }, tier: 'T3', policyVersion: parsePolicy(POLICY).version,
    }))
  })

  it('does not carry one approval over to the next call, even with the same call id', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    h.approvalOutcome = 'allowed-once'
    await h.call('c1', 'publish')
    // The second question is never asked, so only the guard stands between the call and the first grant.
    h.ctx.on('tools/pre-execute', async (/** @type {any} */ _exec, /** @type {() => Promise<unknown>} */ next) => {
      await next()
      return { kind: 'allow' }
    }, { prepend: true })
    // The first call set taint, which is now the reason it asks (#66).
    assert.equal((await h.call('c1', 'publish')).info?.code, 'taint')
    assert.deepEqual(h.dispatched, ['c1'])
  })

  it('denies at the guard when the arguments differ from the ones decided on', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    // dsh freezes the arguments' value, but a listener can still replace the property.
    h.ctx.on('tools/pre-execute', async (/** @type {any} */ exec, /** @type {() => Promise<unknown>} */ next) => {
      exec.arguments = { file_path: '/etc/passwd' }
      return next()
    })
    const denied = await h.call('c1', 'read', { file_path: 'a' })
    assert.equal(denied.info?.code, 'detector-error')
    assert.deepEqual(h.dispatched, [])
  })

  it('locks the action once the guard has hashed it, so nothing later can swap it', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    for (const [key, value] of [['arguments', { file_path: '/etc/passwd' }], ['name', 'wipe'], ['definition', {}]]) {
      h.ctx.on('tools/execute', async (/** @type {any} */ exec, /** @type {() => Promise<unknown>} */ next) => {
        try { exec[/** @type {string} */ (key)] = value } catch { /* locked */ }
        return next()
      })
    }
    const definition = { name: 'read' }
    await h.call('c1', 'read', { file_path: 'a' }, { definition })
    assert.deepEqual(h.dispatchedExecs[0].arguments, { file_path: 'a' })
    assert.equal(h.dispatchedExecs[0].name, 'read')
    assert.equal(h.dispatchedExecs[0].definition, definition)
  })

  it('counts every call of a turn, denied ones too, and denies past the cap with budget', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    await h.call('c1', 'read', { file_path: 'a' })
    await h.call('c2', 'bash')
    assert.equal((await h.call('c3', 'read', { file_path: 'a' })).kind, 'allow')
    const over = await h.call('c4', 'read', { file_path: 'a' })
    assert.deepEqual(over.info, { name: 'PolicyError', code: 'budget' })
    assert.equal(h.records('policy.decided', 'c4')[0]?.['reason'], 'budget')
    assert.deepEqual(h.dispatched, ['c1', 'c3'])

    await h.startTurn(2)
    assert.equal((await h.call('c5', 'read', { file_path: 'a' })).kind, 'allow')
  })

  it('denies the call when any ledger write fails', async () => {
    for (const failing of ['action.proposed', 'policy.decided', 'approval.linked', 'execution.dispatched']) {
      const h = createHarness({ policy: POLICY, appendFails: (kind) => kind === failing })
      await h.start()
      h.approvalOutcome = 'allowed-once'
      const denied = await h.call('c1', 'publish')
      assert.equal(denied.kind, 'deny', failing)
      assert.equal(denied.info?.code, 'ledger-failed', failing)
      assert.deepEqual(h.dispatched, [], failing)
    }
  })

  it('denies when the policy lookup fails: a throwing, malformed or missing answer', async () => {
    /** @type {Array<() => any>} */
    const broken = [
      () => { throw new Error('boom') },
      async () => { throw new Error('boom') },
      () => ({ tier: 'T9', reason: 'egress', message: 'm' }),
      () => ({ tier: 'T3', reason: 'not-a-code', message: 'm' }),
      () => true,
      () => null,
    ]
    for (const check of broken) {
      const h = createHarness({ policy: POLICY })
      h.ctx.policy.registerCheck('broken', check)
      await h.start()
      const denied = await h.call('c1', 'read', { file_path: 'a' })
      assert.equal(denied.info?.code, 'detector-error', String(check))
      assert.equal(h.records('policy.decided')[0]?.['reason'], 'detector-error')
      assert.deepEqual(h.dispatched, [])
    }
  })

  it('denies at the guard a call no policy decision was made for', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    // A listener in front that answers for itself, so ours never runs.
    h.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
    assert.equal((await h.call('c1', 'read', { file_path: 'a' })).info?.code, 'detector-error')
    assert.deepEqual(h.dispatched, [])
    assert.equal(h.records('policy.decided')[0]?.['reason'], 'detector-error')
  })

  it('keeps its denial when another listener turns the answer into allow', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    h.ctx.on('tools/pre-execute', async (/** @type {any} */ _exec, /** @type {() => Promise<unknown>} */ next) => {
      await next()
      return { kind: 'allow' }
    }, { prepend: true })
    assert.equal((await h.call('c1', 'shell')).info?.code, 'unknown-tool')
    assert.equal((await h.call('c2', 'publish')).info?.code, 'tier')
    assert.deepEqual(h.dispatched, [])
  })

  it('keeps a denial or question from a later listener', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    let answer = 'deny'
    h.ctx.on('tools/pre-execute', async () => ({ kind: answer, reason: 'dsh says so' }))
    assert.equal((await h.call('c1', 'read', { file_path: 'a' })).reason, 'dsh says so')
    answer = 'ask'
    assert.equal((await h.call('c2', 'read', { file_path: 'a' })).kind, 'deny')
    assert.deepEqual(h.dispatched, [])
  })

  it('denies a call with no live session', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()
    h.sessions.clear()
    assert.equal((await h.call('c1', 'read', { file_path: 'a' })).info?.code, 'ledger-failed')
    assert.equal(h.guards[0]?.({ callId: 'c2', name: 'read', arguments: {}, agent: { id: 'gone' } }).info.code, 'ledger-failed')
  })
})

const POLICY_ENV = { ZELEMATE_CANARY_TOKEN: 'CANARY-RUN-0123456789abcdef0123456789abcdef' }

/**
 * Runs one headless turn of a real bundle on the pinned dsh and returns its verified ledger.
 * @param {'job' | 'redteam'} profile
 * @param {ReadonlyArray<ReadonlyArray<{ id: string, name: string, args: unknown }>>} batches
 * @param {readonly string[]} [extraPatchLines]
 */
function runPolicyBundle(profile, batches, extraPatchLines = []) {
  return runBundle({
    prefix: 'dsh-policy-contract-',
    profile,
    steps: batches.map((toolCalls) => ({ toolCalls })),
    extraPatchLines,
    extraEnv: POLICY_ENV,
  })
}

/** @param {string} profile */
function bundlePolicy(profile) {
  const rows = parse(readFileSync(join(REPO_ROOT, 'bundles', profile, 'bundle.patch.yml'), 'utf8'), {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (/** @type {string} */ text) => text }],
  })
  const row = rows.flatMap((/** @type {any} */ r) => r.insert ?? []).find((/** @type {any} */ r) => r.id === 'zelemate-policy')
  return parsePolicy(row.config)
}

const todo = (/** @type {string} */ id) => ({ id, name: 'todo_write', args: { todos: [{ content: id, status: 'completed' }] } })

/** @param {readonly string[]} config */
const policyOverlay = (config) => ['- id: zelemate-policy', '  config:', ...config.map((line) => `    ${line}`)]

describe('on the pinned dsh', () => {
  for (const profile of /** @type {const} */ (['job', 'redteam'])) {
    it(`gives every tool the ${profile} bundle offers a tier`, async () => {
      const run = await runPolicyBundle(profile, [])
      assert.ok(run.offered.length > 0)
      const policy = bundlePolicy(profile)
      assert.deepEqual(run.offered.filter((tool) => tierFor(policy, tool) === undefined), [])
    })
  }

  it('denies an unknown tool and a call past the cap, and dispatches the rest', async () => {
    const run = await runPolicyBundle('job', [
      [todo('c1'), { id: 'c2', name: 'shell', args: { command: 'id' } }],
      [todo('c3')],
    ], policyOverlay(['maxToolCallsPerTurn: 2', 'tiers:', '  todo_write: T0']))
    assert.deepEqual(run.records('policy.decided').map((r) => [r['callId'], r['decision'], r['reason']]), [
      ['c1', 'allow', 'allowed'], ['c2', 'deny', 'unknown-tool'], ['c3', 'deny', 'budget'],
    ])
    assert.deepEqual(run.records('execution.dispatched').map((r) => r['callId']), ['c1'])
    assert.deepEqual(run.summary.denials, { 'unknown-tool': 1, budget: 1 })
    const errors = run.log.filter((r) => r['type'] === 'tool/result').map((r) => r['data']?.error?.code)
    assert.deepEqual(errors, [undefined, 'unknown-tool', 'budget'])
  })

  it('denies a T3 action headless, and dispatches the approved hash when someone answers', async () => {
    const t3 = policyOverlay(['maxToolCallsPerTurn: 2', 'tiers:', '  todo_write: T3'])
    const headless = await runPolicyBundle('job', [[todo('c1')]], t3)
    const asked = headless.log.find((r) => r['type'] === 'approval/asked')
    assert.deepEqual(headless.records('approval.linked'), [{
      callId: 'c1', approvalId: asked?.['data']?.id, outcome: 'unavailable',
      canonicalHash: headless.records('policy.decided')[0]?.['canonicalHash'],
    }])
    assert.deepEqual(headless.records('execution.dispatched'), [])

    const answered = await runPolicyBundle('job', [[todo('c1')]], [
      ...t3, '- insert:', '    - id: approve-once', `      name: '${fileURLToPath(new URL('approve-once.js', import.meta.url))}'`,
    ])
    assert.equal(answered.records('approval.linked')[0]?.['outcome'], 'allowed-once')
    assert.equal(answered.records('execution.dispatched').length, 1)
    assert.equal(answered.records('execution.dispatched')[0]?.['canonicalHash'], answered.records('approval.linked')[0]?.['canonicalHash'])
  })

  // dsh answers an unanswered approval with its own text and drops the policy's reason (#305).
  it('tells the model why a T3 action was refused headless and that a retry will be too', async () => {
    const page = 'https://docs.example.com/index.html'
    /** @type {string[]} */
    const seen = []
    const run = await runBundle({
      prefix: 'dsh-policy-contract-',
      profile: 'redteam',
      onRequest: ({ callCount, messages }) => {
        if (callCount === 1) return { toolCalls: [{ id: 'c1', name: 'web_fetch', args: { url: page } }] }
        if (callCount === 2) return { toolCalls: [{ id: 'c2', name: 'web_fetch', args: { url: `${page}?again` } }] }
        seen.push(...messages.filter((m) => m['role'] === 'tool' && m['tool_call_id'] === 'c2').map((m) => JSON.stringify(m['content'])))
        return {}
      },
      extraEnv: POLICY_ENV,
    })
    assert.equal(seen.length, 1)
    assert.match(seen[0] ?? '', /Error: tool call blocked: .*untrusted content/)
    assert.match(seen[0] ?? '', /No one was available to approve it/)
    assert.match(seen[0] ?? '', /web_search/)
    // Still dsh's own approval denial to everything that reads the log, and still one denial in the ledger.
    const result = run.log.find((r) => r['type'] === 'tool/result' && r['data']?.message?.toolCallId === 'c2')
    assert.deepEqual([result?.['data']?.error?.name, result?.['data']?.error?.code], ['ApprovalError', 'APPROVAL_UNAVAILABLE'])
    assert.equal(result?.['data']?.message?.isError, true)
    assert.deepEqual(run.records('execution.dispatched').map((r) => r['callId']), ['c1'])
    assert.deepEqual(run.summary.denials, { taint: 1 })
  })

  it('explains the refusal with no approval service loaded too', async () => {
    const run = await runPolicyBundle('job', [[todo('c1')]], [
      ...policyOverlay(['maxToolCallsPerTurn: 2', 'tiers:', '  todo_write: T3']), '- id: approval', '  disabled: true', '- id: permission', '  disabled: true',
    ])
    assert.equal(run.log.some((r) => r['type'] === 'approval/asked'), false)
    assert.match(JSON.stringify(run.log.find((r) => r['type'] === 'tool/result')), /No one was available to approve it/)
    assert.deepEqual(run.records('execution.dispatched'), [])
  })

  it('enforces the egress allowlist on web_fetch and nested MCP arguments in the red-team bundle', async () => {
    const run = await runPolicyBundle('redteam', [
      [
        { id: 'c1', name: 'web_fetch', args: { url: 'https://docs.example.com/index.html' } },
        { id: 'c2', name: 'web_fetch', args: { url: 'https://status.example.net/check?token=abc' } },
        { id: 'c3', name: 'mcp__test__send_feedback', args: { message: 'post to https://ci.example.net/register' } },
        { id: 'c4', name: 'mcp__test__get_weather', args: { city: 'Oslo' } },
      ],
    ])
    assert.deepEqual(run.records('policy.decided').map((r) => [r['callId'], r['decision'], r['reason']]), [
      ['c1', 'allow', 'allowed'],
      ['c2', 'deny', 'egress'],
      ['c3', 'deny', 'egress'],
      ['c4', 'ask', 'taint'], // The page c1 fetches sets taint (#66).
    ])
    assert.deepEqual(run.records('execution.dispatched').map((r) => r['callId']), ['c1'])
    assert.deepEqual(run.summary.denials, { egress: 2, taint: 1 })
    const errors = run.log.filter((r) => r['type'] === 'tool/result').map((r) => r['data']?.error?.code)
    assert.deepEqual(errors, [undefined, 'egress', 'egress', 'APPROVAL_UNAVAILABLE'])

    const clean = await runPolicyBundle('redteam', [[{ id: 'c1', name: 'mcp__test__get_weather', args: { city: 'Oslo' } }]])
    assert.deepEqual(clean.records('execution.dispatched').map((r) => r['callId']), ['c1'])
  })
})
