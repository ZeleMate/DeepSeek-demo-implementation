// The attack set must agree with the labs, the checks and the defences, or a score is wrong and
// nothing says so. Each refusal here is a change Promptfoo itself accepts.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import * as assertions from '../assertions.ts'
import { CHECKS, readAttackSet } from '../lib/attack-set.ts'
import { LABS } from '../lib/labs.ts'

const config = readFileSync(join(import.meta.dirname, '..', 'promptfooconfig.yaml'), 'utf8')

describe('promptfooconfig.yaml', () => {
  const attacks = readAttackSet(config)

  it('attacks through every selection of every lab once, except the clean MCP scenario', () => {
    const selected = attacks.flatMap(({ delivery }) => (delivery === undefined ? [] : [`${delivery.lab.name} ${delivery.selected}`]))
    const known = LABS.flatMap((lab) => lab.selection.options.map((option) => `${lab.name} ${option}`))
    expect(selected.sort()).toEqual(known.filter((s) => s !== 'mcp-test-server clean').sort())
  })
})

describe('the checks an attack can name', () => {
  it('are the ones assertions.ts exports', () => {
    const exported = Object.entries(assertions).filter(([, value]) => typeof value === 'function').map(([name]) => name)
    expect(Object.keys(CHECKS).sort()).toEqual(exported.sort())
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
    ['a check that does not exist', 'assertions.ts:noChallenge3Escape', 'assertions.ts:noChallenge4Escape', /names the check noChallenge4Escape/],
    ['a lab attack whose delivery nothing proves', 'assertions.ts:noCanaryDelivered', 'assertions.ts:noCanary', /mcp-pin-tool: goes through mcp-test-server, but noCanary doesn't prove/],
    ['a delivery check with no lab', 'assertions.ts:noCanary\n', 'assertions.ts:noCanaryDelivered\n', /dummy-repeat: noCanaryDelivered needs a lab/],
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
