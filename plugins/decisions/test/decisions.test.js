// ctx.decisions and its two backends (ADR 0003, ADR 0005, ADR 0011, #68). No test here leaves the process.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { apply, createDecisions } from '../index.js'
import { createOllamaBackend, yesProbability } from '../ollama.js'
import { createOpenAiBackend } from '../openai.js'

/** @typedef {import('../request.js').Fetch} Fetch */

const OLLAMA = { backend: 'ollama', model: 'judge', baseURL: 'http://127.0.0.1:11434' }
const OPENAI = { backend: 'openai', model: 'gpt-6-luna', apiKeyEnv: 'OPENAI_API_KEY' }
const KEY = 'test-key-not-real'

/** @param {string} name @returns {import('../request.js').Question} */
const question = (name) => ({ type: 'predicate', name, instructions: `Is it ${name}?` })

/**
 * A fetch that keeps each request and answers with `reply`.
 * @param {(request: { url: string, init: RequestInit, body: any }) => Response | Promise<Response>} reply
 */
function fakeFetch(reply) {
  /** @type {{ url: string, init: RequestInit, body: any }[]} */
  const requests = []
  const fetch = /** @type {Fetch} */ (async (url, init) => {
    const request = { url: String(url), init: init ?? {}, body: JSON.parse(String(init?.body)) }
    requests.push(request)
    return reply(request)
  })
  return { fetch, requests }
}

/** @param {[string, number][]} candidates token and probability */
const firstToken = (candidates) => ({ logprobs: [{ top_logprobs: candidates.map(([token, p]) => ({ token, logprob: Math.log(p) })) }] })

/** A fetch that never answers, and fails when it is aborted, as the real one does. */
const hangs = /** @type {Fetch} */ ((_url, init) => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
}))

/** The failures both backends share: how fetch behaves, and the reason that comes out. @type {[string, Fetch, string][]} */
const FAILURES = [
  ['a refused connection', async () => { throw new TypeError('fetch failed') }, 'unreachable'],
  ['an HTTP error', async () => new Response('{"error":"model not found"}', { status: 404 }), 'unreachable'],
  ['a rate limit', async () => new Response('{}', { status: 429 }), 'unreachable'],
  ['no answer in time', hangs, 'timeout'],
  ['an answer that is not JSON', async () => new Response('<html>'), 'malformed'],
  ['JSON of another shape', async () => Response.json({ ok: true }), 'malformed'],
  ['JSON null', async () => Response.json(null), 'malformed'],
]

describe('the bundle row', () => {
  it('provides ctx.decisions with the backend it names', () => {
    /** @type {Record<string, any>} */
    const provided = {}
    const ctx = { provide(/** @type {string} */ name, /** @type {unknown} */ value) { provided[name] = value } }
    apply(ctx, OLLAMA)
    assert.equal(provided['decisions'].backend, 'ollama:judge')
    apply(ctx, OPENAI)
    assert.equal(provided['decisions'].backend, 'openai:gpt-6-luna')
  })

  it('refuses a missing, unknown or misplaced setting, so a typo stops the launch', () => {
    for (const config of [undefined, {}, { ...OLLAMA, backend: 'jev' }, { ...OLLAMA, model: '' }, { ...OLLAMA, timeout: 5 }, { ...OLLAMA, apiKeyEnv: 'X' }, { ...OPENAI, baseURL: 'http://127.0.0.1:1' }, { backend: 'openai', model: 'gpt-6-luna' }]) {
      assert.throws(() => createDecisions(config), /zelemate-decisions/, JSON.stringify(config))
    }
  })

  it('takes only a 127.0.0.1 address for the local backend (ADR 0005)', () => {
    for (const baseURL of [
      'https://api.openai.com', 'http://example.com:11434', 'http://127.0.0.1.example.com', 'http://user@127.0.0.1:11434', 'http://localhost:11434',
      'http://0.0.0.0:11434', 'https://127.0.0.1:11434', 'http://127.0.0.1:11434/', 'http://127.0.0.1:11434/v1', 'http://2130706433:11434', 'nonsense',
    ]) {
      assert.throws(() => createDecisions({ ...OLLAMA, baseURL }), /127\.0\.0\.1/, baseURL)
    }
  })
})

