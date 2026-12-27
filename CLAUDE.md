<!-- markdownlint-disable-next-line MD041 -->
@AGENTS.md
@docs/agent-rules.md

## Claude Code specifics

- Before opening a PR, run the `spec-review` skill (diff vs. the linked issue/ADR) and `/code-review`.
- Hard limits are enforced in `.claude/settings.json` (reading and editing files), lefthook and CI, not in this file. Shell commands are left to your permission mode.
- Path-specific rules live in `.claude/rules/`.
- Put personal preferences in `CLAUDE.local.md` only if you also keep the two imports at the top of this file; Claude Code otherwise skips both files.

## Agent skills

### Issue tracker

Issues live in this repo's GitHub Issues, reached with the `gh` CLI. See [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).

### Triage labels

The five default triage labels, each named after its role. See [docs/agents/triage-labels.md](docs/agents/triage-labels.md).

### Domain docs

Single-context: one root `CONTEXT.md` and `docs/adr/`. See [docs/agents/domain.md](docs/agents/domain.md).
