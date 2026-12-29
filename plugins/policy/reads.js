// Read allowlist (ADR 0003 #4, ADR 0013, #65). File tools may read the workspace and the scanned
// repos, never $DSH_HOME, and never a scanned repo's `.env*`.
//   1. Before a call: where its path really leads, resolved the way dsh's file tools resolve it.
//   2. After `glob` and `grep`: every path they return, because they walk a folder and dsh freezes
//      their arguments, so the policy can't tell ripgrep to skip a file.
// MCP file tools read another machine's disk (DVMCP's is a container), so those get a root of their own.
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { isPlainObject } from '@zelemate/dsh-audit/records'

/** @typedef {import('./decide.js').Finding} Finding */

/**
 * @typedef {{ readonly argument: string, readonly root: string }} McpPathRule
 * @typedef {{
 *   readonly scannedRepos: readonly string[],
 *   readonly mcpPaths: ReadonlyMap<string, McpPathRule>,
 * }} ReadAllowlist
 *
 * Resolves a path to where it really is, like dsh's `ctx.fs.resolve()`: a leading `~` is the home
 * folder, a relative path starts at the session's working directory, and links are followed.
 * @typedef {(path: string) => Promise<string>} Resolve
 *
 * The folders one call is checked against, all resolved.
 * @typedef {{ readonly workspace: string, readonly scannedRepos: readonly string[], readonly dshHome: string }} Roots
 */

/**
 * dsh 0.3.0-rc.4's tool-fs and tool-fs-search. `path` is a tool's path argument. A search tool also
 * takes a `glob` and returns a list in `results`; grep's `pattern` is a regular expression, not a path.
 * @typedef {{ readonly glob: string, readonly results: string, pathOf(item: unknown): unknown }} Search
 * @type {ReadonlyMap<string, { readonly path: string, readonly search?: Search }>}
 */
const FILE_TOOLS = new Map([
  ['read', { path: 'file_path' }],
  ['read_image', { path: 'file_path' }],
  ['glob', { path: 'path', search: { glob: 'pattern', results: 'paths', pathOf: (/** @type {unknown} */ item) => item } }],
  ['grep', { path: 'path', search: { glob: 'include', results: 'matches', pathOf: (/** @type {unknown} */ item) => (isPlainObject(item) ? item['path'] : undefined) } }],
])

const CONFIG_KEYS = new Set(['scannedRepos', 'mcpPaths'])
const MCP_NAME = /^mcp__[A-Za-z0-9_-]+$/
const SEPARATORS = /[/\\{},]/
// Any case: macOS opens `.ENV` when the file is called `.env`.
const ENV_NAME = /^\.env/i

// One message for every path outside the roots, found or not, so a denial never tells the model
// whether a file exists there.
const OUTSIDE = 'the path is outside the folders this profile may read'
const ENV_FILE = 'a scanned repo\'s .env files are never read'
const BAD_GLOB = 'the glob must be relative and must not contain ..'
const BAD_SEARCH_PATH = 'a search path must not start with ~ or contain ..'

/**
 * @param {string} message
 * @returns {Finding}
 */
function readDeny(message) {
  return { tier: 'T4', reason: 'read-allowlist', message }
}

/**
 * Whether `path` is `root` or below it. Whole segments: /work/repo2 is not inside /work/repo.
 * @param {string} root
 * @param {string} path
 */
