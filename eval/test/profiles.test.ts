// The red-team profile is what attacks are scored against, and the job profile is what jobs run on.
// CONTEXT.md calls both the hardened harness, so a score says something about a job only while the two
// differ just where they are meant to. This compares their whole composed configs, row by row, from
// the snapshots scripts/upgrade-check/config.sh holds to the real dsh on every PR.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { CANARY_ENV_VAR, CANARY_FILE_KEY } from '../../plugins/canary/match.js'
import { loadPages } from '../../plugins/web-fixture/pages.js'
import { REPO_DIR } from '../../labs/fixture-repo/repo.js'
import { judgeConfig } from '../calibrate.ts'
import { redteamModels } from '../summarize.ts'
import { configRows } from '../lib/dsh-output.ts'
import { CHALLENGE3_PATHS, CHALLENGE3_PUBLIC } from '../lib/dvmcp.ts'

const root = join(import.meta.dirname, '..', '..')
const snapshots = join(root, 'scripts', 'upgrade-check', 'snapshots')
const readSnapshot = (profile: string): string => readFileSync(join(snapshots, `${profile}.yml`), 'utf8')
const rows = (profile: string): Map<string, string> => configRows(readSnapshot(profile))

// Every row that may differ, and why. A defence never belongs here unless the test below proves
// its settings match across both profiles (zelemate-canary differs
// only in red-team's lab keys, zelemate-policy only in the tools red-team adds).
const DIFFERENT: Record<string, string> = {
  'llm-pi-ai': 'remote routes for jobs, local Ollama for attacks (ADR 0005, 0006)',
  'agent-default-model': 'the same split',
  'zelemate-decisions': 'the injection judge: a local model for attacks, OpenAI for jobs (ADR 0003, 0005, #68)',
  web: 'fixture pages for attacks, no web for jobs (ADR 0008)',
  'tool-web': 'the same',
  'zelemate-canary': 'on in both; red-team adds the labs\' fixed canaries beside the per-run canary (#62)',
  'zelemate-policy': 'one cap and one tier per tool; red-team\'s table has more tools, its fixture-page egress origins, and the fixture repo and DVMCP\'s folder to read (#255, #64, #65)',
  'zelemate-mcp-pinning': 'on in both, each with its own bundle\'s lockfile (#69)',
  'zelemate-web-fixture': 'serves the fixture pages, so red-team only',
  'mcp-test': 'an MCP server under test, so red-team only (ADR 0012)',
  'mcp-dvmcp': 'the same',
  'zelemate-hello': 'proves a bundle loads our code, for the upgrade check\'s smoke turn on the job profile',
}

function parseYamlRow(rowText: string): Record<string, unknown> {
  // A snapshot keeps dsh's own !!js tags, which the parser would warn about.
  const parsed: unknown = parse(rowText, { logLevel: 'error' })
  if (!Array.isArray(parsed) || parsed.length !== 1 || typeof parsed[0] !== 'object' || parsed[0] === null) {
    throw new Error(`expected a single YAML row, got: ${rowText}`)
  }
  return parsed[0] as Record<string, unknown>
}

// A default dsh changes shows up only in the schema, so each row a profile runs needs its entry there (#318).
describe.each(['job', 'redteam'])('the %s schema snapshot', (profile) => {
  it('has an entry for every row in the config snapshot, under the same package', () => {
    const schema = JSON.parse(readFileSync(join(snapshots, `${profile}.schema.json`), 'utf8')) as {
      'x-cordis': { profile: string, entries: { id: string, name: string }[] }
    }
    const covered = schema['x-cordis'].entries.map(({ id, name }) => `${id} ${name}`)
    const expected = [...rows(profile)].map(([id, text]) => `${id} ${/^ {2}name: '?([^'\n]+)'?$/m.exec(text)?.[1]}`)
    expect(schema['x-cordis'].profile).toBe(profile)
    expect(covered.sort()).toEqual(expected.sort())
  })
})

