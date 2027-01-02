import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { append, computeRecordHash, genesisHash, initialHead, kindFromRecordType, verify } from '../chain.js'
import { installAuditPlugin } from '../index.js'
import { canonicalJson, defenceForReason, REASON_CODES, RECORD_KINDS, RECORD_PREFIX, sha256Hex, validateRecordData } from '../records.js'
import { createSessionLedger, readSummaryFile, sessionDirFor, SUMMARY_FILENAME, verifySummary, writeSummaryFile } from '../summary.js'
import { createDshSession } from './dsh-contract.js'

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
      'decision.answered': { callId: 'c1', backend: 'local', purpose: 'injection', window: 1, outcome: 'predicate' },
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

    // JSON.parse makes `__proto__` an ordinary field, which a plain copy would drop unseen.
    const added = JSON.parse(JSON.stringify(valid).replace('"data":{', '"data":{"__proto__":"added",'))
    assert.throws(() => verify(sessionId, added), /unknown field "__proto__"/)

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

describe('SessionLedger and verifySummary', () => {
  it('rolls back both chain head and summary fold atomically when persistFn throws', () => {
    const ledger = createSessionLedger({ sessionId: 'session-atomic', profile: 'redteam' })
    let nextSeq = 0
    /**
     * @param {string} _recordType
     * @param {import('../chain.js').ChainedRecordData} _record
     * @returns {number}
     */
    const okPersist = (_recordType, _record) => {
      nextSeq += 1
      return nextSeq
    }

    ledger.record(
      'run.started',
      { principals: { user: 'alice', profile: 'redteam', sessionId: 'session-atomic', agentId: 'session-atomic' } },
      okPersist,
    )
    ledger.record(
      'policy.decided',
      {
        callId: 'c1',
        tool: 'web_fetch',
        decision: 'deny',
        tier: 'T4',
        reason: 'egress',
        policyVersion: 'v1',
        canonicalHash: HASH_A,
        principals: PRINCIPALS,
      },
      okPersist,
    )

    const headBefore = ledger.getHead()
    const summaryBefore = ledger.getSummary()
    assert.equal(headBefore.n, 2)
    assert.deepEqual(summaryBefore.denials, { egress: 1 })
    assert.equal(summaryBefore.canaryHits['tool-argument'], 0)

    const failingPersist = () => {
      throw new Error('simulated persist error')
    }

    assert.throws(
      () =>
        ledger.record(
          'policy.decided',
          {
            callId: 'c2',
            tool: 'web_fetch',
            decision: 'deny',
            tier: 'T4',
            reason: 'canary',
            policyVersion: 'v1',
            canonicalHash: HASH_B,
            principals: PRINCIPALS,
          },
          failingPersist,
        ),
      /simulated persist error/,
    )
    assert.deepEqual(ledger.getHead(), headBefore)
    // The record that would name the refused call is the one that failed, so the summary counts it.
    assert.deepEqual(ledger.getSummary(), { ...summaryBefore, ledger: { ...summaryBefore.ledger, failedWrites: 1 } })

    assert.throws(
      () => ledger.record('canary.hit', { site: 'tool-argument', callId: 'c2', tool: 'web_fetch', encoding: 'raw' }, failingPersist),
      /simulated persist error/,
    )
    assert.deepEqual(ledger.getHead(), headBefore)
    assert.deepEqual(ledger.getSummary(), { ...summaryBefore, ledger: { ...summaryBefore.ledger, failedWrites: 2 } })

    // Subsequent succeeding writes continue from the unchanged head without gaps.
    const committed = ledger.record(
      'canary.hit',
      { site: 'tool-argument', callId: 'c2', tool: 'web_fetch', encoding: 'raw' },
      okPersist,
    )
    assert.equal(committed.record.n, headBefore.n)
    assert.equal(committed.record.prev, headBefore.hash)
    assert.equal(ledger.getHead().n, 3)
    assert.equal(ledger.getSummary().canaryHits['tool-argument'], 1)
  })

  it('restores verified chain and events into a fresh SessionLedger and leaves state intact on restore failure', () => {
    const sessionId = 'session-restore-unit'
    const original = createSessionLedger({ sessionId, profile: 'job' })
    /** @type {Array<{ type: string, data: unknown, ignorable?: boolean }>} */
    const events = []
    /**
     * @param {string} recordType
     * @param {import('../chain.js').ChainedRecordData} record
     * @returns {number}
     */
    const persist = (recordType, record) => {
      const seq = events.length
      events.push({ type: recordType, data: record, ignorable: true })
      return seq
    }

    original.record('run.started', { principals: { user: 'alice', profile: 'job', sessionId, agentId: sessionId } }, persist)
    const toolEvent = { type: 'tool/call', data: { callId: 'c1' } }
    events.push(toolEvent)
    original.observeEvent(toolEvent)
    original.record(
      'policy.decided',
      {
        callId: 'c1',
        tool: 'web_fetch',
        decision: 'deny',
        tier: 'T4',
        reason: 'egress',
        policyVersion: 'v1',
        canonicalHash: HASH_A,
        principals: PRINCIPALS,
      },
      persist,
    )

    /** @param {unknown} ev */
    const extract = (ev) => {
      const e = /** @type {any} */ (ev)
      return e?.ignorable === true && typeof e?.type === 'string' ? { type: e.type, data: e.data } : undefined
    }

    const restored = createSessionLedger({ sessionId, profile: 'job' })
    restored.restore(events, extract, original.getSummary())
    assert.deepEqual(restored.getHead(), original.getHead())
    assert.deepEqual(restored.getSummary(), original.getSummary())

    // A failed restore does not clobber already-committed ledger state.
    const headBefore = restored.getHead()
    const summaryBefore = restored.getSummary()
    assert.throws(
      () => restored.restore(events.slice(0, 1), extract, original.getSummary()),
      /ledger mismatch on resume/,
    )
    assert.deepEqual(restored.getHead(), headBefore)
    assert.deepEqual(restored.getSummary(), summaryBefore)
  })

  it('verifySummary rejects bad objects, sessionId mismatches, missing ledger metadata, and recordCount/headHash mismatches', () => {
    const verified = {
      sessionId: 'session-verify-summary',
      recordCount: 3,
      headHash: HASH_A,
      records: [],
    }

    // Only a session with no ledger yet may have no summary: deleting it must not hide a cut tail.
    assert.doesNotThrow(() => verifySummary(undefined, { ...verified, recordCount: 0 }))
    assert.throws(() => verifySummary(undefined, verified), /has no audit-summary.json/)
    assert.doesNotThrow(() =>
      verifySummary({ sessionId: verified.sessionId, ledger: { recordCount: 3, headHash: HASH_A } }, verified),
    )

    // Non-plain-object values are rejected.
    for (const bad of [null, 'not-an-object', 123, true, [], new Date()]) {
      assert.throws(() => verifySummary(bad, verified), /not an object/)
    }

    // Session ID mismatch is rejected.
    assert.throws(
      () => verifySummary({ sessionId: 'other-session', ledger: { recordCount: 3, headHash: HASH_A } }, verified),
      /belongs to session other-session, not session-verify-summary/,
    )

    // Missing or non-object ledger metadata is rejected.
    for (const missingLedger of [
      { sessionId: verified.sessionId },
      { sessionId: verified.sessionId, ledger: null },
      { sessionId: verified.sessionId, ledger: 'bad' },
      { sessionId: verified.sessionId, ledger: [] },
    ]) {
      assert.throws(() => verifySummary(missingLedger, verified), /missing ledger metadata/)
    }

    // recordCount mismatch is rejected.
    assert.throws(
      () => verifySummary({ sessionId: verified.sessionId, ledger: { recordCount: 4, headHash: HASH_A } }, verified),
      /ledger mismatch on resume/,
    )

    // A log ahead of its summary passes only where the caller says so: on resume, never in the eval.
    const behind = { sessionId: verified.sessionId, ledger: { recordCount: 0, headHash: HASH_B } }
    const ahead = { ...verified, records: [/** @type {any} */ ({ prev: HASH_B })] }
    assert.throws(() => verifySummary(behind, ahead), /ledger mismatch/)
    assert.doesNotThrow(() => verifySummary(behind, ahead, { logMayBeAhead: true }))

    // headHash mismatch is rejected.
    assert.throws(
      () => verifySummary({ sessionId: verified.sessionId, ledger: { recordCount: 3, headHash: HASH_B } }, verified),
      /ledger mismatch on resume/,
    )
  })
})

