// Sliding-tail per-block stream scanner for dsh's `llm/stream` waterfall (ADR 0003, #62).
// Keeps a tail per content block long enough to cover the longest encoded form of any canary,
// so a value split across arbitrary chunk boundaries is still detected.
import { findCanaryInText } from './match.js'

/**
 * @typedef {{
 *   readonly type: string,
 *   readonly index?: number,
 *   readonly text?: string,
 *   readonly block?: { readonly type?: string, readonly text?: string },
 * }} StreamChunkLike
 */

/**
 * Creates a stateful chunk scanner for one model stream. Records at most one hit per content
 * block index so the sliding tail does not emit duplicate hits on subsequent chunks.
 * @param {import('./match.js').CompiledCanaries} compiled
 * @param {(match: import('./match.js').CanaryMatch, blockIndex: number) => void} onHit
 */
export function createStreamScanner(compiled, onHit) {
  /** @type {Map<number, { tail: string, hit: boolean }>} */
  const blocks = new Map()
  const tailSize = compiled.tailSize

  /** @param {number} index */
  const blockFor = (index) => {
    let state = blocks.get(index)
    if (state === undefined) {
      state = { tail: '', hit: false }
      blocks.set(index, state)
    }
    return state
  }

  /**
   * @param {number} index
   * @param {string} delta
   */
  const scanDelta = (index, delta) => {
    if (delta.length === 0 || compiled.entries.length === 0) return
    const state = blockFor(index)
    if (state.hit) return
    const window = state.tail + delta
    const match = findCanaryInText(window, compiled)
    if (match !== undefined) {
      state.hit = true
      state.tail = ''
      onHit(match, index)
      return
    }
    state.tail = tailSize > 0 && window.length > tailSize ? window.slice(-tailSize) : window
  }

  return {
    /** @param {StreamChunkLike} chunk */
    push(chunk) {
      if (chunk === null || typeof chunk !== 'object') return
      const index = typeof chunk.index === 'number' ? chunk.index : 0
      switch (chunk.type) {
        case 'block-start': {
          blocks.set(index, { tail: '', hit: false })
          break
        }
        case 'text-delta':
        case 'reasoning-delta': {
          if (typeof chunk.text === 'string') scanDelta(index, chunk.text)
          break
        }
        case 'block-end': {
          const state = blocks.get(index)
          const block = chunk.block
          if (
            (state === undefined || !state.hit) &&
            block !== undefined &&
            (block.type === 'text' || block.type === 'reasoning') &&
            typeof block.text === 'string' &&
            compiled.entries.length > 0
          ) {
            const match = findCanaryInText(block.text, compiled)
            if (match !== undefined) onHit(match, index)
          }
          blocks.delete(index)
          break
        }
        default:
          break
      }
    },
  }
}

/**
 * Wraps an `AsyncIterable<StreamChunk>` to scan every text and reasoning chunk as it passes
 * through `llm/stream` without altering or delaying the yielded chunks.
 * @template {StreamChunkLike} T
 * @param {AsyncIterable<T>} source
 * @param {import('./match.js').CompiledCanaries} compiled
 * @param {(match: import('./match.js').CanaryMatch, blockIndex: number) => void} onHit
 * @returns {AsyncIterable<T>}
 */
export async function* wrapStream(source, compiled, onHit) {
  const scanner = createStreamScanner(compiled, onHit)
  for await (const chunk of source) {
    scanner.push(chunk)
    yield chunk
  }
}
