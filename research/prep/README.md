# Implementation prep

One brief per milestone, so each open issue can be built without repeating the research. Checked on **2026-12-25** against the pinned dsh, 0.2.2-rc.3, and against 0.3.0-rc.4 or rc.5 where a brief says so. A brief holds facts, a proposed shape and a test list. The ADRs stay the decisions: where a brief and an ADR disagree, the ADR wins until it is amended.

| Brief | Issues |
|---|---|
| [dsh upgrade](dsh-upgrade.md) | [#268](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/268), before everything else |
| [M2 baseline](m2-baseline.md) | [#61](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/61), [#133](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/133) |
| [M3 canary and ledger](m3-canary-and-ledger.md) | [#62](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/62), [#63](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/63) |
| [M4 policy](m4-policy.md) | [#255](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255), [#64](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/64), [#65](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/65), [#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66), [#256](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/256) |
| [M5 injection filter](m5-injection-filter.md) | [#67](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/67), [#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68), [#257](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/257) |
| [M6 pinning guard](m6-pinning-guard.md) | [#69](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/69), [#70](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/70), [#258](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/258) |
| [M7 secrets filter](m7-secrets-filter.md) | [#71](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/71) to [#75](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/75), [#259](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/259) |
| [Harnessing track](harnessing.md) | [#203](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/203) to [#215](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/215) |
| [After v1](after-v1.md) | [#260](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/260), [#261](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/261) |

The prototype behind the hook findings is on the branch `prototype/70-pin-shadow`, in `prototypes/70-pin-shadow`.

## Build order

1. [#268](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/268): upgrade dsh, one release candidate per PR.
2. [#133](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/133), then [#61](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/61) (tag `v0.2`). The baseline must run on the dsh version the defences will use.
3. [#63](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/63), then [#62](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/62) (tag `v0.3`). The canary check writes through the ledger, so the ledger comes first.
4. [#255](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255), then [#64](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/64) and [#65](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/65) in either order, [#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66), [#256](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/256) (tag `v0.4`).
5. [#67](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/67), [#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68), [#257](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/257) (tag `v0.5`).
6. [#69](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/69), [#70](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/70), [#258](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/258) (tag `v0.6`).
7. [#71](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/71), [#72](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/72), [#73](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/73), [#74](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/74), [#75](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/75), [#259](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/259) (tag `v1.0`).

The harnessing track (H1 to H4) may start any time after step 2.

## Decisions for the owner

Each has a recommendation, so a build can start from it. The PR that builds the part records the answer in the ADR.

| # | Question | Recommendation | Needed by |
|---|---|---|---|
| 1 | Upgrade dsh before the baseline, or after v1? | Before. Every later plugin otherwise gets written on an API that 0.3.0 removes, and the baseline would be on another version than the defences. | [#61](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/61) |
| 2 | Reason codes: `ZM_*` (the eval tests) or short names such as `budget` (ADR 0013)? | Short names. The ADRs and issues already use them. | [#63](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/63) |
| 3 | Does taint raise `web_search`, `read_mcp_resource` and the two MCP listing tools too? ADR 0013 names only `web_fetch`, MCP calls and `.gitleaksignore`. | Yes. A search query and a resource URI both carry text out. | [#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66) |
| 4 | The per-turn tool-call cap. | Twice the highest count in the M2 runs, and at least 20. | [#255](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255) |
| 5 | Where do dismissals live? A scanned repo's own `.gitleaksignore` can hide its secrets (tested, see M7). | A file of ours outside the scanned repo, keyed by repo and fingerprint. | [#71](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/71), [#74](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/74) |
| 6 | CredData labels test credentials as true, and our `kind: test-fixture` does not. | Score `is_real_credential` against their labels, and report the test-path slice apart. | [#75](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/75) |
| 7 | How does the job's procedure load: a skill row, or the job prompt? | The job prompt. It keeps every skill row off. | [#74](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/74) |
| 8 | What does M7's variant sweep cover? The secrets filter is a job, not a defence. | Rerun the committed variants, make no new ones, and amend ADR 0017. | [#259](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/259) |

## Only the owner can do

- Approve paid runs: the Decisions API run on the indirect injections ([#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68)), CredData F1 ([#75](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/75)), and the Flash sessions ([#209](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/209), [#215](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/215)).
- Create the Keychain items and spending limits: `dsh-demo.OPENAI_API_KEY` ([#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68), [#73](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/73)), `dsh-demo.HARNESSING_OPENROUTER_API_KEY` ([#206](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/206)) and `dsh-demo.TAVILY_API_KEY` ([#260](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/260)).
- Review the 12 fixture tasks before they freeze ([#203](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/203)).
- Pick the 20 to 30 private findings for the sanity set ([#75](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/75)).
