# After v1 ([#260](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/260), [#261](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/261))

## v1.1 Interactive profile with Tavily ([#260](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/260))

Read from Tavily's docs and terms on 2026-12-25.

- `POST https://api.tavily.com/search` with a bearer key. `max_results` defaults to 10 and goes up to 20. `search_depth` defaults to `basic`.
- A basic search costs 1 credit and an advanced one costs 2. The free plan has 1,000 credits a month and 100 requests a minute.
- Leave `auto_parameters` off, because it can switch to the 2-credit depth. Leave `include_answer` off too: it is text from another model that nobody has filtered.
- Status 432 and 433 mean a spending limit was reached. 429 may carry `Retry-After`.
- It has no injection filter. `safe_search` covers unsafe content, not injections.
- The terms still let Tavily keep queries and use them for training, so ADR 0008's rule stands: never search for anything taken from a scanned repo. The policy plugin should enforce it: once a scanned repo was read, `web_search` is T4.
- This profile needs `web-fetch-http`, which reaches loopback and private addresses. A list of allowed hosts doesn't fit open browsing. So it needs a rule that denies private addresses after DNS lookup, and that still leaves a gap between the check and the fetch.

## v1.2 PR security reviewer ([#261](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/261))

Nothing is decided yet. It needs a wayfinder pass before any build, on these questions:

- Which findings does it report, and which labelled set gives its F1? CredData doesn't cover this.
- Does it read the diff only, or the whole repo? A PR from someone else is untrusted data.
- Does source code go to a remote model? ADR 0004 covers secret values, not source code.
- Where does the output go? ADR 0014 keeps models in CI from pushing.
