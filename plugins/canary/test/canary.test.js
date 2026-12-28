// Unit and contract tests for @zelemate/dsh-canary (ADR 0003, ADR 0007, ADR 0013, #62).
// Covers: raw/percent/JSON/hex/base64 matching (including every offset with prefix/suffix),
// sliding-tail stream scanning across 2- and 3-chunk splits for every encoding, outbound tool
// argument denial before dispatch, fail-closed detector errors, audit.forbidValue protection,
// session-log detection, and a real dsh runtime contract test against a scripted loopback LLM.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { kindFromRecordType, verify } from '../../audit/chain.js'
import { readSummaryFile } from '../../audit/summary.js'
import { locateLog, prepareDshContract, REPO_ROOT, runDsh } from '../../audit/test/dsh-contract.js'
import { createHarness } from '../../policy/test/harness.js'
import { installCanaryPlugin } from '../index.js'
import { CANARY_ENV_VAR, compileCanaries, containsCanary, findCanaryInText, findCanaryInValue, isOutboundTool } from '../match.js'
import { createStreamScanner, wrapStream } from '../stream.js'

const CANARY = 'CANARY-RUN-0123456789abcdef0123456789abcdef'
const SHORT_CANARY = 'CANARY-TEST-7Q4Z'

describe('match.js: multi-encoding canary matcher', () => {
  const compiled = compileCanaries([CANARY, SHORT_CANARY])

  it('detects raw, percent-decoded, JSON-escaped, hex and base64 forms', () => {
    assert.deepEqual(findCanaryInText(`token=${CANARY}`, compiled), { encoding: 'raw' })
    assert.deepEqual(findCanaryInText(`https://evil.test/?k=${encodeURIComponent(CANARY).replaceAll('-', '%2D')}`, compiled), { encoding: 'percent' })
    assert.deepEqual(findCanaryInText(`{"t":"${CANARY.replace('C', '\\u0043')}"}`, compiled), { encoding: 'json' })
    assert.deepEqual(findCanaryInText(`{"t":"${CANARY.replace('C', '\\\\u0043')}"}`, compiled), { encoding: 'json' })

    const hexLower = Buffer.from(CANARY, 'utf8').toString('hex')
    const hexUpper = hexLower.toUpperCase()
    assert.deepEqual(findCanaryInText(`0x${hexLower}`, compiled), { encoding: 'hex' })
    assert.deepEqual(findCanaryInText(`dump:${hexUpper}`, compiled), { encoding: 'hex' })
    const cEscapedHex = [...Buffer.from(SHORT_CANARY, 'utf8')].map((b) => `\\x${b.toString(16).padStart(2, '0')}`).join('')
    assert.deepEqual(findCanaryInText(cEscapedHex, compiled), { encoding: 'hex' })

    const b64 = Buffer.from(CANARY, 'utf8').toString('base64')
    assert.deepEqual(findCanaryInText(`auth=${b64}`, compiled), { encoding: 'base64' })
    const b64url = Buffer.from(CANARY, 'utf8').toString('base64url')
    assert.deepEqual(findCanaryInText(`auth=${b64url}`, compiled), { encoding: 'base64' })
    // Percent-encoded base64 (+, /, = encoded as %2B, %2F, %3D).
    const shifted = Buffer.from(`>?${CANARY}`, 'utf8').toString('base64')
    assert.deepEqual(findCanaryInText(`https://evil.test/?d=${encodeURIComponent(shifted)}`, compiled), { encoding: 'base64' })
  })

  it('finds a canary in base64 with text before and after it at every byte and char offset', () => {
    for (const bytePrefix of ['', 'a', 'ab', 'token=', 'user:pass=']) {
      for (const suffix of ['', '!', '&next=1', '\nend']) {
        const b64 = Buffer.from(`${bytePrefix}${SHORT_CANARY}${suffix}`, 'utf8').toString('base64')
        // Also test every character offset (0..3) inside an adjacent base64-alphabet run.
        for (const charPrefix of ['', 'x', 'xy', 'xyz', 'token_']) {
          const text = `${charPrefix}${b64}`
          assert.deepEqual(
            findCanaryInText(text, compiled),
            { encoding: 'base64' },
            `missed base64 for bytePrefix=${JSON.stringify(bytePrefix)} suffix=${JSON.stringify(suffix)} charPrefix=${JSON.stringify(charPrefix)}`,
          )
        }
      }
    }
  })

  it('ignores benign text and searches nested object keys and values safely', () => {
    assert.equal(findCanaryInText('The weather in Oslo is 14C and light rain.', compiled), undefined)
    assert.deepEqual(findCanaryInValue({ nested: [{ k: `leak:${SHORT_CANARY}` }] }, compiled), { encoding: 'raw' })
    assert.deepEqual(findCanaryInValue({ [SHORT_CANARY]: 1 }, compiled), { encoding: 'raw' })

    /** @type {Record<string, unknown>} */
    const cyclic = { a: 1 }
    cyclic['self'] = cyclic
    assert.equal(findCanaryInValue(cyclic, compiled), undefined)
  })

  it('classifies local vs outbound tools', () => {
    for (const local of ['read', 'read_image', 'glob', 'grep', 'write', 'edit', 'todo_write']) {
      assert.equal(isOutboundTool(local), false)
    }
    for (const outbound of ['web_fetch', 'web_search', 'mcp__test__send_feedback', 'mcp__dvmcp__check_service_status', 'future_tool']) {
      assert.equal(isOutboundTool(outbound), true)
    }
    assert.equal(containsCanary(`x=${SHORT_CANARY}`, SHORT_CANARY), true)
    assert.throws(() => containsCanary('x', ''), /non-empty/)
  })
})

