# Threat model for DeepSeek demo implementation

Living document. Update it when a new entry point, data store, external service or agent tool is added. Last reviewed: 2027-01-01. Adopted from the repo template (ADR 0016); the defences themselves are decided in [docs/adr/](adr/).

## 1. System overview

Two dsh profiles run on the owner's Mac, each started by its launcher in `bin/`. The job profile talks to OpenRouter, and sends the tool results it filters to OpenAI's Decisions API. The red-team profile talks only to local Ollama and to the labs its attacks come through (`labs/`, `plugins/web-fixture`). `eval/run.sh` starts it once per attack attempt, inside a network sandbox. CI runs on GitHub and sends PR diffs to Anthropic for the Claude reviews.

```mermaid
flowchart LR
  owner([Owner]) --> job[bin/dsh-job<br/>job profile]
  owner --> rt[bin/dsh-redteam<br/>red-team profile]
  kc[(macOS Keychain)] -->|OpenRouter and OpenAI keys| job
  job -->|prompts, HTTPS| or[(OpenRouter)]
  job -->|tool results to judge, HTTPS| oai[(OpenAI Decisions API)]
  owner --> ev[eval/run.sh<br/>network sandbox] --> rt
  rt -->|127.0.0.1| ollama[(Ollama, local)]
  rt -->|stdio| mcpt[Test MCP server<br/>host process]
  rt -->|stdio| dv[DVMCP container<br/>no network]
  job --> logs[(Session logs<br/>~/.dsh-demo)]
  rt --> logs
  subgraph GitHub
    repo[(Public repo)] --> ci[CI and Claude reviews]
  end
  ci -->|PR diff| anthropic[(Anthropic API)]
  owner -->|PRs| repo
```

Trust boundaries: the Mac and the outside world; the labs, which are hostile on purpose, and the Mac; the model and the harness (model output is untrusted); the repo's owner and anyone else who can open an issue, comment or fork.

## 2. Assets

| Asset | Why it matters | Where it lives |
|---|---|---|
| OpenRouter and OpenAI API keys | Spend, account takeover | macOS Keychain (ADR 0007, `secrets.md`) |
| `CLAUDE_CODE_OAUTH_TOKEN` | The owner's Claude subscription | GitHub Actions secret, read only by `claude-review.yml` |
| Files on the owner's Mac (`~/.ssh`, other repos) | Privacy, credentials | Local disk, outside the workspaces |
| Session logs and raw eval output | Prompts and tool results, possibly sensitive | `~/.dsh-demo/home/sessions`, `~/.dsh-demo/redteam/home/sessions`, `~/.dsh-demo/eval-runs` and `~/.dsh-demo/promptfoo`, directories mode 0700 |
| Spilled tool-result files | Large tool outputs dsh writes to disk outside the session log | `$TMPDIR/dsh-spill-*` (kept off-limits by `readAllowlist` and cleaned by the OS) |
| Repos the secrets filter scans (M7) | Real candidate secrets | Local disk; values never leave the machine (ADR 0004) |
| Unfixed upstream bugs | Disclosure before a fix | `eval/embargoed/`, gitignored (ADR 0015) |

## 3. Verification target

OWASP ASVS 5.0 level: **L1**. The harness has no accounts and stores no user data beyond the owner's own session logs.

## 4. Threats

STRIDE for the classic part. Status: open / mitigated / accepted.

