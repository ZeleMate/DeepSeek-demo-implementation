# OpenAI Decisions API

What the `ctx.decisions` seam needs to know (ADR 0003, 0004; [#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68), [#73](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/73)). First researched 2026-10-18 for [#17](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/17). Rechecked against OpenAI's docs on **2026-12-25**, and the terms on **2026-12-30**. The longer first version, with prices per job and the Jev and Laya comparison, is in git: `git show 2fae18a^:research/decisions-api.md`.

## What changed since October

- It is **generally available**. Where an older issue still says "public beta", that is out of date.
- A request takes **1 to 400 questions**, up from 200.

## The call

- `POST /v1/decisions`, or `client.decisions.create()` in the `openai` package, 7.30.0 or later.
- The only model is `gpt-6-luna`, at $0.10 per 1M input tokens.
- The request has `model`, `input` and `questions`. Each question has a unique `name`, a `type` and `instructions`.

| Type | Extra fields | Answer |
|---|---|---|
| `predicate` | none | `probability`, 0 to 1 |
| `choice` | `choices: [{ value, description }]`, 2 to 255 | `choice`, `probabilities`, `confidence` |
| `score` | `levels: [{ label, description }]` | `score`, `probabilities`, `confidence` |

Answers come back in question order. **Any answer can be `type: "refusal"` instead**, while the other questions are still answered. A refusal is a detector error: it blocks like a hit in the injection filter, under its own `detector-error` code. In the secrets filter it means "goes to you".

## Limits and data

- It needs a direct OpenAI key. OpenRouter lists `gpt-6-luna` only as a chat model.
- The docs don't give Decisions rate limits, its error codes or a `store` flag. Read the `x-ratelimit-*` headers on the first call.
- Inputs aren't used for training, and are kept 30 days for abuse monitoring (read in October, not rechecked).
- **The terms don't settle whether injection samples may be sent.** Neither the usage policies (effective 2026-12-17) nor the services agreement (2026-01-01) mentions classifying them. The usage policies forbid "unsolicited safety testing" and "circumventing our safeguards", and have no exception for security testing. The owner decides before `eval/calibrate.sh --openai` runs ([#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68)).
- OpenAI says to set thresholds from your own labelled examples. Probabilities from another backend are not on the same scale, so each backend is calibrated apart (ADR 0011).

## The seam

Built in `plugins/decisions` ([#68](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/68)) with `predicate` questions only. `choice` comes with the secrets judge ([#73](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/73)).

```ts
type Question = { type: 'predicate' | 'choice'; name: string; instructions: string; choices?: { value: string; description: string }[] }
type Answer =
  | { type: 'predicate'; name: string; probability: number }
  | { type: 'choice'; name: string; choice: string; confidence: number }
  | { type: 'error'; name: string; reason: 'refusal' | 'timeout' | 'unreachable' | 'malformed' }

interface Decisions {
  readonly backend: string // recorded with every score
  decide(input: string, questions: Question[], signal: AbortSignal): Promise<Answer[]>
}
```

`decide()` never throws and never leaves out a question: a failure is an `error` answer, so no caller can forget it. Callers own their thresholds.

Sources: <https://developers.openai.com/api/docs/guides/decisions>, <https://developers.openai.com/api/docs/models/gpt-6-luna.md>.
