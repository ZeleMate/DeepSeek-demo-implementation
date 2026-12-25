# M7: secrets filter ([#71](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/71) to [#75](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/75), [#259](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/259))

## A scanned repo can hide its secrets from gitleaks, or run a command

Tested with gitleaks 8.30.1 on a throwaway repo with planted synthetic tokens.

| What the scanned repo holds | Effect on a plain scan |
|---|---|
| Its own `.gitleaks.toml` | 0 findings |
| Its own `.gitleaksignore` | 0 findings, even with `-i` pointing at an empty folder |
| gitleaks' inline allow comment on the line | That finding disappears |
| A `.gitattributes` line that marks a file `-diff` | That file's findings disappear |
| A NUL byte in the file | That file's findings disappear from the history scan |
| A secret that exists only in a merge commit | Not found, because `git log -p` skips merges |
| `textconv` in its `.git/config` | **git ran the configured command** during the scan |

A scanned repo is untrusted data (ADR 0009), so [#71](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/71) has to scan a copy:

```sh
# history: a mirror drops the repo's own git config
GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
  git -c core.hooksPath=/dev/null clone --mirror --no-local "$repo" "$tmp/history.git"
export GIT_ATTR_SOURCE=$(git hash-object -t tree /dev/null)   # no .gitattributes applies
gitleaks git "$tmp/history.git" --log-opts='--full-history --all --text --diff-merges=remerge' \
  --ignore-gitleaks-allow -c "$our_config" --no-banner -f json -r -

# files on disk: a copy without the root .gitleaks.toml and .gitleaksignore
(cd "$tmp/files" && gitleaks dir . --ignore-gitleaks-allow -c "$our_config" --no-banner -f json -r -)
```

In separate tests on git 2.98.0, these options found every planted token above, and the mirror ran no command. For the findings a plain scan also sees, the fingerprints were the same. Make the whole table one test for [#71](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/71).

- `$our_config` holds `[extend]` with `useDefault = true`.
- `-r -` writes the report to stdout, so no raw value reaches the disk. Don't use `--redact`: it removes the value before the shape token is made.
- Exit code 0 means no findings and 1 means findings. Treat anything else as a failed scan, never as a clean one.
- The history fingerprint is `<sha>:<file>:<rule>:<line>` and the disk one is `<path>:<rule>:<line>`. They never match each other. "Merged by fingerprint" (ADR 0004) therefore has to mean: same file, rule and value.
- Making the copies writes files. The tool does that itself, in a private temporary folder, before the read-only sandbox starts. The copy holds real secrets, so set mode 700 and delete it on every exit path.
- Copy without following links, so a link in the repo can't pull in outside files.
- Report what the repo's own ignore file and inline allow comments would have hidden. That is useful to know in its own right.

## Tool ([#71](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/71))

- `ctx.sandbox.confine(argv, policy)` returns `{ argv, enforcement, … }` or rejects with `SANDBOX_UNAVAILABLE`. Refuse unless `enforcement` is `full`.
- The model passes nothing but which repo to scan, by name, from a list the launcher sets. A path from the model is one more thing to check.
- The tool's result is masked findings. The raw report never becomes a tool result, because that goes straight to the remote model.

## Masking ([#72](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/72))

A draft that passed on synthetic values:

- The token looks like `<masked len=40 set=alnum entropy=5.2 prefix=ghp_>`. Charsets are digits, hex, alnum, base64ish and mixed.
- Mask every form of the value in the surrounding lines: as written, URL-encoded, JSON-escaped, in base64, and each line of a multi-line key.
- Replace the longest values first, so one secret inside another leaves nothing behind.
- Then mask any run of 20 or more characters with entropy of 3.5 or above that gitleaks didn't flag. This also masks commit hashes, which is acceptable.
- **The draft's bug to avoid:** with `=` in that run's charset, `other=Zk3v…` lost its variable name too. ADR 0004 wants the name kept.
- Short values matter. A 6-letter password is masked where the finding is, and everywhere else in the context.
- File paths and commit messages can hold secrets too. Mask them the same way.

Tests: a property test with random secrets in random contexts that asserts no form of the value is left, and an end-to-end test where a scripted model on loopback records every request body.

## Judge ([#73](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/73))

- The Decisions API takes a predicate `is_real_credential` and a choice `kind` in one request. A `refusal` goes to the next backend.
- The fallback, `nvidia/nemotron-3.5-lightning`, is still on OpenRouter and its hosts list structured outputs. ADR 0005 avoids fp4 and int4 endpoints. On 2026-12-25 that rules out Darkbloom and DeepInfra and leaves CoreWeave (bf16) and Fireworks (precision not stated).
- The fallback writes its own probability, which is not calibrated. Never auto-dismiss on it: at 0.2 or below it still goes to the owner.
- The local-only mode uses M5's local backend with this question.

## Outputs ([#74](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/74))

- The sandbox is read-only, so the report needs its own narrow write. A tool that writes one fixed path outside the scanned repo is enough. Write to a temporary file, rename it, read it back and compare the hash.
- The report has fingerprints, masked values and rotation steps, never a raw value.
- Dismissals: see owner decision 5. If they stay in the scanned repo's `.gitleaksignore`, the scan can no longer ignore that file, and the hiding problem returns.

## CredData ([#75](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/75))

Measured at commit `0d706cdf264799479729cedc66d21dd80321e912`, Apache-2.0. The README's own numbers are out of date.

- 68,101 labelled rows in 337 repos: 15,758 true, 48,261 false and 4,082 `X` (placeholder or test).
- **10,627 of the true rows sit in test paths**, and one repo supplies 5,171 of them. The five largest supply 7,727. A plain sample would mostly measure one repo.
- So: at most 10 rows per repo, stratified by label and category, with a fixed seed. Report the test-path slice apart. Leave out `X`.
- The sample must be rows that gitleaks also flags. Run gitleaks first, join on file and line, then sample. Rows gitleaks misses are its recall, not the judge's.
- The values in the dataset are obfuscated. The files come from its `download_data.py`, which clones the repos (Python 3.10, Linux recommended). Keep them outside our repo and commit only the ids.
- F1 depends on how many true rows the sample has. Commit the counts next to it.
- The cost is a few cents.

## [#259](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/259)

ADR 0017 lists M7 in the sweep, but M7 adds no defence. See owner decision 8.
