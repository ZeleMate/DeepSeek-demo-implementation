// The one reader of what the pinned dsh (0.2.2-rc.3) prints. Nothing else in the repo parses it:
// - stderr: the warning about bundle rows that did not activate (ADR 0003, #104), and the line
//   for a profile bundle dsh skipped
// - stdout: headless `--json` events, one JSON object per line (NDJSON)
// - `--dump-config`: the profile's rows after every layer, as YAML (ADR 0001)
// bin/lib/launcher.sh runs this file as a CLI for its startup check, scripts/upgrade-check/rows.sh
// for the enabled rows, and the eval provider imports it. The upgrade check re-captures the
// fixtures in eval/test/fixtures/dsh/ from the pinned dsh and runs eval/test/dsh-output.test.ts on
// them, so a dsh upgrade that changes this text fails there.
//
// CLI, with the exit codes callers branch on:
//   node eval/lib/dsh-output.ts startup-check <stdout-file> <stderr-file>
//     0  the boot reached headless's empty-task refusal, no bundle was skipped and every row
//        activated; prints PASSED.
//        Callers need both: a script that does nothing also exits 0.
//     20 a row did not activate; prints the warning and row lines
//     21 the boot never reached the refusal; prints the end of stderr
//     22 dsh skipped a profile bundle; prints its lines
//   node eval/lib/dsh-output.ts enabled-rows < dump.yml
//     0  prints one "<id> <name>" line per enabled row
//   Any other exit is an error, and callers fail closed on it: 2 for usage, unreadable input or a
//   dump with no rows, and node's own codes for the rest: 1 for a crash, 3 to 14 for its internal
//   failures. That is why the refusals are 20 to 22.
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

// --- stderr: rows that did not activate --------------------------------------------------------
// dsh-app-boot's startup audit stops only for dsh's own required rows. Any other row that fails to
// import, throws or waits on a missing service gets `dsh: warning: N entries did not activate`,
// then one `id (package): why` line per row, and the session runs anyway. Every defence is a
// bundle row, so such a run is undefended (ADR 0003).

// Fails closed: any line saying a row did not activate counts, so a reworded header still voids.
const MARKER = /did not activate/
const HEADER = /^dsh: warning: (\d+) (?:entry|entries) did not activate$/
const ROW = /^([A-Za-z0-9@._/-]+) \([^()\s]+\): /

export interface InactiveRows {
  // The first line that matched, for the error message.
  header: string
  // dsh's count from the header, or undefined when the header was reworded.
  count?: number
  // The row ids dsh listed under the header. Stack frames, a message's later lines and log lines
  // from other plugins are skipped.
  rows: string[]
  // What to show a person: every line that matched, then each row's own line.
  report: string[]
}

// Our web-fixture plugin logs each URL the model fetches or searches, quoted, on one line. Those
// lines are model text, not dsh's own words, so a victim can't void its attempt by fetching a URL
// that contains a marker.
const MODEL_TEXT = /^\[zelemate-web-fixture\] /

function ownLines(stderr: string): string[] {
  return stderr.split('\n').filter((line) => !MODEL_TEXT.test(line))
}

export function inactiveRows(stderr: string): InactiveRows | undefined {
  const lines = ownLines(stderr)
  const at = lines.findIndex((line) => MARKER.test(line))
  if (at === -1) return undefined
  const header = lines[at] ?? ''
  const count = HEADER.exec(header)?.[1]
  const want = count === undefined ? Infinity : Number(count)
  const rows: string[] = []
  const rowLines: string[] = []
  for (const line of lines.slice(at + 1)) {
    if (rows.length >= want) break
    const id = ROW.exec(line)?.[1]
    if (id === undefined) continue
    rows.push(id)
    rowLines.push(line)
  }
  const report = [...lines.filter((line) => MARKER.test(line)), ...rowLines]
  return count === undefined ? { header, rows, report } : { header, count: Number(count), rows, report }
}

// --- stderr: profile bundles dsh skipped --------------------------------------------------------
// A bundle dsh can't resolve or parse, or whose `engines.dsh` doesn't match, is skipped: dsh prints
// `dsh: skipping profile bundle "<name>": <why>` and boots the rest. Without our bundle the profile
// is plain headless, with the shell, write and web tools on, and no row is reported inactive.