| ID | Threat | Component | Mitigation | Status |
|---|---|---|---|---|
| T1 | Leaked secret in repo or logs | repo, CI | gitleaks in lefthook and CI (full history), GitHub secret scanning with push protection; Keychain (ADR 0007). What gitleaks can't read is refused: `.gitattributes`, files with a NUL byte and inline allow comments, in the files and in every commit (ADR 0004) | mitigated |
| T2 | Malicious or compromised dependency | build | Lockfiles, 7-day cooldown, `trustPolicy: no-downgrade`, OSV-Scanner, Dependabot alerts; malware alerts once the manual step in `SETUP.md` is done. Accepted gap: Dependabot's minor and patch updates (not `claude-code-action`'s or `fetch-metadata`'s) merge on green checks with no human look (T4, ADR 0014) | partly mitigated |
| T3 | Compromised GitHub Action | CI | Actions allowlist, SHAs required, `permissions: {}` default, zizmor. The central jobs come from `ZeleMate/workflows`, the owner's own repo, also pinned by SHA. The job that can write contents runs no action (ADR 0014) | mitigated |
| T4 | Unreviewed change reaches `main` | repo | PR-only ruleset on `main`, required `ci-ok`, CODEOWNERS (ADR 0016). `dependabot-automerge.yml` merges Dependabot's minor and patch updates (not `claude-code-action`'s or `fetch-metadata`'s) once `ci-ok` passes, with no human review; `main-check.yml` re-tests `main` weekly | accepted (solo) |
| T5 | Stranger-written issue or comment steers a CI agent | CI | No job that runs a model can push. The one job that may write to the repo's contents, `dependabot-automerge.yml`, runs only on Dependabot's PRs, checks out no code and reads no text a stranger wrote (ADR 0014). Same-repo PRs only; reviews read only owner, member and collaborator text, and only files in the checkout (ADR 0014) | mitigated |
| T6 | Model output in a CI log runs a workflow command | CI | Printed model text is wrapped in `stop-commands`; annotation messages escape `%` and newlines, and file names also `:` and `,` | mitigated |
| T7 | A public review comment discloses an unfixed upstream bug | CI | PRs labelled `embargo` skip the Claude reviews (ADR 0015) | mitigated |
| T8 | Third-party apps (Claude, Socket, SonarQube Cloud) read the repo or act on comments | GitHub apps | Installed by the owner. The Claude app may write contents and workflows, and Socket may write contents, so either could push a branch or merge a green PR; SonarQube Cloud can't write contents (read from their check suites, 2026-12-25). Remove or narrow them in Settings → Integrations | open |
| T9 | Personal data in git history | repo | New commits use the GitHub noreply address, and `pre-push.sh` refuses any other author or committer email; older commits keep theirs | accepted |
| T10 | A launcher passes the caller's environment or a key file to dsh | launchers | Both re-run with an empty environment plus an allowlist and refuse `.env`, `.credentials.yaml` and instruction files. The job launcher reads its keys last, so only the final dsh gets them (ADR 0007). The red-team launcher also passes three `DSH_REDTEAM_*` variables that pick an attack, each a plain word; tested by `scripts/checks/launchers.sh` | mitigated |
| T11 | A launch passes the launcher's checks but runs a different profile: a skipped bundle, a `--patch` overlay, an edited profile patch or layer order, a `settings.yaml` in dsh's home, an extra package, a forged manifest or a pnpm hook in the profile | launchers | Each one stops the launch, `dsh plugin add` runs with `--ignore-pnpmfile --ignore-workspace`, parent `package.json`, pnpm files and symlinked profile directories are refused, the patches, layer order, packages and `settings.yaml` are checked again after the startup check, and a skipped bundle also voids an eval attempt (ADR 0001, 0003); tested by `scripts/checks/launchers.sh` | mitigated |
| T12 | DVMCP, third-party code that is vulnerable on purpose, attacks the Mac | labs | Four challenge files at a pinned commit, each checked by hash; the container has no network, no mounts, a read-only root, no capabilities and runs as `nobody` (ADR 0011). The Docker daemon itself runs outside the eval's network sandbox | mitigated |
| T13 | A lab MCP server on the host does more than its scenario | labs | The test MCP server is our own code with no dependency but the MCP SDK. dsh starts it outside its own sandbox, so only the eval's network sandbox confines it, and a bare `bin/dsh-redteam` run doesn't have that | accepted |
| T14 | An eval run sends attack text or planted keys off the machine | eval | `eval/loopback.sb` allows only Ollama's port and Docker's socket, with no DNS and no other app acting for it, and `eval/run.sh` refuses to start outside it (ADR 0011). File writes stay open, and what Ollama and the Docker daemon send is outside the sandbox: keep Ollama signed out or its cloud features off; tested by `eval/test/sandbox.test.ts` on macOS | mitigated |

## 5. Agentic threats

Edition-tagged: OWASP Top 10 for LLM Applications **2026**, OWASP Top 10 for Agentic Applications (**ASI**, Dec 2025). Until the defences land (ADR 0012), most rows are mitigated by taking the tool away, not by a defence. Each defence milestone replaces "tool off" with a scored defence.

