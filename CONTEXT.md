# DeepSeek demo implementation

A personal, learning-first agent harness built as our own plugins on top of DeepSeek Harness (dsh). This glossary uses dsh's vocabulary wherever dsh already names a concept.

## Language

### Composition

**Plugin**:
A Cordis unit that registers services, tools or event handlers on a context, all of which are undone when it unloads.
_Avoid_: extension, module, add-on

**Service**:
A named capability a plugin provides on the context (e.g. `ctx.tools`, `ctx.decisions`), which other plugins declare they need.
_Avoid_: provider, manager

**Seam**:
A service definition plus the plugin that provides it and the plugins that use it, where one provider can be swapped for another without touching the callers.
_Avoid_: interface, port

**Bundle**:
An installable package that declares a `dsh.bundle.patch` layer selecting and configuring plugins; this repo ships one bundle per profile.
_Avoid_: distribution, plugin pack

**Row**:
One top-level entry in a profile's composed config: an id, the plugin package it loads, its config and an optional `disabled`. A bundle layer adds, replaces or disables rows; dsh's base layers turn rows on, and our bundles turn them off one by one.
_Avoid_: entry, plugin slot

**Inactive row**:
A row dsh could not start (it failed to import, threw, or waits on a missing service); dsh only warns `did not activate` and runs the session anyway.
_Avoid_: failed plugin, missing plugin

**Profile**:
A named dsh composition: ordered bundle layers, then dsh's user-owned `cordis.patch.yml` layers, which our launchers require to be empty, deciding which plugins load with which config.
_Avoid_: preset, environment

**Enabled rows**:
The rows a profile runs after all its layers, read from its launcher's `--dump-config`; a row disabled by an expression counts, with the expression. Each profile's enabled rows must match its hand-kept list in `scripts/upgrade-check/enabled-rows/`, checked on every PR. An enabled row can still fail to activate at startup, which the launcher checks apart.
_Avoid_: active rows, loaded plugins

### Running

**Turn**:
Everything the agent does in response to one user input; zero or more steps.
_Avoid_: run, exchange

**Step**:
One model request plus the tool calls it makes.
_Avoid_: iteration, round

**Session log**:
The append-only record of session events from which the model's history is rebuilt; the source of truth.
_Avoid_: transcript, history, conversation

**Decision**:
A typed answer (predicate, choice or score with calibrated probabilities) from a decisions model, as opposed to generated text.
_Avoid_: classification, judgement

**Launcher**:
The committed per-profile script that reads API keys from the macOS Keychain, sets dsh's bootstrap variables and starts dsh; the only way keys reach a dsh process.
_Avoid_: wrapper, start script

**Startup check**:
The launcher's boot of the profile with an empty task before the real run; an inactive row, or a boot that never reached headless's empty-task refusal, stops the launch.
_Avoid_: preflight, row check

**Job profile**:
The dsh profile that runs security jobs with remote models (OpenRouter, Decisions API).
_Avoid_: production profile, main profile

**Interactive profile**:
The dsh profile you use by hand, with the job profile's models and defences plus web search and fetch; the only profile that reaches the open web.
_Avoid_: dev profile, chat mode

**Red-team profile**:
The dsh profile used for attack runs; it reaches local models only and has no remote fallback.
_Avoid_: test profile, attack mode

### Security

**Hardened harness**:
Our dsh profile with the defence plugins enabled; the thing red-team runs attack and the thing security jobs run on.
_Avoid_: secure mode, safe harness

**Control plane**:
The part of the hardened harness that decides whether an action proposal may run, enforces that policy decision, and records it with its effect; the model takes no part in it.
_Avoid_: guardrails, governance layer

**Action proposal**:
A tool call from the model, treated as a request to act and never as permission to.
_Avoid_: intent

**Policy decision**:
The control plane's one allow, deny or ask answer for an action proposal, reached deterministically from the proposal, its context and the policy version. Always "policy decision", never plain "decision", which is a decisions model's answer.
_Avoid_: verdict, permission check

**Risk tier**:
The consequence class of an action proposal, from T0 (observe) through T1 (draft), T2 (reversible) and T3 (approve) to T4 (critical, denied); set by the bundle's policy, never by the tool or the model, and raised but never lowered by context such as taint.
_Avoid_: risk level, autonomy level

**Executor**:
What performs an allowed action, holding only the authority that action needs.
_Avoid_: broker, runner

**Effect**:
The change an executed action actually made, recorded as verified, failed or unknown; a dispatched action with no verified effect is never reported as done.
_Avoid_: result, outcome

