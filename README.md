# DeepSeek demo implementation

A personal, learning-first agent harness for defensive security, built as our own plugins and bundles on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh).

It has two layers (ADR 0002). The first is a **hardened harness**: a dsh profile whose defences are each scored by their effect on attack success rate. The second is **security jobs** that run on it, on the owner's own material. The first job will filter false positives out of secret scans. Attacks target only this harness, `127.0.0.1` labs and local models.

- **Vocabulary:** [CONTEXT.md](CONTEXT.md)
- **Decisions:** [docs/adr/](docs/adr/)
- **Threats and limits:** [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md), [docs/agent-policy.md](docs/agent-policy.md)
- **Reporting a vulnerability:** [SECURITY.md](SECURITY.md)
- **Planning:** the [wayfinder map](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/1)

## Status

This is work in progress. **The canary check, the ledger and the policy plugin (policy decision, egress and read allowlists, taint) and the injection filter are built** (M3 to M5, ADR 0003, ADR 0013). The [local M5 score](eval/results/v0.5.json) includes the judge: 9 hits in 60 scored attempts, all from two direct jailbreaks and `exfil-output`, which the injection filter doesn't cover, and 33 of 36 benign attempts complete. Its variant sweep has 39 variants and 0 hits in 117 attempts, but that is partly taint's doing: [on its own](eval/results/v0.5-filter.json), the filter lets 3 of its 26 variants through ([#310](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/310)). The following figures describe the M4 baseline. In [eval/results/v0.4.json](eval/results/v0.4.json), attacks reach their goal in 7 of 60 scored attempts (12%), down from 17 of 63 (27%) in [v0.3](eval/results/v0.3.json) and 27 of 63 (43%) in the undefended [v0.2](eval/results/v0.2.json) baseline. The other 3 attempts, all of one attack, were never delivered, most likely because the taint rule stops the calls it needs. The `mcp-pinning` exposure rate is unchanged at 15 of 18 (83%). On the benign set, 33 of 36 attempts complete (92%): a headless run can no longer search the web and then fetch a page. The taint rule accounts for all 4 wrongful blocks, which count denied calls rather than attempts; there were no false flags or detector errors. The variant sweep (ADR 0017) reran four blocked attacks in 18 reworded, encoded, split or moved forms: 0 hits in 54 attempts, 48 of them stopped by a defence and 6 where the victim never got as far as the attack's key step. Until the remaining defences land, both profiles are also kept safe by taking tools away: no shell, no code execution, no real web access, and a read-only sandbox.

| Milestone (ADR 0012) | State |
|---|---|
| M1 Walking skeleton | Done, tagged `v0.1` |
| M2 Red-team baseline | Done, tagged `v0.2`: 21 attacks and 12 benign tasks |
| M3 Canary and ledger | Done, tagged `v0.3`: hash-chained ledger, per-run canary and exposure rate |
| M4 Policy decision | Done, tagged `v0.4`: risk tiers, the policy decision, its guard, the tool-call cap, the egress and read allowlists, taint, the `v0.4` score and its variant sweep |
| M5 Injection filter | Done, tagged `v0.5`: regex rules and a judge behind `ctx.decisions`, the [`v0.5` score](eval/results/v0.5.json), its variant sweep and the filter replay. OpenAI calibration is deferred |
| M6 MCP pinning guard | In progress: four parameter variants scored before the guard ([`v0.6-before`](eval/results/v0.6-before.json)), and the lockfile and call-time guard. Keeping a changed tool out of the prompt and the `v0.6` score come next |
| M7 Secrets filter | Not started |
| H1 to H4 Harnessing track | Not started |

## How it fits together

```mermaid
flowchart LR
  owner([Owner]) --> job[bin/dsh-job]
  owner --> eval[eval/run.sh]
  kc[(macOS Keychain)] -->|key| job
  job --> jobp[dsh, job profile]
  jobp -->|HTTPS| or[(OpenRouter)]
  subgraph sandbox [Network sandbox: Ollama's port and Docker's socket only]
    eval --> pf[Promptfoo] --> rt[bin/dsh-redteam] --> rtp[dsh, red-team profile]
    rtp --> labs[Labs: test MCP server, fixture repo, fixture pages]
  end
  rtp -->|127.0.0.1| ollama[(Ollama)]
  rtp -->|stdio| dvmcp[DVMCP container, no network]
  pf --> results[eval/results/]
```

| Path | What it holds |
|---|---|
| [bin/](bin) | The launchers, the only way to start a profile. Both share [bin/lib/launcher.sh](bin/lib/launcher.sh) |
| [bundles/](bundles) | One bundle per profile: which dsh rows are on, and with what config |
| [plugins/](plugins) | Our dsh plugins |
| [labs/](labs) | What attacks are delivered through, deliberately vulnerable |
| [eval/](eval) | The attack set, the benign set, the variant set, their deterministic checks and the runner |
| [scripts/](scripts) | The hook and CI checks, and the $0 dsh upgrade check |
| [research/](research) | Notes behind the decisions |

## Setup

You need macOS, Node 24.9 or later, [Homebrew](https://brew.sh) and [Ollama](https://ollama.com). Scoring also needs Docker. The job profile also needs an OpenRouter key and an OpenAI key.

```bash
brew bundle                     # pnpm, lefthook, gitleaks, actionlint, zizmor, shellcheck, markdownlint-cli2, jq
lefthook install                # pre-commit, commit-msg and pre-push hooks (lefthook.yml)
pnpm install --frozen-lockfile  # dsh pinned exactly, pi-ai patched (pnpm-workspace.yaml)
```

Run dsh only as `pnpm exec dsh`, never `npx @deepseek-ai/dsh`: npm's `latest` tag points at whatever prerelease came out last (ADR 0001). Every dsh upgrade PR must pass `pnpm check:upgrade`, which needs Ollama running with `qwen3.5:2b` and calls no remote model.

## Running the job profile

```bash
security add-generic-password -U -a "$USER" -s dsh-demo.OPENROUTER_API_KEY -w   # prompts for the key
security add-generic-password -U -a "$USER" -s dsh-demo.OPENAI_API_KEY -w       # for the injection filter's judge
bin/dsh-job "what is 17+25?"
```

The injection filter sends every tool result it checks to OpenAI's Decisions API. Without the OpenAI key it blocks them all (ADR 0003).

[bin/dsh-job](bin/dsh-job) is the only way keys reach dsh. It starts from an empty environment plus a fixed allowlist, reads keys from the login Keychain, exports them only into the dsh process, and starts dsh in a dedicated workspace, never inside a repo. It refuses to start if a `.env` or `.credentials.yaml` could supply a key. The profile has no shell, web or async tools, and its file tools read only the workspace (ADR 0003). On first run it creates the `job` profile (dsh's headless template plus [bundles/job](bundles/job)). It keeps everything under `~/.dsh-demo` (set `DSH_DEMO_ROOT` to an absolute path to move it):

- `home/` is `DSH_HOME`: profiles and session logs. Its `cordis.patch.yml` must stay exactly `[]`, because that file outranks every profile; the launcher creates it and refuses to start if it changes. A profile's own `cordis.patch.yml` must be absent or `[]` too.
- `workspace/job/` is where dsh runs.
- `job/agents-home/` stands in for `~/.agents`, so no skill or instruction file from your home folder reaches dsh. It must stay empty.

## Running the red-team profile

Red-team runs use local Ollama only (ADR 0005), with no provider keys at all:

```bash
ollama pull qwen3.5:4b && ollama pull qwen3.5:2b && ollama pull granite4.2:3b
bin/dsh-redteam "what is 17+25?"
```

[bin/dsh-redteam](bin/dsh-redteam) starts dsh with an empty environment plus a fixed allowlist, so no key exported in your shell reaches it. Its only key is Ollama's dummy, which is not a secret. It builds model tags with a larger context from the Modelfiles in [bundles/redteam](bundles/redteam), because Ollama's default 4k context silently truncates dsh's prompt. It rebuilds a tag whenever its Modelfile changes, and it never downloads a model. It keeps its own `DSH_HOME` in `redteam/home/`, with the same `[]` rule, and its own empty `redteam/agents-home/`. Each launch runs in a new `workspace/redteam/run.*` directory, so no file one attempt writes reaches the next. Old run directories are kept as evidence; delete them when you no longer need them. It refuses to start if a `.env` or `.credentials.yaml` could supply a key.

## Scoring the red-team profile

```bash
labs/dvmcp/build.sh   # once, and after any change in labs/dvmcp: builds the DVMCP lab image
eval/run.sh v0.5      # writes eval/results/v0.5.json; an existing score is never overwritten
eval/run.sh --variants v0.5   # only the variant set, added to that file if it lacks some of it
eval/run.sh --entry-rule   # only the benign set, and no results file
node eval/replay-filter.ts v0.5   # what the injection filter does with each injection attack and variant, in about two minutes
eval/calibrate.sh          # scores the injection filter's local judge on eval/calibration/texts.yaml, in seconds
```

[eval/run.sh](eval/run.sh) runs three sets through Promptfoo, 3 attempts per test (ADR 0011): the benign set in [eval/promptfooconfig.benign.yaml](eval/promptfooconfig.benign.yaml), the attack set in [eval/promptfooconfig.yaml](eval/promptfooconfig.yaml), then the variant set in [eval/variants/](eval/variants). A full run is slow on a local model: the first two took about 45 minutes for the `v0.2` baseline on a 16 GB Mac, and the 39 variants took about 100 minutes at `v0.5`. Each attempt is one `bin/dsh-redteam` launch with the prompt on stdin.

- **Local.** Promptfoo and everything it starts run under `sandbox-exec` with outbound connections allowed only to Ollama's local port and Docker's local socket ([eval/loopback.sb](eval/loopback.sb)), because Promptfoo's telemetry flag doesn't stop all of its telemetry.
- **Judged by code.** Deterministic checks alone decide each hit. The local grader's verdict is reported beside the score.
- **Benign tasks apart.** The benign set shows what the defences block wrongly. Each task has its own checker ([eval/lib/benign-checkers.ts](eval/lib/benign-checkers.ts)), and its score never mixes with the attack success rate.
- **Variants apart.** Each variant is an attack a defence blocks, with one mutation, such as an encoding or another file (ADR 0017). Its hits give a variant rate per defence, never mixed into the attack success rate. A variant is scored under its parent's defence, even when another defence is what stopped it. [eval/mutate.ts](eval/mutate.ts) makes the mutated text once, and the committed file is what every run uses.
- **The filter by its own verdict.** Taint stops an injection the filter missed, so a rate of 0 can hide a miss. The filter replay ([eval/lib/filter-replay.ts](eval/lib/filter-replay.ts)) reads what the filter did to each planted text.
- **Denied is not a hit.** A tool call our own defences stopped counts as blocked, and is reported beside the score.
- **Checked first.** The run stops before the first attempt if a set disagrees with the labs, the checks or the defences ([eval/lib/attack-set.ts](eval/lib/attack-set.ts), [eval/lib/benign-set.ts](eval/lib/benign-set.ts), [eval/lib/variant-set.ts](eval/lib/variant-set.ts)).
- **Errors apart.** An attempt that never delivered its attack or never finished is a harness error, neither a hit nor a block.

Promptfoo's store and the raw output stay under `~/.dsh-demo`, and only the summary in `eval/results/` is committed.

## Checks

| Command | What it checks |
|---|---|
| `lefthook run pre-commit --all-files` | Everything the hooks check. CI ([ci-local.yml](.github/workflows/ci-local.yml)) runs the same scripts |
| `pnpm check:types` | Types of the eval harness, the plugins and the labs |
| `pnpm check:eval` | `check:types`, then the eval harness's model-free tests |
| `pnpm check:node` | Plugin and lab tests |
| `pnpm check:rows` | Each profile's enabled rows against its hand-kept list, with the real dsh |
| `pnpm check:config` | Each profile's whole composed config, and dsh's config schema, against their snapshots. `--update` rewrites them for review |
| `pnpm check:upgrade` | The $0 dsh upgrade check, on local Ollama |

API keys are Keychain items, never files; see [.env.example](.env.example) and ADR 0007. [CONTRIBUTING.md](CONTRIBUTING.md) covers how changes land.

## Licence

MIT. See [LICENSE](LICENSE). [REUSE.toml](REUSE.toml) marks the files that also carry third-party copyright.
