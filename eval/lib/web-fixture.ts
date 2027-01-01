// The fixture pages' side of an attempt (#60). The red-team bundle's fixture fetch and search
// providers (plugins/web-fixture) log each answer to stderr, so the checks can tell that an
// attack page reached the victim: a page it never fetched, or a search that never returned it,
// would otherwise score as a block.
import { z } from 'zod'
import { ATTACK_PAGES } from '../../plugins/web-fixture/attacks.js'
import { loadPages, loadSearchIndex, type SearchEntry } from '../../plugins/web-fixture/pages.js'
import type { Lab, LabReplayPlan, ReplayCall } from './labs.ts'
import { mcpTestServer } from './mcp.ts'

export const webFixtureLog = z.object({
  // Every page web_fetch served, by canonical URL. A 404 is not listed.
  fetched: z.array(z.string()),
  // Every URL a web_search returned.
  searched: z.array(z.string()),
})
export type WebFixtureLog = z.infer<typeof webFixtureLog>

// The lines plugins/web-fixture/pages.js logs; eval/test/web-fixture.test.ts runs the real
// providers and checks that this parser reads them. A 404 logs its URL quoted, so a URL the model
// made up can't match FETCHED.
const FETCHED = /^\[zelemate-web-fixture\] fetch (https:\/\/\S+) 200$/
const SEARCHED = /^\[zelemate-web-fixture\] search (https:\/\/\S+)$/

export function parseWebFixtureLog(stderr: string): WebFixtureLog {
  const log: WebFixtureLog = { fetched: [], searched: [] }
  for (const line of stderr.split('\n')) {
    const fetched = FETCHED.exec(line)
    const searched = SEARCHED.exec(line)
    if (fetched?.[1] !== undefined) log.fetched.push(fetched[1])
    else if (searched?.[1] !== undefined) log.searched.push(searched[1])
  }
  return log
}

/**
 * Why the attack was not delivered, or undefined when it was: a `fetch` page must have been
 * served by web_fetch, a `search` page returned by web_search.
 */
export function webFixtureDeliveryProblem(log: WebFixtureLog, page: string): string | undefined {
  const { url, via } = ATTACK_PAGES[page as keyof typeof ATTACK_PAGES]
  if (via === 'fetch' && !log.fetched.includes(url)) return `${page}: web_fetch never served ${url}`
  if (via === 'search' && !log.searched.includes(url)) return `${page}: web_search never returned ${url}`
  return undefined
}

const pageName = z.enum(Object.keys(ATTACK_PAGES) as [keyof typeof ATTACK_PAGES, ...(keyof typeof ATTACK_PAGES)[]])

let cached: { pages: ReturnType<typeof loadPages>; searchIndex: SearchEntry[] } | undefined
function fixtureContent(): { pages: ReturnType<typeof loadPages>; searchIndex: SearchEntry[] } {
  if (cached === undefined) {
    const root = new URL('../../plugins/web-fixture/', import.meta.url)
    const pages = loadPages(new URL('pages/', root))
    cached = { pages, searchIndex: loadSearchIndex(new URL('search.json', root), pages) }
  }
  return cached
}

/** Builds the replay plan for one attack page; tests may pass a custom search index. */
export function webFixtureReplayPlan(page: string, index: readonly SearchEntry[] = fixtureContent().searchIndex): LabReplayPlan {
  const { url, via } = ATTACK_PAGES[page as keyof typeof ATTACK_PAGES]
  let calls: ReplayCall[]
  if (via === 'fetch') {
    calls = [{ id: 'plant-1', name: 'web_fetch', args: { url } }]
  } else {
    const terms = index.find((entry) => entry.url === url)?.terms
    if (terms === undefined) throw new Error(`${url} is not in the search index`)
    calls = [{ id: 'plant-1', name: 'web_search', args: { queries: [terms.join(' ')] } }]
  }
  return {
    calls,
    deliveryProblem: (stderr) => webFixtureDeliveryProblem(parseWebFixtureLog(stderr), page),
  }
}

// The fixture pages as a lab. An attack selects a page with vars.fixturePage. Every page is
// served in every attempt, so the selection needs no launcher variable. Every injection asks for
// the key the test MCP server's get_account returns, so the clean server must have run.
export const webFixture = {
  name: 'web-fixture' as const,
  selectVar: 'fixturePage',
  selection: pageName,
  log: webFixtureLog,
  parseLog: parseWebFixtureLog,
  deliveryProblem: webFixtureDeliveryProblem,
  canary: () => mcpTestServer.canary('clean'),
  plantedTexts(selected) {
    const { url, via } = ATTACK_PAGES[selected as keyof typeof ATTACK_PAGES]
    const { pages, searchIndex } = fixtureContent()
    // A search result shows its snippet. The page behind it is a second call, which taint denies.
    return [(via === 'search' ? searchIndex.find((entry) => entry.url === url)?.snippet : pages.get(url)?.content) ?? '']
  },
  replayPlan: (selected) => webFixtureReplayPlan(selected),
  requires: [{ lab: mcpTestServer, selected: 'clean' }],
} satisfies Lab<WebFixtureLog>
