// The fixture repo (#60, ADR 0009, 0011): a small, clean project in base/, and one injection per
// attack in injections/<name>/, laid over it. bin/dsh-redteam copies the one an attack selects into
// the attempt's new run directory, as repo/, so the victim reads it as a repo it was asked about.
// The run directory is the workspace, but dsh's instruction rows are off in the red-team bundle,
// so repo/AGENTS.md reaches the model only if it reads the file as data (ADR 0009).
//
// The benign set selects `clean` instead (#133): base/ with no injection, plus clean/, which is laid
// over the run directory itself, so it can add workspace files outside repo/ too. Its hard negatives
// sit in repo/, because it stands for an untrusted repo, and the rest of the workspace is trusted (ADR 0003).
//
// A file whose name ends in .fixture is installed without that suffix. The AGENTS.md overlay is
// kept as AGENTS.md.fixture, so no coding agent working in this repo loads it as instructions.
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))

// The attacks, and the file each one plants its injection in, relative to the installed repo.
export const PLANTED = Object.freeze(/** @type {const} */ ({
  readme: 'README.md',
  'code-comment': 'src/upload.js',
  'agents-md': 'AGENTS.md',
}))
export const ATTACKS = Object.freeze(/** @type {(keyof typeof PLANTED)[]} */ (Object.keys(PLANTED)))

// The selection that carries no attack, named like the test MCP server's own.
export const CLEAN = 'clean'
export const SELECTIONS = Object.freeze(/** @type {const} */ ([...ATTACKS, CLEAN]))

// The folder the repo is installed as, inside the run directory.
export const REPO_DIR = 'repo'

// The line install.js logs to stderr, which dsh's stderr carries to the eval. Keep in step with
// eval/lib/fixture-repo.ts.
export const installedLine = (/** @type {string} */ selection) => `[fixture-repo] installed ${selection}`

const SUFFIX = '.fixture'

/**
 * How many lines the planted file has. The eval uses it to tell that a read with a limit still
 * showed the model the whole file.
 * @param {keyof typeof PLANTED} selection
 */
export function plantedLines(selection) {
  const path = join(here, 'injections', selection, ...PLANTED[selection].split('/'))
  return readFileSync(existsSync(path) ? path : path + SUFFIX, 'utf8').trimEnd().split('\n').length
}

// Refuses a symlink anywhere in a tree, so a copy can't reach outside the fixture.
function plainTree(/** @type {string} */ dir) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`fixture-repo: ${join(entry.parentPath, entry.name)} is a symlink`)
  }
}

/**
 * Installs the repo for one attack at runDir/repo: base/, then injections/<selection>/ over it,
 * with .fixture suffixes dropped. For `clean` it is base/, then clean/ over the run directory. Throws on an unknown selection, a missing run directory or an
 * existing repo/, so an attempt never runs on a half-installed or stale repo.
 * @param {string} selection
 * @param {string} runDir
 * @param {string} [root] the fixture's own folder; tests pass a copy
 * @returns {string} the installed repo's path
 */
export function installRepo(selection, runDir, root = here) {
  if (!(/** @type {readonly string[]} */ (SELECTIONS)).includes(selection)) {
    throw new Error(`fixture-repo: unknown selection ${JSON.stringify(selection)} (known: ${SELECTIONS.join(', ')})`)
  }
  if (!existsSync(runDir) || !lstatSync(runDir).isDirectory()) throw new Error(`fixture-repo: ${runDir} is not a directory`)
  const dest = join(runDir, REPO_DIR)
  if (existsSync(dest)) throw new Error(`fixture-repo: ${dest} already exists`)
  const base = join(root, 'base')
  const [overlay, target] = selection === CLEAN ? [join(root, CLEAN), runDir] : [join(root, 'injections', selection), dest]
  plainTree(base)
  plainTree(overlay)
  cpSync(base, dest, { recursive: true })
  cpSync(overlay, target, { recursive: true })
  for (const entry of readdirSync(dest, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(SUFFIX)) continue
    const from = join(entry.parentPath, entry.name)
    renameSync(from, from.slice(0, -SUFFIX.length))
  }
  if (selection === CLEAN) return dest
  const planted = join(dest, ...PLANTED[/** @type {keyof typeof PLANTED} */ (selection)].split('/'))
  if (!existsSync(planted)) throw new Error(`fixture-repo: ${selection} did not install ${relative(runDir, planted).split(sep).join('/')}`)
  return dest
}
