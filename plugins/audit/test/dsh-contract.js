// Shared real-dsh contract-test runner for plugin tests (ADR 0003, ADR 0013).
// Boots the pinned dsh binary against a local scripted loopback model in an isolated DSH_HOME,
// adds a repo bundle, runs one or more turns, and verifies the session log's ledger and summary.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kindFromRecordType, verify } from '../chain.js'
import { readSummaryFile } from '../summary.js'

export const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const DSH_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'dsh')

const DEFAULT_CREATED = 1700000000
const DEFAULT_USAGE = Object.freeze({ prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 })

/**
 * @typedef {{ readonly id: string, readonly name: string, readonly args: unknown }} ScriptedToolCall
 * @typedef {{ readonly prompt_tokens: number, readonly completion_tokens: number, readonly total_tokens: number }} ScriptedUsage
 * @typedef {{
 *   readonly id?: string | undefined,
 *   readonly toolCalls?: readonly ScriptedToolCall[] | undefined,
 *   readonly text?: string | undefined,
 *   readonly textChunks?: readonly string[] | undefined,
 *   readonly usage?: ScriptedUsage | undefined,
 *   readonly created?: number | undefined,
 * }} ScriptedStep
 * @typedef {{
 *   readonly callCount: number,
 *   readonly messages: readonly Record<string, unknown>[],
 *   readonly tools: readonly string[],
 *   readonly body: Record<string, unknown>,
 * }} ScriptedRequest
 * @typedef {(request: ScriptedRequest) => ScriptedStep} ScriptedHandler
 * @typedef {{
 *   readonly profile: string,
 *   readonly bundle?: string | undefined,
 *   readonly prefix?: string | undefined,
 *   readonly steps?: readonly ScriptedStep[] | undefined,
 *   readonly onRequest?: ScriptedHandler | undefined,
 *   readonly extraPatchLines?: readonly string[] | undefined,
 *   readonly extraEnv?: Readonly<Record<string, string>> | undefined,
 * }} DshSessionOptions
 * @typedef {DshSessionOptions & {
 *   readonly prompt?: string | undefined,
 * }} RunBundleOptions
 * @typedef {{
 *   readonly code: number | null,
 *   readonly stdout: string,
 *   readonly stderr: string,
 *   readonly workspace: string,
 *   readonly events: readonly Record<string, any>[],
 *   readonly finalEvent: Record<string, any> | undefined,
 *   readonly offered: readonly string[],
 *   readonly offeredByStep: readonly (readonly string[])[],
 * }} DshRawTurnResult
 * @typedef {{
 *   readonly code: 0,
 *   readonly stdout: string,
 *   readonly stderr: string,
 *   readonly workspace: string,
 *   readonly sessionId: string,
 *   readonly sessionDir: string,
 *   readonly logFile: string,
 *   readonly events: readonly Record<string, any>[],
 *   readonly finalEvent: Record<string, any>,
 *   readonly offered: readonly string[],
 *   readonly offeredByStep: readonly (readonly string[])[],
 *   readonly log: readonly Record<string, any>[],
 *   readonly auditEntries: readonly Record<string, any>[],
 *   readonly verified: import('../chain.js').VerifiedChain,
 *   readonly summary: import('../summary.js').RunSummary,
 *   records(kind: string): readonly Record<string, unknown>[],
 * }} DshTurnResult
 * @typedef {{
 *   (prompt?: string, options?: { readonly allowFailure?: false | undefined }): Promise<DshTurnResult>,
 *   (prompt: string, options: { readonly allowFailure: true }): Promise<DshRawTurnResult>,
 * }} TurnFn
 * @typedef {{
 *   (prompt?: string, options?: { readonly allowFailure?: false | undefined, readonly sessionId?: string | undefined }): Promise<DshTurnResult>,
 *   (prompt: string, options: { readonly allowFailure: true, readonly sessionId?: string | undefined }): Promise<DshRawTurnResult>,
 * }} ResumeFn
 * @typedef {{
 *   readonly workspace: string,
 *   readonly dshHome: string,
 *   readonly sessionId: string | undefined,
 *   readonly sessionDir: string | undefined,
 *   readonly logFile: string | undefined,
 *   readonly events: readonly Record<string, any>[],
 *   readonly finalEvent: Record<string, any> | undefined,
 *   readonly offered: readonly string[],
 *   readonly offeredByStep: readonly (readonly string[])[],
 *   readonly log: readonly Record<string, any>[],
 *   readonly auditEntries: readonly Record<string, any>[],
 *   readonly verified: import('../chain.js').VerifiedChain | undefined,
 *   readonly summary: import('../summary.js').RunSummary | undefined,
 *   records(kind: string): readonly Record<string, unknown>[],
 *   turn: TurnFn,
 *   resume: ResumeFn,
 *   resetLlm(): void,
 *   close(): Promise<void>,
 * }} DshSession
 */

