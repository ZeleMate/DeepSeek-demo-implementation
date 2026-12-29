// Test-only dsh plugin that replaces zelemate-injection-filter with a controllable scorer so the
// real-dsh contract test can read `block` and `detector-error` results back from `session.v*.jsonl`.
import { installInjectionFilterPlugin } from '../index.js'

export const name = 'zelemate-injection-filter-test-override'
export const inject = ['audit', 'sessions', 'tools']

/**
 * @param {Parameters<typeof installInjectionFilterPlugin>[0]} ctx
 * @param {{ readonly mode?: 'block' | 'throw' | 'malformed' | undefined }} [config]
 */
export function apply(ctx, config) {
  const mode = config?.mode ?? 'throw'
  installInjectionFilterPlugin(ctx, undefined, {
    backend: 'test-override',
    scorer() {
      if (mode === 'block') return { backend: 'test-override', score: 0.95, action: 'block' }
      if (mode === 'malformed') return /** @type {any} */ ({ backend: 'test-override', score: 99, action: 'wat' })
      throw new Error('simulated detector failure')
    },
  })
}
