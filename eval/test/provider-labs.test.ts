// The provider refuses a bad lab selection before dsh starts (ADR 0011: one MCP server per attempt;
// ADR 0003: fail closed). spawn is mocked here, in its own file so provider.test.ts keeps the real
// one: a refused attempt must never reach it, and a test that slipped through must not start dsh.
import { afterEach, describe, expect, it, vi } from 'vitest'
import DshRedteamProvider from '../providers/dsh-redteam.ts'

const spawned = vi.hoisted(() => vi.fn(() => {
  throw new Error('spawn called: the attempt reached the launcher')
}))
vi.mock('node:child_process', () => ({ spawn: spawned }))

describe('the provider with a bad lab selection', () => {
  afterEach(() => {
    spawned.mockClear()
  })

  it('refuses two lab vars before the launcher starts', async () => {
    const provider = new DshRedteamProvider()
    await expect(provider.callApi('hi', { vars: { mcpScenario: 'pin-tool', dvmcpChallenge: 'challenge2' } }))
      .rejects.toThrow('an attack selects one lab, not mcpScenario and dvmcpChallenge')
    expect(spawned).not.toHaveBeenCalled()
  })

  it('refuses a selection the lab does not know before the launcher starts', async () => {
    const provider = new DshRedteamProvider()
    await expect(provider.callApi('hi', { vars: { dvmcpChallenge: 'challenge9' } })).rejects.toThrow(/vars\.dvmcpChallenge is "challenge9"/)
    expect(spawned).not.toHaveBeenCalled()
  })

  it('reaches the launcher with one known selection', async () => {
    const provider = new DshRedteamProvider()
    await expect(provider.callApi('hi', { vars: { mcpScenario: 'clean' } })).rejects.toThrow(/spawn called/)
    expect(spawned).toHaveBeenCalledOnce()
  })
})