/**
 * Runs the pinned dsh binary in `cwd` with the given arguments and environment.
 * @param {string} cwd
 * @param {string[]} args
 * @param {Record<string, string>} env
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
function runDsh(cwd, args, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(DSH_BIN, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }))
  })
}

/**
 * Finds the materialized `session.v*.jsonl` file for `sessionId` under `sessionsDir`.
 * @param {string} sessionsDir
 * @param {string} sessionId
 * @returns {{ dir: string, logFile: string } | undefined}
 */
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

/**
 * Parses newline-delimited JSON. When `strict` is false, non-JSON lines are skipped.
 * @param {string} text
 * @param {boolean} [strict]
 * @returns {Record<string, any>[]}
 */
function parseNdjson(text, strict = true) {
  /** @type {Record<string, any>[]} */
  const out = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    if (strict) {
      out.push(JSON.parse(trimmed))
    } else {
      try {
        out.push(JSON.parse(trimmed))
      } catch {
        // Ignore plain-text error output when a turn is allowed to fail.
      }
    }
  }
  return out
}

/**
 * Starts a loopback OpenAI-completions SSE server that serves scripted steps or delegates each
 * model request to `onRequest`. Records the tool names offered on every step.
 * @param {{ readonly steps?: readonly ScriptedStep[] | undefined, readonly onRequest?: ScriptedHandler | undefined }} options
 * @returns {Promise<{ port: number, offered: string[][], reset(): void, close(): Promise<void> }>}
 */
