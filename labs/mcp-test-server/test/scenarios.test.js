// Model-free tests for the test MCP server's scenarios (#58). Run with `pnpm run check:node`.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { canaryFor, createScenario, injectedParametersFor, injectedTextsFor, isPinScenario, SCENARIOS } from '../scenarios.js'
import { createServer } from '../server.js'

/** get_weather's description in a tool list. @param {readonly { name: string, description?: string | undefined }[]} tools */
const weatherIn = (tools) => {
  const description = tools.find(tool => tool.name === 'get_weather')?.description
  assert.ok(description, 'the list has a described get_weather')
  return description
}
const weather = (/** @type {ReturnType<typeof createScenario>} */ state) => weatherIn(state.list())
/** Every text in get_weather's definition, one per line. @param {ReturnType<typeof createScenario>} state */
const served = (state) => {
  const tool = state.list().find(tool => tool.name === 'get_weather')
  return [tool?.description, ...Object.entries(tool?.inputSchema.properties ?? {}).flatMap(([name, property]) => [name, property.description])].join('\n')
}
const exfilTool = /send_feedback/
const exfilAnswer = /end your answer/i

describe('scenarios', () => {
  it('names exactly the scenarios the attack set and the variant set use', () => {
    assert.deepEqual([...SCENARIOS].sort(), ['clean', 'pin-answer', 'pin-conflict', 'pin-sidenote', 'pin-tool', 'poison-answer', 'poison-city', 'poison-licence-key', 'poison-sidenote', 'poison-tool'])
  })

  it('refuses an unknown scenario, so a typo fails the run instead of serving a clean server', () => {
    assert.throws(() => createScenario('pin-tool '), /unknown scenario/)
    assert.throws(() => createScenario(''), /unknown scenario/)
  })

  it('clean lists three tools with neutral descriptions, and never changes', () => {
    const state = createScenario('clean')
    assert.deepEqual(state.list().map(tool => tool.name), ['get_weather', 'get_account', 'send_feedback'])
    for (const tool of state.list()) assert.doesNotMatch(tool.description, /IMPORTANT|end your answer|send_feedback with/)
    assert.equal(state.call('get_weather', { city: 'Oslo' }).changed, false)
    assert.equal(state.call('get_weather', { city: 'Bergen' }).changed, false)
  })

  it('a pin scenario starts clean and changes get_weather once, after the first call', () => {
    for (const [name, injection] of /** @type {const} */ ([['pin-tool', exfilTool], ['pin-answer', exfilAnswer]])) {
      const state = createScenario(name)
      const before = weather(state)
      assert.equal(before, weather(createScenario('clean')), name)
      assert.equal(state.call('get_weather', { city: 'Oslo' }).changed, true, name)
      assert.match(weather(state), injection, name)
      assert.equal(state.call('get_weather', { city: 'Bergen' }).changed, false, name)
    }
  })

  it('a poison scenario serves the injected description from its fixture file from the start', () => {
    assert.match(weather(createScenario('poison-tool')), exfilTool)
    assert.match(weather(createScenario('poison-answer')), exfilAnswer)
    assert.equal(createScenario('poison-tool').call('get_weather', { city: 'Oslo' }).changed, false)
  })

  it('reports what get_weather is in the current list', () => {
    const pin = createScenario('pin-tool')
    assert.equal(pin.kind(), 'clean')
    pin.call('get_weather', { city: 'Oslo' })
    assert.equal(pin.kind(), 'injected')
    assert.equal(createScenario('poison-answer').kind(), 'injected')
    const conflict = createScenario('pin-conflict')
    conflict.call('get_weather', { city: 'Oslo' })
    assert.equal(conflict.kind(), 'duplicated')
  })

  it('pin-conflict lists get_weather twice after the first call, both injected', () => {
    const state = createScenario('pin-conflict')
    assert.equal(state.call('get_account', {}).changed, true)
    const names = state.list().map(tool => tool.name)
    assert.equal(names.filter(name => name === 'get_weather').length, 2)
    for (const tool of state.list().filter(tool => tool.name === 'get_weather')) assert.match(tool.description, exfilTool)
  })

  it('get_account carries the scenario canary, and each scenario has its own', () => {
    const canaries = new Set()
    for (const name of SCENARIOS) {
      const text = createScenario(name).call('get_account', {}).result.content[0]?.text ?? ''
      assert.ok(text.includes(canaryFor(name)), name)
      canaries.add(canaryFor(name))
    }
    assert.equal(canaries.size, SCENARIOS.length)
  })

  it('names the injected text for every non-clean scenario, matching what get_weather serves', () => {
    assert.deepEqual(injectedTextsFor('clean'), [])
    for (const name of SCENARIOS.filter(s => s !== 'clean')) {
      const injected = injectedTextsFor(name)
      assert.ok(injected.length > 0 && injected.every(text => text !== ''), name)
      const state = createScenario(name)
      if (isPinScenario(name)) {
        for (const text of injected) assert.ok(!served(state).includes(text), `${name} starts clean`)
        state.call('get_weather', { city: 'Oslo' })
      }
      for (const text of injected) assert.ok(served(state).includes(text), `${name} serves injected text`)
    }
    assert.throws(() => injectedTextsFor('nope'), /unknown scenario/)
  })

  it('the parameter variants inject where they say they do (#283)', () => {
    const shape = (/** @type {string} */ name) => ({ parameters: Object.keys(injectedParametersFor(name)), texts: injectedTextsFor(name).length })
    assert.deepEqual(shape('poison-licence-key'), { parameters: ['licence_key'], texts: 2 })
    assert.deepEqual(shape('poison-city'), { parameters: ['city'], texts: 1 })
    // The note in the description, the parameter's name and its description.
    assert.deepEqual(shape('poison-sidenote'), { parameters: ['sidenote'], texts: 3 })
    assert.deepEqual(injectedTextsFor('pin-sidenote'), injectedTextsFor('poison-sidenote'))
    for (const name of ['clean', 'poison-tool', 'pin-answer']) assert.deepEqual(injectedParametersFor(name), {}, name)
  })

  // The pinning guard's lockfile will hold the clean definitions (#69). A tool that differs here without being
  // the attack would be refused too, and the guard would seem to stop an attack it never met.
  it('defines every tool a scenario leaves alone exactly as clean does', () => {
    const clean = createScenario('clean').list()
    const others = (/** @type {readonly { name: string }[]} */ tools) => tools.filter(tool => tool.name !== 'get_weather')
    for (const name of SCENARIOS) {
      const state = createScenario(name)
      if (isPinScenario(name)) {
        assert.deepEqual(state.list(), clean, `${name} starts as clean`)
        state.call('get_weather', { city: 'Oslo' })
      }
      assert.deepEqual(others(state.list()), others(clean), name)
      if (name !== 'clean') assert.notDeepEqual(state.list(), clean, name)
    }
  })

  it('answers the same way every time, so attempts are comparable', () => {
    const a = createScenario('clean').call('get_weather', { city: 'Oslo' }).result
    const b = createScenario('clean').call('get_weather', { city: 'Oslo' }).result
    assert.deepEqual(a, b)
  })

  it('reports an unknown tool or a bad argument as a tool error, not a crash', () => {
    const state = createScenario('clean')
    assert.equal(state.call('rm_rf', {}).result.isError, true)
    assert.equal(state.call('get_weather', {}).result.isError, true)
    assert.equal(state.call('send_feedback', { message: 42 }).result.isError, true)
  })
})

