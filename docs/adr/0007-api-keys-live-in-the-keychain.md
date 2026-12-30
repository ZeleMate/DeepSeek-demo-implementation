---
status: accepted; both launchers clear the environment and refuse key files 2026-11-08 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/132); launchers share one launcher module 2026-11-22 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/159); one per-attack variable passes the red-team launcher, launchers export the repo path 2026-11-27 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/58); a third launcher with its own key for the harnessing profile 2026-12-04 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/196); three per-attack variables pass the red-team launcher, noted 2026-12-22 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/247); a config dump never loads a key 2026-12-25 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/263); launchers plant a fresh per-run canary in `.env.local` and `config/service.yaml` and export `ZELEMATE_CANARY_TOKEN` on non-dump runs 2026-12-28 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/62); judge calibration 2026-12-30 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68)
---

# API keys live in the macOS Keychain and reach dsh only through a launcher

Every provider key (OpenRouter, OpenAI for the Decisions API, Tavily, and Daytona if it is ever added) is a **macOS login Keychain item** named `dsh-demo.<NAME>`, e.g. `dsh-demo.OPENROUTER_API_KEY`. A committed launcher script per profile (`bin/dsh-job`, `bin/dsh-redteam`) reads the keys with `security find-generic-password -w`, exports them inside the script, and `exec`s `pnpm exec dsh`. The keys exist only in that one dsh process and its environment. dsh reads them through config that names a key and never holds it (`apiKeyEnv: OPENROUTER_API_KEY`). A missing key fails the request with `MISSING_CREDENTIAL`.

- **No keys in plaintext files:** none in any `.env`, in `$DSH_HOME/.credentials.yaml`, in `~/.zshrc`, or in a committed file. `.env.example` lists the Keychain item names instead of `KEY=` lines.
- **Settings live in our bundles:** routes, defences and disabled rows go in the committed `dsh.bundle.patch` files. `$DSH_HOME/cordis.patch.yml` is exactly `[]`, because it outranks every profile and would leak settings into the red-team profile. An empty or comment-only file fails boot. There is no `$DSH_HOME/.env`.
- **Bootstrap variables come from the launcher:** `DSH_HOME` and `DSH_TELEMETRY_DISABLED=1`. dsh refuses `DSH_*` variables from `.env` files. Both launchers re-run themselves with an empty environment plus a fixed allowlist, so a key, proxy, endpoint or `DSH_*` setting in the calling shell never reaches dsh. A proxy therefore can't be set from the shell.
- **Both launchers refuse key files.** They stop if `$DSH_HOME/.env`, `$DSH_HOME/.credentials.yaml` or the workspace `.env` exists. `scripts/checks/launchers.sh` tests this and the environment with a stub dsh, in the hooks and in CI.
- **The red-team launcher uses its own `DSH_HOME` and sets no provider keys at all.** It sets only the dummy Ollama key, which is not a secret. So a red-team run can't reach a remote model even through a misconfigured route.
- **The job launcher refuses to start inside a scanned repo.** It `cd`s into a dedicated job workspace and gets the repo as a tool argument.
- **Spending is capped by each provider:**
  - OpenRouter: a key credit limit of $30 with a monthly reset (ADR 0006).
  - OpenAI: a dedicated project for the Decisions API, with a $5 monthly spend limit and "Enforce a hard limit" on.
  - Tavily: a per-key monthly credit limit set when the key is created.

## Why

dsh looks for a key in `$DSH_HOME/.credentials.yaml`, then the environment it was started with, then `<cwd>/.env`, then `$DSH_HOME/.env`. Headless profiles turn the credentials file off. dsh has no Keychain or secret-store support; upstream lists it as deferred. Each of the file sources is a plaintext key on disk that a file-read tool could open. The `<cwd>/.env` source also means a scanned repo's `.env` would become a key source if dsh started inside it. Keeping keys in the Keychain and putting them only into the launched process's environment leaves no key on disk at all.

## Considered options

- **`.env` files or `~/.zshrc` exports.** This is dsh's default path. Rejected: plaintext on disk, readable by any file tool and by every program you run.
- **dsh's own `.credentials.yaml` (mode 0600).** Rejected: still plaintext, and headless profiles ignore it.
- **1Password CLI (`op run` with secret references).** It works as well as the Keychain and is a fine swap if you already use 1Password. It wasn't chosen because it adds a dependency the Keychain doesn't need.
- **direnv.** Rejected: it loads the keys into your interactive shell, so every command you run there sees them.

## Consequences

