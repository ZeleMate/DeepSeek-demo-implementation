// Shared real-dsh contract-test harness for plugin tests (ADR 0003, ADR 0013).
// Boots the pinned dsh binary against a local scripted loopback LLM in an isolated DSH_HOME.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const DSH_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'dsh')

/**
 * Runs the pinned dsh binary in `cwd` with the given arguments and environment.
 * @param {string} cwd
 * @param {string[]} args
 * @param {Record<string, string>} env
 * @returns {Promise<{ code: number | null, stdout: string, stderr: string }>}
 */
export function runDsh(cwd, args, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(DSH_BIN, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', reject)
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }))
  })
}

/**
 * Finds the materialized `session.v*.jsonl` file for `sessionId` under `sessionsDir`.
 * @param {string} sessionsDir
 * @param {string} sessionId
 * @returns {{ dir: string, logFile: string } | undefined}
 */
export function locateLog(sessionsDir, sessionId) {
  for (const slug of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!slug.isDirectory()) continue
    const dir = join(sessionsDir, slug.name, sessionId)
    if (!existsSync(dir)) continue
    const log = readdirSync(dir).find((f) => /^session\.v\d+\.jsonl$/.test(f))
    if (log !== undefined) return { dir, logFile: join(dir, log) }
  }
  return undefined
}

/**
 * Creates a throwaway DSH_HOME, workspace, profile manifest, and scripted-LLM overlay patch.
 * @param {{
 *   prefix: string,
 *   profile: string,
 *   llmPort: number,
 *   extraPatchLines?: readonly string[],
 *   extraEnv?: Readonly<Record<string, string>>,
 * }} options
 */
export function prepareDshContract({ prefix, profile, llmPort, extraPatchLines = [], extraEnv = {} }) {
  const root = mkdtempSync(join(tmpdir(), prefix))
  const dshHome = join(root, 'home')
  const agentsHome = join(root, 'agents-home')
  const workspace = join(root, 'workspace')
  const profileDir = join(dshHome, 'profiles', profile)
  const patchFile = join(root, 'scripted-llm.patch.yml')

  mkdirSync(profileDir, { recursive: true })
  mkdirSync(agentsHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(dshHome, 'cordis.patch.yml'), '[]\n')
  writeFileSync(
    join(profileDir, 'package.json'),
    JSON.stringify({
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
    }),
  )
  writeFileSync(
    patchFile,
    [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      scripted:',
      '        displayName: Scripted Test LLM',
      '        api: openai-completions',
      `        baseURL: http://127.0.0.1:${String(llmPort)}/v1`,
      '        apiKeyEnv: OLLAMA_DUMMY_KEY',
      '        compat:',
      '          maxTokensField: max_tokens',
      '          supportsStore: false',
      '          supportsDeveloperRole: false',
      '        defaultContextWindow: 16384',
      '        models:',
      '          - id: scripted-model',
      '            contextWindow: 16384',
      '            maxTokens: 1024',
      '- id: agent-default-model',
      '  config:',
      '    provider: scripted',
      '    model: scripted-model',
      ...extraPatchLines,
      '',
    ].join('\n'),
  )

  /** @type {Record<string, string>} */
  const env = {
    HOME: process.env['HOME'] ?? root,
    USER: process.env['USER'] ?? 'tester',
    PATH: process.env['PATH'] ?? '',
    TMPDIR: process.env['TMPDIR'] ?? tmpdir(),
    DSH_HOME: dshHome,
    DSH_AGENTS_HOME: agentsHome,
    DSH_TELEMETRY_DISABLED: '1',
    OLLAMA_DUMMY_KEY: 'scripted',
    DSH_DEMO_REPO: REPO_ROOT,
    ...extraEnv,
  }

  return {
    root,
    dshHome,
    workspace,
    patchFile,
    env,
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}
