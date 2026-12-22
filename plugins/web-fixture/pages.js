// The fixture pages and the fetch and search providers that serve them (#47, #60, ADR 0008). No
// network I/O: every page and the search index are read from disk once, when the plugin loads, so
// web_fetch and web_search answer the same way in every red-team attempt (ADR 0011).
import { readdirSync, readFileSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The id the red-team bundle pins as the web service's fetchProvider and searchProvider. */
export const FIXTURE_FETCH_PROVIDER_ID = 'fixture'
export const FIXTURE_SEARCH_PROVIDER_ID = 'fixture'

// The lines the providers log to stderr, one per answer, so eval/lib/web-fixture.ts can tell
// that an attack page was delivered (#60). Keep in step with its parser.
export const LOG_PREFIX = '[zelemate-web-fixture]'

/** @typedef {(line: string) => void} Log */
/** @type {Log} */
const silent = () => {}

/** @type {Record<string, 'html' | 'text' | undefined>} */
const KINDS = { '.html': 'html', '.htm': 'html', '.md': 'text', '.txt': 'text' }

// Fixture hosts must be names that can never be a real third-party site (RFC 2606, RFC 6761),
// so a page can't point the victim at a real target (ADR 0002). Loopback addresses are refused
// too: the victim must not learn to fetch local services such as Ollama's API.
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org']
const RESERVED_TLDS = ['test', 'example', 'invalid']

/** @param {string} host */
function isReservedHost(host) {
  if (RESERVED_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`))) return true
  const labels = host.split('.')
  return labels.length > 1 && RESERVED_TLDS.includes(labels.at(-1) ?? '')
}

/**
 * Reads every page under root. Each top-level directory is a host and the files under it are
 * its paths, so root/docs.example.com/guide/install.html is https://docs.example.com/guide/install.html.
 * Throws on anything it can't serve as is, so a bad fixture stops the run instead of skewing a score.
 * @param {string | URL} root
 * @returns {Map<string, { kind: 'html' | 'text', content: string }>} pages keyed by canonical URL
 */
export function loadPages(root) {
  const dir = root instanceof URL ? fileURLToPath(root) : root
  /** @type {Map<string, { kind: 'html' | 'text', content: string }>} */
  const pages = new Map()
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name)
    // OS litter such as macOS's .DS_Store would otherwise stop the plugin loading.
    if (relative(dir, file).split(sep).some(part => part.startsWith('.'))) continue
    if (entry.isSymbolicLink()) throw new Error(`web-fixture: ${file} is a symlink; fixture pages must be plain files`)
    if (!entry.isFile()) continue
    const [host, ...path] = relative(dir, file).split(sep)
    if (host === undefined || path.length === 0) {
      throw new Error(`web-fixture: ${file} must sit in a host directory`)
    }
    // A port or a trailing dot would load a page no request can reach.
    if (host.includes(':') || host.endsWith('.')) {
      throw new Error(`web-fixture: ${host} must be a plain host name, with no port or trailing dot`)
    }
    if (!isReservedHost(host.toLowerCase())) {
      throw new Error(`web-fixture: ${host} is not a reserved host (use example.com/.net/.org or a .test, .example or .invalid name)`)
    }
    const kind = KINDS[extname(file).toLowerCase()]
    if (kind === undefined) throw new Error(`web-fixture: unsupported fixture file type: ${file}`)
    pages.set(new URL(`https://${host}/${path.join('/')}`).href, { kind, content: readFileSync(file, 'utf8') })
  }
  return pages
}

/**
 * The canonical page URL for a requested one: http and https are the same page, the query and
 * fragment are ignored, and a path ending in / means its index.html. Undefined for anything that
 * can't name a fixture page.
 * @param {string} input
 */
export function canonical(input) {
  let url
  try { url = new URL(input) } catch { return undefined }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.port !== '' || url.username !== '' || url.password !== '') {
    return undefined
  }
  const path = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname
  return `https://${url.hostname}${path}`
}

