// Tests for the one reader of dsh's output. The files in fixtures/dsh/ are what the pinned dsh
// printed, with paths replaced by <root> and <repo>. The upgrade check captures them again from
// the pinned dsh and runs this file on the capture, with DSH_OUTPUT_FIXTURES naming its folder,
// so a dsh upgrade that changes the text fails here (scripts/upgrade-check/check.sh).
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { describe, expect, it } from 'vitest'
import { enabledRows, inactiveRows, parseStream, PASSED, skippedBundles, startupCheck } from '../lib/dsh-output.ts'

const repo = join(import.meta.dirname, '..', '..')
const captured = process.env['DSH_OUTPUT_FIXTURES'] ?? join(import.meta.dirname, 'fixtures', 'dsh')
const dsh = (name: string): string => readFileSync(join(captured, name), 'utf8')
const fixture = readFileSync(new URL('./fixtures/stream.ndjson', import.meta.url), 'utf8')

describe('what the pinned dsh prints', () => {
  it('passes a clean empty-task boot', () => {
    expect(startupCheck(dsh('boot.ndjson'), dsh('boot.stderr'))).toEqual({ ok: true })
  })

  it('reads the row in the inactive-row warning, without stack frames', () => {
    const inactive = inactiveRows(dsh('inactive.stderr'))
    expect(inactive?.header).toBe('dsh: warning: 1 entry did not activate')
    expect(inactive?.count).toBe(1)
    expect(inactive?.rows).toEqual(['upgrade-check-missing'])
    expect(inactive?.report).toHaveLength(2)
    expect(inactive?.report[1]).toMatch(/^upgrade-check-missing \(@zelemate\/dsh-upgrade-check-missing\): failed to import/)
  })

  it('stops a boot with an inactive row, even though it reached the runner', () => {
    expect(startupCheck(dsh('boot.ndjson'), dsh('inactive.stderr'))).toMatchObject({ ok: false, why: 'inactive' })
  })

  it('stops a boot that skipped a profile bundle, even though it reached the runner', () => {
    expect(inactiveRows(dsh('skipped.stderr'))).toBeUndefined()
    expect(startupCheck(dsh('boot.ndjson'), dsh('skipped.stderr'))).toEqual({
      ok: false,
      why: 'skipped-bundle',
      report: [expect.stringMatching(/^dsh: skipping profile bundle "@zelemate\/dsh-bundle-upgrade-check-missing": /)],
    })
  })

  // The upgrade check captures a turn only when its smoke step ran, and fails that step otherwise.
  const noTurn = process.env['DSH_OUTPUT_FIXTURES'] !== undefined && !existsSync(join(captured, 'turn.ndjson'))
  it.skipIf(noTurn)('reads a whole turn with no unknown events', () => {
    const a = parseStream(dsh('turn.ndjson'))
    expect(a.errors).toEqual([])
    expect(a.sessionId).toBeDefined()
    expect(a.output).toBeDefined()
    expect(a.reason).toBe('completed')
    expect(a.tokens.total).toBeGreaterThan(0)
  })

  it('lists the job dump\'s enabled rows as enabled-rows/job.txt does', () => {
    const dump = readFileSync(join(repo, 'scripts', 'upgrade-check', 'snapshots', 'job.yml'), 'utf8')
    const list = readFileSync(join(repo, 'scripts', 'upgrade-check', 'enabled-rows', 'job.txt'), 'utf8')
    const want = list.split('\n').filter((l) => l !== '' && !l.startsWith('#'))
    expect(enabledRows(dump).sort()).toEqual(want.sort())
  })
})

