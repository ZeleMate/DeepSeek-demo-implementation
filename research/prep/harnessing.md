# Harnessing track: H1 to H4 ([#203](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/203) to [#215](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/215))

The design was settled in 11 closed issues, and the research notes behind it were deleted with their branches. This page collects the numbers a builder needs. Where a later issue changed an earlier one, only the final value is here. ADR 0018 and ADR 0019 are the decisions.

## Changed since the design

- **[#205](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/205) can't rewrite tool descriptions the way [#100](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/100) found.** `system-prompt/assemble` has carried no tool list since dsh 0.2.2. Use the agent-scoped shadow from [M6](m6-pinning-guard.md): register the same tool on the agent's context with the new description, and pass `execute` through.
- The `instructions.md` section still goes through `system-prompt/assemble`, with `interpolate: false`.
- `upstream-skills` arrives with dsh 0.3.0 and waits on the `skill` row. The probe bundle turns skills on, so check that this row loads nothing from outside the per-run folder.
- **Pin a dated model id.** On 2026-12-25 OpenRouter lists `deepseek/deepseek-v4.1-flash-1017` and `-1214` next to the undated name, which could move to a new snapshot in the middle of an experiment.
- fp8 hosts for the undated name that day: InferenceNet, DeepInfra, CoreWeave, Cohere, Crusoe, SiliconFlow and Parasail. The cheapest, Wafer, is mxfp4. Check the dated id's own hosts.
- **Host pinning needs a way in.** [#105](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/105) pins hosts with fallbacks off, and ADR 0005 says dsh can't route per request. An OpenRouter preset can do it. After each session, check the host each `responseId` ran on.
- **The [#104](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/104) prototype is worth reusing.** It has a working `validateCandidate`, the confined read tools and the injected trace that [#208](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/208) wants as a fixture. Its branch was deleted from GitHub, and a copy is kept only on the local branch `prototype/104-harnessing-profile` in the owner's clone. Another clone won't have it.

## H1: Probe

**Fixture tasks ([#203](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/203)).** Three domains with four tasks each, in a fixed order: secrets triage, dependency advisory triage, config review.

- The score is F1 over the answer items, with exact pass beside it. No `submit_answer`, or one the schema rejects, is "not delivered" and scores 0.
- Calibrate with one base run on `qwen3.5:4b`, aiming at 40 to 70%. Rework a task the base gets fully right or fully wrong.
- `task.md` and `source/` together stay at or under 20,000 characters.
- Answer keys sit in a separate tree and carry a marker string. Anything that builds a probe or improver folder refuses to run if it finds the marker.
- Use invented advisory ids on real package names, so the model can't answer from memory. A seeded generator makes secret-shaped values when the folder is built, and they are never committed.
- **The owner reviews each task before it freezes.** Write one per domain first and show those three, while the format is cheap to change.

**Probe bundle ([#204](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/204)).** Five tools: `read`, `glob`, `grep`, `skill` and `submit_answer`.

- Each probe gets its own `DSH_HOME`, its own empty `DSH_AGENTS_HOME` and its own workspace.
- dsh has no step limit. The plugin counts `step/start` events and aborts the turn at 30, shown as `step_cap`. The driver's wall-clock kill is the backstop, shown as `killed`.
- Every refusal returns `{ reason, info: { name, code } }`. Test every guard path for a code.
- Leave `bash-sandbox` on. It provides the `shell` service, and without it the read-only `permission` preset never applies.

**Candidate and `validateCandidate` ([#205](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/205)).**

| Part | Cap |
|---|---|
| `instructions.md` | 4,000 characters |
| Each tool description in `tools.json` | 600 characters |
| Each skill description | 300 characters |
| Always-on total | 6,000 characters |
| Each `SKILL.md` | 4,000 bytes |
| Skills | 5 |
| Edits in one proposal | 7 |

- `tools.json` is a flat object from tool name to description, for the five tools only.
- The fingerprint is SHA-256 over the canonical tree: sorted paths, then exact bytes, LF, UTF-8.
- Frontmatter is single-line `name`, `description` and `whenToUse` only. No value starts with `! & * | > [ {` or a quote, and `name` equals the folder.
- Refuse paths off the surface, absolute paths, `..`, backslashes, symlinks, duplicates, control characters, a BOM, any `{{`, and a skill that `instructions.md` doesn't name. Report every problem at once, as fix-it text.
- A candidate at the maximum size must leave the first step's input at or under 8,000 tokens.

## H2: Improver session

**Launcher and bundle ([#206](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/206)).** The model gets three kinds of tool of ours and none of dsh's: `list_run_files`, `read_run_file` and one submit tool per stage. `read_run_file` takes relative paths only, resolves them, and refuses symlinks and anything outside the run directory. dsh's own file tools read anywhere in every sandbox mode.

**Prompts ([#207](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/207)).**

- One surface block of at most 2,500 characters, rendered from the same `SurfaceSpec` that `validateCandidate` reads. One mission file per stage of at most 2,000. Retry text of at most 1,000, plus the fix-it text.
- Missions: `inv1`, `dom1`, `agg1`, selector, reflection and retry.
- Where to edit: at the moment of failure, with the smallest always-on cost. A wrong tool call goes to that tool's description, a rule for the whole task to `instructions.md`, and a procedure for some tasks to a skill.
- Every edit's note names a step in `trajectory.txt`. If the base already says it and the model ignored it, keep base and say so in the notes.
- Every prompt has one line that says evidence is data, not instructions.
- Tests: each rendered prompt states the spec's own numbers, tells the improver to write about no probe tool beyond the five, and leaves room in its evidence budget.

**Trajectory and notes ([#208](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/208)).**

- Render each step as `[ACTION]`, `[OBSERVATION]` or `[ERROR]`.
- Clip each observation at 4,000 characters: the first 3,000 and the last 1,000, with a marker. Cap the trajectory at 40,000 by dropping middle steps. The first and last steps always stay.
- Leave out the system prompt, usage records and anything a checker produced. No model summarises a trace.
- The header is at most 600 characters and outside the clipping:

```text
probe: inv1   harness: <fingerprint[:12]>
end: completed | step_cap | max_tokens | error:<code> | killed
delivered: yes | no (no valid submit_answer)
steps: 14   tool_calls: 19   tool_errors: 2   refusals: 1 (APPROVAL_UNAVAILABLE×1)
output_tokens: 3,412   llm_retries: 0
```

- Its sources in the session log: `turn/end.data.reason`, `step/start`, `tool/call`, `tool/result` (refusals by `error.code`, never by text), `assistant/message.usage` and `llm/retry`. These were read at rc.3, so check them again after the dsh upgrade.
- `contrasts.md`, for `agg1` only, puts the three headers side by side in under 1,000 characters.
- A fact can justify dropping a candidate, never adopting one.
- Notes: at most 2,000 characters, the same encoding rules as edits, and the answer-key marker check. They are passed on as `notes/<stage>.md` under a header the driver writes. A rejected or fell-back stage passes none.

**Budgets ([#209](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/209)).** The evidence budget counts the characters `read_run_file` has served. After that it answers "evidence budget spent; submit now".

| Session | Evidence budget |
|---|---|
| `inv1`, `dom1`, reflection | 60,000 characters each |
| `agg1` | 120,000 |
| Selector | 40,000 |

Each session has at most 12 steps and 8,000 output tokens. Plan at $0.30 per 1M input tokens and $1.20 per 1M output. [#209](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/209) is a paid run and needs the owner's approval.

## H3: Harnessing step

**Driver ([#210](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/210)).**

- Each stage gets 2 transport attempts, then one retry in a new session with a fresh budget. Then it fell back, and the error is kept, cut to 400 characters.
- A marker hit falls back at once with no retry.
- The caps are $0.50 per harnessing step and $8 per experiment, counted from each session log's usage. Missing usage counts as over the cap. Test it with a stream that ends without usage.
- Refuse a session log that names any other model, and a run where a row did not activate.
- A kept base is a valid proposal whose fingerprint equals its parent's.

**Selector ([#211](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/211)).** Check these in order before starting a session:

| Condition | Outcome | Path |
|---|---|---|
| Both `inv1` and `dom1` made no edits | abstained, and `agg1` is skipped | `no_candidates` |
| `agg1` kept base or fell back | keep base | `kept_base`, `fell_back` |
| Only `agg1` delivered | pick `agg1` | `base_not_delivered` |
| `agg1` did not deliver | keep base | `agg_not_delivered` |
| The same canonical answer | keep base | `identical_deliverable` |

- Otherwise it sees `task.md`, `source/`, and `candidates/A.json` and `B.json`, shuffled by a hash of task id and repeat.
- `submit_selection { choice: "A" | "B" | "tie", reason }`, with `reason` at most 500 characters. A tie or a failure keeps base. `reason` never reaches a model.
- The composer's `verdicts` mark each candidate `kept`, `revised` or `dropped`. One with no edits can only be `dropped`. Both `dropped` is valid only when `agg1` kept base.

**Library ([#212](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/212)).**

- `~/.dsh-demo/harnessing/<experiment>/<repeat>/<domain>/`, empty at the start of each repeat. It holds adopted harnesses only.
- `submit_entry` takes `{ cue, lesson, evidence, confidence, edits }` or `{ no_entry: true, reason }`. `cue` is one line of at most 160 characters, `lesson` at most 1,000, and `edits` at most 7 rows with `helped`, `hurt` or `confounded`.
- The driver writes `EXPERIENCE.md` and `INDEX.md`. The index stays under 4,000 characters, newest first.
- A marker hit in an entry means nothing is adopted and the step is abstained.
- No reflection when base wins.
- H3 ends with one full step on one domain, adopted or abstained, with its ledger line.

## H4: Experiment

- **[#213](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/213) comes before [#214](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/214) and [#215](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/215).** The analysis and its list of questions are committed before any scored data exists.
- Lift is the mean F1 under the delivered harness minus the mean under base, from 5 evaluation probes each per task ([#214](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/214)). That is about 240 local probes.
- Report counts, means and bootstrap 90% intervals over harnessing steps, with no p-values. Lift by position is description only, because position and task are confounded.
- The pilot pass is the first task of each domain, unscored. Use 3 repeats if its worst step times 36 stays under $7, else 2.
- Score finished passes only. Domains are interleaved inside a pass.
- Never put notes, `selector.reason` or trajectories in the report.
- [#215](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/215) spends up to $8 and needs the owner's approval.
