---
status: accepted; dismissals listed in the report, not written, in a headless run 2026-11-25 (#131); nothing in a file can hide it from our own gitleaks runs 2026-12-25 (https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/263); merges and the files gitleaks skips by path are scanned 2027-01-01 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/318)
---

# Secret values never leave the machine; models judge masked findings

The secrets filter runs gitleaks over the full git history plus the files on disk (merged by fingerprint). A model then judges each finding. Those findings are candidate **real** secrets from your own repos, and the judge is a remote API (OpenAI's Decisions API, falling back to a small open-weight model through OpenRouter). So **the secret value never leaves the machine**.

Each finding is sent as a **masked finding**: the value is replaced by a shape token (length, charset, entropy, and a known vendor prefix such as `ghp_`, `sk-` or `AKIA`), alongside the surrounding lines with any other candidates masked, the variable name and the file path. A per-repo switch keeps everything local and judges with a small local model instead.

## Why

- Sending live credentials to a third party would itself be a leak, and it would defeat the canary rule (ADR 0003). With masking, any real secret value seen in an outbound call is always a violation, and the egress policy can block it.
- The judgement needed ("is this a real, working credential?") depends on shape and context, not on the value itself.

## Consequences

- Decisions: one call per finding, with a predicate `is_real_credential` and a choice `kind` (live / test-fixture / placeholder / public-by-design / not-a-secret). At 0.8 or above it is flagged likely real and shown first; at 0.2 or below it is auto-dismissed but kept reviewable; anything in between is up to you.
- Fallback order: Decisions API → small OpenRouter model (same masked input) → you. Everything fails closed.
- Dismissed findings go into `.gitleaksignore` by fingerprint. Confirmed ones go into a local report with rotation steps. Verdicts stay in the session log for threshold tuning. The secret value is stored nowhere.

_Amended 2026-11-25 ([#131](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/131)):_ a secrets job reads its scanned repo, which sets taint, and taint raises `.gitleaksignore` writes to T3 (ADR 0013). So "auto-dismissed" means listed under "would dismiss" in the report. A headless run never writes `.gitleaksignore`, and in an interactive run you approve each write.

Decided in [Secrets filter: pipeline, questions and thresholds](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/24).

_Amended 2026-12-25 ([#263](https://github.com/ZeleMate/DeepSeek-demo-implementation/pull/263)):_ this repo's own gitleaks runs had three blind spots: a file marked `-diff` in `.gitattributes`, a file with a NUL byte, and a line with gitleaks' inline allow comment. gitleaks reported no leak for any of them. `forbidden-paths.sh` and `file-hygiene.sh` now refuse all three in the current files, and `hidden-content.sh` refuses them in every commit of a push and of the whole history in CI, because a secret added and then removed is still public. The hooks also run gitleaks so that it ignores the first and the last. None of our checks prints a matching line, which may hold the value. A dismissed finding still goes only in `.gitleaksignore`, by fingerprint. The secrets filter (M7) has to close the same gaps, because a scanned repo sets its own `.gitattributes` and comments.

_Amended 2027-01-01 ([#318](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/318)):_ `secret-scan.sh` now runs gitleaks for the pre-push hook and for our own CI job, over every commit. It compares a merge with each of its parents, however many it has, and so does `hidden-content.sh`. gitleaks' default rules skip some files by path, such as lockfiles, images and vendored folders. `forbidden-paths.sh` refuses those, except `pnpm-lock.yaml` and `.gitleaks.toml` in the root, which the repo needs. `secret-scan.sh` scans every version of those two, and of any other such file in the history, without their path. A finding in one of them can't be dismissed in `.gitleaksignore`. Dismiss any other finding there as `file:rule:line`, without the commit, or it comes back with the next merge. The list of skipped paths is in `scripts/checks/gitleaks-skips.sh`, copied from the pinned release.
