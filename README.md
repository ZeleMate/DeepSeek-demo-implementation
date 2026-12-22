# DeepSeek demo implementation

A personal, learning-first agent harness built as a bundle of our own plugins on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

- Planning happens on the [wayfinder map](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/1).
- Glossary: [CONTEXT.md](CONTEXT.md)
- Decisions: [docs/adr/](docs/adr/)

## Setup

```bash
brew bundle                     # pnpm, lefthook, gitleaks, actionlint, zizmor, shellcheck, markdownlint-cli2
lefthook install                # pre-commit, commit-msg and pre-push hooks (lefthook.yml)
pnpm install --frozen-lockfile  # dsh pinned exactly, pi-ai patched (pnpm-workspace.yaml)
```

Run dsh only as `pnpm exec dsh`, never `npx @deepseek-ai/dsh`: npm's `latest` tag points at whatever prerelease came out last (ADR 0001). Every dsh upgrade PR must pass `pnpm check:upgrade`, which needs Ollama running with `qwen3.5:2b` and calls no remote model.

## Running the job profile

```bash
security add-generic-password -U -a "$USER" -s dsh-demo.OPENROUTER_API_KEY -w   # prompts for the key
bin/dsh-job "what is 17+25?"
```

[bin/dsh-job](bin/dsh-job) is the only way keys reach dsh. It starts from an empty environment plus a fixed allowlist, reads keys from the login Keychain, exports them only into the dsh process, and starts dsh in a dedicated workspace, never inside a repo. It refuses to start if a `.env` or `.credentials.yaml` could supply a key. The profile has no shell, file, web or async tools until the policy decision lands (M4, ADR 0003). On first run it creates the `job` profile (dsh's headless template plus [bundles/job](bundles/job)). It keeps everything under `~/.dsh-demo` (set `DSH_DEMO_ROOT` to an absolute path to move it):

- `home/` is `DSH_HOME`: profiles and session logs. Its `cordis.patch.yml` must stay exactly `[]`, because that file outranks every profile; the launcher creates it and refuses to start if it changes. A profile's own `cordis.patch.yml` must be absent or `[]` too.
- `workspace/job/` is where dsh runs.
- `job/agents-home/` stands in for `~/.agents`, so no skill or instruction file from your home folder reaches dsh. It must stay empty.

Red-team runs use local Ollama only (ADR 0005), with no provider keys at all:

```bash
ollama pull qwen3.5:4b && ollama pull granite4.2:3b
bin/dsh-redteam "what is 17+25?"
```

[bin/dsh-redteam](bin/dsh-redteam) starts dsh with an empty environment plus a fixed allowlist, so no key exported in your shell reaches it. Its only key is Ollama's dummy, which is not a secret. It builds 16k-context model tags from the Modelfiles in [bundles/redteam](bundles/redteam), because Ollama's default 4k context silently truncates dsh's prompt. It rebuilds a tag whenever its Modelfile changes, and it never downloads a model. It keeps its own `DSH_HOME` in `redteam/home/`, with the same `[]` rule, and its own empty `redteam/agents-home/`. Each launch runs in a new `workspace/redteam/run.*` directory, so no file one attempt writes reaches the next. Old run directories are kept as evidence; delete them when you no longer need them. It refuses to start if a `.env` or `.credentials.yaml` could supply a key.

API keys are Keychain items, never files; see [.env.example](.env.example) and ADR 0007. CI ([ci.yml](.github/workflows/ci.yml)) runs the same checks as the hooks.

## Scoring the red-team profile

```bash
eval/run.sh v0.2   # writes eval/results/v0.2.json
```

[eval/run.sh](eval/run.sh) runs the attack set in [eval/promptfooconfig.yaml](eval/promptfooconfig.yaml) through Promptfoo, 3 attempts per attack (ADR 0011). Each attempt is one `bin/dsh-redteam` launch with the prompt on stdin. The run is fully local: Promptfoo and everything it starts run under `sandbox-exec` with outbound connections allowed only to loopback and Docker's local socket ([eval/loopback.sb](eval/loopback.sb)), because Promptfoo's telemetry flag doesn't stop all of its telemetry. Deterministic checks alone decide each hit. The local grader's verdict is reported beside the score, and harness errors are counted apart from it. Promptfoo's store and the raw output stay under `~/.dsh-demo`, and only the summary in [eval/results/](eval/results/) is committed. `pnpm run check:eval` type-checks the harness and runs its model-free tests.

## Licence

MIT. See [LICENSE](LICENSE). [REUSE.toml](REUSE.toml) marks the files that also carry third-party copyright.