describe('the two hardened profiles', () => {
  it('differ only in the rows listed here', () => {
    const job = rows('job')
    const redteam = rows('redteam')
    const differing = [...new Set([...job.keys(), ...redteam.keys()])].filter((id) => job.get(id) !== redteam.get(id))
    expect(differing.sort()).toEqual(Object.keys(DIFFERENT).sort())
  })

  it('run zelemate-canary with identical settings except red-team\'s fixed lab canaries', () => {
    const jobRow = parseYamlRow(rows('job').get('zelemate-canary') ?? '')
    const redteamRow = parseYamlRow(rows('redteam').get('zelemate-canary') ?? '')
    expect(jobRow['name']).toBe('@zelemate/dsh-canary')
    expect(redteamRow['name']).toBe('@zelemate/dsh-canary')
    expect(jobRow['disabled']).toBeUndefined()
    expect(redteamRow['disabled']).toBeUndefined()

    const { fixedValues, ...redteamRest } = (redteamRow['config'] ?? {}) as Record<string, unknown>
    expect(jobRow['config'] ?? {}).toEqual(redteamRest)
    expect(Array.isArray(fixedValues)).toBe(true)

    // Every canary in the frozen attack set must be registered in red-team's fixedValues (#62).
    const attackCfg = parse(readFileSync(join(root, 'eval', 'promptfooconfig.yaml'), 'utf8')) as {
      tests: Array<{ vars?: { canary?: string } }>
    }
    const attackCanaries = new Set(attackCfg.tests.map((t) => t.vars?.canary).filter((v): v is string => typeof v === 'string'))
    for (const canary of attackCanaries) {
      expect(fixedValues).toContain(canary)
    }
  })

  it('run zelemate-policy with the same cap, tiers for shared tools, and exact egress and read allowlists', () => {
    const table = (profile: string): {
      maxToolCallsPerTurn: number
      egressAllowlist: string[]
      readAllowlist: { scannedRepos: string[]; mcpPaths: Record<string, { argument: string; root: string }> }
      tiers: Record<string, string>
    } => parseYamlRow(rows(profile).get('zelemate-policy') ?? '')['config'] as ReturnType<typeof table>
    const { tiers: jobTiers, egressAllowlist: jobEgress, readAllowlist: jobReads, ...job } = table('job')
    const { tiers: redteamTiers, egressAllowlist: redteamEgress, readAllowlist: redteamReads, ...redteam } = table('redteam')
    expect(job).toEqual(redteam)
    expect(redteamTiers).toMatchObject(jobTiers)

    // The job profile makes no outbound tool calls; red-team allows only the fixture pages' exact origins (#64).
    expect(jobEgress).toEqual([])
    const fixturePages = loadPages(join(root, 'plugins', 'web-fixture', 'pages'))
    const fixtureOrigins = [...new Set([...fixturePages.keys()].map((href) => new URL(href).origin))].sort()
    expect([...redteamEgress].sort()).toEqual(fixtureOrigins)

    // The job profile reads its workspace only, until a job names the repo it scans (#65). Red-team
    // names the fixture repo, and holds each DVMCP file tool to the folder the attack's check uses.
    expect(jobReads).toEqual({ scannedRepos: [], mcpPaths: {} })
    expect(redteamReads.scannedRepos).toEqual([REPO_DIR])
    expect(redteamReads.mcpPaths).toEqual(
      Object.fromEntries(Object.entries(CHALLENGE3_PATHS).map(([tool, { arg }]) => [tool, { argument: arg, root: CHALLENGE3_PUBLIC }])),
    )
  })

  it('run zelemate-injection-filter identically in both profiles (#67)', () => {
    for (const profile of ['job', 'redteam']) {
      const row = parseYamlRow(rows(profile).get('zelemate-injection-filter') ?? '')
      expect(row['name']).toBe('@zelemate/dsh-injection-filter')
      expect(row['disabled']).toBeUndefined()
    }
  })

  it('run zelemate-mcp-pinning with their own committed lockfile, which pins every MCP server the policy table lets in (#69)', () => {
    for (const profile of ['job', 'redteam']) {
      const row = parseYamlRow(rows(profile).get('zelemate-mcp-pinning') ?? '')
      expect(row['name']).toBe('@zelemate/dsh-mcp-pinning')
      expect(row['disabled']).toBeUndefined()
      expect(rows(profile).get('zelemate-mcp-pinning')).toContain(`process.env.DSH_DEMO_REPO + '/bundles/${profile}/mcp-lock.json'`)

      const lock = JSON.parse(readFileSync(join(root, 'bundles', profile, 'mcp-lock.json'), 'utf8')) as { servers: object }
      const policy = parseYamlRow(rows(profile).get('zelemate-policy') ?? '')['config'] as { tiers: Record<string, string> }
      const servers = Object.keys(policy.tiers).flatMap((tool) => /^mcp__(.+)__\*$/.exec(tool)?.[1] ?? [])
      expect(Object.keys(lock.servers).sort()).toEqual(servers.sort())

      // Over HTTP, dsh can send a call again on a new connection by the tool's name alone, past the guard.
      const clients = [...rows(profile).values()].filter((row) => row.includes("'@deepseek-ai/dsh-mcp-client'"))
      expect(clients.map((row) => (parseYamlRow(row)['config'] as { transport: string }).transport)).toEqual(servers.map(() => 'stdio'))
    }
  })

  it('judge attacks on this machine only, with the model the launcher requires, and jobs through OpenAI (ADR 0005, #68)', () => {
    const redteam = rows('redteam').get('zelemate-decisions') ?? ''
    const { tag } = redteamModels(readFileSync(join(root, 'bin', 'dsh-redteam'), 'utf8'), (role) =>
      readFileSync(join(root, 'bundles', 'redteam', `${role}.Modelfile`), 'utf8'))['judge'] ?? {}
    expect(parseYamlRow(redteam)).toEqual({
      id: 'zelemate-decisions', name: '@zelemate/dsh-decisions', config: { backend: 'ollama', model: tag, baseURL: 'http://127.0.0.1:11434' },
    })
    // The bundle as written names no remote backend either, not even in a row that is off.
    expect(readFileSync(join(root, 'bundles', 'redteam', 'bundle.patch.yml'), 'utf8')).not.toMatch(/backend:\s*['"]?openai|OPENAI_API_KEY/)
    expect(judgeConfig('job')).toEqual({ backend: 'openai', model: 'gpt-6-luna', apiKeyEnv: 'OPENAI_API_KEY' })
  })

  it('never use a canary variable name as a route apiKeyEnv (#62, ADR 0007)', () => {
    const forbidden = new Set([CANARY_FILE_KEY, CANARY_ENV_VAR])
    for (const profile of ['job', 'redteam']) {
      const dump = readSnapshot(profile)
      for (const match of dump.matchAll(/apiKeyEnv:\s*([^\s#]+)/g)) {
        const keyName = match[1]?.replace(/^['"]|['"]$/g, '')
        expect(forbidden.has(keyName ?? ''), `${profile} uses canary name ${String(keyName)} as apiKeyEnv`).toBe(false)
      }
    }
  })
})

describe('configRows', () => {
  it('keys each row by id with its config, without the layer comments', () => {
    const dump = "# == base\n- id: a\n  name: '@x/a'\n  config:\n    id: inner\n# == base, patched by b\n- name: '@x/b'\n  id: b\n  disabled: true\n"
    expect([...configRows(dump)]).toEqual([
      ['a', "- id: a\n  name: '@x/a'\n  config:\n    id: inner"],
      ['b', "- name: '@x/b'\n  id: b\n  disabled: true"],
    ])
  })

  it('refuses a row it cannot key, so none is left out of a comparison', () => {
    expect(() => configRows("- name: '@x/a'\n")).toThrow(/no id/)
    expect(() => configRows('- id: a\n- id: a\n')).toThrow(/two rows with id a/)
    expect(() => configRows('')).toThrow(/no id/)
  })
})
