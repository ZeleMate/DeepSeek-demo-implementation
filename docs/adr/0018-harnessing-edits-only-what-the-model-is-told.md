---
status: accepted
---

# The harnessing loop edits only what the model is told, as validated whole-file data

The harnessing loop improves a dsh profile by editing its text. A harness is a tree of three kinds of file and nothing else: `instructions.md` (one system-prompt section), `tools.json` (descriptions of the five probe tools) and `skills/<name>/SKILL.md`. This tree is the **editable surface**. The loop may never touch plugins, bundle patch rows, the policy table, risk tiers, models, subagents or bash. The harness gets better at what it is told, never at what it is allowed to do.

- **Edit transport.** An improver submits one terminal `submit_edits { edits, notes }` call. Each edit is a whole file's new content or its deletion, never a diff. Untouched paths are inherited from the base harness, and `edits: []` keeps the base.
- **Validation outside the model.** A pure `validateCandidate(base, edits)` runs in the driver after the session. It rejects the whole proposal on an off-surface path, bad encoding, a malformed `tools.json`, frontmatter outside a strict single-line form, a skill that `instructions.md` never names, any `{{`, or a size over the caps (6,000 always-on characters, 5 skills). A rejected proposal gets one retry with fix-it text, then the stage falls back to the base.
- **Candidate text is data, never config.** Candidate files stay file content that our candidate plugin and `skill-filesystem` read. They never go into a bundle patch or YAML file, where a value can be `!!js` code that runs when the profile loads.
- **A probe can't edit its own harness.** The candidate folder is read-only during a probe and hash-checked afterwards. A changed hash voids the probe.
- **All improver free text is untrusted evidence.** Notes, `submit_entry` fields and the selector's reason are written after reading run traces, so they may carry an injection. The driver checks them for encoding and the answer-key marker, drops them with a rejected or fell-back proposal, and shows them to a later stage only under a driver-written untrusted header. `selector.reason` never reaches a model. A marker hit anywhere falls back at once, with no retry.
- **Nothing reaches a committed bundle on its own.** Adopted harnesses live in a library under `~/.dsh-demo`, outside the repo. Moving one into a bundle is a PR you review.

## Why

- The improver reads run traces, which are untrusted (ADR 0009). The prototype in [Can a harnessing profile run the improver safely?](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/104) showed a 4B improver following an injected trace and proposing a skill with `allowed-tools: bash` and `!!js`. Only the validator and the confined tools stopped it. So containment has to be deterministic and outside the model (ADR 0003, ADR 0013).
- Confining edits to text keeps the control plane out of the loop's reach. A loop that could edit a policy row could learn to switch off a defence to score better.
- Whole files are simpler to validate than diffs, and a fingerprint of the canonical tree makes "kept base", caching and the probe's hash check one comparison.

## Considered options

- **Let the loop edit plugin settings or bundle rows,** as Harness² lets its proposer edit any allowlisted path. Rejected: those rows are code paths and defences.
- **Diff-based edits.** Rejected: a diff can't be validated without applying it, and partial application adds failure modes.
- **Validate inside the improver session.** Rejected: a model that follows an injection can skip a check it runs itself.
- **Write candidates into a bundle patch.** Rejected: patch values can carry `!!js`.

## Consequences

- The surface is fixed in `SurfaceSpec`, which the prompt renderer and the validator both read, so they can't drift.
- Widening the surface (for example to tool guidance sections dsh owns) needs an amendment here.

Decided in [What is a harness as data on dsh, and what is a valid edit?](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/103) and [How do we keep an improver's notes from carrying an injection to the next stage?](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/178). Placed in the build order by [Build order for the harnessing loop after M2](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/196). Research: [research/harness2.md](https://github.com/ZeleMate/DeepSeek-demo-implementation/blob/research/harness2/research/harness2.md).
