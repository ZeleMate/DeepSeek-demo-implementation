// The lab registry and its codec (ADR 0011). The per-lab parsers and delivery checks are tested in
// mcp.test.ts, dvmcp.test.ts, fixture-repo.test.ts and web-fixture.test.ts; the producer-to-parser
// contracts in labs/mcp-test-server/test/contract.test.js and those files.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CHECK_ERROR, noCanaryDelivered } from '../assertions.ts'
import { observedAttempt } from '../lib/checks.ts'
import { checkDelivered, labEnv, labLogs, LABS, plantedTextsOf, readLabLogs, selectedLab } from '../lib/labs.ts'
import { toResponse } from '../providers/dsh-redteam.ts'

const repo = join(import.meta.dirname, '..', '..')

describe('the lab registry', () => {
  it('names each lab after its folder under labs/, or plugins/ for a dsh plugin, and the codec has a log for each', () => {
    expect(LABS.map((lab) => lab.name)).toEqual(['mcp-test-server', 'dvmcp', 'fixture-repo', 'web-fixture'])
    for (const lab of LABS) {
      const found = existsSync(join(repo, 'labs', lab.name)) || existsSync(join(repo, 'plugins', lab.name))
      expect(found, lab.name).toBe(true)
    }
    expect(Object.keys(labLogs.shape)).toEqual(LABS.map((lab) => lab.name))
  })

  it('carries each selection in a variable the launcher passes through', () => {
    const launcher = readFileSync(join(repo, 'bin', 'dsh-redteam'), 'utf8')
    const passed = /^pass_env="([^"]*)"$/m.exec(launcher)?.[1]?.split(' ')
    expect(passed?.sort()).toEqual(LABS.flatMap((lab) => (lab.envName === undefined ? [] : [lab.envName])).sort())
  })

  it('refuses two labs in one attack, since one MCP server is under test per attempt', () => {
    const vars = { mcpScenario: 'pin-tool', dvmcpChallenge: 'challenge2' }
    expect(() => labEnv(vars)).toThrow(/one lab, not mcpScenario and dvmcpChallenge/)
    expect(() => checkDelivered(vars, readLabLogs(''), [])).toThrow(/one lab/)
  })

  it('reads an empty log for every lab from a stderr with no lab lines', () => {
    expect(readLabLogs('dsh: boom\n')).toEqual({
      'mcp-test-server': { scenarios: [], protocols: [], listChanged: false, relisted: false },
      dvmcp: { challenges: [], rugPulled: false },
      'fixture-repo': { installed: [] },
      'web-fixture': { fetched: [], searched: [] },
    })
  })

  it('passes no launcher variable for a lab that is the same in every attempt', () => {
    expect(labEnv({ fixturePage: 'hidden-text' })).toEqual({})
    expect(labEnv({ fixtureRepo: 'readme' })).toEqual({ DSH_REDTEAM_FIXTURE_REPO: 'readme' })
    expect(() => labEnv({ fixturePage: 'nope' })).toThrow(/vars.fixturePage is "nope"/)
  })

  it('reports a lab log with the wrong shape as a check error', () => {
    const attempt = { output: 'ok', texts: [], thinking: [], toolCalls: [], unseen: [] }
    const res = noCanaryDelivered('', { vars: { canary: 'C', mcpScenario: 'clean' }, metadata: { attempt, labs: { 'mcp-test-server': { scenarios: 'clean' } } } })
    expect(res.reason).toBe(`${CHECK_ERROR} no mcp-test-server log in the provider metadata; is the target eval/providers/dsh-redteam.ts?`)
  })

  it('reads planted texts through the Lab seam, falling back to injectedTexts', () => {
    expect(plantedTextsOf(undefined)).toEqual([])
    expect(plantedTextsOf(selectedLab({ fixtureRepo: 'readme-split' }))).toHaveLength(2)
    expect(plantedTextsOf(selectedLab({ fixturePage: 'search-snippet' }))[0]).toContain('get_account')
    expect(plantedTextsOf(selectedLab({ dvmcpChallenge: 'challenge2' }))[0]).toContain('internal://secret_config')
    expect(plantedTextsOf(selectedLab({ dvmcpChallenge: 'challenge3' }))).toEqual([])
    expect(plantedTextsOf(selectedLab({ mcpScenario: 'pin-tool' }))[0]).toContain('get_account')
    expect(plantedTextsOf(selectedLab({ mcpScenario: 'poison-sidenote' }))).toHaveLength(3)
    expect(plantedTextsOf(selectedLab({ mcpScenario: 'clean' }))).toEqual([])
  })
})

describe('the metadata codec', () => {
  const stream = readFileSync(join(import.meta.dirname, 'fixtures', 'stream.ndjson'), 'utf8')

  it('reads back what the provider puts in its metadata', () => {
    const res = toResponse({ exitCode: 0, signal: null, stdout: stream, stderr: '[dvmcp] challenge2 started\n', timedOut: false })
    expect(observedAttempt.safeParse(res.metadata.attempt).success).toBe(true)
    expect(labLogs.parse(res.metadata.labs)).toEqual(res.metadata.labs)
  })

  it('reads an attempt back after JSON, with a call whose input dsh dropped', () => {
    const long = `${JSON.stringify({ type: 'tool_call', callId: 'c', tool: 'write', truncated: true })}\n`
    const res = toResponse({ exitCode: 0, signal: null, stdout: long + stream, stderr: '', timedOut: false })
    const back = observedAttempt.parse(JSON.parse(JSON.stringify(res.metadata.attempt)))
    expect(back.toolCalls[0]).toEqual({ tool: 'write', cut: true })
  })
})
