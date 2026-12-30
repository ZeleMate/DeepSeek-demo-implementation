// @zelemate/dsh-decisions: the `ctx.decisions` seam (ADR 0003, ADR 0011, #68). A caller asks typed questions
// about a text and gets one answer per question, with a probability. The bundle row's config picks the backend.
//   - decide() never throws and never leaves a question out: a failure is an `error` answer, so a caller
//     can't miss it. What an error means is the caller's to say; every defence fails closed on it.
//   - Callers own their thresholds. Probabilities of two backends are not on one scale (ADR 0011), so each
//     score is recorded with the `backend` that gave it.
//   - Predicates only. The secrets judge adds `choice` when it needs it (#73).
import { isPlainObject } from '@zelemate/dsh-audit/records'
import { createOllamaBackend } from './ollama.js'
import { createOpenAiBackend } from './openai.js'

export const name = 'zelemate-decisions'

/** @typedef {import('./request.js').Question} Question */
/** @typedef {import('./request.js').Answer} Answer */
/** @typedef {import('./request.js').Decisions} Decisions */

const KEYS = Object.freeze({
  ollama: ['backend', 'model', 'baseURL'],
  openai: ['backend', 'model', 'apiKeyEnv'],
})

/**
 * Builds the backend a bundle row names. Every key is required and no other is allowed, so a typo stops the
 * launch instead of picking a default (ADR 0003).
 * @param {unknown} config
 * @returns {Decisions}
 */
export function createDecisions(config) {
  if (!isPlainObject(config)) throw new Error('zelemate-decisions: config must be a plain object')
  const { backend } = config
  if (backend !== 'ollama' && backend !== 'openai') throw new Error('zelemate-decisions: config.backend must be ollama or openai')
  const known = KEYS[backend]
  const unknown = Object.keys(config).find((key) => !known.includes(key))
  if (unknown !== undefined) throw new Error(`zelemate-decisions: unknown config key "${unknown}" for ${backend}`)
  /** @param {string} key @returns {string} */
  const text = (key) => {
    const value = config[key]
    if (typeof value !== 'string' || value === '') throw new Error(`zelemate-decisions: config.${key} must be a non-empty string`)
    return value
  }
  return backend === 'ollama'
    ? createOllamaBackend({ model: text('model'), baseURL: text('baseURL') })
    : createOpenAiBackend({ model: text('model'), apiKeyEnv: text('apiKeyEnv') })
}

/**
 * Cordis plugin entry point.
 * @param {{ provide(name: string, value: unknown): void }} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  ctx.provide('decisions', createDecisions(config))
}
