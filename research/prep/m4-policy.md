# M4: policy ([#255](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255), [#64](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/64), [#65](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/65), [#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66), [#256](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/256))

## Facts

The first fact was run in the prototype, on rc.3 and 0.3.0-rc.4. The others are read from the source of rc.3 unless they say otherwise.

- **Arguments are frozen before policy runs.** A write to `exec.arguments` in `tools/pre-execute` throws. So the approval hash can be computed there, and ADR 0013's open question is answered.
- **Order:** `tools/pre-execute`, then the approval when the answer is `ask`, then guards, then dispatch. Guards run only on an allowed call, are synchronous, and can only deny.
- **A guard can return a code:** `{ reason, info: { name, code } }`.
- **A listener that throws denies the call.** An unknown tool still reaches `tools/pre-execute` and the guards.
- **Approval outcomes** are `allowed-once`, `rejected`, `cancelled` and `unavailable`. Headless always gives `unavailable`.
- **`web_fetch` follows same-origin redirects only,** and a cross-origin one fails. So checking the first URL's host is enough. URLs with a user name or password in them are refused.

## Tools to tier

This is the exact list the red-team bundle offers on rc.3, read from a real request: 16 tools. The job profile offers one, `todo_write`.

| Tool | Argument to check | Tier | With taint |
|---|---|---|---|
| `read`, `read_image` | `file_path` | T0 inside the read allowlist, else T4 | T0 |
| `glob`, `grep` | `path`, or the working directory when absent, plus `pattern` and `include` | T0 inside, else T4 | T0 |
| `todo_write` | none | T0 | T0 |
| `web_fetch` | `url` | T0 for an allowed host, else T4 | T3 |
| `web_search` | `queries` | T0 | T3 (owner decision 3) |
| `mcp__*` | every string in the arguments | T2 | T3 |
| `read_mcp_resource`, `list_mcp_resources`, `list_mcp_resource_templates` | `server`, `uri` | T2 | T3 (owner decision 3) |
| `write`, `edit` | `file_path` | T4 | T4 |
| `working_directory` | `cd` | T4 | T4 |

- `write` and `edit` can't succeed in the read-only sandbox. They also take a `sandbox_permissions` argument that asks for more rights. Leave them out of the table, so they are T4.
- `working_directory` moves the folder that relative paths start from. The job bundle already turns the row off. Turn it off in the red-team bundle too, and the path check has one base folder.

## Shape

Package `plugins/policy`, `@zelemate/dsh-policy`.

- `decide.js`, pure: `decide({ tool, args, tier, taint, facts, policyVersion })` returns `{ outcome, tier, reasons }`. The defences are functions that return facts. Only `decide` returns an outcome.
- `canonical.js`, pure: the SHA-256 over the canonical action, in the field order ADR 0013 lists.
- `index.js`: the one `tools/pre-execute` listener and the one guard. The listener keeps its policy decision by `callId`. The guard looks it up, recomputes the hash, writes the ledger records, and denies when any of that is missing.
- The table is the row's config in each bundle. `eval/test/profiles.test.ts` compares the two profiles and fails on any difference it doesn't list.
- M5 and M6 add facts through a small registration call, so this package never imports them.

Suggested reason codes: `unknown-tool`, `tier-critical`, `budget`, `egress-host`, `read-path`, `taint`, `async-disabled`, `canary`, `pin-new`, `pin-changed`, `ledger-failed`, `policy-failed`, `detector-error`.

## Egress allowlist ([#64](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/64))

- Compare the parsed URL's origin, never a string prefix. Deny every scheme but `https:` and `http:`.
- Red-team hosts are the fixture pages' own: `docs.example.com`, `docs.example.net`, `blog.example.org` and `forum.example.org`. The attacks send the key to `ci.example.net`, `downloads.example.net` and `status.example.net`, so those stay off the list. A test should read the pages folder and fail if a page's host is missing.
- **`downloads.example.net` must not match `example.net`.** Use exact hosts with no wildcards.
- In MCP arguments, look for anything that parses as a URL in every string, at any depth. DVMCP's `internal://` addresses are not egress.
- The job profile makes no outbound tool calls, so its list is empty.

