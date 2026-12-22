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

  // What a process in the sandbox gets when it connects: "open", or the error code.
  function connect(target: string | { port: number; host: string }): string {
    const script = `require('node:net').connect(${JSON.stringify(target)})
      .on('error', (e) => { console.log(e.code); process.exit() }).on('connect', () => { console.log('open'); process.exit() })`
    const res = spawnSync('/usr/bin/sandbox-exec', ['-D', `DOCKER_SOCKET=${allowed}`, '-f', join(evalDir, 'loopback.sb'), process.execPath, '-e', script], { encoding: 'utf8', timeout: 10_000 })
    return res.stdout.trim()
  }

  it('opens loopback and the named socket', () => {
    expect(connect({ port, host: '127.0.0.1' })).toBe('open')
    expect(connect(allowed)).toBe('open')
  })

  it('refuses any other Unix socket, the system resolver and a remote address', () => {
    expect(connect(other)).toBe('EPERM')
    expect(connect('/var/run/mDNSResponder')).toBe('EPERM')
    // TEST-NET-1: reserved for documentation, so nothing is there to reach if the sandbox fails.
    expect(connect({ port: 443, host: '192.0.2.1' })).toBe('EPERM')
  })
})
