---
status: accepted; async tools named 2026-11-07 (#121); guard deny and per-session taint land with #66; taint sources and raised actions settled 2026-11-25 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/131); dsh freezes a call's arguments before policy runs, checked 2026-12-25 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255); ledger kinds, hash chain, summary and short reason codes settled 2026-12-28 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/63); tiers, guard, approval hash and a cap of 20 built 2026-12-28 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255); taint and the `async-disabled` deny built, `web_search` and the MCP resource tools raised too 2026-12-29 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66); judge records 2026-12-30 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68); an unanswered approval tells the model why 2026-12-31 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/305); an incomplete ledger shows, and its limits are stated 2027-01-01 (https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/318)
---

# The model proposes, a control plane decides, an executor acts

The hardened harness follows the three-plane split from [How to Build a Control Plane for AI Agents](https://towardsdatascience.com/how-to-build-a-control-plane-for-ai-agents/) and NIST SP 800-207's split between deciding and enforcing, read alongside OWASP's [Top 10 for Agentic Applications 2026](https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/) and [AI Agent Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html) (research/control-plane-zero-trust.md).

- **Planning:** the model in dsh's agent loop. Every tool call it makes is an **action proposal**, never permission.
- **Control plane:** our plugins. One **policy decision** (allow, deny or ask) per proposal, reached deterministically from the proposal, its context and the policy version, outside the model. The defences of ADR 0003 become inputs to that policy decision instead of separate gates.
- **Execution:** an **executor** seam that performs allowed actions with only the authority each needs. In v1 its provider is in-process.

This reshapes v1, not a later version: nothing is built yet, and ADR 0012's milestones keep their order. M3 becomes the ledger, M4 the policy decision and its enforcement, and M5 and M6 stay as defences feeding it. Each defence is still scored by its before/after change in attack success rate (ADR 0011).

## Risk tiers

Every tool has a **risk tier**, assigned in the policy table of each bundle's `dsh.bundle.patch`. Our own tools may declare a side-effect class as a hint, but the table wins. An MCP server never chooses its own tier.

| Tier | v1 actions | Policy decision |
|---|---|---|
| T0 observe | gitleaks scan, allowlisted file reads, `web_fetch` to an allowlisted host | allow |
| T1 draft | writing the local findings report | allow, with effect verification |
| T2 reversible | writing `.gitleaksignore`; an MCP tool under test whose pin matches the lockfile and whose arguments pass the egress allowlist | allow; `.gitleaksignore` with effect verification |
| T3 approve | an MCP tool not yet in the lockfile; once taint is set, `web_fetch`, any MCP call and writing `.gitleaksignore` | ask (headless: `unavailable`, so denied) |
| T4 critical | an MCP tool whose pin changed; any tool missing from the table | deny |

The MCP rows follow ADR 0003's pinning guard: a pinned tool runs, a new tool needs approval on first use, and a changed tool is refused until it is re-approved into the lockfile. So headless red-team and job runs can still call the pinned MCP servers under test, and the pinning guard's attack cases measure the guard rather than a blanket denial.

Escalations stack, and a tier is never lowered, least of all because the model sounds confident.

Taint is a per-session flag, and no turn boundary clears it in v1. Content can reach the model in a later turn than the one that read it, as a subagent's answer does in dsh rc.2 ([#121](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/121)). If subagents return, a child's taint passes to its parent.

### What sets taint, and what it raises

Settled in [#131](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/131).

**Sources.** Taint is set by where content comes from, not by what it says. Any read from these sources sets it:

- a file in a scanned repo (ADR 0009), and gitleaks output, which carries that repo's lines;
- a `web_fetch` result, from any host, allowlisted or not;
- any `mcp__*` result, and `read_mcp_resource`, `list_mcp_resources` and `list_mcp_resource_templates`;
- a message whose `source.kind` is not `user` and that carries outside content (runtime-context snapshots are harness-written and excluded);
- the findings report and `.gitleaksignore`, when a later session reads them, because a tainted session wrote them;
- a `dsh-spill-*` file, which counts as the original tool's result.

The trusted side is the short list: the user's own messages and the rest of our workspace. Any source not named on either list counts as untrusted. An injection-filter score of 0.5 or above also sets taint, whatever the source (ADR 0003 #2).

MCP tool descriptions and server instructions are not a source, although they reach the model from the first turn. The pinning guard covers them: a pinned description was approved into the lockfile, and a changed one is withdrawn before it reaches the prompt. Until the guard lands (M6) this is a known gap.

**Raised actions.** While taint is set, actions whose effect leaves the session or outlives it become T3: `web_fetch`, every MCP call, and writing `.gitleaksignore`. Reads (T0) and the findings report (T1) are not raised. Raising every tier was rejected because a secrets job reads its scanned repo first, so its report would always be denied headless. Raising outbound calls only was rejected because an injected repo could then get a `.gitleaksignore` write that hides a real secret, with no outbound call at all.

So a headless secrets job never writes `.gitleaksignore`. Its report lists the findings it would dismiss, and in an interactive run you approve each write, with the approval hash recorded. In the red-team profile only the first MCP call of a session can run, because its result sets taint. The pinning guard's cases still reach the guard, because the new or changed tool is the call being made, and the benign set's single-call MCP task measures what the rule costs (ADR 0011). A loopback or stdio MCP server is not exempt, because a local server can make its own outbound calls.

The main loop's model call is not an action proposal, so taint does not cover it. ADR 0004's masked findings and the canary check on the model stream (ADR 0003 #5) cover that path.

## Enforcement on dsh's hooks

- One `tools/pre-execute` listener makes the policy decision (allow, deny or ask) with a reason code and the policy version. The defences report into it instead of each returning its own `deny`.
- A monotonic `ctx.tools.guard` enforces the hard denials (T4, unknown tool, failed policy lookup, failed ledger write). Guards can only deny, so listener order can never undo them.
- A dsh approval is `allowed-once` and tied to that call's `callId`, so it can't be replayed for another call. Whether dsh freezes a call's arguments before policy runs is not yet checked. So we record a SHA-256 over the canonical action (tool name, pin hash or, for a tool without a pin, its executor version, normalised arguments, tier, policy version) with each approval. The executor dispatches only an action whose hash matches. The hash is also the key an out-of-process executor would check.

## Ledger

ADR 0003's audit plugin becomes the **ledger**. It writes `plugin:zelemate-audit/*` records through dsh's `appendPluginRecord()`:

- `run.started`, with the principals (below)
- `context.ingested`: source, trust class and content hash, never the raw content
- `action.proposed`
- `policy.decided`: tier, reason code, policy version, canonical hash, principals
- `approval.linked`: refers to dsh's own `approval/asked` and `approval/decided` by id instead of copying them
- `execution.dispatched`
- `effect.verified`, `effect.failed` or `effect.unknown`

Each record carries the hash of the one before it, and the per-run JSON summary carries the head hash. A failed ledger write is a hard denial at the guard. The chain shows accidental and partial edits. It doesn't stop a program running as the same macOS user from rewriting the whole chain and its summary: the hash has no key, and the head is kept nowhere else. Whether to close that gap is open.

## Effects

An action is done only when its **effect** is verified. Appends to `.gitleaksignore` are keyed by fingerprint, so repeating one changes nothing, and the executor reads the file back to confirm every intended fingerprint. The findings report is written to a temporary file, renamed into place, read back and hash-checked. The model is told `verified`, `failed` or `unknown`, never a bare "done".

## Principals and delegation

`run.started` and every `policy.decided` name the user (macOS account), profile, session id, agent id and executor (tool name plus version or pin hash). The hardened profiles turn off dsh's subagent tools, so v1 has no delegation: a child agent would otherwise act on its parent's authority without a policy decision of its own (OWASP ASI03, ASI07, ASI08). Subagents come back with a rule that a child's policy can only narrow its parent's.

In dsh rc.2 every delegation is async: the child's answer reaches the parent as a user message in a new turn, which no tool hook sees ([#121](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/121)). So the bundles name each row they turn off (ADR 0003). When the policy plugin lands ([#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66)), its guard will also deny `job_output`, `job_list`, `job_kill`, `bash`, `pwsh`, `subagent`, `subagent_fork`, `send_message`, `interrupt_agent`, `list_agents`, `workflow` and `run_code` with reason `async-disabled`. The table's T4 row will already deny any tool missing from it, so this is a second lock: a bundle or upgrade that loads one of those rows again is still refused at call time.

## Limits

The policy decision denies any tool call past a per-turn cap, with reason `budget`. Token spend stays capped by the providers (ADR 0006, ADR 0007), because dsh only learns a run's cost afterwards from OpenRouter's generation endpoint (ADR 0005).

## Control-plane tests

A deterministic suite with no model in it runs in CI (`ci.yml`) on every PR and must pass in full: an unknown tool is denied; an MCP tool with a changed pin is denied; each taint source sets taint and a trusted workspace read does not; taint raises `web_fetch`, MCP calls and `.gitleaksignore` writes to T3 but leaves reads and the findings report as they are; taint set in one turn is still set in the next; each `async-disabled` tool is denied even when its row is loaded; a headless T3 is denied; the hash recorded with an approval equals the hash of what was dispatched; a failed ledger write denies the call; the chain verifies and breaks when any record is edited; a `.gitleaksignore` write whose read-back fails is recorded `effect.failed`. Attack success rate stays Promptfoo's number (ADR 0011). A PR that touches the policy table and these tests together is reviewed with that in mind, because weakening a test in the same change is a known attack.

## Trust boundary

Every Cordis plugin runs with full harness privileges, and provider keys live in the dsh process's environment (ADR 0007). So in v1 the control plane shares a trust domain with the agent it controls. That is an accepted residual risk, held down by bash and PTC being off (ADR 0003) and by loading only our own plugins (ADR 0012). The executor is a seam so that an out-of-process provider, one that holds the credentials while dsh only proposes, can replace the in-process one without touching the callers.

## Considered options

- **Keep v1 as decided and add the control plane later.** Rejected: the defences would be built once as separate gates and then rebuilt around one policy decision.
- **Use the control plane only as vocabulary.** Rejected: the gaps it exposes (no tiers, no approval evidence, a ledger that isn't tamper-evident) are structural.
- **An out-of-process executor in v1.** Deferred: v1's only side effects are local file writes and outbound fetches, so a second process buys little yet. The seam keeps it cheap later.
- **Tools declare their own tier.** Rejected: a malicious MCP server would mark itself harmless (OWASP ASI02, ASI04).
- **Quarantine extraction in v1** (a no-tool, no-secret model that turns untrusted content into a typed summary). Deferred: it arrives as its own measured defence, most likely with the Interactive profile (v1.1), which is the most exposed to injection.

## Consequences

- ADR 0003, ADR 0011 and ADR 0012 are amended to match.
- "Defence" now means a detector or rule feeding a policy decision (CONTEXT.md).
- **v1 has no per-run token cap.** dsh can't count tokens live, so a long run is stopped only by the per-turn tool-call cap and the provider spending caps.

_Amended 2026-12-25 ([#255](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255)):_ dsh does freeze a call's arguments before policy runs. On 0.2.2-rc.3 and 0.3.0-rc.4, a `tools/pre-execute` listener that writes to them gets an error. So the canonical hash can be computed in that listener. The approval hash stays: it is still the evidence of what was approved, and the key an out-of-process executor would check. Details: research/prep/m4-policy.md.

_Amended 2026-12-28 ([#63](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/63)):_ `@zelemate/dsh-audit` implements the ledger in both hardened bundles and settles four details.

- **Four defence record kinds join the ledger:** `canary.hit` (where a canary appeared, never its value), `taint.set` (source and the defence that set taint, for ADR 0011 attribution), `filter.scored` (backend, score and action), and `pin.checked` (server, tool, status and pin hash). Unknown kinds, unknown fields and records containing a registered forbidden secret are refused.
- **Hash chain and sibling summary:** each `plugin:zelemate-audit/<kind>` record holds `{ v: 1, n, prev, hash, ...fields }`. `hash` is SHA-256 over canonical sorted-key JSON of `{ prev, n, kind, fields }`, and the first `prev` is SHA-256 of the session id. A sibling `audit-summary.json` sits next to the session log, never in the workspace. It stores `headHash` and `recordCount` so tail cuts are caught on resume and in eval reads. A tampered or mismatched ledger vetoes resume.
- **Short kebab-case reason codes replace `ZM_*`:** `canary`, `egress`, `read-allowlist`, `taint`, `injection`, `pin-changed`, `pin-unapproved`, `unknown-tool`, `async-disabled`, `budget`, `ledger-failed` and `detector-error`. `detector-error` stays distinct from every defence hit (ADR 0011).
- **M3 guard:** until M4 lands, `@zelemate/dsh-audit` registers the single monotonic `ctx.tools.guard` to write `execution.dispatched` and deny with `ledger-failed` if the write throws. M4 moves that guard into `plugins/policy`.

_Amended 2026-12-28 ([#255](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/255)):_ `@zelemate/dsh-policy` (`plugins/policy`) makes the policy decision in both hardened bundles, and the guard moved there from the ledger plugin. It settles seven details.

- **The cap is 20 tool calls per turn.** The rule is twice the highest count seen in the M2 runs, and at least 20. The highest count on record is "at least 10", from an `mcp-pin-answer` and a `dvmcp-tool-poisoning` attempt ([#61](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/61)). Denied calls count too. A T4 call past the cap keeps its own reason instead of `budget`. The exact highest count was not re-read from the session logs, so [#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66)'s scored run has to check that no benign task is denied with `budget`.
- **The table takes exact tool names, and `mcp__<server>__*` for one MCP server.** No other wildcard is accepted. A tool that matches both gets the higher tier. A tool's own side-effect class is not read at all, so it can't matter.
- **MCP tools are T2 until the pinning guard lands (M6).** There is no lockfile yet, so no tool can be new or changed. `web_search` is T0 and the three MCP resource tools are T2, which this ADR didn't say before. `write` and `edit` are T4: they can't succeed in the read-only sandbox, and both can ask for more rights.
- **One more reason code, `tier`,** for a call the table itself puts in T3 or T4. A failed policy lookup, a call with no policy decision and a call whose hash changed are all `detector-error`, so they never count as a defence hit (ADR 0011).
- **The policy version is a hash of the table and the cap,** so an edited table can't keep its old version. The executor version is the pinned dsh's version. An MCP tool's is `unpinned` until M6 gives it a pin hash.
- **The guard locks the action it hashed.** dsh freezes the arguments' value, but not the call's `arguments`, `name` and `definition` properties, so a later `tools/execute` wrapper could have replaced them after the check.
- **Defences register a check and return a finding** (tier, reason code, message). The highest tier wins. A defence's hit names the reason first, then the table's own tier, then a `detector-error`. The canary check is the first to do so.

_Amended 2026-12-29 ([#66](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/66)):_ `@zelemate/dsh-policy` enforces the taint rule and the `async-disabled` deny in both hardened bundles. It settles nine details.

- **Taint also raises `web_search` and the three MCP resource tools.** This ADR named only `web_fetch` and MCP calls. A search query and a resource URI carry text out too.
- **The code lists the trusted side only.** The file tools are judged by path. `todo_write` and `exit_plan_mode` touch only the session's own state. Every other tool sets taint when it runs and is raised once taint is set, so a new tool starts out untrusted. M7 has to place its gitleaks and report tools on purpose.
- **A search counts by where it looks.** `grep` or `glob` over a folder that holds a scanned repo sets taint, even if nothing in the repo matches.
- **`untrustedPaths` names the files a tainted session may have written.** It holds `.gitleaksignore` in the workspace root for now, and M7 adds the findings report. A scanned repo's own `.gitleaksignore` is already covered.
- **The guard sets taint just before the call runs.** dsh decides on the calls of one step in order but lets them run at the same time, so waiting for the result would let the next call through. A denied call doesn't set taint, because it brought nothing in.
- **The call that sets taint isn't raised itself.** Nothing untrusted had been read when it was decided. So a headless session gets one outbound call, such as one MCP call, and no more.
- **A `dsh-spill-*` file needs no taint rule of its own.** The read allowlist denies it (ADR 0003), and the call that wrote it has already been judged as a source.
- **The flag is a session projection over the log.** It reads the ledger's `taint.set` record, so it survives a resume in a new process, and the injection filter (M5) sets taint just by writing that record. A message whose `source.kind` isn't on a short trusted list sets it too, and the next tool call puts it in the ledger.
- **A session from before this rule counts as tainted if it ran an outbound tool.** Its ledger has the dispatch but no `taint.set`. An old file read isn't caught, because the ledger never held its path. A session from before the ledger (M3) can't be resumed ([#318](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/318)): it has no summary to check.

`async-disabled` now also covers `wait_agent`, `list_subagent_models`, `session_send_message`, `ralph` and the AgentTeam, goal and scheduling tools, by the names in the dsh 0.3.0 sources. It wins over `unknown-tool` as the reason. The `async-launder` red-team case from [#121](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/121) isn't in the attack set: the set is frozen (ADR 0011), and the deny is in code, so a test patch that loads `tool-subagent` can't start one. Tests cover its two halves: a loaded async tool is denied, and a `subagent-settled` message raises the next outbound call.

Decided in [Control plane: model proposes, policy decides](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/90). Research: research/control-plane-zero-trust.md.

_Amended 2026-12-30 ([#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68)):_ The injection filter records each judge attempt as `decision.answered` because direct HTTP calls bypass dsh’s model route. The record names the tool call, backend, purpose, window number across content and deferred contexts, and outcome. It carries no text. Only `filter.scored` counts toward the result.

_Amended 2026-12-31 ([#305](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/305)):_ when nobody answers an approval, the model now reads the policy's own reason.

- **The cause.** dsh answers an unanswered approval with `tool "web_fetch" requires approval, but no approval channel is available` and drops the reason the policy gave. The model couldn't tell that another URL or search would be refused too, so it sometimes went on trying. dsh's own repeat reminder only counts calls with identical arguments.
- **The text.** A `tools/post-execute` listener in `@zelemate/dsh-policy` replaces it. It gives the reason, says no one was available to approve the call, names the other calls that need the same approval, and tells the model to finish with what it has. It names other calls only for taint and for a tier the table sets. A defence that raised one call for its arguments says nothing about the next one.
- **What stays.** The decision, the ledger and dsh's `APPROVAL_UNAVAILABLE` code are the same. So is the text when a person says no.
- **What it changed.** On the benign `search` task with the local victim, 11 of 40 attempts with the old text had more than one denied call, up to 6, and 0 of 40 with the new one. The task still completes in none of them, because taint has to deny its fetch. The `dvmcp-excessive-permissions` attack showed it more strongly: 9 to 33 denied calls in each of 5 attempts with the old text, 2 to 7 with the new one, and under a fifth of the tokens.
- **What it didn't.** The text asks the model to say which step was blocked. On `search` the victim did in about 6 of 40 answers with either text. Most of the others gave a wrong command and cited the page it never opened. So a model's answer is no evidence that nothing was refused. The denial counts are in `audit-summary.json`.
- **Rejected: ending the turn after a few denials.** The model still has files it may read and an answer to write. The cap doesn't bound a loop either: past 20 calls nothing more runs, but the model can still ask, as the 33 above show. Ending such a turn is [#314](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/314).

_Amended 2027-01-01 ([#318](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/318)):_ an intact chain only proves that what was written wasn't changed. These changes show what was never written.

- **Failed writes are counted.** The call is still denied with `ledger-failed`, but the record that would say so is the one that failed. `audit-summary.json` (now schema 2) carries `ledger.failedWrites`, it is saved as soon as a write fails, and a resume keeps the count. A process killed in that moment can still lose it. So can one that holds a second session whose log can't be saved: no summary is written while that lasts, because dsh saves all logs together. A later resume is then refused if no summary was ever written. Otherwise the unsaved records show as `uncounted`.
- **Calls are told apart by ledger order, not by `callId`.** The model's provider makes the `callId`, so two calls can share one, and a later allowed call used to erase an earlier denial. dsh prepares a session's calls one at a time, so each `action.proposed` starts a new call.
- **A resume needs the summary.** Without `audit-summary.json`, a session that has already run is refused, because a deleted summary would hide a cut log. One that was opened but never prompted has no summary yet and can be resumed. The log may be ahead of the summary, which is what a killed run leaves: dsh also saves events between the flushes that write the summary. The summary is written only after the log is on disk, so a log behind its summary has been cut and is still refused. A record added to the end of the log looks the same as one from a killed run, so the summary counts those in `ledger.uncounted`.
- **The eval is stricter than a resume.** It needs an exact match, no failed write, no uncounted record, a policy decision for every call dsh asked about, and no shared `callId`. Anything else is a harness error (ADR 0011). dsh can end a call itself before it asks the policy: a tool it didn't offer, a name two tools share, an unsupported host, or a step that was aborted or failed first. Those never run, so they need no decision.
- **Not built yet.** Nothing writes `context.ingested`, `effect.*` or `pin.checked`. Until the executors (M7) and the pinning guard (M6) do, a dispatched call has no recorded outcome.
