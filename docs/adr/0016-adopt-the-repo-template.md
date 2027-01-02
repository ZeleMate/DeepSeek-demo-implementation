---
status: accepted; Semgrep removed for CodeQL default setup 2026-11-08 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/129); one branch since 2026-11-20; template version and TypeScript checks updated 2026-12-22 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/247); CI tools lock in `.copier/` 2026-12-25 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/252); settings check and hook cooldown stricter than the template's 2027-01-01 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/318)
---

# Adopt the repo template and keep this repo's stricter choices

The owner keeps a shared baseline in [ZeleMate/repo-template](https://github.com/ZeleMate/repo-template): security scanning, Dependabot cooldowns, agent instructions, a threat model and setup docs. This repo predates it and already has its own, stricter CI. We adopt the template at v0.3.0 and record the answers in `.copier-answers.yml`, so `copier update` can bring later versions in as a 3-way merge.

## What we take

- `security.yml`: OSV-Scanner on every PR and weekly, behind a new `ci-ok` job in `ci.yml`.
- The template update check, the CI tools lock in `.github/tools/`, and Dependabot for it.
- A 7-day supply-chain cooldown for pnpm (`minimumReleaseAge`) and npm Dependabot updates, plus pnpm's `trustPolicy: no-downgrade`.
- `.claude/` settings, review agent and `spec-review` skill, `CLAUDE.md`, `REVIEW.md`, `CONTRIBUTING.md`, issue and PR templates, `.editorconfig`.
- `CODE_OF_CONDUCT.md`, the Contributor Covenant 2.1, since template v2.3.0 ([#238](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/238)). `CONTRIBUTING.md` links it.
- The threat model, agent policy, secrets, dependency and setup docs, adapted to the ADRs here.
- `scripts/bootstrap-github.sh` and `.github/rulesets/main.json`, adapted to our branch flow.
- The MIT licence: `LICENSE`, `LICENSES/MIT.txt` and `REUSE.toml`. `REUSE.toml` also credits the pi-ai patch and the dsh config snapshots, which are MIT too.

## What we keep

- **Lefthook, not pre-commit.** The hooks and `scripts/checks/` are mirrored in CI job by job, and `ci-ok` sums those jobs up for the rulesets.
- **Our Claude reviews (ADR 0014).** They read only trusted authors' text and deny `/proc`, which the template's `claude-review.yml` doesn't do.
- **The branch flow.** PRs squash-merge into `development`, and `main` takes only merge commits from `development`. The template assumes squash-only on `main`, so the bootstrap script and ruleset are changed to match.
- **Our ADRs in `docs/adr/`.** The template's `docs/decisions/` and its first two ADRs are not copied. Its solo-maintainer review exception is this ADR's last section.
- **Our `SECURITY.md` and ADR 0015.** They are stricter on embargo and response time.
- **Our eval approach (ADR 0011).** The template's Inspect AI `evals/` and its nightly workflow are left out.

## What we dropped later

The template's Semgrep CE job ran only until the repo went public. Code scanning is now CodeQL default setup, which is free on public repos and covers JavaScript/TypeScript, Python and Actions. Semgrep also forced overrides of its pinned `mcp` and OpenTelemetry dependencies to clear OSV advisories, and those are gone with it. A `copier update` may offer the job again; keep it out.

## Left for later

- TypeScript lint, type check, tests and coverage (the template's `typescript` job). The repo has one JavaScript plugin so far, so the tooling comes with the first TypeScript code.
- Releases. release-please assumes squash commits on `main`, which our flow doesn't make.

## Solo maintainer: no non-author review

OpenSSF OSPS Baseline QA-07.01, the Scorecard Code-Review check and the Best Practices Badge expect someone other than the author to approve changes. This repo has one maintainer, so we accept the gap. Every change still goes through a PR under a ruleset, the required checks must pass, review threads must be resolved, and the Claude reviews run on every PR. AI review is a mitigation, not a substitute for human review. Revisit when a second maintainer joins.

_Amended 2026-11-20:_ `development` is retired. Every PR now merges into `main` directly, with a merge commit, which is the only method the `Protect main` ruleset allows. The `development` branch and its `Protect development` ruleset are deleted. "The branch flow" above describes the earlier two-branch setup.

_Amended 2026-12-22 ([#247](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/247)):_ three points above are out of date. The template version is the one in `.copier-answers.yml`, not v0.3.0. TypeScript came with the eval harness (ADR 0011), and `pnpm check:eval` type-checks and tests it in the hooks and CI; there is still no lint or coverage. The template's Dependabot auto-merge is in use (ADR 0014).

_Amended 2026-12-24 ([#250](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/250)):_ `.claude/settings.json` has no rules for shell commands any more, and the template's `guard.sh` hook is gone. The owner leaves commands to the coding agent's own permission mode. That covers the rules we had added ourselves: the macOS `security` tool, deleting remote branches, skipping hooks and `gh pr merge --admin`. `AGENTS.md` states those limits as instructions, and nothing local enforces them. The rules for reading and editing files stay.

_Amended 2026-12-25 ([#252](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/252), template v3.0.0):_ the CI tools lock is in `.copier/`, not `.github/tools/`, because Dependabot can't open uv pull requests under `.github/` ([repo-template#180](https://github.com/ZeleMate/repo-template/pull/180)).

_Amended 2027-01-01 ([#318](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/318)):_ four template files are stricter here, so keep these changes on a `copier update`. `bootstrap-github.sh` compares lists in full: an extra entry is drift, except an extra required status check or an additive rule (never a `merge_queue` or duplicate rule type), which only asks for more. `settings-requirements.json` also requires the Actions allowlist, and it lists every action we call and no other. `scripts/checks/bootstrap-github.sh` tests this against a fake `gh`. In `.pre-commit-config.yaml`, pip takes no release younger than 7 days for a Python hook or for what builds it. That option is pip's, so run the hooks with `pre-commit`, not `prek`. `dependabot-automerge.yml` is tighter than the template too (ADR 0014), tested by `scripts/checks/dependabot-automerge.sh`. CODEOWNERS names the owner of each file, and the ruleset doesn't require their review.
