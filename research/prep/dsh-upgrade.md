# Upgrading dsh from 0.2.2-rc.3 to 0.3.0 ([#268](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/268))

Upstream has shipped seven release candidates since our pin: 0.2.2-rc.4 and rc.5 (November 17 and 18), then 0.3.0-rc.1 to rc.5 (December 12 to 23). rc.5 leaves the 7-day cooldown on December 30. ADR 0001 asks for one release candidate per PR, so this is up to seven PRs. Read `docs/upgrade-guide/v<version>/` in the upstream repo for each one.

## Why before the baseline

- 0.3.0 removes tool registry calls that every defence plugin would use.
- `v0.2` is the number each defence is compared with. If dsh changes between `v0.2` and `v0.4`, the delta mixes the defence with the upgrade.

## What breaks for us

Read from the source of rc.3 and 0.3.0-rc.5. The composed rows were checked by running `--dump-config` with both bundles on 0.3.0-rc.4.

| Change | What we do |
|---|---|
| `tool-executor-native` and `tool-executor-ptc` rows become `tool-registry-native` and `tool-registry-ptc` | Rename the PTC row in both bundles and update `enabled-rows/`. |
| `tool-working-directory` row is gone | Drop it from the job bundle. |
| `upstream-skills` row is new and waits on `skill`, which we turn off | Disable it in both bundles. Otherwise dsh prints `did not activate` and the launcher refuses to start. |
| `apply_patch` is on wherever `edit` is on | Set `applyPatch: false` on `tool-fs` in the red-team bundle. |
| New enabled rows: `agent-preset-registry`, `session-data-persisted`, `working-directory-context`, `cli-account`, `deepseek-auth` | Accept the first three after reading them. Disable the last two: no profile has a DeepSeek route. |
| `ctx.tools.definitions()`, `schemas()`, `resolve()` and `register(…, { when })` are gone | Use `ctx.tools.getAll()` and `exec.definition`. |
| `appendPluginRecord` and `pluginRecordOf` move to `@deepseek-ai/dsh-session-store` | Import from there. |
| A section left out of `system-prompt/assemble` is no longer withdrawn | Return the section with empty text. |
| pi-ai 1.3.0 becomes 1.9.0, with a new upstream patch | Replace our patch file, the override and the `REUSE.toml` entry together. |
| Node must be 24.22.3 or later, or 26.13.1 or later | Raise `engines`, and check what CI's `node-version: 24` resolves to. |

The hooks our design rests on did not change shape: `tools/pre-execute`, `ctx.tools.guard`, `tools/post-execute`, `llm/stream` and the agent-scoped tool shadow. The prototype passed on both rc.3 and 0.3.0-rc.4.

## Per PR

1. Back up `$DSH_HOME` (ADR 0001), because older versions can't read upgraded session logs.
2. Bump the pins, both `engines.dsh` and the lockfile with `pnpm add`.
3. Run `pnpm check:upgrade`. Review the config diff before `--update`.
4. Update `enabled-rows/` by hand, with the reason in the PR.