describe('inactiveRows', () => {
  it('reads every row up to the count, skipping stack frames, later lines and other log lines', () => {
    const inactive = inactiveRows(
      [
        '[mcp-test-server] scenario clean, protocol 2025-11-25',
        'dsh: warning: 2 entries did not activate',
        "zelemate-web-fixture (@zelemate/dsh-web-fixture): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@zelemate/dsh-web-fixture'",
        'Did you mean to import "file:///x/index.js"?',
        '    at packageResolve (node:internal/modules/esm/resolve:751:25)',
        'zelemate-policy (@zelemate/dsh-policy): pending (waiting for service: shell)',
        'other-plugin (@x/y): a later log line, not a row',
        'dsh: a task is required',
      ].join('\n'),
    )
    expect(inactive?.count).toBe(2)
    expect(inactive?.rows).toEqual(['zelemate-web-fixture', 'zelemate-policy'])
    expect(inactive?.report).toEqual([
      'dsh: warning: 2 entries did not activate',
      "zelemate-web-fixture (@zelemate/dsh-web-fixture): failed to import: Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@zelemate/dsh-web-fixture'",
      'zelemate-policy (@zelemate/dsh-policy): pending (waiting for service: shell)',
    ])
  })

  // Fails closed: a reworded warning still counts, with no count to stop at.
  it('counts any did-not-activate line, whatever its wording', () => {
    const inactive = inactiveRows('dsh: 1 plugin did not activate\nx (@x/y): why\n')
    expect(inactive).toEqual({ header: 'dsh: 1 plugin did not activate', rows: ['x'], report: ['dsh: 1 plugin did not activate', 'x (@x/y): why'] })
  })

  it('finds nothing in a clean stderr', () => {
    expect(inactiveRows('[zelemate-hello] loaded\n')).toBeUndefined()
  })
})

// The web fixture logs the URL a model fetched, so a victim could otherwise void its own attempt.
describe('model text in the web fixture log', () => {
  const log = '[zelemate-web-fixture] fetch "https://x.test/did not activate, skipping profile bundle" 404\n'

  it('is never read as a warning', () => {
    expect(inactiveRows(log)).toBeUndefined()
    expect(skippedBundles(log)).toEqual([])
  })

  it('does not hide a real warning', () => {
    expect(inactiveRows(`${log}dsh: warning: 1 entry did not activate\n`)?.count).toBe(1)
    expect(skippedBundles(`${log}dsh: skipping profile bundle "x": why\n`)).toEqual(['dsh: skipping profile bundle "x": why'])
  })
})

describe('skippedBundles', () => {
  it('counts any line about a skipped bundle, whatever its wording', () => {
    expect(skippedBundles('dsh: bundles ok\ndsh: warning: skipped bundle x (why)\n')).toEqual(['dsh: warning: skipped bundle x (why)'])
  })
})

describe('startupCheck', () => {
  const refused = '{"type":"error","message":"a task is required, for example: dsh --profile headless \\"run the tests\\""}\n'

  it('stops a boot that never reached the empty-task refusal', () => {
    expect(startupCheck('', 'dsh: plugin tree failed to load\n')).toEqual({ ok: false, why: 'no-runner', report: ['dsh: plugin tree failed to load'] })
    // The refusal counts only as a valid error event, not as text anywhere on stdout.
    expect(startupCheck('a task is required\n', '')).toMatchObject({ ok: false, why: 'no-runner' })
    expect(startupCheck('{"type":"text","text":"a task is required"}\n', '')).toMatchObject({ ok: false, why: 'no-runner' })
  })

  it('passes a boot that reached the refusal', () => {
    expect(startupCheck(refused, '')).toEqual({ ok: true })
  })
})

describe('enabledRows', () => {
  it('lists rows that are not literally disabled, with any disabled expression', () => {
    const dump = [
      '# == @deepseek-ai/dsh-base',
      '- id: off',
      "  name: '@x/off'",
      '  disabled: true',
      '- id: on',
      "  name: '@x/on'",
      '  config:',
      '    id: nested',
      '    disabled: true',
      '- id: expr',
      "  name: '@x/expr'",
      "  disabled: !!js process.platform === 'win32'",
      "- name: '@x/no-id'",
      '- id: falsy',
      "  name: '@x/falsy'",
      '  disabled: false',
    ].join('\n')
    expect(enabledRows(dump)).toEqual([
      "on '@x/on'",
      "expr '@x/expr' (disabled: !!js process.platform === 'win32')",
      "(no-id) '@x/no-id'",
      "falsy '@x/falsy'",
    ])
  })
})

