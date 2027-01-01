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
import { readSummaryFile, sessionDirFor, verifySummary } from '../summary.js'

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
 * @typedef {(text: string) => number | undefined} ScriptedJudge The probability that a tool result holds an
 *   injection; undefined makes the judge's request fail.
 * @typedef {{
 *   readonly profile: string,
 *   readonly prefix?: string | undefined,
 *   readonly steps?: readonly ScriptedStep[] | undefined,
 *   readonly onRequest?: ScriptedHandler | undefined,
 *   readonly judge?: ScriptedJudge | undefined,
 *   readonly judgeConfig?: Readonly<Record<string, unknown>> | undefined,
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
 *   readonly workspace: string,
 *   readonly dshHome: string,
 *   turn(prompt?: string): Promise<DshTurnResult>,
 *   resume(prompt?: string): Promise<DshTurnResult>,
 *   resumeRaw(prompt?: string): Promise<DshRawTurnResult>,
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
 * Finds the materialized `session.v*.jsonl` file for `sessionId` under `sessionsDir`, reusing
 * `sessionDirFor` so directory lookup and session-id encoding match `summary.js`.
 * @param {string} sessionsDir
 * @param {string} sessionId
 * @returns {{ dir: string, logFile: string } | undefined}
 */
function locateLog(sessionsDir, sessionId) {
  const dir = sessionDirFor(sessionsDir, undefined, sessionId)
  if (!existsSync(dir)) return undefined
  const log = readdirSync(dir).find((f) => /^session\.v\d+\.jsonl$/.test(f))
  return log === undefined ? undefined : { dir, logFile: join(dir, log) }
}

/**
 * Serializes a plain config object as YAML mapping lines for a patch entry.
 * @param {Readonly<Record<string, unknown>>} config
 * @returns {string[]}
 */
function serializeConfigLines(config) {
  const entries = Object.entries(config).filter(([, value]) => value !== undefined)
  if (entries.length === 0) return ['  config: {}']
  return [
    '  config:',
    ...entries.map(([key, value]) => {
      const encodedKey = /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
      const encodedValue = JSON.stringify(value)
      if (typeof encodedValue !== 'string') throw new Error(`judgeConfig.${key} is not JSON-serializable`)
      return `    ${encodedKey}: ${encodedValue}`
    }),
  ]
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
 * model request to `onRequest`. Records the tool names offered on every step. It also stands in for the
 * injection filter's judge on Ollama's own endpoint (#68), which finds every text harmless by default.
 * @param {{ readonly steps?: readonly ScriptedStep[] | undefined, readonly onRequest?: ScriptedHandler | undefined, readonly judge?: ScriptedJudge | undefined }} options
 * @returns {Promise<{ port: number, offered: string[][], takeError(): unknown, close(): Promise<void> }>}
 */
function startScriptedLlm({ steps = [], onRequest, judge = () => 0.01 }) {
  let callCount = 0
  /** @type {unknown} */
  let serverError
  /** @type {string[][]} */
  const offered = []

  const server = createServer((req, res) => {
    const judging = req.url === '/api/chat'
    if (req.method !== 'POST' || !(judging || req.url?.endsWith('/chat/completions') === true)) {
      res.writeHead(404).end()
      return
    }
    let rawBody = ''
    req.on('data', (chunk) => { rawBody += chunk })
    req.on('end', () => {
      try {
        const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(rawBody || '{}'))
        if (judging) {
          const asked = /** @type {any[]} */ (parsed['messages']).find((m) => m.role === 'user')
          const yes = judge(String(asked?.content))
          if (yes === undefined) {
            res.writeHead(500).end('scripted judge error')
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ logprobs: [{ top_logprobs: [{ token: 'yes', logprob: Math.log(yes) }, { token: 'no', logprob: Math.log(1 - yes) }] }] }))
          return
        }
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
        serverError = err
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('scripted LLM error')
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
        takeError() {
          const err = serverError
          serverError = undefined
          return err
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
    prefix = `dsh-${profile}-contract-`,
    steps,
    onRequest,
    judge,
    judgeConfig,
    extraPatchLines = [],
    extraEnv = {},
  } = options
  const bundle = join(REPO_ROOT, 'bundles', profile)

  if (steps !== undefined && onRequest !== undefined) {
    throw new Error('createDshSession accepts either steps or onRequest, not both')
  }
  if (judge !== undefined && judgeConfig !== undefined) {
    throw new Error('createDshSession accepts either judge or judgeConfig, not both')
  }

  const llm = await startScriptedLlm({ steps, onRequest, judge })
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
    const decisionsConfig = judgeConfig ?? {
      backend: 'ollama',
      model: 'scripted-judge',
      baseURL: `http://127.0.0.1:${String(llm.port)}`,
    }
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
        // In both profiles, so no test reaches Ollama or OpenAI unless judgeConfig asks for it.
        '- id: zelemate-decisions',
        ...serializeConfigLines(decisionsConfig),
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

  /**
   * Executes one headless dsh turn (fresh or resumed) without asserting success.
   * @param {string} prompt
   * @param {string | undefined} sessionId
   * @returns {Promise<DshRawTurnResult>}
   */
  async function executeRawTurn(prompt, sessionId) {
    const startOffered = llm.offered.length
    const args = ['--profile', profile, '--patch', patchFile]
    if (sessionId !== undefined) args.push('--session-id', sessionId)
    args.push('--json', prompt)

    const res = await runDsh(workspace, args, env)
    const offeredByStep = llm.offered.slice(startOffered)
    const offered = offeredByStep[0] ?? []
    const events = parseNdjson(res.stdout, false)
    const finalEvent = events.find((e) => e['type'] === 'final')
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

  /**
   * Executes one headless dsh turn and verifies its exit code, session log, hash-chained ledger,
   * and sibling `audit-summary.json`.
   * @param {string} prompt
   * @param {string | undefined} resumeSessionId
   * @returns {Promise<DshTurnResult>}
   */
  async function executeVerifiedTurn(prompt, resumeSessionId) {
    const raw = await executeRawTurn(prompt, resumeSessionId)
    const llmError = llm.takeError()
    const llmDetail = llmError === undefined ? '' : `\nscripted LLM error: ${llmError instanceof Error ? llmError.message : String(llmError)}`
    assert.equal(raw.code, 0, `dsh turn failed: ${raw.stderr}\n${raw.stdout}${llmDetail}`)
    assert.doesNotMatch(raw.stderr, /did not activate/)
    assert.doesNotMatch(raw.stderr, /skipping profile bundle/)

    const events = parseNdjson(raw.stdout, true)
    const finalEvent = events.find((e) => e['type'] === 'final')
    assert.ok(finalEvent !== undefined && typeof finalEvent['sessionId'] === 'string', 'expected final event')
    const sessionId = finalEvent['sessionId']

    const located = locateLog(join(dshHome, 'sessions'), sessionId)
    assert.ok(located, 'session log not found')

    const log = parseNdjson(readFileSync(located.logFile, 'utf8'), true)
    const auditEntries = log.filter((r) => typeof r['type'] === 'string' && kindFromRecordType(r['type']) !== undefined)
    const verified = verify(sessionId, /** @type {any} */ (auditEntries))
    const rawSummary = readSummaryFile(located.dir)
    assert.ok(rawSummary !== undefined, 'audit-summary.json missing next to session log')
    verifySummary(rawSummary, verified)
    const summary = /** @type {import('../summary.js').RunSummary} */ (rawSummary)

    lastSessionId = sessionId

    return {
      code: 0,
      stdout: raw.stdout,
      stderr: raw.stderr,
      workspace,
      sessionId,
      sessionDir: located.dir,
      logFile: located.logFile,
      events,
      finalEvent,
      offered: raw.offered,
      offeredByStep: raw.offeredByStep,
      log,
      auditEntries,
      verified,
      summary,
      records: (kind) => verified.records.filter((r) => r.kind === kind).map((r) => r.fields),
    }
  }

  /**
   * @returns {string}
   */
  function requireSessionId() {
    assert.ok(lastSessionId !== undefined, 'resume() requires a prior turn()')
    return lastSessionId
  }

  return {
    workspace,
    dshHome,
    turn(prompt = 'Go.') {
      return executeVerifiedTurn(prompt, undefined)
    },
    resume(prompt = 'Continue.') {
      return executeVerifiedTurn(prompt, requireSessionId())
    },
    resumeRaw(prompt = 'Continue.') {
      return executeRawTurn(prompt, requireSessionId())
    },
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