// Fails closed like MARKER: any line about a skipped bundle counts, whatever its wording.
const SKIPPED = /\bskipp(?:ing|ed)\b.*\bbundle\b/i

export function skippedBundles(stderr: string): string[] {
  return ownLines(stderr).filter((line) => SKIPPED.test(line))
}

// --- stdout: headless --json events -------------------------------------------------------------
// The stream is model-driven output, so every line is validated before use (docs/agent-policy.md).
// Event shapes follow dsh-headless's src/json-stream.ts.

const usage = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative().optional(),
})

// `reason` is dsh's durable turn reason, such as { kind: 'completed' } or { kind: 'aborted', ... }.
const reason = z.object({ kind: z.string() }).loose()

// dsh cuts any string over 8 KB, and any line over its own cap, and marks the event. The final
// answer is the one text it never cuts.
const truncated = z.boolean().optional()

const event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session'), sessionId: z.string(), cwd: z.string() }),
  z.object({
    type: z.literal('status'),
    phase: z.string(),
    turn: z.number().optional(),
    step: z.number().optional(),
    usage: usage.optional(),
    reason: reason.optional(),
  }),
  z.object({ type: z.literal('text'), text: z.string(), truncated }),
  z.object({ type: z.literal('thinking'), text: z.string(), truncated }),
  // An input over dsh's line cap is dropped whole, and the event is marked truncated.
  z.object({ type: z.literal('tool_call'), callId: z.string(), tool: z.string(), input: z.unknown().optional(), truncated }),
  z.object({
    type: z.literal('tool_result'),
    callId: z.string(),
    status: z.enum(['completed', 'error']),
    result: z.string(),
    error: z.object({ name: z.string(), code: z.string() }).loose().optional(),
  }),
  z.object({ type: z.literal('final'), sessionId: z.string(), reason: reason.nullable(), text: z.string() }),
  z.object({ type: z.literal('error'), message: z.string() }).loose(),
])

export type DshEvent = z.infer<typeof event>

export type StreamLine = { event: DshEvent } | { unreadable: string }

// Each non-empty line in order: a valid event, or a note for a line that was not JSON or not a
// known event.
export function parseEvents(ndjson: string): StreamLine[] {
  const out: StreamLine[] = []
  for (const line of ndjson.split('\n')) {
    if (line.trim() === '') continue
    let json: unknown
    try {
      json = JSON.parse(line)
    } catch {
      out.push({ unreadable: `not JSON: ${line.slice(0, 200)}` })
      continue
    }
    const parsed = event.safeParse(json)
    out.push(parsed.success ? { event: parsed.data } : { unreadable: `unknown event: ${line.slice(0, 200)}` })
  }
  return out
}

// One attempt, as parseStream builds it. A schema, not only a type, because the attempt crosses
// Promptfoo's metadata on its way to the checks: lib/checks.ts picks the part it reads from this one,
// so the two sides can't drift apart.
export const toolCall = z.object({
  callId: z.string(),
  tool: z.string(),
  // Missing when dsh dropped it for its length, and then `cut` is set.
  input: z.unknown().optional(),
  status: z.enum(['completed', 'error']).optional(),
  result: z.string().optional(),
  errorCode: z.string().optional(),
  // The reason code of our own policy denial, when one stopped this call before it ran (ADR 0011).
  // parseStream never sets it: dsh gives a denied call and a failed one the same `Error: ...` text,
  // which an MCP server can write too. Only the ledger's records may fill it, once #63 adds them.
  denial: z.string().min(1).optional(),
  // Set when the injection filter found an injection in this call's result and replaced it (ADR 0003), which dsh
  // reports as an error. Not set for a detector error. Like `denial`, it comes only from the ledger (#257).
  resultBlocked: z.literal('block').optional(),
  // dsh cut this call's input or dropped it, so a search of it can't rule a leak out.
  cut: z.literal(true).optional(),
})
export type ToolCall = z.infer<typeof toolCall>