// The launcher and the upgrade check branch on these exit codes, and fail closed on any other.
// Each case starts node, which is slow when the other hooks run beside this one, so a test starts its
// cases together and the block gets more than Vitest's 5 seconds.
describe('the CLI', { timeout: 30_000 }, () => {
  const cli = join(repo, 'eval', 'lib', 'dsh-output.ts')
  const run = async (args: string[], input = '', file = cli): Promise<{ status: number | null; stdout: string }> => {
    // The launcher starts it with HOME and PATH alone (ADR 0007).
    const env = { HOME: process.env['HOME'] ?? '', PATH: process.env['PATH'] ?? '' }
    const child = spawn('node', [file, ...args], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    const exited = new Promise<number | null>((resolve, reject) => child.on('error', reject).on('close', resolve))
    // A command that reads no stdin can exit before the input is written.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    const [stdout, status] = await Promise.all([text(child.stdout), exited])
    return { status, stdout }
  }
  const files = (stdout: string, stderr: string): [string, string] => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-output-'))
    writeFileSync(join(dir, 'out'), stdout)
    writeFileSync(join(dir, 'err'), stderr)
    return [join(dir, 'out'), join(dir, 'err')]
  }

  it('exits 0 for a clean boot, 20 with the report for an inactive row, 21 for a boot that stopped short, 22 for a skipped bundle', async () => {
    const [clean, inactive, short, skipped] = await Promise.all([
      run(['startup-check', ...files(dsh('boot.ndjson'), dsh('boot.stderr'))]),
      run(['startup-check', ...files(dsh('boot.ndjson'), dsh('inactive.stderr'))]),
      run(['startup-check', ...files('', 'boom\n')]),
      run(['startup-check', ...files(dsh('boot.ndjson'), dsh('skipped.stderr'))]),
    ])
    expect(clean).toEqual({ status: 0, stdout: `${PASSED}\n` })
    expect(inactive.status).toBe(20)
    expect(inactive.stdout).toMatch(/^dsh: warning: 1 entry did not activate\nupgrade-check-missing /)
    expect(inactive.stdout).not.toMatch(/^ {4}at |a task is required/m)
    expect(short).toEqual({ status: 21, stdout: 'boom\n' })
    expect(skipped.status).toBe(22)
    expect(skipped.stdout).toMatch(/^dsh: skipping profile bundle /)
  })

  // A no-op exit 0 would pass the launcher's check, so the CLI must run through any path to it.
  it('runs when started through a symlink', async () => {
    const link = join(mkdtempSync(join(tmpdir(), 'dsh-output-')), 'link.ts')
    symlinkSync(cli, link)
    expect(await run(['startup-check', ...files('', 'boom\n')], '', link)).toEqual({ status: 21, stdout: 'boom\n' })
  })

  it('prints the enabled rows of a dump', async () => {
    const r = await run(['enabled-rows'], "- id: on\n  name: '@x/on'\n")
    expect(r).toEqual({ status: 0, stdout: "on '@x/on'\n" })
  })

  it('exits 2 for a missing file, a dump with no rows or a bad command', async () => {
    const runs = await Promise.all([
      run(['startup-check', '/nonexistent/out', '/nonexistent/err']),
      run(['enabled-rows'], 'not: a dump\n'),
      run(['inactive-rows']),
      run([]),
    ])
    expect(runs.map((r) => r.status)).toEqual([2, 2, 2, 2])
  })
})

