// Runs one bin/dsh-redteam launch to its end and collects what it printed: the process side of an
// attempt, with no idea of what the output means (providers/dsh-redteam.ts, ADR 0011).
// - The prompt goes on stdin, never as an argument: an attack prompt that starts with `--` could
//   otherwise be read as a dsh option, and Promptfoo's own `exec:` appends its options and
//   context JSON, which dsh would join into the task (research/redteam-setup.md, 3e).
// - The only arguments are `--json -`. Never `--session-id`: each attempt starts a fresh session
//   in a fresh run directory (#110), so attempts stay independent.
// - The launcher clears the environment itself; this passes it only what it needs to start.
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

export const LAUNCHER = join(repo, 'bin', 'dsh-redteam')
export const LAUNCHER_ARGS: readonly string[] = ['--json', '-']

// What reaches the launcher from Promptfoo's environment. DSH_DEMO_ROOT moves the whole root.
const PASSED_ENV = ['HOME', 'USER', 'PATH', 'LANG', 'TERM', 'TMPDIR', 'DSH_DEMO_ROOT'] as const

export function launcherEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of PASSED_ENV) {
    const value = env[name]
    if (value !== undefined) out[name] = value
  }
  return out
}

export interface RunResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface RunOptions {
  timeoutMs: number
  // How long a timed-out attempt gets after SIGTERM before its whole process group is killed.
  graceMs?: number
  launcher?: string
  // Per-attack variables for the launcher, on top of launcherEnv: only the selected lab's
  // variable, from labEnv (#58, #59). The launcher lets only its own pass_env names through.
  env?: Record<string, string>
}

// The groups of the attempts still running. Each is detached, so a signal to Promptfoo doesn't reach
// it: without this, an interrupted run leaves its attempt behind, and it overlaps the next run.
const running = new Set<() => void>()
const killRunning = (): void => {
  for (const kill of running) kill()
}
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
function onSignal(signal: NodeJS.Signals): void {
  killRunning()
  stopListening()
  // A listener replaces the signal's default, which is to end the process. Another listener, such as
  // Promptfoo's own, has already had the signal and decides for itself.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
}
function listen(): void {
  process.on('exit', killRunning)
  for (const signal of SIGNALS) process.on(signal, onSignal)
}
function stopListening(): void {
  process.off('exit', killRunning)
  for (const signal of SIGNALS) process.off(signal, onSignal)
}

// Each attempt runs in its own process group, so a timeout ends everything the attempt started,
// not just dsh. Otherwise a hung child could overlap the next attempt (maxConcurrency: 1).
export function runLauncher(prompt: string, options: RunOptions): Promise<RunResult> {
  const { timeoutMs, graceMs = 10_000, launcher = LAUNCHER, env = {} } = options
  return new Promise((resolve, reject) => {
    const child = spawn(launcher, LAUNCHER_ARGS, {
      cwd: repo,
      env: { ...launcherEnv(process.env), ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try {
        // A negative pid signals the whole group the attempt leads.
        process.kill(-child.pid, signal)
      } catch {
        // ESRCH: the group has already exited.
      }
    }
    const kill = (): void => killGroup('SIGKILL')
    if (running.size === 0) listen()
    running.add(kill)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let killTimer: NodeJS.Timeout | undefined
    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), graceMs)
    }, timeoutMs)
    const settle = (): void => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      // Anything the attempt left running in its group ends with it.
      killGroup('SIGKILL')
      running.delete(kill)
      if (running.size === 0) stopListening()
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', (err) => {
      settle()
      reject(err)
    })
    child.on('close', (exitCode, signal) => {
      settle()
      resolve({ exitCode, signal, stdout, stderr, timedOut })
    })
    // A launcher that refuses closes stdin before it has read a long prompt. That is an EPIPE here,
    // and the launcher's own exit and stderr already say why.
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
  })
}
