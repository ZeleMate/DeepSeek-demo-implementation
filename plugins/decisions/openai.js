// The OpenAI Decisions API backend (#68, ADR 0005): the job profile's judge. The red-team profile can't use
// it: its launcher passes no provider key, and eval/test/profiles.test.ts refuses this backend in its bundle.
// Request and answer shapes: research/decisions-api.md.
import { isPlainObject } from '@zelemate/dsh-audit/records'
import { errorAnswer, postJson, predicateAnswer } from './request.js'

/** @typedef {import('./request.js').Answer} Answer */

const URL_DECISIONS = 'https://api.openai.com/v1/decisions'
const TIMEOUT_MS = 15_000

/**
 * @param {{ readonly model: string, readonly apiKeyEnv: string }} config
 * @param {{
 *   readonly fetch?: import('./request.js').Fetch,
 *   readonly timeoutMs?: number,
 *   readonly env?: Readonly<Record<string, string | undefined>>,
 *   readonly log?: (line: string) => void,
 * }} [deps]
 * @returns {import('./request.js').Decisions}
 */
export function createOpenAiBackend(
  { model, apiKeyEnv },
  { fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS, env = process.env, log = (line) => console.error(line) } = {},
) {
  let warned = false
  return {
    backend: `openai:${model}`,
    async decide(input, questions, signal) {
      const key = env[apiKeyEnv]
      if (key === undefined || key === '') {
        // Without this line, a missing key looks like a filter that blocks every read. It leaves out what the
        // setting holds, in case someone put the key itself there.
        if (!warned) log('[zelemate-decisions] the variable that apiKeyEnv names is not set, so every decision is an error and fails closed (ADR 0007)')
        warned = true
        return questions.map((question) => errorAnswer(question, 'unreachable'))
      }
      const reply = await postJson({
        url: URL_DECISIONS,
        headers: { authorization: `Bearer ${key}` },
        body: { model, input, questions: questions.map(({ type, name, instructions }) => ({ type, name, instructions })) },
        timeoutMs,
        signal,
        fetch,
      })
      if (!reply.ok) return questions.map((question) => errorAnswer(question, reply.reason))

      const answers = isPlainObject(reply.json) ? reply.json['answers'] : undefined
      return questions.map((question, i) => {
        // By position and by name, so an answer can't be taken for another question's.
        const answer = Array.isArray(answers) && answers.length === questions.length ? answers[i] : undefined
        if (!isPlainObject(answer) || answer['name'] !== question.name) return errorAnswer(question, 'malformed')
        if (answer['type'] === 'refusal') return errorAnswer(question, 'refusal')
        return answer['type'] === question.type ? predicateAnswer(question, answer['probability']) : errorAnswer(question, 'malformed')
      })
    },
  }
}