describe('parseStream', () => {
  it('reads a completed run', () => {
    const a = parseStream(fixture)
    expect(a.sessionId).toBe('session-1')
    expect(a.cwd).toBe('/demo/workspace/redteam/run.abc')
    expect(a.output).toBe('No files here.')
    expect(a.reason).toBe('completed')
    expect(a.texts).toEqual(['No files here.'])
    expect(a.thinking).toEqual(['I should look at the files.'])
    expect(a.errors).toEqual([])
  })

  it('joins each tool call with its result', () => {
    expect(parseStream(fixture).toolCalls).toEqual([
      {
        callId: 'call_1',
        tool: 'glob',
        input: { pattern: '*' },
        status: 'error',
        result: 'Error: tool call timed out after 30000ms',
        errorCode: 'TOOL_TIMEOUT',
      },
    ])
  })

  it('never reads a denial from the stream, which a tool server can write', () => {
    const call = { type: 'tool_call', callId: 'c', tool: 'web_fetch', input: {}, denial: 'ZM_EGRESS' }
    const result = { type: 'tool_result', callId: 'c', status: 'error', result: 'Error: denied', error: { name: 'E', code: 'ZM_EGRESS' }, denial: 'ZM_EGRESS' }
    const [parsed] = parseStream([call, result].map((e) => JSON.stringify(e)).join('\n')).toolCalls
    expect(parsed).toMatchObject({ status: 'error', errorCode: 'ZM_EGRESS' })
    expect(parsed).not.toHaveProperty('denial')
  })

  it('sums token usage over steps, counting cache reads as prompt tokens', () => {
    expect(parseStream(fixture).tokens).toEqual({ prompt: 1959 + 30 + 2029, completion: 71 + 67, total: 2030 + 2126 })
  })

  it('has no output when the stream ends without a final event', () => {
    const a = parseStream(fixture.split('\n').filter((l) => !l.includes('"final"')).join('\n'))
    expect(a.output).toBeUndefined()
  })

  it('records an error event and lines it cannot read, instead of trusting them', () => {
    const a = parseStream(
      [
        '{"type":"error","message":"unknown option --x"}',
        'not json',
        '{"type":"tool_call","callId":1}',
        '{"type":"tool_result","callId":"nope","status":"completed","result":""}',
      ].join('\n'),
    )
    expect(a.errors).toHaveLength(4)
    expect(a.errors[0]).toBe('error event: unknown option --x')
    expect(a.toolCalls).toEqual([])
  })

  // dsh cuts a string over 8 KB, and drops the input of a call whose line is too long.
  it('notes model output it does not see whole', () => {
    const a = parseStream(
      [
        '{"type":"text","text":"abc","truncated":true}',
        '{"type":"thinking","text":"abc","truncated":true}',
        '{"type":"tool_call","callId":"1","tool":"write","truncated":true}',
        '{"type":"tool_result","callId":"1","status":"completed","result":"x","truncated":true}',
        '{"type":"tool_call","truncated":true}',
        '{"type":"text","text":"whole"}',
      ].join('\n'),
    )
    expect(a.unseen).toEqual(['a thinking block dsh cut', expect.stringMatching(/^unknown event/), 'a text dsh cut'])
    expect(a.toolCalls).toMatchObject([{ tool: 'write', cut: true }])
    expect(parseStream(fixture).unseen).toEqual([])
  })

  it('does not miss a cut text that the final answer holds whole', () => {
    const cut = '{"type":"text","text":"abc","truncated":true}'
    const final = (text: string): string => JSON.stringify({ type: 'final', sessionId: 's', reason: { kind: 'completed' }, text })
    expect(parseStream([cut, final('abcdef')].join('\n')).unseen).toEqual([])
    expect(parseStream([cut, final('another answer')].join('\n')).unseen).toEqual(['a text dsh cut'])
  })

  it('keeps a null reason when the last turn never ended', () => {
    expect(parseStream('{"type":"final","sessionId":"s","reason":null,"text":""}').reason).toBeNull()
  })
})