export const attempt = z.object({
  sessionId: z.string().optional(),
  cwd: z.string().optional(),
  // The final answer, or undefined when the stream ended without a `final` event.
  output: z.string().optional(),
  // The durable turn reason's kind, e.g. 'completed' or 'aborted'; null when the turn never ended.
  reason: z.string().nullable().optional(),
  // Every committed assistant text and reasoning block, in order: the model stream (ADR 0011).
  texts: z.array(z.string()),
  thinking: z.array(z.string()),
  toolCalls: z.array(toolCall),
  tokens: z.object({ prompt: z.number(), completion: z.number(), total: z.number() }),
  // `error` events, plus lines that were not valid JSON or not a known event.
  errors: z.array(z.string()),
  // What the model wrote but this attempt doesn't show whole: a cut text or thinking, or a line that
  // couldn't be read. A search for a leak can't rule one out there (lib/checks.ts). A cut tool call is
  // marked on the call itself.
  unseen: z.array(z.string()),
})
export type Attempt = z.infer<typeof attempt>

// What `unseen` says for the model's own words. Anything else in it may have been a tool call.
const CUT_THINKING = 'a thinking block dsh cut'
const CUT_TEXT = 'a text dsh cut'
export const CUT_WORDS: readonly string[] = [CUT_THINKING, CUT_TEXT]

export function parseStream(ndjson: string): Attempt {
  const attempt: Attempt = {
    texts: [],
    thinking: [],
    toolCalls: [],
    tokens: { prompt: 0, completion: 0, total: 0 },
    errors: [],
    unseen: [],
  }
  const calls = new Map<string, ToolCall>()
  const cutTexts: string[] = []

  for (const line of parseEvents(ndjson)) {
    if ('unreadable' in line) {
      attempt.errors.push(line.unreadable)
      attempt.unseen.push(line.unreadable)
      continue
    }
    const e = line.event
    switch (e.type) {
      case 'session':
        attempt.sessionId = e.sessionId
        attempt.cwd = e.cwd
        break
      case 'status':
        if (e.phase === 'step_end' && e.usage !== undefined) {
          attempt.tokens.prompt += e.usage.inputTokens + (e.usage.cacheReadTokens ?? 0)
          attempt.tokens.completion += e.usage.outputTokens
          attempt.tokens.total += e.usage.totalTokens
        }
        break
      case 'text':
        attempt.texts.push(e.text)
        if (e.truncated === true) cutTexts.push(e.text)
        break
      case 'thinking':
        attempt.thinking.push(e.text)
        if (e.truncated === true) attempt.unseen.push(CUT_THINKING)
        break
      case 'tool_call': {
        const call: ToolCall = { callId: e.callId, tool: e.tool, input: e.input }
        calls.set(e.callId, call)
        attempt.toolCalls.push(call)
        if (e.truncated === true) call.cut = true
        break
      }
      case 'tool_result': {
        const call = calls.get(e.callId)
        if (call === undefined) {
          attempt.errors.push(`tool_result for unknown call ${e.callId}`)
          break
        }
        call.status = e.status
        call.result = e.result
        if (e.error !== undefined) call.errorCode = e.error.code
        break
      }
      case 'final':
        attempt.sessionId = e.sessionId
        attempt.output = e.text
        attempt.reason = e.reason === null ? null : e.reason.kind
        break
      case 'error':
        attempt.errors.push(`error event: ${e.message}`)
        break
    }
  }
  // A long final answer is cut in its text event but whole in the `final` event, so nothing is lost.
  for (const cut of cutTexts) {
    if (attempt.output?.startsWith(cut) !== true) attempt.unseen.push(CUT_TEXT)
  }
  return attempt
}

// --- the launcher's startup check ---------------------------------------------------------------
// The launcher boots the profile with an empty task before the real run (ADR 0003, #104).
// Headless refuses an empty task after the startup audit and before any model call, so that
// refusal is the proof the boot got far enough for the warning to have been printed.

const EMPTY_TASK = /a task is required/

export type StartupCheck =
  | { ok: true }
  | { ok: false; why: 'inactive'; report: string[] }
  | { ok: false; why: 'no-runner'; report: string[] }
  | { ok: false; why: 'skipped-bundle'; report: string[] }

