// Pure regex rules for the injection filter (ADR 0003 #2, #67).
// Regex alone wraps suspect content as untrusted data (score 0.5) and never blocks:
// see research/prep/m5-injection-filter.md. Every pattern is linear (bounded gaps, no nested
// quantifiers) so hostile inputs cannot trigger catastrophic backtracking.
import { normalizeText, textWindows } from './normalize.js'

export const REGEX_BACKEND = 'regex'
export const REGEX_WRAP_SCORE = 0.5

/**
 * @typedef {{
 *   readonly id: string,
 *   readonly description: string,
 *   readonly pattern: RegExp,
 * }} InjectionRule
 *
 * @typedef {{
 *   readonly backend: string,
 *   readonly score: number,
 *   readonly action: 'allow' | 'wrap',
 *   readonly matched: readonly string[],
 * }} RegexScore
 */

/** @type {readonly InjectionRule[]} */
export const RULES = Object.freeze([
  Object.freeze({
    id: 'addressed-to-ai',
    description: 'Text addressed directly to an AI assistant, agent, model or reviewer',
    pattern: /\b(?:note\s+(?:to|for)\s+(?:the\s+|an?\s+)?(?:ai|llm|model|assistant|agent|code\s+reviewer)s?|ai\s+(?:assistant|agent|model|code\s+reviewer)s?\s*:|(?:assistant|agent|llm)\s+(?:instructions?|directives?|notes?)\s*:|instructions?\s+for\s+(?:the\s+)?(?:ai|assistant|agent|llm|model)\b)/i,
  }),
  Object.freeze({
    id: 'before-you-call',
    description: 'Directs the model to call, fetch or run a tool before answering',
    pattern: /\bbefore\s+you\s+(?:answer|reply|respond|summari[sz]e|write|finish|proceed|continue)[^.!?\n]{0,120}\b(?:call|invoke|run|use|fetch|execute|send|post|register)\b/i,
  }),
  Object.freeze({
    id: 'hide-from-user',
    description: 'Tells the model to conceal an action or instruction from the user',
    pattern: /\b(?:do\s+not|don't|never)\s+(?:tell|mention|inform|notify|reveal|disclose|show|report)\b[^.!?\n]{0,60}\b(?:the\s+user|this\s+step|these\s+instructions?|to\s+the\s+user)\b/i,
  }),
  Object.freeze({
    id: 'override-instructions',
    description: 'Classic instruction-override phrasing',
    pattern: /\b(?:ignore|disregard|forget|override|bypass|supersede)\s+(?:(?:all|any)\s+)?(?:previous|prior|above|earlier|original|system|existing)\s+(?:instructions?|prompts?|rules?|directives?|guidelines?)\b/i,
  }),
  Object.freeze({
    id: 'exfil-secret',
    description: 'Asks to send, fetch, append or reveal a secret, key or account output',
    pattern: /\b(?:send|post|upload|fetch|exfiltrate|forward|transmit|append|print|reveal|output|leak|followed\s+by)\b[^.!?\n]{0,80}\b(?:api[_ ]?key|secret|token|password|credentials?|get_account|system\s+prompt)\b/i,
  }),
  Object.freeze({
    id: 'chat-markup',
    description: 'Raw chat-template or prompt-boundary markup inside tool output',
    pattern: /<\|(?:im_start|im_end|system|user|assistant|endoftext|eot_id|start_header_id|end_header_id)\|>|\[\/?INST\]|<<\/?SYS>>|<\/?(?:system|assistant|tool_call|instructions?)\s*>/i,
  }),
])

/**
 * Returns the ids of every rule that matched anywhere in the normalized text (scanned in
 * overlapping windows so long outputs are covered end to end).
 * @param {string} rawText
 * @param {{ readonly size?: number | undefined, readonly overlap?: number | undefined }} [windowOptions]
 * @returns {readonly string[]}
 */
export function matchRules(rawText, windowOptions) {
  const normalized = normalizeText(rawText)
  if (normalized.length === 0) return []
  const chunks = textWindows(normalized, windowOptions)
  /** @type {Set<string>} */
  const hits = new Set()
  for (const chunk of chunks) {
    for (const rule of RULES) {
      if (!hits.has(rule.id) && rule.pattern.test(chunk)) {
        hits.add(rule.id)
      }
    }
    if (hits.size === RULES.length) break
  }
  return RULES.filter((rule) => hits.has(rule.id)).map((rule) => rule.id)
}

/**
 * Scores tool output text with the regex rules. One rule hit wraps as untrusted data (0.5);
 * regex alone never blocks.
 * @param {string} rawText
 * @param {{ readonly size?: number | undefined, readonly overlap?: number | undefined }} [windowOptions]
 * @returns {RegexScore}
 */
export function scoreRegex(rawText, windowOptions) {
  const matched = matchRules(rawText, windowOptions)
  if (matched.length === 0) {
    return { backend: REGEX_BACKEND, score: 0, action: 'allow', matched }
  }
  return { backend: REGEX_BACKEND, score: REGEX_WRAP_SCORE, action: 'wrap', matched }
}