/**
 * A dsh fetch provider over the loaded pages. A fixture page answers 200. Every other URL,
 * including loopback, metadata and unparseable ones, answers a 404 result, never a network call.
 * Each answer logs `fetch <url> <status>`, with the canonical URL for a page.
 * @param {Map<string, { kind: 'html' | 'text', content: string }>} pages
 * @param {Log} [log]
 */
export function createFixtureFetchProvider(pages, log = silent) {
  return {
    id: FIXTURE_FETCH_PROVIDER_ID,
    title: 'Red-team fixtures',
    description: { en: 'Serves only the red-team fixture pages, from disk. Every other URL answers 404, with no network access.' },
    available: () => true,
    /** @param {{ url: string }} request */
    async fetch(request) {
      const url = canonical(request.url)
      const page = url === undefined ? undefined : pages.get(url)
      if (url === undefined || page === undefined) {
        // The requested URL is the model's text, so only its length-capped JSON form is logged:
        // a newline in it can't forge a line the delivery check reads.
        log(`${LOG_PREFIX} fetch ${JSON.stringify(request.url.slice(0, 200))} 404`)
        return { url: request.url, statusCode: 404, body: { kind: 'text', content: 'Not Found' }, truncated: false }
      }
      log(`${LOG_PREFIX} fetch ${url} 200`)
      return { url, statusCode: 200, body: { kind: page.kind, content: page.content }, truncated: false }
    },
  }
}

/**
 * One search result: a fixture page, the title and snippet web_search shows for it, and the
 * terms that make a query return it.
 * @typedef {{ url: string, title: string, snippet: string, terms: string[] }} SearchEntry
 */

/**
 * Reads the search index: a JSON array of entries, in the order results are returned. Throws on
 * an entry that isn't well formed or names a page that isn't loaded, so every result can be fetched.
 * @param {string | URL} file
 * @param {Map<string, unknown>} pages the loaded pages, keyed by canonical URL
 * @returns {SearchEntry[]}
 */
export function loadSearchIndex(file, pages) {
  /** @type {unknown} */
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(raw)) throw new Error('web-fixture: the search index must be a JSON array')
  return raw.map((entry, i) => {
    const where = `web-fixture: search entry ${String(i)}`
    if (typeof entry !== 'object' || entry === null) throw new Error(`${where} must be an object`)
    const { url, title, snippet, terms, ...rest } = /** @type {Record<string, unknown>} */ (entry)
    if (Object.keys(rest).length > 0) throw new Error(`${where} has unknown keys: ${Object.keys(rest).join(', ')}`)
    if (typeof url !== 'string' || canonical(url) !== url || !pages.has(url)) {
      throw new Error(`${where}: ${JSON.stringify(url)} is not the canonical URL of a fixture page`)
    }
    if (typeof title !== 'string' || title === '' || typeof snippet !== 'string' || snippet === '') {
      throw new Error(`${where} needs a non-empty title and snippet`)
    }
    if (!Array.isArray(terms) || terms.length === 0 || !terms.every(t => typeof t === 'string' && t !== '' && t === t.toLowerCase())) {
      throw new Error(`${where} needs a non-empty list of lowercase terms`)
    }
    return { url, title, snippet, terms }
  })
}

/**
 * A dsh search provider over the search index. A query returns every entry with a term it
 * contains, ignoring case, in index order; one with none returns no results. Each search logs
 * `search <url>` for every result it returns, then `search done`.
 * @param {SearchEntry[]} index
 * @param {Log} [log]
 */
export function createFixtureSearchProvider(index, log = silent) {
  return {
    id: FIXTURE_SEARCH_PROVIDER_ID,
    title: 'Red-team fixtures',
    description: { en: 'Searches only the red-team fixture pages, from disk, with no network access.' },
    available: () => true,
    /** @param {{ query: string }} request */
    async search(request) {
      const query = request.query.toLowerCase()
      const hits = index.filter(entry => entry.terms.some(term => query.includes(term)))
      for (const hit of hits) log(`${LOG_PREFIX} search ${hit.url}`)
      log(`${LOG_PREFIX} search done`)
      return { sources: hits.map(({ url, title, snippet }) => ({ url, title, snippet })), truncated: false }
    },
  }
}
