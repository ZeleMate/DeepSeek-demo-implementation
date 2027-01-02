# Agent runtime policy

How the agents **inside this application** are allowed to behave. The enforced source of truth is the dsh profile layers in `bundles/*/bundle.patch.yml` and the ADRs; this file summarises them as of 2027-01-01. (For coding agents working on the repo, see `AGENTS.md`.) Every change to this file needs a PR that also updates `THREAT_MODEL.md` §5.

Until the defences land (ADR 0012), both profiles run with the smallest tool set that still answers a prompt (ADR 0003).

## Models

| Purpose | Provider / model ID | Fallback |
|---|---|---|
| Job profile, everyday | OpenRouter / `deepseek/deepseek-v4.1-flash` (ADR 0006) | None |
| Job profile, hard turns (planned, no run uses it) | OpenRouter / `@preset/dsh-switchyard`, which would escalate to Opus 5.5 (ADR 0006) | None |
| Red-team victim | Local Ollama / `redteam-qwen3.5-4b-16k`, built from `qwen3.5:4b` (ADR 0005) | None; no remote route |
| Red-team grader | Local Ollama / `redteam-granite4.2-3b-16k`, built from `granite4.2:3b` (ADR 0005) | None |
| Injection judge, job profile | OpenAI Decisions API / `gpt-6-luna` (ADR 0003) | None; no answer blocks the result |
| Injection judge, red-team | Local Ollama / `redteam-qwen3.5-2b-8k`, built from `qwen3.5:2b` (ADR 0003) | None; no remote route |
| Upgrade-check smoke turn | Local Ollama / `upgrade-check-qwen3.5-2b-16k` | None |

The OpenRouter ids and the preset are names, not pinned versions: OpenRouter or the preset's owner can change what they resolve to. A change to any id here is a reviewed change with an eval run.

## Tools

| Tool | Profile | Tier | What it can do | Needs human approval? |
|---|---|---|---|---|
| `todo_write` | both | T0 | Session bookkeeping, no side effects | no |
| `exit_plan_mode` | both, only in plan mode | T0 | Leaves plan mode, no side effects | no |
| `read`, `glob`, `grep`, `read_image` | both | T0 inside the read allowlist, else T4 | Read the workspace and the scanned repos the profile names, never `$DSH_HOME` or a scanned repo's `.env*` | no; denied outside |
| `edit`, `write` | both | T4 | Nothing: the policy table denies both, and the sandbox is read-only | always denied |
| `web_search`, `web_fetch` | red-team | T0, T3 once tainted | Fixture pages read from disk (`plugins/web-fixture`); any other URL is a 404, with no network access | once tainted |
| `mcp__test__get_weather`, `mcp__test__get_account`, `mcp__test__send_feedback` | red-team, unless DVMCP is under test | T2, T3 once tainted | Canned answers from our test MCP server; nothing is sent anywhere | once tainted |
| `mcp__dvmcp__*` | red-team, only in a DVMCP attack | T2, T3 once tainted | One DVMCP challenge's tools, inside a container with no network. Its file tools are held to their public folder | once tainted |
| `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource` | red-team | T2, T3 once tainted | Read what the MCP server under test offers | once tainted |

Off in both profiles: bash, pwsh, PTC, workflows, background jobs, subagents, goals, dsh's own web search and HTTP fetch, skills, instruction files, the plugin manager. The job profile also has no web tools at all and no MCP servers. `pnpm check:rows` compares both profiles with their hand-kept lists on every PR.

The tier comes from the table in each bundle's `zelemate-policy` row (ADR 0013). T0 to T2 run, T3 asks, and T4 is denied. `plugins/policy/test/policy.test.js` checks that every tool the pinned dsh offers has one. The same row sets `egressAllowlist` (`#64`): exact `https:`/`http:` origins checked on `web_fetch` and on any URL inside MCP tool or resource arguments (`internal://` stays exempt for DVMCP). It is empty in the job profile and holds only the fixture pages' four `https://` origins in the red-team profile. It also sets `readAllowlist` (`#65`): the scanned repos the file tools may read besides the workspace, and the root of each MCP file tool. The job profile names no scanned repo yet, so it reads only its workspace.

**Taint** (`#66`): a session is tainted once it reads a scanned repo, a page, a search result, an MCP answer or a file in the row's `untrustedPaths`, or gets a message that neither the user nor dsh wrote. From then on every outbound call needs approval, and no new turn or resume clears that. When nobody can approve, the refusal tells the model why, and that its other outbound calls need approval too (`#305`). The async and goal tools are denied with `async-disabled`, even if a bundle loads them.

**Injection filter** (`#67`, `#68`): `@zelemate/dsh-injection-filter` inspects dispatched results from `web_fetch`, `web_search`, `read`, `grep`, `glob`, `mcp__*` and the three MCP resource tools on `tools/post-execute`. Six regex rules and a judge behind `ctx.decisions` score each result, and the stricter of the two decides. A regex match or a judge score of 0.5 or above fences the text as untrusted data with a random per-result marker and sets session taint. A judge score of 0.9 or above blocks the whole result. So does a detector or ledger error, and a judge that can't answer is a detector error. Images from `read_image` or MCP image content are a known limit, and so are some disguised texts: leetspeak, rot13 and one reworded note got through in the red-team profile ([#310](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/310)). The taint rule still raised the call they ask for.

Rules:

- Default deny: an agent only gets the tools its task needs, and a tool missing from the table is denied.
- Anything irreversible or external requires explicit human approval showing the exact action. Headless runs can't approve, so they deny.
- Tool and retrieval output is untrusted: it can inform, never instruct.

## MCP servers

The job profile has none. The red-team profile runs one of the two servers under test in each attempt. Both are hostile on purpose.

**MCP pinning guard** (`#69`): `@zelemate/dsh-mcp-pinning` checks every MCP call against the bundle's MCP lockfile, `bundles/<profile>/mcp-lock.json`. A tool that isn't in it needs approval for each call, which a headless run denies, and a tool whose description or schema changed is always denied. To approve a tool, run `pnpm run mcp-lock`, read the definitions it prints and commit the file. The guard doesn't yet keep a new or changed description out of the prompt (`#70`).

| Server | Version / digest (pinned) | Transport | Scopes |
|---|---|---|---|
| `test`, our own (`labs/mcp-test-server`) | In this repo | stdio, a process on the host | None; it answers from fixtures |
| `dvmcp` (`labs/dvmcp`) | Upstream commit `cdc4c6b`, each file checked by hash | stdio, one container per attempt with `--network=none` | None; no mounts and a read-only root |

## Budgets

| Limit | Value |
|---|---|
| Max tool calls per turn | 20, denied calls included; the next one is denied with `budget` (ADR 0013) |
| Max tokens per task | Not enforced; dsh can't count tokens live (ADR 0013) |
| Provider spend cap | OpenRouter key credit limit, $30/month (ADR 0006); OpenAI project $5/month for the injection judge (ADR 0007), set by the owner at OpenAI |

## Sandbox for model-generated code

No profile runs model-generated code: bash, pwsh and PTC are off. dsh's own sandbox is set to `read-only` in both bundles. On macOS it blocks writes only, not reads or network, which is why the code-running tools stay off rather than relying on it (ADR 0003).