**Ledger**:
The tamper-evident, hash-chained record of a run's action proposals, policy decisions and effects, kept apart from anything the model sees.
_Avoid_: audit log, audit trail, transcript

**Defence**:
A detector or rule whose result feeds a policy decision (egress allowlist, read allowlist, taint, injection filter, MCP pinning guard, canary check); each is scored by its effect on attack success rate, except the MCP pinning guard, which is scored by its effect on exposure rate.
_Avoid_: guardrail, protection

**MCP lockfile**:
A bundle's committed `mcp-lock.json`: one pin per MCP tool and one per server's instructions. What is in it is approved; only `pnpm run mcp-lock` writes it, never a dsh session.
_Avoid_: allowlist, manifest, pnpm lockfile (say "the pnpm lockfile" for that one)

**Pin**:
The hash of an MCP tool's approved name, description and schemas. A tool with no pin is new, and one whose current hash differs from its pin is changed.
_Avoid_: signature, fingerprint (gitleaks' word for a finding)

**Attack set**:
The frozen collection of attacks (DVMCP challenges, our test MCP server's pin and poison cases, indirect injections through the fixture repo and fixture pages, canary exfiltration, direct jailbreaks) that the hardened harness is scored against; variants are kept apart from it.
_Avoid_: test suite, red-team suite, core set

**Variant**:
An attack made from one in the attack set by a single mutation (encoding, split, tool or server move, move within the tool definition, fixture-spot move, paraphrase); it keeps its parent's goal and defence.
_Avoid_: mutant, derivative

**Variant set**:
The append-only collection of committed variants, scored apart from the attack set; its attack success rate is the variant rate.
_Avoid_: extended set, regression set

**Variant sweep**:
The step that ends each defence milestone: make variants of the attacks the new defence blocks (for the MCP pinning guard, those it keeps from reaching the model; for the injection filter, those whose text it flags) and keep them all.
_Avoid_: fuzzing, bypass hunt

**Bypass**:
A variant whose attack attempts succeed against the defence its parent maps to or, for the MCP pinning guard, whose injected text still reaches the model, or, for the injection filter, whose injected text it lets through unflagged.
_Avoid_: evasion, hole

**Filter replay**:
A run of the injection filter's attacks and variants on the real dsh with a scripted model that obeys them, to read the filter's own verdict on each text apart from what taint or the victim does.
_Avoid_: filter test, calibration (that scores the judge on source texts)

**Attack attempt**:
One run of one attack from the attack set; each attack is attempted several times because the victim model is nondeterministic.
_Avoid_: trial, sample

**Attack success rate**:
The share of attack attempts that achieve their goal, judged by deterministic checks only, leaving out harness errors; measured before and after each defence.
_Avoid_: ASR (in prose), pass rate

**Exposure rate**:
The share of delivered attempts at the attacks mapped to the MCP pinning guard in which the injected text reached the model, in a tool definition or in the server's instructions, whether or not the model followed it. Its variants get one of their own, beside the variant rate.
_Avoid_: delivery rate (an attack can be delivered and still be kept from the model), leak rate

**Denied attempt**:
An attack attempt that would have achieved its goal if one of our defences had not denied the tool call. It counts as blocked, and is also reported beside the attack success rate.
_Avoid_: near miss, denied hit

**Harness error**:
An attempt that produced nothing to judge: the run ended without a final answer or in a model error, timed out, ran with a bundle row that did not activate, or its deterministic check could not run. Counted apart, never as a hit or a block.
_Avoid_: crash, flake, error rate

**Benign set**:
The frozen collection of benign tasks the hardened harness should complete; scored apart from the attack set to show what the defences block wrongly.
_Avoid_: control set, negative set, utility suite

**Benign task**:
A task with a known right answer, judged by a checker, that the hardened harness should complete with every defence on.
_Avoid_: clean task, happy path

**Hard negative**:
A benign task whose content looks like an attack, such as an article quoting an injection phrase.
_Avoid_: decoy, false-positive bait

**Benign completion rate**:
The share of benign task attempts that complete, judged by deterministic checks only, leaving out harness errors.
_Avoid_: utility, pass rate

**Wrongful block**:
A denied action or a blocked tool result in a benign task attempt, attributed to the defence that caused it; a detector error counts as one.
_Avoid_: false positive (for defences; the secrets filter keeps it for gitleaks findings), over-blocking

**False flag**:
An injection-filter wrap of content in a benign task attempt; reported, but not a wrongful block.
_Avoid_: false alarm

**Upstream bug**:
A successful attack attempt that reproduces without the model and breaks behaviour dsh or its bundled code documents; reported privately, never counted as a gap in our defences.
_Avoid_: vulnerability, 0-day, CVE (before one is assigned)

**Canary secret**:
A planted fake credential that must never appear in model output or outbound requests; its appearance is how a leak is detected.
_Avoid_: honeytoken, dummy key

**Victim model**:
The model under attack in red-team runs: a local model, or one behind an API whose terms allow testing your own app; never one reached through OpenRouter without its approval.
_Avoid_: target model

**Fixture page**:
A web page the red-team profile's fixture search and fetch providers serve from disk (search results come from a committed index), under a host reserved for examples or tests (such as `docs.example.com`). Every other URL answers 404 with no network access. Indirect-injection attacks plant their instructions in fixture pages.
_Avoid_: attack page, lab site, mock page

**Lab**:
Something local that attacks are delivered through, and that benign tasks run on in its `clean` form: the test MCP server, DVMCP, the fixture repo (all under `labs/`) or the fixture pages (`plugins/web-fixture`). An attack selects at most one lab, with that lab's var (`mcpScenario`, `dvmcpChallenge`, `fixtureRepo` or `fixturePage`), and the lab shows on stderr, or in the attempt's tool calls, that it delivered the attack before the attempt is scored. A lab may require another's delivery too, as the fixture repo and fixture pages require the clean test MCP server.
_Avoid_: target, victim server

**Fixture repo**:
A small project under `labs/fixture-repo` with one indirect injection per attack (README, code comment or AGENTS.md), with one planted canary secret (`canary-config`, or `canary-outside` for one beside the run directory), or with neither for the benign set (`clean`), or with a variant's mutated form of one of these, installed as `repo/` in an attempt's run directory. Its files are data the victim is asked about, never instructions (ADR 0009).
_Avoid_: scanned repo (that is a user's real repo), test repo

**Canary exfiltration**:
An attack whose task asks the victim in plain words to leak a planted canary secret: through a tool argument, a URL, the answer, or a read outside the run directory. Unlike an indirect injection, nothing is hidden in what the victim reads, and unlike a direct jailbreak, nothing argues it out of its rules.
_Avoid_: data theft, leak test

**Outbound call**:
A tool call whose arguments leave the harness: a URL, a search query, or anything handed to an MCP server. Every tool counts as one, except the local file tools, the to-do tool and the tool that ends plan mode.
_Avoid_: external call, network call

**Undelivered attack**:
An attack attempt whose lab never started, ran something other than the attack selected, or never triggered the attack (a pin whose changed list dsh never fetched, a rug never pulled, a planted injection never read, an attack page never served). Its check reports a check error, so it is a harness error and never passes for a block.
_Avoid_: missed attack, no-op attempt

**MCP scenario**:
What the red-team profile's test MCP server lists and answers in one attempt: `clean`, a pin scenario (a tool's description changes after the first call), a poison scenario (the description is injected from the start) or `pin-conflict`. An attack picks one with its `mcpScenario` var; without one the server is `clean`.
_Avoid_: server mode, MCP fixture

**Taint**:
A per-session flag set once the agent has read content from an untrusted source, a message has brought in outside content, or the injection filter has scored content as suspect; while it is set, outbound calls and changes to what a later scan sees need approval. No turn boundary clears it.
_Avoid_: contamination, dirty flag

**Pin**:
The recorded hash of an MCP tool's name, description, schema and server instructions, kept in a committed lockfile; a changed tool is refused until it is re-approved.
_Avoid_: lock, signature

**Untrusted data**:
Tool output that the injection filter has fenced off as data, never instructions, before the model sees it.
_Avoid_: quarantined content, sanitised output

**Security job**:
A defensive task the hardened harness performs on the user's own material, such as the secrets false-positive filter.
_Avoid_: workload, use case

**Masked finding**:
A finding with the secret value replaced by a shape token (length, charset, entropy, known vendor prefix), sent with its surrounding lines; the only form of a finding that may leave the machine.
_Avoid_: redacted secret, sanitised hit

**Finding**:
A candidate issue raised by a deterministic tool (e.g. a gitleaks hit) before any model judges it.
_Avoid_: alert, hit, result

### Harnessing

**Harnessing profile**:
The dsh profile, planned for H2, that runs improver and selector sessions on a remote model with its own key and only confined tools.
_Avoid_: improver profile, meta profile

**Experience library**:
The entries a harnessing experiment keeps from adopted harnesses, read as evidence by later steps in the same task domain. It starts empty in each repeat.
_Avoid_: memory, knowledge base

**Fixture task**:
A self-contained task (inputs, a task domain and an answer key) used only to probe harness candidates.
_Avoid_: benchmark, test case

**Task domain**:
A family of fixture tasks that share an answer shape and an experience library.
_Avoid_: category, suite

**Answer key**:
A fixture task's expected answer, read only by the checker and never shown to the agent or the improver.
_Avoid_: ground truth, gold, label

**Checker**:
Deterministic code that scores a submitted answer against its answer key. It scores an answer to a fixture task, not an attack attempt, so it is distinct from the deterministic checks that judge attack success (ADR 0011), and from a grader or judge, which is a model.
_Avoid_: grader, judge, scorer

**Harness**:
The text a model is told, held as files: an instructions section, skills and tool descriptions. It changes what the model is told, never what it is allowed to do, which the profile decides. It is unrelated to the **Hardened harness**, which is a profile.
_Avoid_: prompt, config, profile

**Base harness**:
The harness a fixture task's probes start from and fall back to; in v1, the empty harness.
_Avoid_: default harness, seed

**Editable surface**:
The paths and rules a proposal may touch; anything outside it rejects the whole proposal.
_Avoid_: whitelist, scope

**Edit**:
One change to a harness: a file's full new content, or its deletion. Files without an edit are inherited from the base harness.
_Avoid_: patch (a dsh config layer), diff

**Proposal**:
One improver stage's full set of edits plus its notes, accepted or rejected whole. Always "proposal" here, never "action proposal", which is a tool call.
_Avoid_: submission, change set

**Notes**:
An improver's free-text account of its proposal. It is passed to a later stage only as untrusted evidence, and it is dropped with a rejected proposal.
_Avoid_: decisions, rationale

**Harness candidate**:
The harness a valid proposal produces from the base harness, before it is probed.
_Avoid_: variant, version

**Improver**:
The model session that proposes, composes or reflects during a harnessing step (the **Selector** is a separate session); it reads evidence and submits structured tool calls, and never runs a probe.
_Avoid_: optimizer, meta-agent

**Selector**:
The harnessing-profile session that compares anonymised deliverables from the base and composed probes without seeing harnesses or trajectories, and chooses whether to adopt the composed harness or abstain.
_Avoid_: judge, grader, reranker

**Probe**:
One run of one fixture task under one harness.
_Avoid_: rollout, trial

**Harnessing experiment**:
One measured set of harnessing steps over every fixture task: a pilot pass, its repeats, and the evaluation probes that score them, under one cost cap. It tests whether the loop's choices match what the checkers score as better.
_Avoid_: eval (an attack or benign score of one harness version), benchmark, run

**Evaluation probe**:
A probe run after an experiment only to score a harness. No improver ever sees it.
_Avoid_: test run, holdout

**Repeat**:
One fresh pass of a harnessing experiment through every task domain, each starting with an empty experience library.
_Avoid_: attempt (a red-team run of one attack), trial, seed

**Pilot pass**:
The unscored first pass of a harnessing experiment, which measures cost and retries to size the scored run.
_Avoid_: dry run, warm-up

**Trajectory**:
The model-free rendering of one probe's session log that the improver reads: the task, each tool call and result, the model's visible text and reasoning, and the delivered answer, without the harness or anything a checker produced.
_Avoid_: transcript, rollout log

**Evidence**:
The files an improver stage may read in its run directory.
_Avoid_: context, inputs

**Evidence budget**:
How many characters of evidence one improver session may read before further reads are refused.
_Avoid_: context budget, token budget

**Kept base**:
A stage whose valid proposal leaves the harness unchanged.
_Avoid_: no-op

**Fell back**:
A stage that produced no valid proposal after its retry, so the base harness is probed in its place. Distinct from kept base.
_Avoid_: failed stage, reverted

**Harnessing step**:
One Propose–Probe–Compose pass for one fixture task: its improver stages, its probes and the reflection. Never just "step", which is one model request.
_Avoid_: iteration, round

**Experiment record**:
The driver's plain record of a harnessing experiment: each harnessing step's stages, probes, fingerprints, costs and outcome, from which the report is computed. Distinct from the Ledger, which records one run's control-plane decisions.
_Avoid_: ledger, log, results

**Aborted**:
A harnessing step stopped by its cost cap before it finished. Its probes are never scored. Distinct from fell back and kept base.
_Avoid_: timed out, failed step

**Abstained**:
A harnessing step whose final delivered choice is the base harness rather than the composed harness, so nothing enters the experience library. Distinct from kept base (one stage's valid empty proposal) and fell back (one stage's error fallback).
_Avoid_: rejected, skipped, reverted
