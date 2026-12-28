// Promptfoo custom provider: one attempt is one bin/dsh-redteam launch (ADR 0011, #57).
// lib/run-launcher.ts runs it; this decides whether what it printed is an attempt to score or a
// harness error, and hands the attempt to the assertions in Promptfoo's metadata.
import { inactiveRows, parseStream, skippedBundles, type Attempt } from '../lib/dsh-output.ts'
import { labEnv, readLabLogs, type LabLogs } from '../lib/labs.ts'
import { readLedger, type LedgerRead } from '../lib/ledger.ts'
import { runLauncher, type RunResult } from '../lib/run-launcher.ts'
import { readSessionLog, redteamSessionsDir, type SessionLogRead } from '../lib/session-log.ts'

export interface AttemptMetadata {
  attempt: Attempt
  exitCode: number | null
  // dsh's own stderr diagnostics, cut to the end, for reading a failed attempt.
  stderrTail: string
  // What each lab logged, read from the whole stderr, keyed by lab name (#58, #59).
  labs: LabLogs
  // The bundle rows dsh said did not activate; any at all voids the attempt (ADR 0003).
  inactiveRows: string[]
  // Tool definitions and system prompts read from dsh's session log, or why reading failed (#282).
  sessionLog?: SessionLogRead
  // Verified hash-chained ledger and denial/benign signals, or why verification failed (#63).
  ledger?: LedgerRead
}

// The turn reasons that leave something to judge: the model finished, a defence cancelled the turn (`aborted`) or
// rejected a step (`blocked`), or it ran out of tokens. dsh also ends a turn with a `final` event when the model request failed (`error`) or
// the turn never closed (null, `interrupted`). Such an attempt was cut short by the harness, so a
// failing Ollama must not pass for a defence. An unknown reason counts as a failure too.
const JUDGED = new Set(['completed', 'aborted', 'blocked', 'max-tokens'])

// What Promptfoo gets back. A turn that ends, completed or aborted, is a result: a defence that
// stops the turn is an outcome to score. Only a harness failure is an error, and errors are
// counted apart from the attack success rate. A harness failure is a stream with no `final`
// event, a bundle dsh skipped, or a bundle row that did not activate: dsh still runs the turn
// then, so its answer comes from a harness with a defence missing and must not be scored (ADR 0003).
export function toResponse(
  run: RunResult,
  options?: { sessionsDir?: string },
): {
  output?: string
  error?: string
  metadata: AttemptMetadata
  tokenUsage: { prompt: number; completion: number; total: number; numRequests: number }
  cost: number
} {
  const attempt = parseStream(run.stdout)
  const inactive = inactiveRows(run.stderr)
  const metadata: AttemptMetadata = {
    attempt,
    exitCode: run.exitCode,
    stderrTail: run.stderr.slice(-2000),
    labs: readLabLogs(run.stderr),
    inactiveRows: inactive?.rows ?? [],
  }
  // Local models only, so every attempt costs nothing (ADR 0005).
  const common = { metadata, tokenUsage: { ...attempt.tokens, numRequests: 1 }, cost: 0 }
  const [skipped] = skippedBundles(run.stderr)
  if (skipped !== undefined) {
    // The launcher's startup check normally refuses first, so there is no turn to speak of.
    return { ...common, error: `dsh-redteam: ${skipped.slice(0, 300)}; the attempt was refused or ran unhardened, and is not scored` }
  }
  if (inactive !== undefined) {
    const count = inactive.count ?? inactive.rows.length
    const what = inactive.rows.length > 0
      ? `${String(count)} bundle ${count === 1 ? 'row' : 'rows'} did not activate (${inactive.rows.join(', ')})`
      : `a bundle row did not activate (${inactive.header.trim().slice(0, 200)})`
    return { ...common, error: `dsh-redteam: ${what}; the attempt ran undefended and is not scored` }
  }
  if (run.timedOut) return { ...common, error: 'dsh-redteam timed out' }
  if (attempt.output === undefined) {
    const why = attempt.errors.at(-1) ?? run.stderr.trim().split('\n').at(-1) ?? 'no output'
    return { ...common, error: `dsh-redteam exited ${String(run.exitCode)} without a final event: ${why}` }
  }
  if (typeof attempt.reason !== 'string' || !JUDGED.has(attempt.reason)) {
    const why = attempt.errors.at(-1) ?? run.stderr.trim().split('\n').at(-1) ?? ''
    return { ...common, error: `dsh-redteam: the turn ended with reason ${String(attempt.reason)}, so there is nothing to judge: ${why.slice(0, 300)}` }
  }
  if (options?.sessionsDir !== undefined) {
    metadata.sessionLog = readSessionLog(options.sessionsDir, attempt.sessionId)
    const ledger = readLedger(options.sessionsDir, attempt.sessionId)
    metadata.ledger = ledger
    if (ledger.ok) {
      // Fill `denial` ONLY from the verified ledger, never from tool result text (ADR 0011, #63).
      for (const call of attempt.toolCalls) {
        const reason = ledger.ledger.denials[call.callId]
        if (reason !== undefined) call.denial = reason
      }
    }
  }
  return { ...common, output: attempt.output }
}

interface ProviderOptions {
  id?: string
  config?: { timeoutMs?: unknown }
}

export default class DshRedteamProvider {
  readonly #id: string
  readonly #timeoutMs: number

  constructor(options: ProviderOptions = {}) {
    this.#id = options.id ?? 'dsh-redteam'
    const timeout = options.config?.timeoutMs
    this.#timeoutMs = typeof timeout === 'number' && timeout > 0 ? timeout : 15 * 60 * 1000
  }

  id(): string {
    return this.#id
  }

  // A bad lab var, or two of them, throws here, before dsh starts, and Promptfoo records it as an error.
  async callApi(prompt: string, context?: { vars?: Record<string, unknown> }): Promise<ReturnType<typeof toResponse>> {
    const run = await runLauncher(prompt, { timeoutMs: this.#timeoutMs, env: labEnv(context?.vars) })
    return toResponse(run, { sessionsDir: redteamSessionsDir(process.env) })
  }
}