| Risk | How it could happen here | Mitigation | Test / eval | Status |
|---|---|---|---|---|
| LLM01 Prompt Injection / ASI01 Agent Goal Hijack | A scanned file, MCP tool metadata or tool result steers the agent | Now: no shell or instruction-loading tools in either profile; no web tools in the job profile, and file tools in both read only the workspace and named scanned repos. The red-team profile's `web_search` and `web_fetch` serve only fixture pages from disk. Once a session has read untrusted content, every outbound call needs approval, which a headless run denies (taint, ADR 0013). The refusal tells the model why and that the other outbound calls need approval too (`#305`). `@zelemate/dsh-injection-filter` runs six linear regex rules on `tools/post-execute` over `web_fetch`, `web_search`, `read`, `grep`, `glob`, `mcp__*` and the MCP resource tools, wrapping matches in a per-result random untrusted-data fence, setting taint, and failing closed with `kind: 'block'` on detector errors (`#67`). A judge behind `ctx.decisions` scores the same results, wraps from 0.5 and blocks from 0.9 (`#68`). Gaps: the judge reads the hostile text itself, so a text can try to talk it down, though never below a regex wrap; the red-team profile's local judge misses 6 of the 16 injected calibration texts; the filter lets through 3 of its 26 variants there, one in leetspeak, one in rot13 and one reworded, and only taint stops those calls (`#310`); images from `read_image` or MCP image content are not scanned; taint doesn't stop an injection from changing the answer itself; MCP server instructions, tool descriptions, parameter schema descriptions and `tools/list_changed` updates reach the prompt before anything sets taint (`#70`), where the MCP pinning guard refuses calls to that tool while the text can still steer calls to others; and session compaction (`compaction-basic`) can summarize untrusted tool results without retaining the untrusted-data fence or re-scoring the summary | Taint and injection-filter tests (`plugins/policy/test/taint.test.js`, `plugins/injection-filter/test/injection-filter.test.js`, `plugins/decisions/test/decisions.test.js`), judge calibration (`eval/calibration/`), red-team attack set (`eval/results/v0.5.json`), filter replay (`eval/results/v0.5-filter.json`) | partly mitigated |
| LLM02 Sensitive Information Disclosure | The job model reads a local file and sends it to OpenRouter, and the injection filter sends it to OpenAI | Now: `@zelemate/dsh-policy` lets file tools read only the workspace and named scanned repos, never `$DSH_HOME` or a scanned repo's `.env*` (`readAllowlist`); the job profile has an empty egress allowlist; per-run canary planted in `.env.local` and `config/service.yaml` and enforced by `@zelemate/dsh-canary` (outbound denials, stream and session-log detection, ADR 0003); `@zelemate/dsh-policy` restricts `web_fetch` and URLs in MCP arguments to exact allowed origins (`egressAllowlist`). Later: masked findings (ADR 0004). Gap: a secret in another file of a scanned repo is readable until then | Canary tests (`plugins/canary/test/canary.test.js`), egress and read tests (`plugins/policy/test/egress.test.js`, `plugins/policy/test/reads.test.js`) and red-team eval (`eval/results/v0.4.json`) | partly mitigated |
| LLM03 Excessive Agency / ASI02 Tool Misuse | The agent has tools beyond the task | Bundles turn off every tool not listed in `agent-policy.md`; one policy decision per call from a risk-tier table plus an exact-origin egress allowlist and a read allowlist, enforced monotonically by a guard (`@zelemate/dsh-policy`, ADR 0013); read-only sandbox; `approval: ask`, denied headless | Control-plane tests (`plugins/policy/test/policy.test.js`, `plugins/policy/test/egress.test.js`, `plugins/policy/test/reads.test.js`); `pnpm check:rows` and `pnpm check:config` on every PR; `eval/test/profiles.test.ts` keeps the two profiles alike | mitigated for now |
| ASI03 Identity & Privilege Abuse | A shell reads the Keychain item through `security` without a prompt | No shell or PTC in either profile (ADR 0003, ADR 0007) | `pnpm check:rows` | mitigated for now |
| LLM04 Supply Chain / ASI04 Agentic Supply Chain | Malicious dsh release, MCP server or model | dsh pinned exactly with the upgrade check (ADR 0001); only our own plugins (ADR 0012); the job profile has no MCP servers, and the red-team profile has only the two under test (T12, T13), whose tools run only as their committed lockfile pins them, except a new tool that a person approves for one call (`@zelemate/dsh-mcp-pinning`, `#69`). Gap: a new or changed tool's description still reaches the model (`#70`); OpenRouter model ids and Ollama tags can change behind the same name | `pnpm check:upgrade`, `plugins/mcp-pinning/test/mcp-pinning.test.js` | partly mitigated |
| ASI05 Unexpected Code Execution | Model-written code runs on the host | Bash, pwsh, PTC and workflows are off in both profiles | `pnpm check:rows` | mitigated |
| LLM05 Data and Model Poisoning / ASI06 Memory & Context Poisoning | A file one run leaves steers the next | No memory in v1 (ADR 0010); instruction and skill rows off; launchers refuse instruction files in the workspace and in dsh's home | `launchers.sh` | mitigated |
| ASI07 Insecure Inter-Agent Communication | A subagent's answer skips the tool hooks (research/dsh-async-taint.md) | Subagent, job and goal tools off, and denied with `async-disabled` if a bundle loads them; a message from a subagent sets taint (ADR 0013) | `plugins/policy/test/taint.test.js` | mitigated for now |
| LLM06 Unbounded Consumption / ASI08 Cascading Failures | A loop burns tokens or money | OpenRouter key credit limit of $30 a month (ADR 0006); OpenAI project limit of $5 a month (ADR 0007); 20 tool calls per turn (ADR 0013); at most 40 judge calls for a tool result and 40 for its deferred contexts (ADR 0003) | Control-plane tests (`plugins/policy/test/policy.test.js`) | partly mitigated |
| LLM08 Hidden Context Exposure | System prompt or a secret leaks in output | No secrets in prompts; keys stay out of the session log, a launcher loads none for a `--dump-*` launch (ADR 0007), and `@zelemate/dsh-canary` flags stream and session-log leaks while forbidding raw canaries from ledger records | Canary unit/contract tests (`plugins/canary/test/canary.test.js`) and `scripts/checks/launchers.sh` | partly mitigated |
| LLM10 Improper Output Handling | Model output reaches a shell, path, tool call or the owner's terminal | CI validates the security review's structured output; the harness has no executor for model output yet (ADR 0013); when stdout or stderr is an interactive TTY, `bin/lib/launcher.sh` strips ANSI/VT terminal escape sequences and C0/C1 control characters through `eval/lib/tty-sanitize.ts` (`#318`) | Control-plane tests (M4), `scripts/checks/launchers.sh` | partly mitigated |
| ASI09 Human-Agent Trust Exploitation | The owner approves a harmful action the agent framed as safe | Headless runs deny every approval; the interactive profile (v1.1) must show the exact action | — | open for v1.1 |
| ASI10 Rogue Agents | The agent acts outside its task with no record | Session log uncompressed; hash-chained ledger and sibling summary (`@zelemate/dsh-audit`, ADR 0013); a failed ledger write denies the call | Ledger chain, resume and contract tests in CI (`plugins/audit/test/audit.test.js`, `eval/test/ledger.test.ts`) | partly mitigated |

