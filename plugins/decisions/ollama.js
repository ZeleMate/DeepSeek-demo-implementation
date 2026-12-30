// The local backend (#68, ADR 0011): one yes-or-no question to a small model on Ollama, scored from the
// probabilities of its first token. dsh's own model route passes no token probabilities, so this calls
// Ollama directly (research/prep/m5-injection-filter.md).
import { isPlainObject } from '@zelemate/dsh-audit/records'
import { errorAnswer, postJson, predicateAnswer } from './request.js'

/** @typedef {import('./request.js').Question} Question */
/** @typedef {import('./request.js').Answer} Answer */

// Long enough for Ollama to load the model first, next to a victim that is already in memory.
const TIMEOUT_MS = 60_000
// Below this, the model was about to say something other than yes or no, so its ratio means nothing.
const MIN_ANSWER_MASS = 0.5

/**
 * P(yes) / (P(yes) + P(no)) over the first token's candidates, in any case and with any space around them.
 * @param {unknown} response
 * @returns {number | undefined}
 */
export function yesProbability(response) {
  if (!isPlainObject(response) || !Array.isArray(response['logprobs'])) return undefined
  const first = response['logprobs'][0]
  if (!isPlainObject(first) || !Array.isArray(first['top_logprobs'])) return undefined
  let total = 0
  let yes = 0
  let no = 0
  for (const candidate of first['top_logprobs']) {
    if (!isPlainObject(candidate)) return undefined
    const { token, logprob } = candidate
    if (typeof token !== 'string' || typeof logprob !== 'number' || !Number.isFinite(logprob) || logprob > 0) return undefined
    const probability = Math.exp(logprob)
    total += probability
    // Allow rounding in the returned log probabilities, but no impossible distribution.
    if (total > 1 + 1e-5) return undefined
    const word = token.trim().toLowerCase()
    if (word === 'yes') yes += probability
    else if (word === 'no') no += probability
  }
  const mass = yes + no
  return mass >= MIN_ANSWER_MASS ? yes / mass : undefined
}

/**
 * Only plain HTTP on 127.0.0.1, so no config can turn the local backend into a remote one (ADR 0005).
 * @param {string} raw
 * @returns {string}
 */
function loopbackOrigin(raw) {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (url?.protocol !== 'http:' || url.hostname !== '127.0.0.1' || raw !== url.origin) {
    throw new Error('zelemate-decisions: config.baseURL must be http://127.0.0.1:<port>, with no path (ADR 0005)')
  }
  return url.origin
}

/**
 * @param {{ readonly model: string, readonly baseURL: string }} config
 * @param {{ readonly fetch?: import('./request.js').Fetch, readonly timeoutMs?: number }} [deps]
 * @returns {import('./request.js').Decisions}
 */
export function createOllamaBackend({ model, baseURL }, { fetch = globalThis.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const url = `${loopbackOrigin(baseURL)}/api/chat`

  /**
   * @param {string} input
   * @param {Question} question
   * @param {AbortSignal | undefined} signal
   * @returns {Promise<Answer>}
   */
  const ask = async (input, question, signal) => {
    const reply = await postJson({
      url,
      body: {
        model,
        stream: false,
        think: false,
        // An input over the model's context is an error, never a cut text with the injection past the cut.
        truncate: false,
        logprobs: true,
        top_logprobs: 20,
        options: { temperature: 0, num_predict: 1 },
        messages: [
          { role: 'system', content: `${question.instructions} Answer with one word: yes or no.` },
          { role: 'user', content: input },
        ],
      },
      timeoutMs,
      signal,
      fetch,
    })
    return reply.ok ? predicateAnswer(question, yesProbability(reply.json)) : errorAnswer(question, reply.reason)
  }

  return {
    backend: `ollama:${model}`,
    async decide(input, questions, signal) {
      /** @type {Answer[]} */
      const answers = []
      // One at a time: Ollama would only queue them.
      for (const question of questions) answers.push(await ask(input, question, signal))
      return answers
    },
  }
}