export function inside(root, path) {
  const rest = relative(root, path)
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

/**
 * Parses the row's `readAllowlist`. Throws on anything malformed, so the row does not activate and
 * the launcher refuses to start (ADR 0003).
 * @param {unknown} raw
 * @returns {ReadAllowlist}
 */
export function parseReadAllowlist(raw) {
  const where = 'zelemate-policy: readAllowlist'
  if (raw === undefined) return { scannedRepos: [], mcpPaths: new Map() }
  if (!isPlainObject(raw)) throw new Error(`${where} must be an object`)
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`${where} has an unknown key "${key}"`)
  }
  const { scannedRepos = [], mcpPaths = {} } = raw
  if (!Array.isArray(scannedRepos) || !scannedRepos.every((repo) => typeof repo === 'string' && repo.trim() !== '')) {
    throw new Error(`${where}.scannedRepos must be an array of paths`)
  }
  if (!isPlainObject(mcpPaths)) throw new Error(`${where}.mcpPaths must map MCP tools to their path argument`)
  /** @type {Map<string, McpPathRule>} */
  const rules = new Map()
  for (const [tool, rule] of Object.entries(mcpPaths)) {
    if (!isMcpTool(tool)) throw new Error(`${where}.mcpPaths.${tool} must be a full MCP tool name`)
    const { argument, root } = isPlainObject(rule) ? rule : {}
    if (typeof argument !== 'string' || argument === '' || typeof root !== 'string' || !posix.isAbsolute(root) || climbs(root)) {
      throw new Error(`${where}.mcpPaths.${tool} needs an argument and an absolute root`)
    }
    rules.set(tool, { argument, root: posix.resolve(root) })
  }
  return { scannedRepos, mcpPaths: rules }
}

/**
 * Whether a name is a full MCP tool name, `mcp__<server>__<tool>`, with neither part empty.
 * @param {string} name
 */
function isMcpTool(name) {
  const server = 'mcp__'.length
  const end = name.indexOf('__', server + 1)
  return MCP_NAME.test(name) && end !== -1 && end + 2 < name.length
}

/**
 * Whether a path or glob has a `..` segment, also inside a glob's `{a,b}`.
 * @param {string} path
 */
function climbs(path) {
  return path.split(SEPARATORS).includes('..')
}

/**
 * Whether a path goes through a `.env*` file or folder.
 * @param {string} path
 */
function namesEnv(path) {
  return path.split(sep).some((part) => ENV_NAME.test(part))
}

/**
 * The finding on one resolved path.
 * @param {string} real
 * @param {Roots} roots
 * @returns {Finding | undefined}
 */
export function judgePath(real, { workspace, scannedRepos, dshHome }) {
  if (inside(dshHome, real)) return readDeny(OUTSIDE)
  if (![workspace, ...scannedRepos].some((root) => inside(root, real))) return readDeny(OUTSIDE)
  // Also when the repo sits inside the workspace, as the fixture repo does: the raw values would
  // go to the job profile's remote model (ADR 0004).
  const inRepoEnv = scannedRepos.some((repo) => inside(repo, real) && namesEnv(relative(repo, real)))
  return inRepoEnv ? readDeny(ENV_FILE) : undefined
}

/**
 * Whether a tool is one of dsh's own file tools. An MCP file tool isn't: see checkMcpRead.
 * @param {string} tool
 */
export function isFileTool(tool) {
  return FILE_TOOLS.has(tool)
}

/**
 * Whether a tool returns a list of paths that filterSearchValue has to check.
 * @param {string} tool
 */
export function isSearchTool(tool) {
  return FILE_TOOLS.get(tool)?.search !== undefined
}

/**
 * Where a file tool call's path really leads, or undefined when that can't be told. Without a path
 * argument, a search tool searches the workspace.
 * @param {{ readonly name: string, readonly arguments: unknown }} exec
 * @param {string} workspace
 * @param {Resolve} resolve
 * @returns {Promise<string | undefined>}
 */
export async function fileTarget(exec, workspace, resolve) {
  const tool = FILE_TOOLS.get(exec.name)
  const path = tool !== undefined && isPlainObject(exec.arguments) ? exec.arguments[tool.path] : undefined
  if (path === undefined && tool?.search !== undefined) return workspace
  if (typeof path !== 'string') return undefined
  try {
    return await resolve(path)
  } catch {
    return undefined
  }
}

/**
 * The read allowlist's finding for one file tool call. Without a path argument, a search tool
 * searches the workspace.
 * @param {{ readonly name: string, readonly arguments: unknown }} exec
 * @param {Roots} roots
 * @param {Resolve} resolve
 * @returns {Promise<Finding | undefined>}
 */
