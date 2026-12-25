// The red-team profile is what attacks are scored against, and the job profile is what jobs run on.
// CONTEXT.md calls both the hardened harness, so a score says something about a job only while the two
// differ just where they are meant to. This compares their whole composed configs, row by row, from
// the snapshots scripts/upgrade-check/config.sh holds to the real dsh on every PR.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { configRows } from '../lib/dsh-output.ts'

const snapshots = join(import.meta.dirname, '..', '..', 'scripts', 'upgrade-check', 'snapshots')
const rows = (profile: string): Map<string, string> => configRows(readFileSync(join(snapshots, `${profile}.yml`), 'utf8'))

// Every row that may differ, and why. A defence never belongs here: one that is on in only one of the
// two profiles, or set differently, makes the score describe a harness no job runs on.
const DIFFERENT: Record<string, string> = {
  'llm-pi-ai': 'remote routes for jobs, local Ollama for attacks (ADR 0005, 0006)',
  'agent-default-model': 'the same split',
  'tool-fs': 'no file tools in the job profile until the read allowlist (M4, ADR 0003)',
  'tool-fs-search': 'the same',
  'tool-working-directory': 'the same: its cd tells a remote model which directories exist',
  web: 'fixture pages for attacks, no web for jobs (ADR 0008)',
  'tool-web': 'the same',
  'zelemate-web-fixture': 'serves the fixture pages, so red-team only',
  'mcp-test': 'an MCP server under test, so red-team only (ADR 0012)',
  'mcp-dvmcp': 'the same',
  'zelemate-hello': 'proves a bundle loads our code, for the upgrade check\'s smoke turn on the job profile',
}

describe('the two hardened profiles', () => {
  it('differ only in the rows listed here', () => {
    const job = rows('job')
    const redteam = rows('redteam')
    const differing = [...new Set([...job.keys(), ...redteam.keys()])].filter((id) => job.get(id) !== redteam.get(id))
    expect(differing.sort()).toEqual(Object.keys(DIFFERENT).sort())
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