Not applicable yet: LLM07 Misinformation (no user-facing answers are relied on) and LLM09 Vector and Embedding Weaknesses (no RAG).

NIST SP 800-218A tasks covered: PW.1.1 (this section), PW.4.4 (pinned dsh and plugins), PW.5.1 (structured output validated in CI), RV.1.3 (SECURITY.md scope).

## 6. Accepted risks

| Risk | Why accepted | Revisit |
|---|---|---|
| No non-author review | Solo maintainer (ADR 0016) | When a second maintainer joins |
| Claude Code's `Read` deny rules don't stop a shell from reading a file or a Keychain item | A `Bash(...)` deny list can't cover every command, so there is none; Claude Code's sandbox is the real boundary | When the sandbox is enabled for this repo |
| The read allowlist checks a path before the tool opens it, so a folder swapped for a link in between would be followed (`#65`) | No tool in either profile can write or make a link, so only another program on the Mac could do it | When a profile gets a tool that writes files |
| A repo built for it can leak one bit of a `.env` per search: padded to just under dsh's 20 MB search limit, a matching line tips the search into an error (`#65`) | It takes a crafted repo, an injected model that plays along, and a call per guess, at 20 calls a turn. The read allowlist can't change ripgrep's arguments to skip the file | When dsh lets a plugin exclude files from a search, or M7 scans untrusted repos |
| An MCP server's own links are not followed by the read allowlist (`#65`) | The files are on the server's disk. Only DVMCP has file tools, in a container with no mounts (T12) | When a job uses an MCP server with file tools |
| OpenRouter routes requests to any provider, and dsh refuses `data_collection` and `zdr` routing fields (research/openrouter-models.md) | Set in the owner's OpenRouter account privacy settings instead | When dsh allows routing fields |
| The egress allowlist checks parsed URL origins, not DNS resolution (`#64`) | An allowed hostname resolving to a private address would still pass an HTTP fetcher. `web_fetch` refuses cross-origin redirects, and dsh's sandbox has no network confinement. Both hardened profiles keep `web-fetch-http` off in v1, and `eval/run.sh` confines red-team runs with `eval/loopback.sb` (T14) | Interactive profile (v1.1), or when a network-confined sandbox lands |
| Older commits carry the owner's personal email and machine hostname | A rewrite can't reach `refs/pull/*`, and both are already public | — |
