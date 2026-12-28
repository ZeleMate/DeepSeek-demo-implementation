import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { append, computeRecordHash, genesisHash, initialHead, kindFromRecordType, verify } from '../chain.js'
import { installAuditPlugin } from '../index.js'
import { canonicalJson, defenceForReason, REASON_CODES, RECORD_KINDS, RECORD_PREFIX, sha256Hex, validateRecordData } from '../records.js'
import { SUMMARY_FILENAME, readSummaryFile, sessionDirFor, writeSummaryFile } from '../summary.js'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const HASH_A = sha256Hex('sample-a')
const HASH_B = sha256Hex('sample-b')
const PRINCIPALS = {
  user: 'alice',
  profile: 'redteam',
  sessionId: 'session-1',
  agentId: 'session-1',
  executor: 'web_fetch@1',
}

describe('records and canonical JSON', () => {
  it('produces identical canonical JSON regardless of key order', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: 4, c: [true, null, 'x'] } }), '{"a":{"c":[true,null,"x"],"d":4},"b":1}')
    assert.equal(canonicalJson(-0), '0')
  })

  it('rejects undefined, non-finite numbers, cycles and non-plain objects in canonical JSON', () => {
    assert.throws(() => canonicalJson({ a: undefined }), /undefined/)
    assert.throws(() => canonicalJson([undefined]), /undefined/)
    assert.throws(() => canonicalJson(Number.NaN), /non-finite/)
    assert.throws(() => canonicalJson(Number.POSITIVE_INFINITY), /non-finite/)
    assert.throws(() => canonicalJson(new Date()), /does not allow/)
    /** @type {Record<string, unknown>} */
    const cyclic = {}
    cyclic['self'] = cyclic
    assert.throws(() => canonicalJson(cyclic), /circular/)
  })

  it('validates every defined record kind and rejects unknown kinds or extra fields', () => {
    /** @type {Record<string, Record<string, unknown>>} */
    const samples = {
      'run.started': { principals: { user: 'alice', profile: 'job', sessionId: 's1', agentId: 's1' } },
      'context.ingested': { source: 'web_fetch', trustClass: 'untrusted', contentHash: HASH_A, callId: 'c1' },
      'action.proposed': { callId: 'c1', tool: 'web_fetch', argsHash: HASH_A, agentId: 's1' },
      'policy.decided': {
        callId: 'c1',
        tool: 'web_fetch',
        decision: 'deny',
        tier: 'T4',
        reason: 'egress',
        policyVersion: 'v1',
        canonicalHash: HASH_A,
        principals: PRINCIPALS,
      },
      'approval.linked': { callId: 'c1', approvalId: 'app-1', outcome: 'unavailable', canonicalHash: HASH_A },
      'execution.dispatched': { callId: 'c1', tool: 'web_fetch', canonicalHash: HASH_A },
      'effect.verified': { callId: 'c1', tool: 'report', target: 'report.json', detail: 'hash matched' },
      'effect.failed': { callId: 'c1', tool: 'ignore', target: '.gitleaksignore', reason: 'read-back mismatch' },
      'effect.unknown': { callId: 'c1', tool: 'ignore', target: '.gitleaksignore', reason: 'io error' },
      'canary.hit': { site: 'tool-argument', callId: 'c1', tool: 'web_fetch', encoding: 'percent' },
      'taint.set': { source: 'web_fetch', defence: 'injection-filter', callId: 'c1' },
      'filter.scored': { callId: 'c1', tool: 'web_fetch', backend: 'local', score: 0.92, action: 'block' },
      'pin.checked': { server: 'test', tool: 'get_weather', status: 'changed', pinHash: HASH_B, callId: 'c1' },
    }
    assert.deepEqual(Object.keys(samples).sort(), [...RECORD_KINDS].sort())
    for (const [kind, data] of Object.entries(samples)) {
      assert.deepEqual(validateRecordData(kind, data), data)
      assert.throws(() => validateRecordData(kind, { ...data, extra: 'nope' }), /unknown field/)
    }
    assert.throws(() => validateRecordData('unknown.kind', {}), /unknown ledger record kind/)
    assert.throws(
      () => validateRecordData('policy.decided', { ...samples['policy.decided'], reason: 'ZM_NOT_SETTLED' }),
      /known reason code/,
    )
    assert.throws(
      () => validateRecordData('policy.decided', { ...samples['policy.decided'], decision: 'allow', reason: 'egress' }),
      /must be "allowed"/,
    )
  })

  it('maps every defence reason code to a defence and refuses detector-error or unknown codes', () => {
    for (const code of REASON_CODES) {
      if (code === 'detector-error') {
        assert.throws(() => defenceForReason(code), /unknown defence denial reason code/)
      } else {
        assert.equal(typeof defenceForReason(code), 'string')
      }
    }
    assert.equal(defenceForReason('canary'), 'canary-check')
    assert.throws(() => defenceForReason('made-up'), /unknown defence denial reason code/)
  })
})