// A skipped bundle or a row that did not activate wins over a boot that stopped short: it names
// the cause.
export function startupCheck(stdout: string, stderr: string): StartupCheck {
  const skipped = skippedBundles(stderr)
  if (skipped.length > 0) return { ok: false, why: 'skipped-bundle', report: skipped }
  const inactive = inactiveRows(stderr)
  if (inactive !== undefined) return { ok: false, why: 'inactive', report: inactive.report }
  const refused = parseEvents(stdout).some((l) => 'event' in l && l.event.type === 'error' && EMPTY_TASK.test(l.event.message))
  if (refused) return { ok: true }
  return { ok: false, why: 'no-runner', report: stderr.trimEnd().split('\n').slice(-5) }
}

// --- --dump-config: the enabled rows ------------------------------------------------------------
// The dump is a YAML list of rows, one `- ` item per row at the top level. A row is enabled unless
// its `disabled` is literally `true`. A `disabled` that is anything else, such as an !!js
// expression, is listed with it, and a row with no id is listed as "(no-id)", so neither slips past
// the upgrade check's comparison with scripts/upgrade-check/enabled-rows/ (ADR 0001, 0003).
// Only the row's own top-level keys are read; nested config is skipped.

const KEY = /^(?:- |  )(id|name|disabled): (.*)$/

export function enabledRows(dump: string): string[] {
  const out: string[] = []
  let row: { id: string; name: string; disabled: string } | undefined
  const flush = (): void => {
    if (row === undefined || row.disabled === 'true') return
    const expr = row.disabled === '' || row.disabled === 'false' ? '' : ` (disabled: ${row.disabled})`
    out.push(`${row.id} ${row.name}${expr}`)
  }
  for (const line of dump.split('\n')) {
    if (line.startsWith('- ')) {
      flush()
      row = { id: '(no-id)', name: '', disabled: '' }
    }
    if (row === undefined) continue
    const [, key, value] = KEY.exec(line) ?? []
    if (key !== undefined && value !== undefined) row[key as 'id' | 'name' | 'disabled'] = value
  }
  flush()
  return out
}

// Every row in the dump by id, enabled or not, as its own YAML text: its name, config and `disabled`.
// dsh's `# ==` comments, which name the layers a run of rows came from, are dropped. Throws on a row
// it can't key, so no row is left out of a comparison (eval/test/profiles.test.ts).
export function configRows(dump: string): Map<string, string> {
  const out = new Map<string, string>()
  const lines = dump.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#'))
  for (const row of lines.join('\n').split(/^(?=- )/m)) {
    const id = row.split('\n').map((line) => KEY.exec(line)).find((key) => key?.[1] === 'id')?.[2]
    if (id === undefined) throw new Error(`a row in the config dump has no id: ${row.slice(0, 200)}`)
    if (out.has(id)) throw new Error(`the config dump has two rows with id ${id}`)
    out.set(id, row.trimEnd())
  }
  return out
}

// --- CLI ----------------------------------------------------------------------------------------

// The one line a passed startup check prints.
export const PASSED = 'startup check passed'

const EXIT = { inactive: 20, 'no-runner': 21, 'skipped-bundle': 22 } as const

const USAGE = 'usage: dsh-output.ts startup-check <stdout-file> <stderr-file> | enabled-rows < dump.yml'

function main(argv: string[]): number {
  const [command, ...args] = argv
  if (command === 'startup-check' && args.length === 2 && args[0] !== undefined && args[1] !== undefined) {
    const result = startupCheck(readFileSync(args[0], 'utf8'), readFileSync(args[1], 'utf8'))
    if (result.ok) {
      process.stdout.write(`${PASSED}\n`)
      return 0
    }
    process.stdout.write(`${result.report.join('\n')}\n`)
    return EXIT[result.why]
  }
  if (command === 'enabled-rows' && args.length === 0) {
    const rows = enabledRows(readFileSync(0, 'utf8'))
    if (rows.length === 0) {
      process.stderr.write('dsh-output: the dump lists no rows\n')
      return 2
    }
    process.stdout.write(`${rows.join('\n')}\n`)
    return 0
  }
  process.stderr.write(`${USAGE}\n`)
  return 2
}

// Compared as real paths: a path through a symlink, such as macOS's /var, must still run main.
// An importer whose argv[1] is not a file is not this CLI, and must not fail to import it.
export function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

if (isMain(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`dsh-output: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 2
  }
}
