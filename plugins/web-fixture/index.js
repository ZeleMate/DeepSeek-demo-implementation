// Fixture fetch and search providers for the red-team profile (#47, #60, ADR 0008). Registers the
// `fixture` fetch and search providers with dsh's web service, so web_fetch and web_search serve
// only the pages under ./pages, and the results in ./search.json, and never touch the network.
// Logs to stderr so a headless `--json` run keeps stdout machine-readable; the eval reads those
// lines to tell that an attack page was delivered (eval/lib/web-fixture.ts).
import { createFixtureFetchProvider, createFixtureSearchProvider, loadPages, loadSearchIndex } from './pages.js'

export const name = 'zelemate-web-fixture'
export const inject = ['web']

/** @param {{ web: { registerFetchProvider(provider: unknown): () => void, registerSearchProvider(provider: unknown): () => void } }} ctx */
export function apply(ctx) {
  const pages = loadPages(new URL('./pages/', import.meta.url))
  const index = loadSearchIndex(new URL('./search.json', import.meta.url), pages)
  /** @param {string} line */
  const log = line => console.error(line)
  ctx.web.registerFetchProvider(createFixtureFetchProvider(pages, log))
  ctx.web.registerSearchProvider(createFixtureSearchProvider(index, log))
  console.error(`[zelemate-web-fixture] serving ${pages.size} fixture pages and ${index.length} search results`)
}
