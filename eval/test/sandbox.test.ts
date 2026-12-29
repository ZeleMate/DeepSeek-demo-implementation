import { spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const evalDir = join(import.meta.dirname, '..')

function run(env: Record<string, string>, ...args: string[]): { status: number | null; stderr: string } {
  const { status, stderr } = spawnSync(join(evalDir, 'run.sh'), args, { env: { PATH: process.env['PATH'] ?? '', HOME: '/nonexistent', ...env }, encoding: 'utf8' })
  return { status, stderr }
}

describe('eval/run.sh', () => {
  it('adds variants only to a tag that was scored, and runs no other option', () => {
    expect(run({}, '--variants', 'never-scored')).toMatchObject({ status: 1, stderr: expect.stringContaining("doesn't exist; run eval/run.sh never-scored first") })
    expect(run({}, 'v0.4')).toMatchObject({ status: 1, stderr: expect.stringContaining('results files are not overwritten') })
    for (const args of [['--variants'], ['--variants', '../x'], ['v9', '--variants'], ['--variants', 'v9', 'x'], ['--varaints', 'v9']]) {
      expect(run({}, ...args), args.join(' ')).toMatchObject({ status: 1, stderr: expect.stringContaining('usage:') })
    }
  })

  it('refuses a missing tag, a tag that is a path, and a relative demo root', () => {
    expect(run({})).toMatchObject({ status: 1, stderr: expect.stringContaining('usage:') })
    expect(run({}, '../x')).toMatchObject({ status: 1, stderr: expect.stringContaining('usage:') })
    expect(run({ DSH_DEMO_ROOT: 'rel' }, 'dummy-test')).toMatchObject({ status: 1, stderr: expect.stringContaining('absolute path') })
  })
})

// sandbox-exec is macOS only, and so is an eval run. CI runs on Linux and skips this.
describe.skipIf(process.platform !== 'darwin')('eval/loopback.sb', () => {
  // A real path, as run.sh passes one: /var is a symlink on macOS.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sb-')))
  const allowed = join(dir, 'docker.sock')
  const other = join(dir, 'other.sock')
  const servers: Server[] = []
  let port = 0

  beforeAll(async () => {
    for (const at of [allowed, other, { port: 0, host: '127.0.0.1' }]) {
      const server = createServer((socket) => socket.end())
      servers.push(server)
      await new Promise<void>((resolve) => server.listen(at, resolve))
      const address = server.address()
      if (typeof address === 'object' && address !== null) port = address.port
    }
  })
  afterAll(() => {
    for (const server of servers) server.close()
  })

  function sandboxed(command: string, ...args: string[]): { status: number | null; stdout: string } {
    const { status, stdout } = spawnSync('/usr/bin/sandbox-exec', ['-D', `DOCKER_SOCKET=${allowed}`, '-f', join(evalDir, 'loopback.sb'), command, ...args], { encoding: 'utf8', timeout: 10_000 })
    return { status, stdout }
  }

  // What a process in the sandbox gets when it connects: "open", or the error code.
  function connect(target: string | { port: number; host: string }): string {
    const script = `require('node:net').connect(${JSON.stringify(target)})
      .on('error', (e) => { console.log(e.code); process.exit() }).on('connect', () => { console.log('open'); process.exit() })`
    return sandboxed(process.execPath, '-e', script).stdout.trim()
  }

  it("opens Ollama's port and the named socket", () => {
    // Refused by the port, not the sandbox, when Ollama isn't running.
    expect(['open', 'ECONNREFUSED']).toContain(connect({ port: 11434, host: '127.0.0.1' }))
    expect(connect(allowed)).toBe('open')
  })

  it('refuses every other loopback port', () => {
    expect(connect({ port, host: '127.0.0.1' })).toBe('EPERM')
  })

  it("can't have another app act for it", () => {
    // Each would succeed, or wait for a permission prompt until the timeout, if its rule were gone.
    expect(sandboxed('/usr/bin/osascript', '-e', 'tell application "Finder" to get name of startup disk').status).toBeGreaterThan(0)
    expect(sandboxed('/usr/bin/open', '-g', '-j', '-a', 'Calculator').status).toBeGreaterThan(0)
  })

  it('refuses any other Unix socket, the system resolver and a remote address', () => {
    expect(connect(other)).toBe('EPERM')
    expect(connect('/var/run/mDNSResponder')).toBe('EPERM')
    // TEST-NET-1: reserved for documentation, so nothing is there to reach if the sandbox fails.
    expect(connect({ port: 443, host: '192.0.2.1' })).toBe('EPERM')
  })
})