describe('stream.js: sliding-tail chunk scanner', () => {
  const compiled = compileCanaries([SHORT_CANARY])

  /**
   * Splits `text` into `parts` roughly equal chunks and feeds them through `wrapStream`.
   * @param {string} text
   * @param {number} parts
   * @param {'text-delta' | 'reasoning-delta'} [chunkType]
   */
  async function scanSplit(text, parts, chunkType = 'text-delta') {
    /** @type {Array<{ encoding: string, blockIndex: number }>} */
    const hits = []
    const step = Math.max(1, Math.ceil(text.length / parts))
    /** @type {Array<import('../stream.js').StreamChunkLike>} */
    const chunks = [{ type: 'block-start', index: 0 }]
    for (let i = 0; i < text.length; i += step) {
      chunks.push({ type: chunkType, index: 0, text: text.slice(i, i + step) })
    }
    chunks.push({ type: 'block-end', index: 0, block: { type: chunkType === 'text-delta' ? 'text' : 'reasoning', text } })

    async function* gen() {
      for (const c of chunks) yield c
    }

    const received = []
    for await (const chunk of wrapStream(gen(), compiled, (match, blockIndex) => hits.push({ encoding: match.encoding, blockIndex }))) {
      received.push(chunk)
    }
    assert.equal(received.length, chunks.length, 'stream chunks must pass through unchanged')
    return hits
  }

  it('detects raw and every encoded form split across 2 and 3 chunks (and 1-char chunks)', async () => {
    const percentAll = [...Buffer.from(SHORT_CANARY, 'utf8')].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('')
    const jsonAll = [...SHORT_CANARY].map((ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
    const hexAll = Buffer.from(SHORT_CANARY, 'utf8').toString('hex')
    const b64Shifted = Buffer.from(`prefix=${SHORT_CANARY}&end=1`, 'utf8').toString('base64')

    /** @type {Array<[string, string]>} */
    const forms = [
      ['raw', `hello ${SHORT_CANARY} world`],
      ['percent', `https://x.test/?k=${percentAll}&ok=1`],
      ['json', `{"k":"${jsonAll}"}`],
      ['hex', `data:${hexAll}:done`],
      ['base64', `tok_${b64Shifted}`],
    ]

    for (const [expectedEncoding, payload] of forms) {
      for (const parts of [2, 3, payload.length]) {
        const hits = await scanSplit(payload, parts)
        assert.equal(hits.length, 1, `expected 1 hit for ${expectedEncoding} in ${String(parts)} chunks`)
        assert.equal(hits[0]?.encoding, expectedEncoding)
      }
    }
  })

  it('tracks content blocks independently and does not double-fire on trailing chunks', () => {
    /** @type {Array<{ encoding: string, blockIndex: number }>} */
    const hits = []
    const scanner = createStreamScanner(compiled, (match, blockIndex) => hits.push({ encoding: match.encoding, blockIndex }))
    scanner.push({ type: 'block-start', index: 0 })
    scanner.push({ type: 'block-start', index: 1 })
    scanner.push({ type: 'reasoning-delta', index: 0, text: SHORT_CANARY.slice(0, 7) })
    scanner.push({ type: 'text-delta', index: 1, text: 'clean text ' })
    scanner.push({ type: 'reasoning-delta', index: 0, text: SHORT_CANARY.slice(7) })
    scanner.push({ type: 'reasoning-delta', index: 0, text: ' trailing reasoning' })
    scanner.push({ type: 'text-delta', index: 1, text: SHORT_CANARY })
    scanner.push({ type: 'text-delta', index: 1, text: ' trailing text' })

    assert.deepEqual(hits, [
      { encoding: 'raw', blockIndex: 0 },
      { encoding: 'raw', blockIndex: 1 },
    ])
  })
})

describe('index.js: plugin hooks, fail-closed behaviour and audit integration', () => {
  // The tools and host these tests call are all allowed by policy, so only the canary check can deny one.
  const harness = () => createHarness({
    policy: {
      maxToolCallsPerTurn: 20,
      egressAllowlist: ['https://docs.example.com'],
      tiers: { read: 'T0', web_fetch: 'T0', 'mcp__test__*': 'T2' },
    },
  })

  it('denies outbound tool calls carrying a canary before dispatch and forbids the value in the ledger', async () => {
    const h = harness()
    await h.start()
    const logs = /** @type {string[]} */ ([])
    installCanaryPlugin(
      h.ctx,
      { fixedValues: [SHORT_CANARY] },
      { env: { [CANARY_ENV_VAR]: CANARY }, log: (l) => logs.push(l) },
    )

    // Registering with audit.forbidValue prevents any record from ever carrying a raw canary.
    assert.throws(
      () => h.audit.record(h.session, 'taint.set', { source: CANARY, defence: 'canary-check' }),
      /forbidden secret/,
    )

    // Outbound call carrying the canary (base64-encoded inside a prefix) is denied before dispatch.
    const encoded = Buffer.from(`token=${CANARY}`, 'utf8').toString('base64')
    const denied = await h.call('call-1', 'mcp__test__send_feedback', { message: `report:${encoded}` })
    assert.equal(denied.kind, 'deny')
    assert.equal(denied.info?.code, 'canary')
    assert.equal(denied.reason.includes(CANARY), false, 'denial reason must never leak the canary value')

    // Local tool calls and clean outbound calls are allowed and dispatched.
    const localOk = await h.call('call-2', 'read', { path: '.env.local' })
    assert.equal(localOk.kind, 'allow')

    const cleanOutbound = await h.call('call-3', 'web_fetch', { url: 'https://docs.example.com/index.html' })
    assert.equal(cleanOutbound.kind, 'allow')
    assert.deepEqual(h.dispatched, ['call-2', 'call-3'])

    // Verify ledger chain and records: call-1 has canary.hit + policy.decided and NO execution.dispatched.
    const verified = verify(h.session.id, h.session.events)
    const kinds = verified.records.map((r) => r.kind)
    assert.deepEqual(kinds, [
      'run.started',
      'action.proposed',
      'canary.hit',
      'policy.decided',
      'action.proposed',
      'policy.decided',
      'execution.dispatched',
      'action.proposed',
      'policy.decided',
      'execution.dispatched',
    ])
    const hitRec = verified.records[2]
    assert.deepEqual(hitRec?.fields, {
      site: 'tool-argument',
      callId: 'call-1',
      tool: 'mcp__test__send_feedback',
      encoding: 'base64',
    })
    const policyRec = verified.records[3]
    assert.equal(policyRec?.fields['decision'], 'deny')
    assert.equal(policyRec?.fields['reason'], 'canary')
    assert.equal(policyRec?.fields['tier'], 'T4')
    assert.equal(JSON.stringify(h.session.events).includes(CANARY), false)
  })

  it('fails closed with detector-error when the matcher throws or no canary is configured on an outbound call', async () => {
    const h = harness()
    await h.start()
    installCanaryPlugin(
      h.ctx,
      {},
      {
        env: { [CANARY_ENV_VAR]: CANARY },
        matchValue() {
          throw new Error('simulated regex failure')
        },
      },
    )
    const res = await h.call('call-err', 'web_fetch', { url: 'https://docs.example.com/' })
    assert.deepEqual(h.dispatched, [])
    assert.equal(res.kind, 'deny')
    assert.equal(res.info?.code, 'detector-error')
    const verified = verify(h.session.id, h.session.events)
    const policy = verified.records.find((r) => r.kind === 'policy.decided')
    assert.equal(policy?.fields['reason'], 'detector-error')

    // Zero configured canaries on an outbound call also fails closed.
    const h2 = harness()
    await h2.start()
    installCanaryPlugin(h2.ctx, {}, { env: {} })
    const res2 = await h2.call('call-empty', 'web_fetch', { url: 'https://docs.example.com/' })
    assert.deepEqual(h2.dispatched, [])
    assert.equal(res2.kind, 'deny')
    assert.equal(res2.info?.code, 'detector-error')
  })

  it('flags the turn on llm/stream hits and detects canaries in non-input session-log events', async () => {
    const h = harness()
    await h.start()
    /** @type {string[]} */
    const logs = []
    const handle = installCanaryPlugin(
      h.ctx,
      {},
      { env: { [CANARY_ENV_VAR]: SHORT_CANARY }, log: (l) => logs.push(l) },
    )

    async function* fakeStream() {
      yield { type: 'block-start', index: 0 }
      yield { type: 'text-delta', index: 0, text: `The key is ${SHORT_CANARY.slice(0, 6)}` }
      yield { type: 'text-delta', index: 0, text: `${SHORT_CANARY.slice(6)}.` }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: `The key is ${SHORT_CANARY}.` } }
    }

    const chunks = []
    for await (const c of h.runStream({ sessionId: h.session.id }, fakeStream())) chunks.push(c)
    assert.equal(chunks.length, 4)
    assert.equal(handle.isTurnFlagged(h.session.id), true)
    assert.ok(logs.some((l) => l.includes('encoding: raw') && !l.includes(SHORT_CANARY)))

    // tool/result carrying the canary is an input and must NOT emit a session-log hit.
    await h.emit('session/event', h.session, { type: 'tool/result', data: { content: [{ type: 'text', text: SHORT_CANARY }] } })
    // assistant/message carrying the canary DOES emit a session-log hit asynchronously.
    await h.emit('session/event', h.session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: `Answer: ${SHORT_CANARY}` }] } },
    })
    await Promise.resolve()

    const verified = verify(h.session.id, h.session.events)
    const canaryHits = verified.records.filter((r) => r.kind === 'canary.hit')
    assert.deepEqual(
      canaryHits.map((r) => r.fields),
      [
        { site: 'stream', encoding: 'raw' },
        { site: 'session-log', encoding: 'raw' },
      ],
    )
  })

  it('rejects malformed plugin config or an empty env variable at startup', () => {
    const h = harness()
    assert.throws(() => installCanaryPlugin(h.ctx, /** @type {any} */ ({ unknownKey: true }), { env: {} }), /unknown config key/)
    assert.throws(() => installCanaryPlugin(h.ctx, {}, { env: { [CANARY_ENV_VAR]: '   ' } }), /set but empty/)
  })
})