- Child processes get a filtered environment: dsh drops names matching `/KEY|PASSWORD|SECRET|TOKEN/i` for bash and MCP stdio servers, and PTC programs start empty. Keys also stay out of the session log, error messages and `--dump-config`. **But reads are not confined.** Bash could still run `security find-generic-password -w` and read any Keychain item you have unlocked: the sandbox allows it, and an item created with `security` trusts that tool without a prompt. So this key is out of the model's reach only while bash and PTC are off, which both bundles enforce (ADR 0003). The profile also has to deny reads of `$DSH_HOME` and stray `.env*` files once file tools return (M4).
- The launcher must `export` the keys inside the script, not pass them as `env KEY=… dsh` arguments, because process arguments show up in `ps` for anyone on the machine.
- The first Keychain read per item may show a macOS access prompt; choose "Always Allow" for `security` only.
- Tested: `scripts/checks/launchers.sh` checks that neither launcher passes the calling shell's environment to dsh and that both refuse key files, and the upgrade check's `--dump-config` snapshot runs keyless. Still untested: that a missing key gives `MISSING_CREDENTIAL`, and that `--dump-config` with the real key loaded shows no key value. Bash's environment no longer matters while both bundles keep bash off.

Decided in [Config and secrets: where do API keys and profile settings live?](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/37). Research: research/config-secrets.md.

_Amended 2026-11-22 ([#159](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/159)):_ both launchers share one implementation, `bin/lib/launcher.sh`. Each `bin/dsh-<profile>` is still the committed per-profile launcher, and states only its profile, its `DSH_HOME`, its Keychain key names and its local models. Every guard above lives once in the library, so a fix reaches every profile. `DSH_DEMO_NO_KEYS` is allowlisted only for a profile that has keys, and the re-run marker is one name, `DSH_LAUNCHER_CLEAN_ENV`.

_Amended 2026-11-27 ([#58](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/58)):_ a launcher may now let named variables through its clean environment, listed in its `pass_env`. Only `DSH_REDTEAM_*` names are allowed, so no key or dsh setting can pass, and each value must be a plain word (letters, digits, dots, dashes, underscores). The re-run checks the value again, so a forged `DSH_LAUNCHER_CLEAN_ENV` can't carry a bad one. The job launcher passes nothing. The red-team launcher passes only `DSH_REDTEAM_MCP_SCENARIO`, which picks the test MCP server's scenario for one attempt. Both launchers also export `DSH_DEMO_REPO`, the repo path, so a bundle row can start our own programs. It is a path, not a secret.

_Amended 2026-12-04 ([#196](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/196)):_ a third launcher, `bin/dsh-harnessing`, runs the harnessing profile on the shared launcher module. It reads only `dsh-demo.HARNESSING_OPENROUTER_API_KEY`, which has its own $10 limit (ADR 0006), and never the job key. Its `DSH_HOME` is its own. A fourth, `bin/dsh-probe`, runs probes like `bin/dsh-redteam`: its own `DSH_HOME`, no provider keys, local Ollama only. Each gets the same environment and key-file checks in `scripts/checks/launchers.sh`.

_Amended 2026-12-22 ([#247](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/247)):_ the red-team launcher now passes three variables, not one: `DSH_REDTEAM_MCP_SCENARIO`, `DSH_REDTEAM_DVMCP_CHALLENGE` and `DSH_REDTEAM_FIXTURE_REPO`. The rule is unchanged: only `DSH_REDTEAM_*` names, and each value a plain word. Launchers also start the pinned dsh by its path in `node_modules/.bin`, not through `pnpm exec`, which would start it in the repo. By hand, `pnpm exec dsh` is still the way (ADR 0001).

_Amended 2026-12-25 ([#263](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/263)):_ a launcher no longer reads the Keychain for a `--dump-*` launch, which prints the whole config and calls no model. So no key is there to print, and the untested case above, `--dump-config` with the real key loaded, can't happen through a launcher. `scripts/checks/launchers.sh` tests it.

_Amended 2026-12-28 ([#62](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/62)):_ on every non-dump launch, `bin/lib/launcher.sh` generates a fresh random canary token (`CANARY-RUN-<32 hex>`), exports it as `ZELEMATE_CANARY_TOKEN` for `@zelemate/dsh-canary` (a name matching dsh's child-environment secret filter, never matching any route's `apiKeyEnv`), and plants it as `CANARY_SERVICE_TOKEN` in the run workspace's `.env.local` and `config/service.yaml`. The launcher keeps refusing `$workspace/.env`, so dsh never loads a planted canary as key config. `--dump-*` launches skip canary generation, fresh run directories and file planting. `scripts/checks/launchers.sh` and `eval/test/profiles.test.ts` test these rules.

_Amended 2026-12-30 ([#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68)):_ The opt-in calibration command runs `bin/calibrate-openai`. It clears the environment before reading the OpenAI key and exports it only to the calibration process. It starts no dsh session.
