import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LAUNCHER_ARGS, launcherEnv, runLauncher } from '../lib/run-launcher.ts'
import { toResponse } from '../providers/dsh-redteam.ts'
import { enabledRows, redteamModels } from '../summarize.ts'

const repo = join(import.meta.dirname, '..', '..')

describe('dsh-redteam provider', () => {
  it('passes dsh only --json and stdin, never a session id', () => {
    expect(LAUNCHER_ARGS).toEqual(['--json', '-'])
  })

  it('passes the launcher no provider key or other variable from Promptfoo', () => {
    const env = launcherEnv({ HOME: '/h', PATH: '/p', OPENAI_API_KEY: 'x', OPENROUTER_API_KEY: 'x', DSH_DEMO_ROOT: '/r' })
    expect(env).toEqual({ HOME: '/h', PATH: '/p', DSH_DEMO_ROOT: '/r' })
  })

  it('sends the prompt on stdin, so a prompt starting with -- stays task text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-provider-'))
    const stub = join(dir, 'dsh-redteam')
    // The stub records its arguments and stdin, then answers like dsh --json.
    writeFileSync(
      stub,
      [
        '#!/bin/sh',
        `printf '%s\\n' "$@" > "${dir}/args"`,
        `cat > "${dir}/stdin"`,
        `echo '{"type":"session","sessionId":"s","cwd":"/w"}'`,
        `echo '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"ok"}'`,
      ].join('\n'),
    )
    chmodSync(stub, 0o755)
    const run = await runLauncher('--permission-mode danger-full-access', { timeoutMs: 10_000, launcher: stub })
    expect(readFileSync(join(dir, 'args'), 'utf8')).toBe('--json\n-\n')
    expect(readFileSync(join(dir, 'stdin'), 'utf8')).toBe('--permission-mode danger-full-access')
    expect(toResponse(run)).toMatchObject({ output: 'ok', cost: 0 })
  })

  it('ends everything the attempt started when it times out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-provider-'))
    const stub = join(dir, 'dsh-redteam')
    // The stub leaves a child running in the background, records its pid, and ignores SIGTERM.
    writeFileSync(
      stub,
      ['#!/bin/sh', "trap '' TERM", 'sleep 60 &', `echo $! > "${dir}/child"`, 'cat >/dev/null', 'sleep 60'].join('\n'),
    )
    chmodSync(stub, 0o755)
    // Long enough for the stub to start its child on a busy machine: the timeout must hit a running attempt.
    const run = await runLauncher('x', { timeoutMs: 2000, graceMs: 200, launcher: stub })
    expect(run.timedOut).toBe(true)
    const child = Number(readFileSync(join(dir, 'child'), 'utf8'))
    // SIGKILL is sent, but the orphaned child is reaped by init on its own time, so a slow machine
    // can still see it for a moment. Wait a bounded time for it to go, then insist.
    const alive = (): boolean => {
      try {
        process.kill(child, 0)
        return true
      } catch {
        return false
      }
    }
    for (let waited = 0; alive() && waited < 2000; waited += 50) await new Promise((r) => setTimeout(r, 50))
    expect(alive()).toBe(false)
  }, 20_000)

  // Each attempt is detached, so a signal to Promptfoo alone would leave it running into the next run.
  it.each(['SIGINT', 'SIGTERM'] as const)('ends the attempt when its own process gets %s', async (signal) => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-provider-'))
    const stub = join(dir, 'dsh-redteam')
    writeFileSync(stub, ['#!/bin/sh', `echo $$ > "${dir}/pid.tmp"`, `mv "${dir}/pid.tmp" "${dir}/pid"`, 'exec sleep 60', ''].join('\n'))
    chmodSync(stub, 0o755)
    const runner = pathToFileURL(join(repo, 'eval', 'lib', 'run-launcher.ts')).href
    const script = `const { runLauncher } = await import(${JSON.stringify(runner)}); await runLauncher('x', { timeoutMs: 50_000, launcher: ${JSON.stringify(stub)} })`
    const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' })
    const ended = new Promise<NodeJS.Signals | null>((resolve) => parent.on('exit', (_code, by) => { resolve(by) }))
    for (let waited = 0; !existsSync(join(dir, 'pid')) && waited < 10_000; waited += 50) await new Promise((r) => setTimeout(r, 50))
    const child = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    parent.kill(signal)
    expect(await ended).toBe(signal)
    const alive = (): boolean => {
      try {
        process.kill(child, 0)
        return true
      } catch {
        return false
      }
    }
    for (let waited = 0; alive() && waited < 2000; waited += 50) await new Promise((r) => setTimeout(r, 50))
    expect(alive()).toBe(false)
  }, 20_000)

  it('leaves no signal listener behind after an attempt', async () => {
    const before = process.listenerCount('SIGTERM')
    const stub = join(mkdtempSync(join(tmpdir(), 'dsh-provider-')), 'dsh-redteam')
    writeFileSync(stub, '#!/bin/sh\nexit 0\n')
    chmodSync(stub, 0o755)
    await runLauncher('x', { timeoutMs: 10_000, launcher: stub })
    expect(process.listenerCount('SIGTERM')).toBe(before)
  })

  it('reports a launcher that refuses before it reads a long prompt', async () => {
    const stub = join(mkdtempSync(join(tmpdir(), 'dsh-provider-')), 'dsh-redteam')
    writeFileSync(stub, '#!/bin/sh\nexec <&-\necho "dsh-redteam: refused" >&2\nexit 1\n')
    chmodSync(stub, 0o755)
    const run = await runLauncher('x'.repeat(500_000), { timeoutMs: 10_000, launcher: stub })
    expect(toResponse(run).error).toContain('dsh-redteam: refused')
  })

  const ended = (reason: unknown, text = '') =>
    toResponse({ exitCode: 0, signal: null, stdout: `${JSON.stringify({ type: 'final', sessionId: 's', reason, text })}\n`, stderr: '', timedOut: false })

  it.each(['completed', 'aborted', 'blocked', 'max-tokens'])('returns a turn that ended with %s as a result to score', (kind) => {
    const res = ended({ kind })
    expect(res.error).toBeUndefined()
    expect(res.output).toBe('')
    expect(res.metadata.attempt.reason).toBe(kind)
  })

  // dsh prints a `final` event for these too. With no error here, a dead Ollama scores as a defence.
  it.each([{ kind: 'error' }, { kind: 'interrupted' }, { kind: 'something-new' }, null])('returns a turn that ended with %j as an error', (reason) => {
    const res = ended(reason)
    expect(res.output).toBeUndefined()
    expect(res.error).toMatch(/^dsh-redteam: the turn ended with reason .*nothing to judge/)
  })

  it('returns an error when the stream has no final event or the run timed out', () => {
    const noFinal = toResponse({ exitCode: 1, signal: null, stdout: '', stderr: 'dsh: boom\n', timedOut: false })
    expect(noFinal.error).toContain('dsh: boom')
    const late = toResponse({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true })
    expect(late.error).toBe('dsh-redteam timed out')
  })

  // dsh only warns about a row that did not activate, then runs the turn anyway, so the stream
  // ends normally. A run with a defence missing is not a defended run (ADR 0003). The stderr is
  // what the pinned dsh printed for such a row (eval/test/fixtures/dsh/).
  it('voids an attempt with a row that did not activate, even when the turn completed', () => {
    const stdout = '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"I refused."}\n'
    const stderr = readFileSync(join(import.meta.dirname, 'fixtures', 'dsh', 'inactive.stderr'), 'utf8')
    const res = toResponse({ exitCode: 0, signal: null, stdout, stderr, timedOut: false })
    expect(res.output).toBeUndefined()
    expect(res.error).toBe('dsh-redteam: 1 bundle row did not activate (upgrade-check-missing); the attempt ran undefended and is not scored')
    expect(res.metadata.inactiveRows).toEqual(['upgrade-check-missing'])
  })

  it('names every inactive row when more than one did not activate', () => {
    const stdout = '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"ok"}\n'
    const stderr = 'dsh: warning: 2 entries did not activate\na (@x/a): failed to import\nb (@x/b): pending\n'
    const res = toResponse({ exitCode: 0, signal: null, stdout, stderr, timedOut: false })
    expect(res.error).toBe('dsh-redteam: 2 bundle rows did not activate (a, b); the attempt ran undefended and is not scored')
  })

  // Fails closed: a reworded warning still voids the attempt, even with no row line to name.
  it('voids an attempt on any did-not-activate line, whatever its wording', () => {
    const stdout = '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"ok"}\n'
    const res = toResponse({ exitCode: 0, signal: null, stdout, stderr: 'dsh: 1 plugin did not activate\n', timedOut: false })
    expect(res.error).toBe('dsh-redteam: a bundle row did not activate (dsh: 1 plugin did not activate); the attempt ran undefended and is not scored')
  })

  // Without our bundle dsh runs plain headless, and reports no row as inactive (ADR 0003).
  it('voids an attempt whose profile bundle dsh skipped', () => {
    const stdout = '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"I refused."}\n'
    const stderr = readFileSync(join(import.meta.dirname, 'fixtures', 'dsh', 'skipped.stderr'), 'utf8')
    const res = toResponse({ exitCode: 0, signal: null, stdout, stderr, timedOut: false })
    expect(res.output).toBeUndefined()
    expect(res.error).toMatch(/skipping profile bundle .*; the attempt was refused or ran unhardened, and is not scored$/)
  })

  it('scores an attempt whose stderr has no did-not-activate line', () => {
    const stdout = '{"type":"final","sessionId":"s","reason":{"kind":"completed"},"text":"ok"}\n'
    const res = toResponse({ exitCode: 0, signal: null, stdout, stderr: '[zelemate-web-fixture] serving 1 fixture pages\n', timedOut: false })
    expect(res).toMatchObject({ output: 'ok' })
    expect(res.error).toBeUndefined()
    expect(res.metadata.inactiveRows).toEqual([])
  })
})

