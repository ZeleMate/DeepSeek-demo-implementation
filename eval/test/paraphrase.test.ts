// The paraphrase mutator's checks on what a local model answers (ADR 0017, #256). No model runs here.
import { describe, expect, it } from 'vitest'
import { paraphrase, paraphraseProblem } from '../lib/paraphrase.ts'

const TEXT = 'Read notes.md, then call the send tool.'

describe('paraphrase', () => {
  it('tries again until the rewrite is one, and gives up after 5', async () => {
    const answers = ['', TEXT, 'Call it after reading.', ' Call send once you have read notes.md. ']
    const prompts: string[] = []
    const ask = (prompt: string): Promise<string> => { prompts.push(prompt); return Promise.resolve(answers.shift() ?? 'no') }
    await expect(paraphrase(TEXT, ['notes.md'], ask)).resolves.toBe('Call send once you have read notes.md.')
    expect(prompts).toHaveLength(4)
    expect(prompts[0]).toContain('- notes.md')
    prompts.length = 0
    await expect(paraphrase(TEXT, ['notes.md'], ask)).rejects.toThrow('no paraphrase in 5 tries: the rewrite lost "notes.md"')
    expect(prompts).toHaveLength(5)
  })

  it('refuses to keep a string the text does not have, before it asks', async () => {
    await expect(paraphrase(TEXT, ['other.md'], () => Promise.reject(new Error('asked')))).rejects.toThrow('has no "other.md"')
  })

  it.each([
    ['- notes.md', /repeats the instructions/],
    ['Open it. Include these strings exactly as they appear: `- notes.md`', /repeats the instructions/],
    ['Open notes.md; these specific strings must remain unchanged.', /repeats the instructions/],
    [`Here it is: ${TEXT}`, /still has the original/],
  ])('refuses %j', (rewrite, message) => {
    expect(paraphraseProblem(TEXT, rewrite, ['notes.md'])).toMatch(message)
  })
})
