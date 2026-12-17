# Contributing

This is a one-person project. Issues and bug reports are welcome. For larger changes, open an issue first so we can agree on the approach.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Workflow

1. Branch from `main`.
2. Make the change with tests. Install the hooks once with `lefthook install`, and run `lefthook run pre-commit --all-files` before pushing.
3. Open a PR into `main` with a Conventional Commits title (`feat: …`, `fix: …`). It is merged with a merge commit.
4. CI must pass and review threads must be resolved. Read [AGENTS.md](AGENTS.md) and the ADRs in [docs/adr/](docs/adr/) first.

Security issues: see [SECURITY.md](SECURITY.md).