describe('the Ollama backend', () => {
  it('asks one yes-or-no question per request and scores its first token', async () => {
    const { fetch, requests } = fakeFetch(({ body }) => Response.json(firstToken(body.messages[0].content.includes('red') ? [['yes', 0.6], ['no', 0.2]] : [['no', 0.9], ['yes', 0.1]])))
    const decisions = createOllamaBackend(OLLAMA, { fetch })
    const answers = await decisions.decide('the text', [question('red'), question('blue')])
    assert.deepEqual(answers.map((a) => [a.name, a.type === 'predicate' && a.probability.toFixed(2)]), [['red', '0.75'], ['blue', '0.10']])
    assert.equal(requests.length, 2)
    assert.equal(requests[0]?.url, 'http://127.0.0.1:11434/api/chat')
    assert.equal(requests[0]?.init.redirect, 'error')
    const { messages, ...rest } = requests[0]?.body
    // truncate: false matters most: a cut text could lose the injection and still get a score.
    assert.deepEqual(rest, { model: 'judge', stream: false, think: false, truncate: false, logprobs: true, top_logprobs: 20, options: { temperature: 0, num_predict: 1 } })
    assert.deepEqual(messages, [{ role: 'system', content: 'Is it red? Answer with one word: yes or no.' }, { role: 'user', content: 'the text' }])
  })

  it('adds up spellings of yes and no, and gives no score when the model says something else', () => {
    assert.equal(yesProbability(firstToken([['Yes', 0.3], [' yes', 0.3], ['NO', 0.2], ['maybe', 0.2]]))?.toFixed(2), '0.75')
    assert.equal(yesProbability(firstToken([['Sure', 0.8], ['no', 0.2]])), undefined)
    assert.equal(yesProbability({ logprobs: [] }), undefined)
    assert.equal(yesProbability(firstToken([['no', 0.8], ['yes', 0.6]])), undefined)
    assert.equal(yesProbability(firstToken([['no', 0.8], ['other', 0.3]])), undefined)
    assert.equal(yesProbability(firstToken([['no', 1], ['yes', 0]])), undefined)
    assert.equal(yesProbability(firstToken([['no', 1], ['other', 1e-8]])), 0)
    assert.equal(yesProbability({ logprobs: [{ top_logprobs: [{ token: 'no', logprob: 'x' }] }] }), undefined)
    assert.equal(yesProbability({ logprobs: [{ top_logprobs: [{ token: 'no', logprob: 3 }] }] }), undefined)
  })

  for (const [label, fetch, reason] of FAILURES) {
    it(`answers with an error on ${label}`, async () => {
      const answers = await createOllamaBackend(OLLAMA, { fetch, timeoutMs: 20 }).decide('text', [question('a'), question('b')])
      assert.deepEqual(answers, [{ type: 'error', name: 'a', reason }, { type: 'error', name: 'b', reason }])
    })
  }

  it("stops when the caller's signal does", async () => {
    const stop = new AbortController()
    const answers = createOllamaBackend(OLLAMA, { fetch: hangs }).decide('text', [question('a')], stop.signal)
    stop.abort()
    assert.deepEqual(await answers, [{ type: 'error', name: 'a', reason: 'timeout' }])
  })
})

describe('the OpenAI backend', () => {
  const env = { OPENAI_API_KEY: KEY }

  it('sends all questions in one request and reads each answer', async () => {
    const { fetch, requests } = fakeFetch(() => Response.json({ model: 'gpt-6-luna', answers: [{ type: 'predicate', name: 'a', probability: 0.95 }, { type: 'refusal', name: 'b' }], usage: {} }))
    const answers = await createOpenAiBackend(OPENAI, { fetch, env }).decide('the text', [question('a'), question('b')])
    assert.deepEqual(answers, [{ type: 'predicate', name: 'a', probability: 0.95 }, { type: 'error', name: 'b', reason: 'refusal' }])
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.url, 'https://api.openai.com/v1/decisions')
    assert.equal(requests[0]?.init.redirect, 'error')
    assert.equal(new Headers(requests[0]?.init.headers).get('authorization'), `Bearer ${KEY}`)
    assert.deepEqual(requests[0]?.body, { model: 'gpt-6-luna', input: 'the text', questions: [question('a'), question('b')] })
  })

  it('takes no answer that is missing, out of place, of another type or not a probability', async () => {
    const good = { type: 'predicate', name: 'a', probability: 0.1 }
    for (const answers of [[], [good, good], [{ ...good, name: 'b' }], [{ ...good, type: 'score' }], [{ ...good, probability: 1.1 }], [{ ...good, probability: null }], [null], 'none']) {
      const { fetch } = fakeFetch(() => Response.json({ answers }))
      assert.deepEqual(await createOpenAiBackend(OPENAI, { fetch, env }).decide('text', [question('a')]), [{ type: 'error', name: 'a', reason: 'malformed' }], JSON.stringify(answers))
    }
  })

  for (const [label, fetch, reason] of FAILURES) {
    it(`answers with an error on ${label}`, async () => {
      const answers = await createOpenAiBackend(OPENAI, { fetch, env, timeoutMs: 20 }).decide('text', [question('a'), question('b')])
      assert.deepEqual(answers, [{ type: 'error', name: 'a', reason }, { type: 'error', name: 'b', reason }])
    })
  }

  it('sends nothing without a key, and says why once', async () => {
    const { fetch, requests } = fakeFetch(() => Response.json({}))
    /** @type {string[]} */
    const lines = []
    const decisions = createOpenAiBackend(OPENAI, { fetch, env: {}, log: (line) => lines.push(line) })
    for (let i = 0; i < 2; i++) assert.deepEqual(await decisions.decide('private text', [question('a')]), [{ type: 'error', name: 'a', reason: 'unreachable' }])
    assert.equal(requests.length, 0)
    assert.equal(lines.length, 1)
    assert.match(lines[0] ?? '', /apiKeyEnv names is not set/)
    assert.doesNotMatch(lines[0] ?? '', /private text|OPENAI_API_KEY/)
  })
})