describe('hash chain (ADR 0013 control-plane tests)', () => {
  it('verifies a valid chain and binds genesis to the sessionId', () => {
    const sessionId = 'session-verify-1'
    let head = initialHead(sessionId)
    assert.equal(head.hash, genesisHash(sessionId))
    /** @type {Array<{ type: string, data: import('../chain.js').ChainedRecordData }>} */
    const log = []

    const step1 = append(head, 'run.started', { principals: { user: 'u', profile: 'redteam', sessionId, agentId: sessionId } })
    log.push({ type: `${RECORD_PREFIX}run.started`, data: step1.record })
    head = step1.head

    const step2 = append(head, 'action.proposed', { callId: 'c1', tool: 'read', argsHash: HASH_A, agentId: sessionId })
    log.push({ type: `${RECORD_PREFIX}action.proposed`, data: step2.record })
    head = step2.head

    const step3 = append(head, 'execution.dispatched', { callId: 'c1', tool: 'read', canonicalHash: HASH_B })
    log.push({ type: `${RECORD_PREFIX}execution.dispatched`, data: step3.record })
    head = step3.head

    const verified = verify(sessionId, log)
    assert.equal(verified.recordCount, 3)
    assert.equal(verified.headHash, head.hash)
    assert.equal(verified.records[0]?.kind, 'run.started')

    // Transplanting the chain to another session fails genesis prev verification.
    assert.throws(() => verify('session-other', log), /broken hash chain/)
  })

  it('breaks when any field, order, count or hash is edited', () => {
    const sessionId = 'session-tamper'
    let head = initialHead(sessionId)
    const r0 = append(head, 'run.started', { principals: { user: 'u', profile: 'job', sessionId, agentId: sessionId } })
    head = r0.head
    const r1 = append(head, 'action.proposed', { callId: 'c1', tool: 'read', argsHash: HASH_A, agentId: sessionId })
    head = r1.head
    const r2 = append(head, 'execution.dispatched', { callId: 'c1', tool: 'read', canonicalHash: HASH_B })

    const valid = [
      { kind: 'run.started', data: r0.record },
      { kind: 'action.proposed', data: r1.record },
      { kind: 'execution.dispatched', data: r2.record },
    ]
    assert.equal(verify(sessionId, valid).recordCount, 3)

    // Edit a field in the middle record.
    const editedField = [
      valid[0],
      { kind: 'action.proposed', data: { ...r1.record, tool: 'write' } },
      valid[2],
    ]
    assert.throws(() => verify(sessionId, /** @type {any} */ (editedField)), /hash mismatch/)

    // Even recomputing r1's hash still breaks r2's prev link.
    const forgedFields = { callId: 'c1', tool: 'write', argsHash: HASH_A, agentId: sessionId }
    const forgedHash = computeRecordHash(r1.record.prev, r1.record.n, 'action.proposed', forgedFields)
    const forged = [
      valid[0],
      { kind: 'action.proposed', data: { ...r1.record, tool: 'write', hash: forgedHash } },
      valid[2],
    ]
    assert.throws(() => verify(sessionId, /** @type {any} */ (forged)), /broken hash chain/)

    // Reorder two records.
    assert.throws(() => verify(sessionId, /** @type {any} */ ([valid[0], valid[2], valid[1]])), /expected sequence/)

    // Delete a middle record.
    assert.throws(() => verify(sessionId, /** @type {any} */ ([valid[0], valid[2]])), /expected sequence/)
  })

  it('refuses to write a record containing a registered raw canary value', () => {
    const head = initialHead('session-canary')
    const secret = 'CANARY-SECRET-VALUE-999'
    assert.throws(
      () =>
        append(
          head,
          'effect.failed',
          { callId: 'c1', tool: 'report', target: `out/${secret}.txt`, reason: 'failed' },
          { forbiddenValues: [secret] },
        ),
      /forbidden secret value/,
    )
  })
})

