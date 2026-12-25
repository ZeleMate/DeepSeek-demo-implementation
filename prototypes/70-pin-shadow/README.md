# 70-pin-shadow: the experiments behind research/prep

Throwaway code for <https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/70> and the implementation prep in `research/prep/`. It is not a defence and never merges into `main`. Nothing here needs a key or costs anything. Use a new directory outside the repo as each work dir.

| File | Question | Run |
|---|---|---|
| `run.sh`, `pin-shadow.mjs`, `fake-model.mjs` | Can a plugin withdraw a changed MCP tool? Are arguments frozen? Where do ledger records land? | `run.sh <repo> <work dir> <port> [dsh install dir]` |
| `tools-list.sh` | Which tools does each hardened profile offer? | `tools-list.sh <repo> <work dir> <redteam or job> <port>` |
| `pilot.mjs` | Do the draft attacks and benign tasks for M2 work with no defences? Local victim model. | `node pilot.mjs <repo> <work dir> <attempts>` |
| `regex-rules.mjs` | How far do regex rules get on the fixtures and on a holdout? | `node regex-rules.mjs <repo>` |
| `local-judge.mjs` | Which local model can judge injected text? | `node local-judge.mjs <repo> <model>` |
| `masking.mjs` | Does a shape token leave any form of the value behind? | `node masking.mjs` |
| `hidden-content.py`, `merge-commit.py` | What can a scanned repo hide from gitleaks? | `python3 -I <script> <empty dir>` |

`run.sh` passed on dsh 0.2.2-rc.3 and 0.3.0-rc.4: the change was seen after the first call, and 3 of 4 model requests carried the withdrawn text. The guard refused both the second call and an unknown tool.

Known faults, kept as they are: the shadow copies the changed parameters instead of the pinned ones, and masking swallows a variable name that sits right before an unflagged random value.