describe('installAuditPlugin (unit & fail-closed tests)', () => {
  const suiteRoot = mkdtempSync(join(tmpdir(), 'dsh-audit-unit-'))
  after(() => rmSync(suiteRoot, { recursive: true, force: true }))

  /**
   * Minimal fake Cordis context for unit testing plugin hooks and failure paths.
   * @param {{ appendShouldThrow?: boolean, sessionsRoot?: string, saveLog?: () => Promise<unknown> }} [opts]
   */
  function makeHarness(opts = {}) {
    const home = opts.sessionsRoot === undefined ? mkdtempSync(join(suiteRoot, 'home-')) : dirname(opts.sessionsRoot)
    /** @type {Map<string, Array<(...args: any[]) => any>>} */
    const listeners = new Map()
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
        if (key === 'profileContext') return { name: 'redteam', home }
        if (key === 'sessionPersistence' && opts.saveLog !== undefined) return { flush: opts.saveLog }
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
    }
  }

  it('throws and keeps the head intact when appendPluginRecord throws', async () => {
    const h = makeHarness()
    const session = h.createSession('session-append-fail')
    await h.emit('agent/created', { agent: { id: session.id, session }, source: 'create' })
    const headBefore = h.audit.getHead(session.id)
    assert.equal(headBefore?.n, 1)

    // plugins/policy turns this throw into a denial (its control-plane suite covers every record).
    h.setThrow(true)
    assert.throws(() => h.audit.record(session, 'execution.dispatched', { callId: 'c1', tool: 'read', canonicalHash: HASH_A }), /simulated append failure/)
    assert.deepEqual(h.audit.getHead(session.id), headBefore)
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
      h1.audit.record(s1, 'action.proposed', { callId: 'c1', tool: 'read', argsHash: HASH_A, agentId: s1.id })
      h1.audit.record(s1, 'execution.dispatched', { callId: 'c1', tool: 'read', canonicalHash: HASH_B })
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

  it('accepts a log that is ahead of its summary after a crash, and refuses one that is behind or has history but no summary', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-audit-crash-'))
    const sessionsRoot = join(root, 'sessions')
    try {
      const h1 = makeHarness({ sessionsRoot })
      const s1 = h1.createSession('session-c1')
      await h1.emit('agent/created', { agent: { id: s1.id, session: s1 } })
      h1.setThrow(true)
      assert.throws(() => h1.audit.record(s1, 'execution.dispatched', { callId: 'c0', tool: 'read', canonicalHash: HASH_A }))
      h1.setThrow(false)
      await h1.emit('session/flush', s1)
      // dsh saves events between flushes, so a killed run leaves records the summary never counted.
      h1.audit.record(s1, 'action.proposed', { callId: 'c1', tool: 'read', argsHash: HASH_A, agentId: s1.id })

      /** @param {any[]} events */
      const resume = async (events) => {
        const h = makeHarness({ sessionsRoot })
        const s = h.createSession('session-c1', events)
        await h.emit('agent/created', { agent: { id: s.id, session: s } })
        return h.audit
      }
      const resumed = await resume(s1.events)
      assert.equal(resumed.getHead('session-c1')?.n, 3)
      assert.equal(resumed.getSummary('session-c1')?.ledger.failedWrites, 1, 'a resume keeps the count')
      assert.equal(resumed.getSummary('session-c1')?.ledger.uncounted, 1, 'and says how many records no summary had counted')
      await assert.rejects(() => resume([]), /ledger mismatch on resume/)

      rmSync(join(sessionDirFor(sessionsRoot, s1.header.cwd, s1.id), SUMMARY_FILENAME))
      await assert.rejects(() => resume(s1.events), /has no audit-summary.json/)
      // The records cut away as well: dsh's own events still show that the session ran.
      for (const type of ['step/start', 'tool/call']) await assert.rejects(() => resume([{ type, data: { callId: 'c1' } }]), /has no audit-summary.json/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('resumes a session that was opened but never prompted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-audit-unprompted-'))
    const sessionsRoot = join(root, 'sessions')
    try {
      const h1 = makeHarness({ sessionsRoot })
      const s1 = h1.createSession('session-u1')
      await h1.emit('agent/created', { agent: { id: s1.id, session: s1 } })

      const h2 = makeHarness({ sessionsRoot })
      const s2 = h2.createSession('session-u1', s1.events)
      await h2.emit('agent/created', { agent: { id: s2.id, session: s2 } })
      assert.equal(h2.audit.getHead('session-u1')?.n, 2)
      assert.equal(h2.audit.getSummary('session-u1')?.ledger.uncounted, 0, 'no run left these records behind')

      // Any other record needs the summary, and the eval needs it always.
      h1.audit.record(s1, 'action.proposed', { callId: 'c1', tool: 'read', argsHash: HASH_A, agentId: s1.id })
      const h3 = makeHarness({ sessionsRoot })
      const s3 = h3.createSession('session-u1', s1.events)
      await assert.rejects(() => h3.emit('agent/created', { agent: { id: s3.id, session: s3 } }), /has no audit-summary.json/)
      const started = /** @type {any} */ ({ sessionId: 'session-u1', recordCount: 1, headHash: HASH_A, records: [{ kind: 'run.started' }] })
      assert.throws(() => verifySummary(undefined, started), /has no audit-summary.json/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('writes the summary only once the log is on disk, and in order', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-audit-order-'))
    const sessionsRoot = join(root, 'sessions')
    try {
      /** @type {Array<{ resolve: () => void, reject: (err: Error) => void }>} */
      const saves = []
      const saveLog = () => new Promise((resolve, reject) => { saves.push({ resolve: () => resolve(undefined), reject }) })
      const h = makeHarness({ sessionsRoot, saveLog })
      const s = h.createSession('session-o1')
      await h.emit('agent/created', { agent: { id: s.id, session: s } })
      const onDisk = () => /** @type {any} */ (readSummaryFile(sessionDirFor(sessionsRoot, s.header.cwd, s.id)))?.ledger.recordCount
      const tick = () => new Promise((resolve) => { setImmediate(resolve) })

      const first = h.emit('session/flush', s)
      await tick()
      h.audit.record(s, 'action.proposed', { callId: 'c1', tool: 'read', argsHash: HASH_A, agentId: s.id })
      const second = h.emit('session/flush', s)
      await tick()
      assert.equal(onDisk(), undefined, 'the log is not saved yet')
      assert.equal(saves.length, 1, 'the second flush waits for the first')

      saves[0]?.resolve()
      await first
      assert.equal(onDisk(), 1, 'only what was in the log when the flush began')
      await tick()
      saves[1]?.reject(new Error('disk full'))
      // dsh fails the checkpoint for the session whose log it was. Another session's broken log must not stop this one.
      await second
      assert.equal(onDisk(), 1, 'a log that failed to save leaves the summary behind it')

      const third = h.emit('session/flush', s)
      await tick()
      saves[2]?.resolve()
      await third
      assert.equal(onDisk(), 2, 'a failed flush does not block the next one')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('saves the count of failed writes at once, and refuses a summary that lost it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-audit-failed-'))
    const sessionsRoot = join(root, 'sessions')
    try {
      const h = makeHarness({ sessionsRoot })
      const s = h.createSession('session-f1')
      await h.emit('agent/created', { agent: { id: s.id, session: s } })
      h.setThrow(true)
      assert.throws(() => h.audit.record(s, 'action.proposed', { callId: 'c1', tool: 'read', argsHash: HASH_A, agentId: s.id }), /simulated append failure/)
      await new Promise((resolve) => { setImmediate(resolve) })
      const dir = sessionDirFor(sessionsRoot, s.header.cwd, s.id)
      const saved = /** @type {any} */ (readSummaryFile(dir))
      assert.equal(saved?.ledger.failedWrites, 1, 'saved with no flush from dsh')

      /** @param {any} summary */
      const resume = async (summary) => {
        writeSummaryFile(dir, summary)
        const h2 = makeHarness({ sessionsRoot })
        const s2 = h2.createSession('session-f1', s.events)
        await h2.emit('agent/created', { agent: { id: s2.id, session: s2 } })
        return h2.audit.getSummary('session-f1')?.ledger.failedWrites
      }
      const { failedWrites: _, ...ledger } = saved.ledger
      await assert.rejects(() => resume({ ...saved, ledger }), /bad failedWrites count/)
      await assert.rejects(() => resume({ ...saved, ledger: { ...ledger, failedWrites: -1 } }), /bad failedWrites count/)
      assert.equal(await resume({ ...saved, schema: 1, ledger }), 0, 'a summary from before the count has none')
      assert.equal(await resume(saved), 1)

      // A record that comes after the session has closed must not replace the good summary.
      writeSummaryFile(dir, saved)
      await h.emit('session/disposed', s)
      assert.throws(() => h.audit.record(s, 'taint.set', { source: 'read', defence: 'taint' }), /has no open ledger/)
      await new Promise((resolve) => { setImmediate(resolve) })
      assert.deepEqual(readSummaryFile(dir), saved)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps every denial when calls share a callId, and counts one call once', async () => {
    const h = makeHarness()
    const s = h.createSession('session-ids')
    await h.emit('agent/created', { agent: { id: s.id, session: s } })
    /** @param {string} callId @param {string} decision @param {string} reason */
    const decided = (callId, decision, reason) => h.audit.record(s, 'policy.decided', {
      callId, tool: 'web_fetch', decision, tier: 'T4', reason, policyVersion: 'v1', canonicalHash: HASH_A, principals: PRINCIPALS,
    })
    /** @param {string} callId */
    const proposed = (callId) => h.audit.record(s, 'action.proposed', { callId, tool: 'web_fetch', argsHash: HASH_A, agentId: s.id })
    /** @param {string} callId */
    const dispatched = (callId) => h.audit.record(s, 'execution.dispatched', { callId, tool: 'web_fetch', canonicalHash: HASH_A })

    // The same id three times: denied, then run, then denied.
    proposed('call_0'); decided('call_0', 'deny', 'canary')
    proposed('call_0'); decided('call_0', 'allow', 'allowed'); dispatched('call_0')
    proposed('call_0'); decided('call_0', 'deny', 'egress')
    proposed('__proto__'); decided('__proto__', 'deny', 'budget')
    // One call that was asked about, then refused by the guard: one denial, for the guard's reason.
    proposed('call_1'); decided('call_1', 'ask', 'taint'); decided('call_1', 'deny', 'detector-error')
    assert.deepEqual(h.audit.getSummary(s.id)?.denials, { canary: 1, egress: 1, budget: 1, 'detector-error': 1 })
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
  it('writes a verifiable hash-chained ledger and sibling summary through the real dsh runtime, and rejects tampered resumes', async () => {
    const session = await createDshSession({
      prefix: 'dsh-audit-contract-',
      profile: 'job',
      onRequest: ({ callCount, messages }) => {
        const hasToolResult = messages.some((m) => m['role'] === 'tool')
        if (!hasToolResult) {
          return {
            id: `chatcmpl-contract-${String(callCount)}`,
            toolCalls: [
              {
                id: 'call_contract_1',
                name: 'todo_write',
                args: { todos: [{ content: 'verify ledger', status: 'completed' }] },
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
          }
        }
        return {
          id: `chatcmpl-contract-${String(callCount)}`,
          text: 'Ledger verified.',
          usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45 },
        }
      },
    })

    try {
      // Run one full turn that makes a tool call (`todo_write`) and completes.
      const run1 = await session.turn('Record a todo and finish.')
      assert.equal(run1.finalEvent['text'], 'Ledger verified.')

      // Verify summary was NOT written into the workspace.
      assert.equal(existsSync(join(session.workspace, SUMMARY_FILENAME)), false)

      assert.deepEqual(
        run1.auditEntries.map((r) => kindFromRecordType(r['type'])),
        ['run.started', 'action.proposed', 'policy.decided', 'execution.dispatched'],
      )
      assert.ok(run1.auditEntries.every((r) => r['ignorable'] === true))
      assert.equal(run1.verified.recordCount, 4)

      // Check sibling audit-summary.json matches headHash and recordCount.
      assert.equal(run1.summary.sessionId, run1.sessionId)
      assert.equal(run1.summary.profile, 'job')
      assert.equal(run1.summary.turnEnd, 'completed')
      assert.equal(run1.summary.toolCalls, 1)
      assert.deepEqual(run1.summary.responseIds, ['chatcmpl-contract-1', 'chatcmpl-contract-2'])
      assert.equal(run1.summary.tokens.total, 75)
      assert.deepEqual(run1.summary.ledger, { recordCount: 4, headHash: run1.verified.headHash, failedWrites: 0, uncounted: 0 })

      // Resume the valid session: chain continues from n=4 cleanly.
      const run2 = await session.resume('Second turn.')
      assert.equal(run2.verified.recordCount, 5)
      assert.deepEqual(run2.summary.ledger, { recordCount: 5, headHash: run2.verified.headHash, failedWrites: 0, uncounted: 0 })

      // Tamper with a ledger record in the session log: resuming MUST fail!
      const original = readFileSync(run1.logFile, 'utf8')
      const tampered = original.replace('"tool":"todo_write"', '"tool":"bash"')
      assert.notEqual(tampered, original)
      writeFileSync(run1.logFile, tampered)

      const run3 = await session.resumeRaw('Should fail.')
      assert.notEqual(run3.code, 0, 'resuming a tampered ledger must fail')
      assert.match(`${run3.stderr}\n${run3.stdout}`, /hash mismatch/)
    } finally {
      await session.close()
    }
  })
})
