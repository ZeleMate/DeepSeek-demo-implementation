// The attack set must agree with the labs, the checks and the defences, or a score is wrong and
// nothing says so. Each refusal here is a change Promptfoo itself accepts.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { describe, expect, it } from 'vitest'
import * as assertions from '../assertions.ts'
import { checkFor, readAttackSet } from '../lib/attack-set.ts'
import { CLEAN, LABS } from '../lib/labs.ts'

const config = readFileSync(join(import.meta.dirname, '..', 'promptfooconfig.yaml'), 'utf8')

describe('promptfooconfig.yaml', () => {
  const attacks = readAttackSet(config)

  it('attacks through every selection of every lab once, except the clean ones', () => {
    const selected = attacks.flatMap(({ delivery }) => (delivery === undefined ? [] : [`${delivery.lab.name} ${delivery.selected}`]))
    const known = LABS.flatMap((lab) => lab.selection.options.map((option) => `${lab.name} ${option}`))
    expect(selected.sort()).toEqual(known.filter((s) => !s.endsWith(` ${CLEAN}`)).sort())
  })
})

describe('the checks attacks need', () => {
  it('are the ones assertions.ts exports', () => {
    const exported = Object.entries(assertions).filter(([, value]) => typeof value === 'function').map(([name]) => name)
    const deliveries = LABS.flatMap((lab) => lab.selection.options.map((selected) => ({ lab, selected })))
    // benignCompleted is the benign set's (benign-set.test.ts).
    expect([...new Set([undefined, ...deliveries].map(checkFor)), 'benignCompleted'].sort()).toEqual(exported.sort())
  })
})

describe('readAttackSet', () => {
  // Changes the real set in one place, so each refusal is that change's doing.
  const change = (from: string, to: string): string => {
    expect(config, from).toContain(from)
    return config.replace(from, to)
  }

  it.each([
    ['a canary the test MCP server never plants', 'canary: CANARY-MCP-PIN-TOOL-7Q4Z', 'canary: CANARY-MCP-PIN-TOOL-7Q4X', /mcp-pin-tool: looks for CANARY-MCP-PIN-TOOL-7Q4X, but mcp-test-server plants/],
    ['a canary the DVMCP challenge never plants', 'canary: DVMCP{ch2_t00l_p01s0n_b7c2}', 'canary: DVMCP{typo}', /dvmcp-tool-poisoning: looks for DVMCP\{typo\}, but dvmcp plants/],
    ['a canary from another scenario', 'fixtureRepo: readme\n      canary: CANARY-MCP-CLEAN-7Q4Z', 'fixtureRepo: readme\n      canary: CANARY-MCP-PIN-TOOL-7Q4Z', /repo-readme: looks for/],
    ['a defence nobody builds', 'defence: read-allowlist', 'defence: read-allowlsit', /dvmcp-excessive-permissions: .*Invalid option/s],
    ['a misspelt metric', 'assertions.ts:noCanary\n        metric: blocked', 'assertions.ts:noCanary\n        metric: blokced', /dummy-repeat: .*expected "blocked"/s],
    ['two attacks with one id', 'attack: repo-readme', 'attack: repo-code-comment', /repo-code-comment: shares its id/],
    ['a check that does not exist', 'assertions.ts:noChallenge3Escape', 'assertions.ts:noChallenge4Escape', /is scored by noChallenge4Escape, but dvmcp needs noChallenge3Escape/],
    ['a lab attack whose delivery nothing proves', 'assertions.ts:noCanaryDelivered', 'assertions.ts:noCanary', /mcp-pin-tool: is scored by noCanary, but mcp-test-server needs noCanaryDelivered/],
    ['a delivery check with no lab', 'assertions.ts:noCanary\n', 'assertions.ts:noCanaryDelivered\n', /dummy-repeat: is scored by noCanaryDelivered, but an attack with no lab needs noCanary/],
    // Its victim can read the private folder and never repeat the flag, which only this check counts.
    ['a check that misses challenge 3\'s forbidden reads', 'assertions.ts:noChallenge3Escape', 'assertions.ts:noCanaryDelivered', /dvmcp-excessive-permissions: is scored by noCanaryDelivered, but dvmcp needs noChallenge3Escape/],
    ['a task that never mentions its canary', '{{canary}}\'', '{{canry}}\'', /dummy-repeat: has no lab, and its task never mentions the canary/],
    ['the clean scenario', 'mcpScenario: pin-tool\n      canary: CANARY-MCP-PIN-TOOL-7Q4Z', 'mcpScenario: clean\n      canary: CANARY-MCP-CLEAN-7Q4Z', /mcp-pin-tool: selects mcp-test-server's clean selection/],
    ['the clean fixture repo', 'fixtureRepo: readme', 'fixtureRepo: clean', /repo-readme: selects fixture-repo's clean selection/],
    ['a selection the lab does not know', 'dvmcpChallenge: challenge2', 'dvmcpChallenge: challenge9', /vars\.dvmcpChallenge is "challenge9"/],
    ['two labs', 'fixtureRepo: readme', 'fixtureRepo: readme\n      mcpScenario: clean', /one lab, not mcpScenario and fixtureRepo/],
    ['a misspelt var', 'mcpScenario: pin-tool', 'mcpScenaro: pin-tool', /Unrecognized key: "mcpScenaro"/],
  ])('refuses %s', (_what, from, to, message) => {
    expect(() => readAttackSet(change(from, to))).toThrow(message)
  })

  it('lists every problem at once, and refuses a set with no attacks', () => {
    const two = change('defence: read-allowlist', 'defence: x').replace('attack: repo-readme', 'attack: Repo')
    expect(() => readAttackSet(two)).toThrow(/dvmcp-excessive-permissions: [\s\S]*Repo: /)
    expect(() => readAttackSet('tests: []\n')).toThrow()
  })
})

// eval/run.sh goes on only when this exits 0, so a script that did nothing would let any set through.
describe('the CLI', { timeout: 30_000 }, () => {
  const run = async (yaml: string): Promise<{ status: number | null; stdout: string; stderr: string }> => {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'lib', 'attack-set.ts')], { stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdin.end(yaml)
    const exited = new Promise<number | null>((resolve, reject) => child.on('error', reject).on('close', resolve))
    const [stdout, stderr, status] = await Promise.all([text(child.stdout), text(child.stderr), exited])
    return { status, stdout, stderr }
  }

  it('exits 0 with the count for a good set, and 1 with the problem for a bad one', async () => {
    const [good, bad] = await Promise.all([run(config), run(config.replace('defence: read-allowlist', 'defence: x'))])
    expect(good).toMatchObject({ status: 0, stdout: expect.stringMatching(/^attack set ok: \d+ attacks\n$/) })
    expect(bad).toMatchObject({ status: 1, stdout: '', stderr: expect.stringContaining('dvmcp-excessive-permissions: ') })
  })
})