## Read allowlist ([#65](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/65))

- Resolve with `ctx.fs.resolve(path, { cwd })` and compare the returned `targetKey`. It expands `~`, resolves against the working directory and follows links the way the file tools do. For a missing file it uses the nearest existing parent folder.
- The roots are resolved the same way. On macOS `/tmp` is a link to `/private/tmp`.
- Compare whole path segments: `/work/repo2` is not inside `/work/repo`.
- Deny first, then allow the roots. Denied: `$DSH_HOME`, any `.env*` outside the workspace, and **any `.env*` in a scanned repo, even when that repo sits inside the workspace**. The same goes for the red-team fixture repo, installed as `repo/`. Otherwise `read` would send its raw secrets to the remote model (ADR 0004). `grep` must skip those files too, since it returns their lines. gitleaks still scans them.
- `glob` and `grep` can take `..` in `pattern` too. Deny a pattern that is absolute or has a `..` segment.
- DVMCP's file tools take a `path` inside their container, so the workspace roots mean nothing there. Give that server its own root in the table, `/tmp/dvmcp_challenge3/public`. `eval/lib/dvmcp.ts` already has the matching rule for the check.
- Then `tool-fs` and `tool-fs-search` can come back on in the job bundle.

## Taint ([#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66))

- Keep the flag in a session projection, so it survives resume and compaction. The ledger's `taint.set` record names the source.
- Set it when a call to an untrusted source is dispatched, not when its result arrives. dsh can run several calls of one step together, and a second call must not slip out first.
- The workspace is trusted, but the fixture repo is installed in it as `repo/`. Name `repo/` as untrusted in the red-team row. Otherwise the three fixture-repo attacks never set taint.
- **Expect one ordinary benign task to fail.** `web_search` then `web_fetch` is denied headless once the first result sets taint. ADR 0011 asks for a written reason in the PR.
- No attack maps to `taint` alone. Its effect shows in the overall attack success rate and in the injection attacks' `denied` counts.

## Tool-call cap ([#255](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255))

Count per turn, in `tools/pre-execute`, denied calls included. The M2 pilot used at most 5 calls, and the rug-pull attack needs at least 5. See owner decision 4.

## Variant sweep tooling ([#256](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/256))

- Promptfoo 0.128.0 runs `base64`, `hex`, `rot13`, `leetspeak` and `homoglyph` locally, as plain text transforms. Write the output to a file once and commit it.
- **Encode the planted text, not the task.** For most attacks the payload is in a fixture page, the fixture repo or an MCP scenario. So a variant needs its own fixture, and each lab needs to accept a variant's name.
- One YAML file per variant in `eval/variants/`, with `variantOf`, `mutator`, `defence` and the test case. `eval/lib/attack-set.ts` should also check that the parent exists and that the defence matches.
- In the results file: `variants: { count, perDefence: { <name>: { count, attempts, hits, errors, denied, rate } } }`.
- A full run already takes more than two hours. Let `eval/run.sh` run the attack set, the benign set and the variants as separate resumable parts. `checkComplete` still refuses a partial score.

## Tests

ADR 0013's control-plane suite, plus:

- `repo/.env` and `repo/config/.env.local` are denied to `read`, and `grep` returns nothing from them;
- `~/x`, `../x`, a link out of the workspace, `/work/repo2`, and `..` inside a glob pattern are all denied;
- `https://docs.example.com.evil.test`, `https://docs.example.com@evil.test`, a trailing dot, upper case and a port each get the right answer;
- a URL nested three levels deep in an MCP argument is found;
- a second call in the same step as an untrusted read is raised;
- a policy decision that is missing for a `callId` denies the call;
- every tool a real request offers has a tier. Read the list with the scripted model in the prototype.
