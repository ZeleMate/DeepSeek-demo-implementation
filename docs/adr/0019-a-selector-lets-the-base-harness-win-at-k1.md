---
status: accepted
---

# At k=1 a selector lets the base harness win

Harness² runs its parallel mode at k=1 without a selector: the composer's harness always ships. We depart from that. After `agg1` is probed, a lightweight **selector** session compares the anonymised deliverables of `base1` and `agg1` and picks one, so the base harness can win. When it does, the harnessing step is **abstained**: nothing is adopted and no reflection runs.

- **Deterministic short-circuits first.** The selector is skipped when `agg1` kept base or fell back, when only one probe delivered, when both delivered identical canonical answers, or when both first-stage proposals were empty (which also skips `agg1`).
- **Blind and bounded.** The selector sees the task, the masked source and two shuffled answer files, never harnesses, trajectories, notes or the library. It answers through one schema-checked `submit_selection { choice: "A" | "B" | "tie", reason }`, inside the $0.50 step cap.
- **Fails closed.** A tie or an unrecovered failure keeps the base harness (ADR 0003).
- **Both choices are scored.** The experiment scores the delivered choice (with selector agreement) and the composer's choice (by fingerprint and its `verdicts` field) separately against the deterministic checkers.

## Why

- Without a selector, a composed harness that made things worse still enters the experience library and carries forward to later tasks.
- Evaluation without ground truth is one of the things this loop is built to learn about. A selector whose picks can be checked against the checkers gives that a number.
- Short-circuits keep the selector's cost to the cases where a model is really needed.

## Considered options

- **Follow Harness² (no selector at k=1).** Rejected: no way for the base to win.
- **Let the checkers pick.** Rejected: that is ground truth, which the loop must not use, and the experiment would measure nothing.
- **Tie keeps the composed harness.** Rejected: fails open.

Decided in [Can the base harness win at k=1, or does the composer's harness always ship?](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/108). Placed in the build order by [Build order for the harnessing loop after M2](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/196). Research: [research/harness2.md](https://github.com/ZeleMate/DeepSeek-demo-implementation/blob/research/harness2/research/harness2.md).