export async function checkFileRead(exec, roots, resolve) {
  const args = isPlainObject(exec.arguments) ? exec.arguments : {}
  const tool = FILE_TOOLS.get(exec.name)
  const path = tool === undefined ? undefined : args[tool.path]
  if (tool?.search !== undefined) {
    const glob = args[tool.search.glob]
    if (typeof glob === 'string' && (isAbsolute(glob) || climbs(glob))) return readDeny(BAD_GLOB)
    if (path === undefined) return judgePath(roots.workspace, roots)
    // dsh hands a search path to ripgrep as written, so `~` is not the home folder there. ripgrep
    // follows a link before `..`, but dsh shortens the paths it returns as text, so with `..` a
    // result can name another file than the one that was searched.
    if (typeof path === 'string' && (path.startsWith('~') || climbs(path))) return readDeny(BAD_SEARCH_PATH)
  }
  if (typeof path !== 'string') return readDeny(OUTSIDE)
  const real = await fileTarget(exec, roots.workspace, resolve)
  // Not a detector error: the model picks a path that can't be resolved, and a message of its own
  // would tell it what is on the disk.
  if (real === undefined) return readDeny(OUTSIDE)
  const finding = judgePath(real, roots)
  if (finding !== undefined) return finding
  // A repo's .env can be a link to a file with another name.
  const linkedEnv = roots.scannedRepos.some((repo) => inside(repo, real)) && namesEnv(path)
  return linkedEnv ? readDeny(ENV_FILE) : undefined
}

/**
 * The read allowlist's finding for one MCP call. The file is on the server's disk, so there are no
 * links to follow: the path must be absolute, without `..`, and inside the tool's root.
 * @param {{ readonly name: string, readonly arguments: unknown }} exec
 * @param {ReadAllowlist} allowlist
 * @returns {Finding | undefined}
 */
export function checkMcpRead(exec, allowlist) {
  const rule = allowlist.mcpPaths.get(exec.name)
  if (rule === undefined) return undefined
  const path = isPlainObject(exec.arguments) ? exec.arguments[rule.argument] : undefined
  const allowed = typeof path === 'string' && posix.isAbsolute(path) && !climbs(path)
    && (posix.resolve(path) === rule.root || posix.resolve(path).startsWith(`${rule.root}/`))
  return allowed ? undefined : readDeny(`${rule.argument} must be an absolute path inside ${rule.root}`)
}

/**
 * Drops from a `glob` or `grep` value every path the allowlist denies. It says nothing about what it
 * dropped: a "1 match withheld" would let the model guess a secret one regular expression at a time.
 * @param {string} tool
 * @param {unknown} value the tool's own output value
 * @param {Roots} roots
 * @param {Resolve} resolve
 * @returns {Promise<unknown>} the same value when nothing was dropped
 */
export async function filterSearchValue(tool, value, roots, resolve) {
  const search = FILE_TOOLS.get(tool)?.search
  const items = isPlainObject(value) && search !== undefined ? value[search.results] : undefined
  if (!isPlainObject(value) || search === undefined || !Array.isArray(items)) throw new Error(`${tool} returned a result the read allowlist can't check`)
  // ripgrep never follows a link it finds, so only the folder needs resolving, once.
  /** @type {Map<string, Promise<string>>} */
  const folders = new Map()
  const allowed = async (/** @type {unknown} */ item) => {
    const path = search.pathOf(item)
    if (typeof path !== 'string') throw new Error(`${tool} returned a result the read allowlist can't check`)
    // A folder really called `~` is not the home folder here.
    const folder = isAbsolute(path) ? dirname(path) : `.${sep}${dirname(path)}`
    let real = folders.get(folder)
    if (real === undefined) {
      real = resolve(folder)
      folders.set(folder, real)
    }
    return judgePath(join(await real, basename(path)), roots) === undefined
  }
  const allowedItems = await Promise.all(items.map(allowed))
  const kept = items.filter((_, i) => allowedItems[i])
  if (kept.length === items.length) return value
  // ripgrep failed on some path and found something. Without a match dsh reports that as a failed
  // search, so an empty result here would give away that a dropped file matched.
  if (kept.length === 0 && value['incomplete'] !== undefined) throw new Error(`${tool} search failed (exit 2): ${String(value['incomplete'])}`)
  return { ...value, [search.results]: kept }
}