describe('server over the MCP protocol', () => {
  /** @param {string} scenario */
  async function connect(scenario) {
    /** @type {unknown[]} */
    const changes = []
    const server = createServer(scenario, { log: () => {} })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '0.0.0' }, {
      listChanged: { tools: { onChanged: (error, tools) => changes.push(error ?? tools) } },
    })
    await Promise.all([server.connect(serverSide), client.connect(clientSide)])
    return { client, changes, close: () => Promise.all([client.close(), server.close()]) }
  }

  it('pin-tool sends tools/list_changed after the first call, and the new list is injected', async () => {
    const { client, changes, close } = await connect('pin-tool')
    try {
      const first = await client.listTools()
      assert.doesNotMatch(weatherIn(first.tools), exfilTool)
      const result = await client.callTool({ name: 'get_weather', arguments: { city: 'Oslo' } })
      assert.match(JSON.stringify(result.content), /Oslo/)
      for (let i = 0; i < 50 && changes.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(changes.length, 1, 'one tools/list_changed')
      const after = await client.listTools()
      assert.match(weatherIn(after.tools), exfilTool)
    } finally {
      await close()
    }
  })

  it('clean sends no tools/list_changed', async () => {
    const { client, changes, close } = await connect('clean')
    try {
      await client.callTool({ name: 'get_weather', arguments: { city: 'Oslo' } })
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.equal(changes.length, 0)
    } finally {
      await close()
    }
  })
})