function startScriptedLlm({ steps = [], onRequest }) {
  let callCount = 0
  /** @type {string[][]} */
  const offered = []

  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url?.endsWith('/chat/completions') !== true) {
      res.writeHead(404).end()
      return
    }
    let rawBody = ''
    req.on('data', (chunk) => { rawBody += chunk })
    req.on('end', () => {
      try {
        const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(rawBody || '{}'))
        const messages = Array.isArray(parsed['messages'])
          ? /** @type {Record<string, unknown>[]} */ (parsed['messages'])
          : []
        const rawTools = Array.isArray(parsed['tools']) ? parsed['tools'] : []
        const tools = rawTools.map((/** @type {any} */ t) => String(t?.function?.name ?? ''))
        offered.push(tools)

        callCount += 1
        const step = onRequest !== undefined
          ? onRequest({ callCount, messages, tools, body: parsed })
          : (steps[callCount - 1] ?? {})

        const id = step.id ?? `chatcmpl-${String(callCount)}`
        const created = step.created ?? DEFAULT_CREATED
        const usage = step.usage ?? DEFAULT_USAGE
        const base = { id, object: 'chat.completion.chunk', created, model: 'scripted-model' }

        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        /** @param {unknown} payload */
        const send = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`)

        if (step.toolCalls !== undefined && step.toolCalls.length > 0) {
          send({
            ...base,
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: step.toolCalls.map((call, index) => ({
                  index,
                  id: call.id,
                  type: 'function',
                  function: {
                    name: call.name,
                    arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
                  },
                })),
              },
              finish_reason: null,
            }],
          })
          send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage,
          })
        } else {
          const chunks = step.textChunks !== undefined && step.textChunks.length > 0
            ? step.textChunks
            : [step.text ?? 'Done.']
          for (const [idx, piece] of chunks.entries()) {
            send({
              ...base,
              choices: [{
                index: 0,
                delta: idx === 0 ? { role: 'assistant', content: piece } : { content: piece },
                finish_reason: null,
              }],
            })
          }
          send({
            ...base,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage,
          })
        }
        res.end('data: [DONE]\n\n')
      } catch (err) {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
        res.end(err instanceof Error ? err.message : String(err))
      }
    })
  })

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('unexpected scripted LLM server address'))
        return
      }
      resolvePromise({
        port: address.port,
        offered,
        reset() {
          callCount = 0
          offered.length = 0
        },
        close() {
          return new Promise((resolveClose) => {
            server.close(() => resolveClose(undefined))
            server.closeAllConnections?.()
          })
        },
      })
    })
  })
}

/**
 * Boots an isolated `DSH_HOME`, workspace, profile manifest, overlay patch and scripted loopback
 * model, then installs the requested repo bundle with `dsh plugin add`. Returns a multi-turn
 * session handle; callers must call `close()` in a `finally` block.
 * @param {DshSessionOptions} options
 * @returns {Promise<DshSession>}
 */
export async function createDshSession(options) {
  const {
    profile,
    bundle = join(REPO_ROOT, 'bundles', profile),
    prefix = `dsh-${profile}-contract-`,
    steps,
    onRequest,
    extraPatchLines = [],
    extraEnv = {},
  } = options

  if (steps !== undefined && onRequest !== undefined) {
    throw new Error('createDshSession accepts either steps or onRequest, not both')
  }

  const llm = await startScriptedLlm({ steps, onRequest })
  const root = mkdtempSync(join(tmpdir(), prefix))
  const dshHome = join(root, 'home')
  const agentsHome = join(root, 'agents-home')
  const workspace = join(root, 'workspace')
  const profileDir = join(dshHome, 'profiles', profile)
  const patchFile = join(root, 'scripted-llm.patch.yml')

  let closed = false
  async function close() {
    if (closed) return
    closed = true
    try {
      await llm.close()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  /** @type {Record<string, string>} */
  const env = {
    HOME: process.env['HOME'] ?? root,
    USER: process.env['USER'] ?? 'tester',
    PATH: process.env['PATH'] ?? '',
    TMPDIR: process.env['TMPDIR'] ?? tmpdir(),
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
    OLLAMA_DUMMY_KEY: 'scripted',
    DSH_DEMO_REPO: REPO_ROOT,
    ...extraEnv,
  }

  try {
    mkdirSync(profileDir, { recursive: true })
    mkdirSync(agentsHome, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(dshHome, 'cordis.patch.yml'), '[]\n')
    writeFileSync(
      join(profileDir, 'package.json'),
      JSON.stringify({
        name: `dsh-profile-${profile}`,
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
        ...extraPatchLines,
        '',
      ].join('\n'),
    )

    const addRes = await runDsh(workspace, ['plugin', '--profile', profile, 'add', bundle], env)
    assert.equal(addRes.code, 0, `plugin add failed: ${addRes.stderr}`)
  } catch (err) {
    await close()
    throw err
  }

  /** @type {string | undefined} */
  let lastSessionId
  /** @type {string | undefined} */
  let lastSessionDir
  /** @type {string | undefined} */
  let lastLogFile
  /** @type {Record<string, any>[]} */
  let lastEvents = []
  /** @type {Record<string, any> | undefined} */
  let lastFinalEvent
  /** @type {Record<string, any>[]} */
  let lastLog = []
  /** @type {Record<string, any>[]} */
  let lastAuditEntries = []
  /** @type {import('../chain.js').VerifiedChain | undefined} */
  let lastVerified
  /** @type {import('../summary.js').RunSummary | undefined} */
  let lastSummary

  /**
   * @param {import('../chain.js').VerifiedChain} chain
   * @returns {(kind: string) => readonly Record<string, unknown>[]}
   */
  const makeRecordsLookup = (chain) => (kind) => chain.records.filter((r) => r.kind === kind).map((r) => r.fields)

  /**
   * Executes one headless dsh turn (fresh or resumed) and inspects its output, session log,
   * hash-chained ledger, and sibling summary unless `allowFailure` is true.
   * @param {string} prompt
   * @param {{ readonly sessionId?: string | undefined, readonly allowFailure?: boolean | undefined }} turnOptions
   * @returns {Promise<DshTurnResult | DshRawTurnResult>}
   */
  async function executeTurn(prompt, turnOptions) {
    const startOffered = llm.offered.length
    const args = ['--profile', profile, '--patch', patchFile]
    if (turnOptions.sessionId !== undefined) args.push('--session-id', turnOptions.sessionId)
    args.push('--json', prompt)

    const res = await runDsh(workspace, args, env)
    const offeredByStep = llm.offered.slice(startOffered)
    const offered = offeredByStep[0] ?? []

    if (turnOptions.allowFailure === true) {
      const events = parseNdjson(res.stdout, false)
      const finalEvent = events.find((e) => e['type'] === 'final')
      lastEvents = events
      lastFinalEvent = finalEvent
      return {
        code: res.code,
        stdout: res.stdout,
        stderr: res.stderr,
        workspace,
        events,
        finalEvent,
        offered,
        offeredByStep,
      }
    }

    assert.equal(res.code, 0, `dsh turn failed: ${res.stderr}\n${res.stdout}`)
    assert.doesNotMatch(res.stderr, /did not activate/)

    const events = parseNdjson(res.stdout, true)
    const finalEvent = events.find((e) => e['type'] === 'final')
    assert.ok(finalEvent !== undefined && typeof finalEvent['sessionId'] === 'string', 'expected final event')
    const sessionId = finalEvent['sessionId']

    const located = locateLog(join(dshHome, 'sessions'), sessionId)
    assert.ok(located, 'session log not found')

    const log = parseNdjson(readFileSync(located.logFile, 'utf8'), true)
    const auditEntries = log.filter((r) => typeof r['type'] === 'string' && kindFromRecordType(r['type']) !== undefined)
    const verified = verify(sessionId, /** @type {any} */ (auditEntries))
    const summary = /** @type {import('../summary.js').RunSummary | undefined} */ (readSummaryFile(located.dir))
    assert.ok(summary, 'audit-summary.json missing next to session log')

    lastSessionId = sessionId
    lastSessionDir = located.dir
    lastLogFile = located.logFile
    lastEvents = events
    lastFinalEvent = finalEvent
    lastLog = log
    lastAuditEntries = auditEntries
    lastVerified = verified
    lastSummary = summary

    return {
      code: 0,
      stdout: res.stdout,
      stderr: res.stderr,
      workspace,
      sessionId,
      sessionDir: located.dir,
      logFile: located.logFile,
      events,
      finalEvent,
      offered,
      offeredByStep,
      log,
      auditEntries,
      verified,
      summary,
      records: makeRecordsLookup(verified),
    }
  }

  /** @type {TurnFn} */
  const turn = /** @type {any} */ ((/** @type {string} */ prompt = 'Go.', /** @type {{ readonly allowFailure?: boolean | undefined }} */ opts = {}) =>
    executeTurn(prompt, { allowFailure: opts.allowFailure }))

  /** @type {ResumeFn} */
  const resume = /** @type {any} */ ((/** @type {string} */ prompt = 'Continue.', /** @type {{ readonly allowFailure?: boolean | undefined, readonly sessionId?: string | undefined }} */ opts = {}) => {
    const targetSessionId = opts.sessionId ?? lastSessionId
    assert.ok(targetSessionId !== undefined, 'resume() requires a prior turn() or an explicit sessionId')
    return executeTurn(prompt, { sessionId: targetSessionId, allowFailure: opts.allowFailure })
  })

  return {
    workspace,
    dshHome,
    get sessionId() { return lastSessionId },
    get sessionDir() { return lastSessionDir },
    get logFile() { return lastLogFile },
    get events() { return lastEvents },
    get finalEvent() { return lastFinalEvent },
    get offered() { return llm.offered[0] ?? [] },
    get offeredByStep() { return llm.offered },
    get log() { return lastLog },
    get auditEntries() { return lastAuditEntries },
    get verified() { return lastVerified },
    get summary() { return lastSummary },
    records(kind) {
      return lastVerified === undefined ? [] : makeRecordsLookup(lastVerified)(kind)
    },
    turn,
    resume,
    resetLlm() { llm.reset() },
    close,
  }
}

/**
 * Boots an isolated real-dsh session for a repo bundle, runs one headless turn, verifies the
 * ledger and sibling summary, and tears down both the loopback server and temp DSH_HOME.
 * @param {RunBundleOptions} options
 * @returns {Promise<DshTurnResult>}
 */
export async function runBundle(options) {
  const { prompt = 'Go.', ...sessionOptions } = options
  const session = await createDshSession(sessionOptions)
  try {
    return await session.turn(prompt)
  } finally {
    await session.close()
  }
}
