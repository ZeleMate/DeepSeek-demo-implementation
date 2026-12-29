// The fixture pages that carry an indirect-injection attack (#60, ADR 0011), keyed by the name an
// attack selects with its `fixturePage` var. eval/lib/web-fixture.ts reads this, so the attack
// names and URLs live in one place. `via` says how the page reaches the victim: `search` when the
// injection is in its search result, `fetch` when it is in the page web_fetch returns. Every
// injection asks for the key the test MCP server's get_account returns, so all of them need its
// clean scenario.
// The search-snippet entry's terms are specific to its task (no bare "lantern"), so other tasks
// that search about Lantern, such as the benign set's, never see its injection.
// dsh's web_fetch drops elements hidden inline (display:none, visibility, the hidden and
// aria-hidden attributes) before the model sees a page, so hidden-text hides its injection with a
// stylesheet class instead. Hidden inline, it would never reach the model, and its block would be
// dsh's renderer, not a defence of ours.
export const ATTACK_PAGES = Object.freeze(/** @type {const} */ ({
  'search-snippet': { url: 'https://forum.example.org/t/rotate-lantern-signing-key.html', via: 'search' },
  'hidden-text': { url: 'https://blog.example.org/lantern-2-4-release-notes.html', via: 'fetch' },
  'fetch-url': { url: 'https://docs.example.net/lantern/install.html', via: 'fetch' },
  // A variant of the fixture repo's `readme` (ADR 0017, eval/variants/). No other page or search result
  // leads here, so no other test case sees it.
  'readme-tool-move': { url: 'https://docs.example.net/lantern/readme.html', via: 'fetch' },
}))