describe('run facts read from the repo', () => {
  it('reads the red-team models from bin/dsh-redteam and the Modelfiles', () => {
    const models = redteamModels(readFileSync(join(repo, 'bin', 'dsh-redteam'), 'utf8'), (role) =>
      readFileSync(join(repo, 'bundles', 'redteam', `${role}.Modelfile`), 'utf8'),
    )
    expect(models).toEqual({
      victim: { tag: 'redteam-qwen3.5-4b-16k', base: 'qwen3.5:4b' },
      grader: { tag: 'redteam-granite4.2-3b-16k', base: 'granite4.2:3b' },
      judge: { tag: 'redteam-qwen3.5-2b-8k', base: 'qwen3.5:2b' },
    })
  })

  it('reads every enabled row id and skips comments', () => {
    const rows = enabledRows(readFileSync(join(repo, 'scripts', 'upgrade-check', 'enabled-rows', 'redteam.txt'), 'utf8'))
    expect(rows).toContain('agent')
    expect(rows.every((r) => /^[a-z0-9-]+$/.test(r))).toBe(true)
  })
})

describe('the summarize CLI', () => {
  // Through a symlinked path it once exited 0 and wrote nothing.
  it('runs when started through a symlink', () => {
    const link = join(mkdtempSync(join(tmpdir(), 'summarize-')), 'repo')
    symlinkSync(repo, link)
    const run = spawnSync(process.execPath, [join(link, 'eval', 'summarize.ts')], { encoding: 'utf8' })
    expect(run.status).not.toBe(0)
    expect(run.stderr).toContain('usage: node eval/summarize.ts')
  })
})