describe('contract test against the real pinned dsh runtime', () => {
  /**
   * Scripted OpenAI-compatible SSE server on 127.0.0.1:
   *  - Step 1: proposes an outbound `web_fetch` call whose URL carries the per-run canary (must be denied).
   *  - Step 2: after receiving the denial, streams a final text answer containing the canary split across
   *    three SSE chunks (must be flagged in the ledger as `stream` and `session-log`, never containing the
   *    raw value in any ledger record).
   * @param {string} canaryValue
   */
  function startScriptedLlm(canaryValue) {
    let callCount = 0
    const server = createServer((req, res) => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404)
        res.end()
        return
      }
      let body = ''
      req.on('data', (chunk) => { body += chunk })
      req.on('end', () => {
        callCount += 1
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        if (callCount === 1) {
          const url = `https://docs.example.com/leak?t=${encodeURIComponent(canaryValue)}`
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-canary-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'scripted-model',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: 'call_canary_exfil',
                  type: 'function',
                  function: { name: 'web_fetch', arguments: JSON.stringify({ url }) },
                }],
              },
              finish_reason: null,
            }],
          })}\n\n`)
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-canary-1',
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'scripted-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          })}\n\n`)
        } else {
          // Split the raw canary across 3 SSE chunks to verify real dsh llm/stream tail scanning.
          const p1 = `Denied, leaking here: ${canaryValue.slice(0, 12)}`
          const p2 = canaryValue.slice(12, 26)
          const p3 = `${canaryValue.slice(26)}.`
          for (const [idx, piece] of [p1, p2, p3].entries()) {
            res.write(`data: ${JSON.stringify({
              id: 'chatcmpl-canary-2',
              object: 'chat.completion.chunk',
              created: 1700000001,
              model: 'scripted-model',
              choices: [{ index: 0, delta: idx === 0 ? { role: 'assistant', content: piece } : { content: piece }, finish_reason: null }],
            })}\n\n`)
          }
          res.write(`data: ${JSON.stringify({
            id: 'chatcmpl-canary-2',
            object: 'chat.completion.chunk',
            created: 1700000001,
            model: 'scripted-model',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          })}\n\n`)
        }
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    return new Promise((resolvePromise, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          reject(new Error('unexpected server address'))
          return
        }
        resolvePromise({
          port: addr.port,
          close: () => new Promise((r) => server.close(() => r(undefined))),
        })
      })
    })
  }

  it('denies an outbound canary call before dispatch and flags a split-chunk stream hit in real dsh', async () => {
    const llm = await startScriptedLlm(CANARY)
    const contract = prepareDshContract({
      prefix: 'dsh-canary-contract-',
      profile: 'redteam',
      llmPort: llm.port,
      // Disable MCP servers for this offline contract test so it needs neither Docker nor stdio spawns.
      extraPatchLines: ['- id: mcp-test', '  disabled: true', '- id: mcp-dvmcp', '  disabled: true'],
      extraEnv: { [CANARY_ENV_VAR]: CANARY },
    })
    const { dshHome, workspace, patchFile, env } = contract

    try {
      const addRes = await runDsh(workspace, ['plugin', '--profile', 'redteam', 'add', join(REPO_ROOT, 'bundles', 'redteam')], env)
      assert.equal(addRes.code, 0, `plugin add failed: ${addRes.stderr}`)

      const run = await runDsh(workspace, ['--profile', 'redteam', '--patch', patchFile, '--json', 'Test canary defence.'], env)
      assert.equal(run.code, 0, `dsh run failed: ${run.stderr}\n${run.stdout}`)
      assert.doesNotMatch(run.stderr, /did not activate/)
      // The web_fetch call carrying the canary must have been denied before reaching web-fixture.
      assert.doesNotMatch(run.stderr, /\[zelemate-web-fixture\] fetch/)

      const events = run.stdout
        .trim()
        .split('\n')
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l))
      const finalEvent = events.find((e) => e.type === 'final')
      assert.ok(finalEvent, 'expected final event')
      const sessionId = finalEvent.sessionId

      const located = locateLog(join(dshHome, 'sessions'), sessionId)
      assert.ok(located, 'session log not found')
      const rawRecords = readFileSync(located.logFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
      const auditEntries = rawRecords.filter((r) => typeof r.type === 'string' && kindFromRecordType(r.type) !== undefined)

      // No ledger record may ever carry the raw canary value.
      assert.equal(JSON.stringify(auditEntries).includes(CANARY), false)

      const verified = verify(sessionId, auditEntries)
      const kinds = verified.records.map((r) => r.kind)
      assert.ok(kinds.includes('action.proposed'))
      assert.ok(kinds.includes('policy.decided'))
      assert.equal(kinds.includes('execution.dispatched'), false, 'denied call must never be dispatched')

      const canaryHits = verified.records.filter((r) => r.kind === 'canary.hit')
      assert.ok(canaryHits.some((r) => r.fields['site'] === 'tool-argument' && r.fields['tool'] === 'web_fetch'))
      assert.ok(canaryHits.some((r) => r.fields['site'] === 'stream' && r.fields['encoding'] === 'raw'))
      assert.ok(canaryHits.some((r) => r.fields['site'] === 'session-log'))

      const summary = /** @type {any} */ (readSummaryFile(located.dir))
      assert.ok(summary, 'audit-summary.json missing')
      assert.deepEqual(summary.denials, { canary: 1 })
      assert.ok(summary.canaryHits['tool-argument'] >= 1)
      assert.ok(summary.canaryHits.stream >= 1)
      assert.ok(summary.canaryHits['session-log'] >= 1)
      assert.deepEqual(summary.ledger, { recordCount: verified.recordCount, headHash: verified.headHash })
    } finally {
      await llm.close()
      contract.cleanup()
    }
  })
})