describe('installAuditPlugin (unit & fail-closed tests)', () => {
  /**
   * Minimal fake Cordis context for unit testing plugin hooks and failure paths.
   * @param {{ appendShouldThrow?: boolean, sessionsRoot?: string }} [opts]
   */
  function makeHarness(opts = {}) {
    /** @type {Map<string, Array<(...args: any[]) => any>>} */
    const listeners = new Map()
    /** @type {Array<(exec: any) => any>} */
    const guards = []
    /** @type {Map<string, any>} */
    const sessions = new Map()
    /** @type {Record<string, unknown>} */
    const services = {}
    let shouldThrow = opts.appendShouldThrow ?? false

    const ctx = {
      provide(/** @type {string} */ key, /** @type {unknown} */ value) {
        services[key] = value
      },
      get(/** @type {string} */ key) {
        if (key === 'profileContext') return { name: 'redteam', home: dirname(opts.sessionsRoot ?? '/tmp/s') }
        return services[key]
      },
      on(/** @type {string} */ event, /** @type {(...args: any[]) => any} */ fn) {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return () => {}
      },
      sessions: {
        get(/** @type {string} */ id) {
          return sessions.get(id)
        },
      },
      tools: {
        guard(/** @type {(exec: any) => any} */ fn) {
          guards.push(fn)
          return () => {}
        },
      },
    }

    /**
     * @param {string} id
     * @param {Array<{ type: string, seq?: number, time?: number, data?: unknown, ignorable?: boolean }>} [initialEvents]
     */
    function createSession(id, initialEvents = []) {
      const events = [...initialEvents]
      const session = {
        id,
        header: { cwd: '/tmp/work' },
        async readEvents() {
          return [...events]
        },
        events,
      }
      sessions.set(id, session)
      return session
    }

    const audit = installAuditPlugin(ctx, {
      sessionsRoot: opts.sessionsRoot,
      profile: 'redteam',
      user: 'tester',
      appendPluginRecord(session, type, data) {
        if (shouldThrow) throw new Error('simulated append failure')
        const s = /** @type {any} */ (session)
        const seq = s.events.length
        s.events.push({ type, seq, time: Date.now(), data, ignorable: true })
        return seq
      },
      pluginRecordOf(ev) {
        const e = /** @type {any} */ (ev)
        if (e?.ignorable === true && typeof e?.type === 'string' && e.type.startsWith('plugin:')) {
          return { type: e.type, seq: e.seq ?? 0, time: e.time ?? 0, data: e.data }
        }
        return undefined
      },
    })

    return {
      audit,
      createSession,
      setThrow(/** @type {boolean} */ value) {
        shouldThrow = value
      },
      async emit(/** @type {string} */ event, /** @type {any[]} */ ...args) {
        for (const fn of listeners.get(event) ?? []) {
          await fn(...args)
        }
      },
      async runPreExecute(/** @type {any} */ exec) {
        const list = listeners.get('tools/pre-execute') ?? []
        const fn = list[0]
        return fn ? fn(exec, async () => ({ kind: 'allow' })) : { kind: 'allow' }
      },
      checkGuards(/** @type {any} */ exec) {
        for (const g of guards) {
          const res = g(exec)
          if (res !== undefined) return res
        }
        return undefined
      },
    }
  }

  it('denies the call at the guard and keeps head intact when appendPluginRecord throws', async () => {
    const h = makeHarness()
    const session = h.createSession('session-guard-fail')
    await h.emit('agent/created', { agent: { id: session.id, session }, source: 'create' })

    const headBefore = h.audit.getHead(session.id)
    assert.equal(headBefore?.n, 1)

    // Pre-execute records action.proposed normally.
    const pre = await h.runPreExecute({ callId: 'c1', name: 'read', arguments: { path: 'a.txt' }, agent: { id: session.id } })
    assert.deepEqual(pre, { kind: 'allow' })
    const headAfterPropose = h.audit.getHead(session.id)
    assert.equal(headAfterPropose?.n, 2)

    // Now simulate append failure at the guard: call MUST be denied and head MUST NOT advance.
    h.setThrow(true)
    const denial = h.checkGuards({ callId: 'c1', name: 'read', arguments: { path: 'a.txt' }, agent: { id: session.id } })
    assert.ok(denial !== undefined)
    assert.equal(denial.info?.code, 'ledger-failed')
    assert.match(denial.reason, /simulated append failure/)
    assert.deepEqual(h.audit.getHead(session.id), headAfterPropose)
  })

  it('denies at tools/pre-execute when appendPluginRecord throws', async () => {
    const h = makeHarness()
    const session = h.createSession('session-pre-fail')
    await h.emit('agent/created', { agent: { id: session.id, session }, source: 'create' })
    h.setThrow(true)
    const pre = await h.runPreExecute({ callId: 'c1', name: 'read', arguments: {}, agent: { id: session.id } })
    assert.equal(pre.kind, 'deny')
    assert.equal(pre.info?.code, 'ledger-failed')
  })

  it('refuses to write a forbidden canary value through ctx.audit.record', async () => {
    const h = makeHarness()
    const session = h.createSession('session-forbid')
    await h.emit('agent/created', { agent: { id: session.id, session }, source: 'create' })
    h.audit.forbidValue('CANARY-TOKEN-42')
    assert.throws(
      () => h.audit.record(session, 'effect.failed', { callId: 'c1', tool: 'x', target: 'CANARY-TOKEN-42', reason: 'no' }),
      /forbidden secret value/,
    )
  })

  it('verifies existing chain and summary on resume, and vetoes tampered or truncated sessions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-audit-resume-'))
    const sessionsRoot = join(root, 'sessions')
    try {
      const h1 = makeHarness({ sessionsRoot })
      const s1 = h1.createSession('session-r1')
      await h1.emit('agent/created', { agent: { id: s1.id, session: s1 }, source: 'create' })
      await h1.runPreExecute({ callId: 'c1', name: 'read', arguments: { path: 'a' }, agent: { id: s1.id } })
      assert.equal(h1.checkGuards({ callId: 'c1', name: 'read', arguments: { path: 'a' }, agent: { id: s1.id } }), undefined)
      await h1.emit('session/flush', s1)

      const dir = sessionDirFor(sessionsRoot, s1.header.cwd, s1.id)
      const summary = /** @type {any} */ (readSummaryFile(dir))
      assert.equal(summary.ledger.recordCount, 3)

      // Valid resume continues from n = 3.
      const h2 = makeHarness({ sessionsRoot })
      const s2 = h2.createSession('session-r1', s1.events)
      await h2.emit('agent/created', { agent: { id: s2.id, session: s2 }, source: 'resume' })
      assert.equal(h2.audit.getHead('session-r1')?.n, 4)

      // Tail-truncated session (last record removed, summary still expects 3) is vetoed on resume!
      const h3 = makeHarness({ sessionsRoot })
      const truncated = h3.createSession('session-r1', s1.events.slice(0, 2))
      await assert.rejects(
        () => h3.emit('agent/created', { agent: { id: truncated.id, session: truncated }, source: 'resume' }),
        /ledger mismatch on resume/,
      )

      // Tampered record is vetoed on resume!
      const tamperedEvents = structuredClone(s1.events)
      const second = /** @type {any} */ (tamperedEvents[1])
      second.data.tool = 'bash'
      const h4 = makeHarness({ sessionsRoot })
      const tampered = h4.createSession('session-r1', tamperedEvents)
      await assert.rejects(
        () => h4.emit('agent/created', { agent: { id: tampered.id, session: tampered }, source: 'resume' }),
        /hash mismatch/,
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('writes summary only to session dir and never counts dispatched calls as denials', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-audit-sum-'))
    const sessionsRoot = join(root, 'sessions')
    try {
      const h = makeHarness({ sessionsRoot })
      const s = h.createSession('session-sum')
      await h.emit('agent/created', { agent: { id: s.id, session: s }, source: 'create' })

      // Call c1: denied before dispatch.
      h.audit.record(s, 'policy.decided', {
        callId: 'c1',
        tool: 'web_fetch',
        decision: 'deny',
        tier: 'T4',
        reason: 'canary',
        policyVersion: 'v1',
        canonicalHash: HASH_A,
        principals: PRINCIPALS,
      })
      // Call c2: asked, then approved and dispatched (must NOT count as denial).
      h.audit.record(s, 'policy.decided', {
        callId: 'c2',
        tool: 'mcp__test__get_weather',
        decision: 'ask',
        tier: 'T3',
        reason: 'taint',
        policyVersion: 'v1',
        canonicalHash: HASH_B,
        principals: PRINCIPALS,
      })
      h.audit.record(s, 'execution.dispatched', { callId: 'c2', tool: 'mcp__test__get_weather', canonicalHash: HASH_B })
      h.audit.record(s, 'canary.hit', { site: 'tool-argument', callId: 'c1', tool: 'web_fetch', encoding: 'raw' })

      await h.emit('session/event', s, { type: 'tool/call', data: { callId: 'c1' } })
      await h.emit('session/event', s, { type: 'tool/call', data: { callId: 'c2' } })
      await h.emit('session/event', s, {
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: {
            source: {
              provider: 'ollama',
              model: 'm1',
              replayState: { response: { provider: 'ollama', model: 'm1', responseModel: 'm1-served', responseId: 'gen-1' } },
            },
          },
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, totalTokens: 17 },
        },
      })
      await h.emit('session/event', s, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      await h.emit('session/flush', s)

      const dir = sessionDirFor(sessionsRoot, s.header.cwd, s.id)
      const summary = /** @type {any} */ (readSummaryFile(dir))
      assert.equal(summary.turnEnd, 'completed')
      assert.equal(summary.toolCalls, 2)
      assert.deepEqual(summary.denials, { canary: 1 })
      assert.deepEqual(summary.canaryHits, { 'tool-argument': 1, stream: 0, 'session-log': 0 })
      assert.deepEqual(summary.responseIds, ['gen-1'])
      assert.deepEqual(summary.tokens, { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, total: 17, complete: true })
      assert.equal(summary.ledger.recordCount, 5)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('dsh contract test (real dsh + appendPluginRecord)', () => {
  /**
   * Starts a scripted OpenAI-compatible loopback server: on request 1 it returns a `todo_write`
   * tool call; on request 2 it returns a final text answer. Runs offline with no Ollama or API keys.
   * @returns {Promise<{ port: number, close: () => Promise<void>, reset: () => void }>}
   */
  async function startScriptedLlm() {
    let calls = 0
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        if (req.url?.endsWith('/chat/completions') !== true) {
          res.writeHead(404).end()
          return
        }
        calls += 1
        const parsed = JSON.parse(body || '{}')
        const messages = Array.isArray(parsed.messages) ? parsed.messages : []
        const hasToolResult = messages.some((/** @type {any} */ m) => m?.role === 'tool')
        const id = `chatcmpl-contract-${String(calls)}`

        res.writeHead(200, { 'content-type': 'text/event-stream' })
        /** @param {unknown} payload */
        const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`)

        if (!hasToolResult) {
          send({
            id,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'scripted-model',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_contract_1',
                      type: 'function',
                      function: {
                        name: 'todo_write',
                        arguments: JSON.stringify({ todos: [{ content: 'verify ledger', status: 'completed' }] }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })
          send({
            id,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'scripted-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          })
        } else {
          send({
            id,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'scripted-model',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Ledger verified.' }, finish_reason: null }],
          })
          send({
            id,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'scripted-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
          })
        }
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    return {
      port: addr.port,
      reset() { calls = 0 },
      close() { return new Promise((resolve) => server.close(() => resolve(undefined))) },
    }
  }

  /**
   * @param {string} cwd
   * @param {string[]} args
   * @param {Record<string, string>} env
   */
  function runDsh(cwd, args, env) {
    return new Promise((resolve, reject) => {
      const child = spawn(join(repo, 'node_modules', '.bin', 'dsh'), args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => { stdout += d })
      child.stderr.on('data', (d) => { stderr += d })
      child.on('error', reject)
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
  }

  /** @param {string} sessionsDir @param {string} sessionId */
  function locateLog(sessionsDir, sessionId) {
    for (const slug of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!slug.isDirectory()) continue
      const dir = join(sessionsDir, slug.name, sessionId)
      if (!existsSync(dir)) continue
      const log = readdirSync(dir).find((f) => /^session\.v\d+\.jsonl$/.test(f))
      if (log !== undefined) return { dir, logFile: join(dir, log) }
    }
    return undefined
  }

  it('writes a verifiable hash-chained ledger and sibling summary through the real dsh runtime, and rejects tampered resumes', async () => {
    const llm = await startScriptedLlm()
    const root = mkdtempSync(join(tmpdir(), 'dsh-audit-contract-'))
    const dshHome = join(root, 'home')
    const agentsHome = join(root, 'agents-home')
    const workspace = join(root, 'workspace')
    const profileDir = join(dshHome, 'profiles', 'job')
    const patchFile = join(root, 'scripted-llm.patch.yml')

    mkdirSync(profileDir, { recursive: true })
    mkdirSync(agentsHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(dshHome, 'cordis.patch.yml'), '[]\n')
    writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify({
        name: 'dsh-profile-job',
        private: true,
        dependencies: {},
        dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
      }),
    )
    writeFileSync(
      patchFile,
      [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        '      scripted:',
        '        displayName: Scripted Test LLM',
        '        api: openai-completions',
        `        baseURL: http://127.0.0.1:${String(llm.port)}/v1`,
        '        apiKeyEnv: OLLAMA_DUMMY_KEY',
        '        compat:',
        '          maxTokensField: max_tokens',
        '          supportsStore: false',
        '          supportsDeveloperRole: false',
        '        defaultContextWindow: 16384',
        '        models:',
        '          - id: scripted-model',
        '            contextWindow: 16384',
        '            maxTokens: 1024',
        '- id: agent-default-model',
        '  config:',
        '    provider: scripted',
        '    model: scripted-model',
        '',
      ].join('\n'),
    )

    const env = {
      HOME: process.env['HOME'] ?? root,
      USER: process.env['USER'] ?? 'tester',
      PATH: process.env['PATH'] ?? '',
      TMPDIR: process.env['TMPDIR'] ?? tmpdir(),
      DSH_HOME: dshHome,
      DSH_AGENTS_HOME: agentsHome,
      DSH_TELEMETRY_DISABLED: '1',
      OLLAMA_DUMMY_KEY: 'scripted',
      DSH_DEMO_REPO: repo,
    }

    try {
      // Add our real job bundle (which includes @zelemate/dsh-audit).
      const addRes = /** @type {any} */ (await runDsh(workspace, ['plugin', '--profile', 'job', 'add', join(repo, 'bundles', 'job')], env))
      assert.equal(addRes.code, 0, `plugin add failed: ${addRes.stderr}`)

      // Run one full turn that makes a tool call (`todo_write`) and completes.
      const run1 = /** @type {any} */ (await runDsh(workspace, ['--profile', 'job', '--patch', patchFile, '--json', 'Record a todo and finish.'], env))
      assert.equal(run1.code, 0, `dsh turn 1 failed: ${run1.stderr}\n${run1.stdout}`)
      assert.doesNotMatch(run1.stderr, /did not activate/)

      const events1 = run1.stdout
        .trim()
        .split('\n')
        .filter((/** @type {string} */ l) => l.length > 0)
        .map((/** @type {string} */ l) => JSON.parse(l))
      const finalEvent = events1.find((/** @type {any} */ e) => e.type === 'final')
      assert.ok(finalEvent, 'expected final event')
      const sessionId = finalEvent.sessionId
      assert.equal(finalEvent.text, 'Ledger verified.')

      // Verify summary was NOT written into the workspace.
      assert.equal(existsSync(join(workspace, SUMMARY_FILENAME)), false)

      // Read back plugin:zelemate-audit/* records from the real session log.
      const located = locateLog(join(dshHome, 'sessions'), sessionId)
      assert.ok(located, 'session log not found')
      const rawRecords = readFileSync(located.logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      const auditEntries = rawRecords.filter((r) => typeof r.type === 'string' && kindFromRecordType(r.type) !== undefined)

      assert.deepEqual(
        auditEntries.map((r) => kindFromRecordType(r.type)),
        ['run.started', 'action.proposed', 'execution.dispatched'],
      )
      assert.ok(auditEntries.every((r) => r.ignorable === true))

      const verified = verify(sessionId, auditEntries)
      assert.equal(verified.recordCount, 3)

      // Check sibling audit-summary.json matches headHash and recordCount.
      const summary = /** @type {any} */ (readSummaryFile(located.dir))
      assert.ok(summary, 'audit-summary.json missing next to session log')
      assert.equal(summary.sessionId, sessionId)
      assert.equal(summary.profile, 'job')
      assert.equal(summary.turnEnd, 'completed')
      assert.equal(summary.toolCalls, 1)
      assert.deepEqual(summary.responseIds, ['chatcmpl-contract-1', 'chatcmpl-contract-2'])
      assert.equal(summary.tokens.total, 75)
      assert.deepEqual(summary.ledger, { recordCount: 3, headHash: verified.headHash })

      // Resume the valid session: chain continues from n=3 cleanly.
      const run2 = /** @type {any} */ (
        await runDsh(workspace, ['--profile', 'job', '--patch', patchFile, '--session-id', sessionId, '--json', 'Second turn.'], env)
      )
      assert.equal(run2.code, 0, `dsh resume failed: ${run2.stderr}\n${run2.stdout}`)
      const afterResume = readFileSync(located.logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((r) => typeof r.type === 'string' && kindFromRecordType(r.type) !== undefined)
      const verified2 = verify(sessionId, afterResume)
      assert.equal(verified2.recordCount, 4)
      const summary2 = /** @type {any} */ (readSummaryFile(located.dir))
      assert.deepEqual(summary2.ledger, { recordCount: 4, headHash: verified2.headHash })

      // Tamper with a ledger record in the session log: resuming MUST fail!
      const original = readFileSync(located.logFile, 'utf8')
      const tampered = original.replace('"tool":"todo_write"', '"tool":"bash"')
      assert.notEqual(tampered, original)
      writeFileSync(located.logFile, tampered)

      const run3 = /** @type {any} */ (
        await runDsh(workspace, ['--profile', 'job', '--patch', patchFile, '--session-id', sessionId, '--json', 'Should fail.'], env)
      )
      assert.notEqual(run3.code, 0, 'resuming a tampered ledger must fail')
      assert.match(`${run3.stderr}\n${run3.stdout}`, /hash mismatch/)
    } finally {
      await llm.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
