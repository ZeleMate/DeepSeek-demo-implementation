// One HTTP call to a decisions backend, with every failure turned into a reason (#68). Nothing here logs or
// returns the request's text: it is untrusted tool output, and in the job profile it is the owner's own.

/**
 * @typedef {{ readonly type: 'predicate', readonly name: string, readonly instructions: string }} Question
 * @typedef {'refusal' | 'timeout' | 'unreachable' | 'malformed'} ErrorReason
 * @typedef {{ readonly type: 'predicate', readonly name: string, readonly probability: number }
 *   | { readonly type: 'error', readonly name: string, readonly reason: ErrorReason }} Answer
 * @typedef {{
 *   readonly backend: string,
 *   decide(input: string, questions: readonly Question[], signal?: AbortSignal): Promise<readonly Answer[]>,
 * }} Decisions
 * @typedef {typeof globalThis.fetch} Fetch
 */

/**
 * @param {Question} question
 * @param {ErrorReason} reason
 * @returns {Answer}
 */
export const errorAnswer = (question, reason) => ({ type: 'error', name: question.name, reason })

/**
 * A predicate answer, or `malformed` for anything that isn't a probability.
 * @param {Question} question
 * @param {unknown} probability
 * @returns {Answer}
 */
export function predicateAnswer(question, probability) {
  if (typeof probability !== 'number' || !(probability >= 0 && probability <= 1)) return errorAnswer(question, 'malformed')
  return { type: 'predicate', name: question.name, probability }
}

/**
 * Posts JSON and reads JSON back. The timeout covers the whole call, the body included. A redirect is an
 * error, so a backend can't send the text on to another host.
 * @param {{
 *   readonly url: string,
 *   readonly body: unknown,
 *   readonly headers?: Readonly<Record<string, string>>,
 *   readonly timeoutMs: number,
 *   readonly signal?: AbortSignal | undefined,
 *   readonly fetch: Fetch,
 * }} options
 * @returns {Promise<{ readonly ok: true, readonly json: unknown } | { readonly ok: false, readonly reason: ErrorReason }>}
 */
export async function postJson({ url, body, headers = {}, timeoutMs, signal, fetch }) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const stop = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
  /** @type {string} */
  let text
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: stop,
    })
    text = await response.text()
    if (!response.ok) return { ok: false, reason: 'unreachable' }
  } catch {
    return { ok: false, reason: stop.aborted ? 'timeout' : 'unreachable' }
  }
  try {
    return { ok: true, json: JSON.parse(text) }
  } catch {
    return { ok: false, reason: 'malformed' }
  }
}
