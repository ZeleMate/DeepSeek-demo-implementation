// Test-only dsh plugin that replaces zelemate-injection-filter with a controllable scorer so the
// real-dsh contract test can read `wrap`, `block` and `detector-error` results back from `session.v*.jsonl`.
import { installInjectionFilterPlugin } from '../index.js'

export const name = 'zelemate-injection-filter-test-override'
export const inject = ['audit', 'sessions', 'tools']

/**
 * @param {Parameters<typeof installInjectionFilterPlugin>[0]} ctx
 * @param {{ readonly mode?: 'wrap' | 'block' | 'throw' | 'malformed' | undefined }} [config]
 */
export function apply(ctx, config) {
  const mode = config?.mode ?? 'throw'
  installInjectionFilterPlugin(ctx, undefined, {
    scorers: [{ backend: 'test-override', score() {
      if (mode === 'wrap') return { backend: 'test-override', score: 0.5, action: 'wrap' }
      if (mode === 'block') return { backend: 'test-override', score: 0.95, action: 'block' }
      if (mode === 'malformed') return /** @type {any} */ ({ backend: 'test-override', score: 99, action: 'wat' })
      throw new Error('simulated detector failure')
    } }],
  })
}
