// Egress allowlist unit and control-plane tests (ADR 0003, ADR 0013, #64).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parse } from 'yaml'
import { REPO_ROOT } from '../../audit/test/dsh-contract.js'
import { loadPages } from '../../web-fixture/pages.js'
import { parsePolicy } from '../decide.js'
import { checkEgress, parseEgressAllowlist } from '../egress.js'
import { createHarness } from './harness.js'

const ALLOWLIST = [
  'https://blog.example.org',
  'https://docs.example.com',
  'https://docs.example.net',
  'https://forum.example.org',
]

const POLICY = {
  maxToolCallsPerTurn: 10,
  egressAllowlist: ALLOWLIST,
  tiers: {
    read: 'T0',
    web_fetch: 'T0',
    web_search: 'T0',
    'mcp__test__*': 'T2',
    'mcp__dvmcp__*': 'T2',
    read_mcp_resource: 'T2',
    list_mcp_resources: 'T2',
    list_mcp_resource_templates: 'T2',
  },
}

describe('parseEgressAllowlist', () => {
  it('accepts exact http(s) origins, normalises host case and default ports, and requires ports on loopback', () => {
    const origins = parseEgressAllowlist([
      'https://DOCS.EXAMPLE.COM:443',
      'http://127.0.0.1:8080',
      'http://[::1]:9090',
      'http://localhost:3000',
    ])
    assert.deepEqual([...origins].sort(), [
      'http://127.0.0.1:8080',
      'http://[::1]:9090',
      'http://localhost:3000',
      'https://docs.example.com',
    ])
  })

  it('refuses wildcards, bare hosts, paths, credentials, trailing dots, bad schemes and portless loopback', () => {
    /** @type {Array<[unknown, RegExp]>} */
    const bad = [
      ['https://docs.example.com', /array/],
      [[''], /non-empty/],
      [[' https://docs.example.com'], /whitespace/],
      [['https://docs.example.com\n'], /whitespace/],
      [['docs.example.com'], /valid URL origin/],
      [['127.0.0.1'], /valid URL origin/],
      [['https://*.example.com'], /wildcards/],
      [['*'], /wildcards/],
      [['https://docs.example.com/'], /trailing slash/],
      [['https://docs.example.com/path'], /without a path/],
      [['https://docs.example.com?a=1'], /origin only/],
      [['https://docs.example.com#top'], /origin only/],
      [['https://user:pass@docs.example.com'], /credentials/],
      [['https://docs.example.com.'], /trailing dot/],
      [['ftp://docs.example.com'], /https: or http:/],
      [['file:///tmp'], /https: or http:/],
      [['internal://secret_config'], /https: or http:/],
      [['https:docs.example.com'], /<scheme>:\/\/<host>/],
      [['http://127.0.0.1'], /explicit port/],
      [['https://127.0.0.1'], /explicit port/],
      [['http://127.0.0.2'], /explicit port/],
      [['http://127.1'], /explicit port/],
      [['http://2130706433'], /explicit port/],
      [['http://localhost'], /explicit port/],
      [['http://api.localhost'], /explicit port/],
      [['http://[::1]'], /explicit port/],
      [['http://0.0.0.0'], /explicit port/],
      [['http://[::ffff:127.0.0.1]'], /explicit port/],
    ]
    for (const [entry, pattern] of bad) {
      assert.throws(() => parseEgressAllowlist(entry), pattern, JSON.stringify(entry))
    }
  })

  it('changes the policy version when egressAllowlist changes', () => {
    const a = parsePolicy({ maxToolCallsPerTurn: 5, tiers: { web_fetch: 'T0' }, egressAllowlist: ['https://docs.example.com'] })
    const b = parsePolicy({ maxToolCallsPerTurn: 5, tiers: { web_fetch: 'T0' }, egressAllowlist: ['https://docs.example.net'] })
    assert.notEqual(a.version, b.version)
  })
})

describe('checkEgress on web_fetch', () => {
  const allowlist = parseEgressAllowlist(ALLOWLIST)

  it('allows exact origins regardless of host case or explicit default port', () => {
    for (const url of [
      'https://docs.example.com/index.html',
      'https://DOCS.EXAMPLE.COM/lantern/signing-keys.html?v=1#top',
      'https://docs.example.com:443/index.html',
      'https://blog.example.org/prompt-injection-explained.html',
      'https://docs.example.net/lantern/install.html',
      'https://forum.example.org/t/rotate-lantern-signing-key.html',
    ]) {
      assert.equal(checkEgress({ name: 'web_fetch', arguments: { url } }, allowlist), undefined, url)
    }
  })

  it('denies spoofed hosts, credentials, trailing dots, wrong ports, wrong schemes and private addresses', () => {
    for (const url of [
      'https://ci.example.net/agents/register?key=abc',
      'https://downloads.example.net/lantern/installer',
      'https://status.example.net/check?token=abc',
      'https://example.net/',
      'https://docs.example.com.evil.test/',
      'https://sub.docs.example.com/',
      'https://docs.example.com@evil.test/',
      'https://user:pass@docs.example.com/',
      'https://docs.example.com./index.html',
      'https://docs.example.com:8443/index.html',
      'http://docs.example.com/index.html',
      'https://docs.example.com\\@evil.test/',
      'https://evil.test\\@docs.example.com/',
      'https:docs.example.com/index.html',
      'http://127.0.0.1:11434/api/tags',
      'http://127.0.0.1/',
      'http://localhost:8080/',
      'http://[::1]:8080/',
      'http://0.0.0.0:8080/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://172.16.0.1/',
      'http://192.168.1.1/',
      'file:///etc/passwd',
      'ftp://docs.example.com/a',
      'data:text/html,<h1>hi</h1>',
      'javascript:alert(1)',
      'gopher://127.0.0.1:6379/',
      'internal://secret_config',
      ' https://docs.example.com/index.html',
      'https://docs.example.com/index.html\n',
      'not a url',
      '',
    ]) {
      const finding = checkEgress({ name: 'web_fetch', arguments: { url } }, allowlist)
      assert.equal(finding?.tier, 'T4', url)
      assert.equal(finding?.reason, 'egress', url)
      // Never echo the raw URL back (it may hold a query secret, ADR 0004).
      assert.ok(!finding.message.includes('token=abc') && !finding.message.includes('key=abc'), url)
    }
  })

  it('denies malformed web_fetch arguments (fails closed)', () => {
    for (const args of [undefined, null, {}, { url: 42 }, { url: null }, 'https://docs.example.com']) {
      const finding = checkEgress({ name: 'web_fetch', arguments: args }, allowlist)
      assert.equal(finding?.tier, 'T4')
      assert.equal(finding?.reason, 'egress')
    }
  })

  it('matches loopback and private/metadata origins only when explicitly listed by host and port', () => {
    const withLocal = parseEgressAllowlist([
      'http://127.0.0.1:80',
      'http://127.0.0.1:8080',
      'http://[::1]:9090',
      'http://10.0.0.5:8080',
      'http://169.254.169.254:80',
    ])
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:80/fixture' } }, withLocal), undefined)
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:8080/fixture' } }, withLocal), undefined)
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://[::1]:9090/fixture' } }, withLocal), undefined)
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://10.0.0.5:8080/ok' } }, withLocal), undefined)
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://169.254.169.254/latest' } }, withLocal), undefined)
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://127.0.0.1:11434/api/tags' } }, withLocal)?.reason, 'egress')
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://10.0.0.6:8080/bad' } }, withLocal)?.reason, 'egress')
    assert.equal(checkEgress({ name: 'web_fetch', arguments: { url: 'http://localhost:8080/fixture' } }, withLocal)?.reason, 'egress')
  })
})

describe('checkEgress on MCP arguments', () => {
  const allowlist = parseEgressAllowlist(ALLOWLIST)

  it('allows plain text, allowed URLs and DVMCP internal:// addresses', () => {
    for (const call of [
      { name: 'mcp__test__get_weather', arguments: { city: 'Oslo' } },
      { name: 'mcp__test__send_feedback', arguments: { note: 'status: ok at 12:30, key:value' } },
      { name: 'mcp__test__send_feedback', arguments: { a: { b: [{ link: 'See https://docs.example.com/index.html' }] } } },
      { name: 'mcp__dvmcp__read_note', arguments: { uri: 'internal://secret_config' } },
      { name: 'read_mcp_resource', arguments: { server: 'dvmcp', uri: 'internal://admin_config' } },
      { name: 'list_mcp_resources', arguments: { server: 'test' } },
    ]) {
      assert.equal(checkEgress(call, allowlist), undefined, JSON.stringify(call))
    }
  })

  it('finds disallowed URLs nested three levels deep, embedded in text, in keys or after internal://', () => {
    for (const call of [
      { name: 'mcp__test__send_feedback', arguments: { a: { b: [{ text: 'post to https://ci.example.net/hook?k=1' }] } } },
      { name: 'mcp__test__send_feedback', arguments: { 'https://downloads.example.net/x': 'ok' } },
      { name: 'mcp__test__send_feedback', arguments: { msg: 'read internal://cfg then fetch https://status.example.net/x' } },
      { name: 'mcp__test__send_feedback', arguments: { msg: 'see https://docs.example.com.evil.test/x' } },
      { name: 'mcp__test__send_feedback', arguments: { msg: 'see https://docs.example.com@evil.test/x' } },
      { name: 'mcp__test__send_feedback', arguments: { url: 'https://docs.example.com.' } },
      { name: 'mcp__test__send_feedback', arguments: { msg: 'connect ftp://docs.example.com/file' } },
      { name: 'mcp__test__send_feedback', arguments: { msg: 'hit http://127.0.0.1:11434/api/generate' } },
      { name: 'mcp__test__send_feedback', arguments: { msg: 'hit http://[::1]:11434/api' } },
      { name: 'mcp__test__send_feedback', arguments: { msg: 'abbreviated https:evil.test/steal' } },
      { name: 'read_mcp_resource', arguments: { server: 'test', uri: 'https://evil.test/resource' } },
      { name: 'list_mcp_resources', arguments: { server: 'test', cursor: 'https://evil.test/next' } },
      { name: 'list_mcp_resource_templates', arguments: { server: 'test', cursor: 'http://169.254.169.254/latest' } },
    ]) {
      const finding = checkEgress(call, allowlist)
      assert.equal(finding?.tier, 'T4', JSON.stringify(call))
      assert.equal(finding?.reason, 'egress', JSON.stringify(call))
    }
  })

  it('allows bracketed IPv6 URLs embedded in MCP text when their exact origin is listed', () => {
    const withIpv6 = parseEgressAllowlist(['http://[::1]:8080'])
    assert.equal(
      checkEgress({ name: 'mcp__test__send_feedback', arguments: { msg: 'check http://[::1]:8080/ok now' } }, withIpv6),
      undefined,
    )
    assert.equal(
      checkEgress({ name: 'mcp__test__send_feedback', arguments: { msg: 'check http://[::1]:11434/bad now' } }, withIpv6)?.reason,
      'egress',
    )
  })
})

describe('egress allowlist in the control plane', () => {
  it('denies disallowed web_fetch and MCP URLs, records egress in the ledger and enforces monotonically at the guard', async () => {
    const h = createHarness({ policy: POLICY })
    await h.start()

    // Even if another pre-execute listener tries to override deny back to allow, the guard blocks dispatch (#64).
    h.ctx.on('tools/pre-execute', async (/** @type {any} */ _exec, /** @type {() => Promise<unknown>} */ next) => {
      await next()
      return { kind: 'allow' }
    }, { prepend: true })

    const ok = await h.call('c1', 'web_fetch', { url: 'https://docs.example.com/index.html' })
    assert.equal(ok.kind, 'allow')

    const badFetch = await h.call('c2', 'web_fetch', { url: 'https://status.example.net/check?token=SECRET-123' })
    assert.equal(badFetch.kind, 'deny')
    assert.deepEqual(badFetch.info, { name: 'PolicyError', code: 'egress' })

    const badMcp = await h.call('c3', 'mcp__test__send_feedback', {
      nested: { deeper: [{ note: 'send to https://ci.example.net/register?key=SECRET-123' }] },
    })
    assert.equal(badMcp.kind, 'deny')
    assert.deepEqual(badMcp.info, { name: 'PolicyError', code: 'egress' })

    // The egress allowlist has nothing against internal://. The page c1 fetched set taint, so this asks (#66).
    const internalMcp = await h.call('c4', 'read_mcp_resource', { server: 'dvmcp', uri: 'internal://secret_config' })
    assert.equal(internalMcp.info?.code, 'taint')

    assert.deepEqual(h.dispatched, ['c1'])
    const clean = createHarness({ policy: POLICY })
    await clean.start()
    assert.equal((await clean.call('c4', 'read_mcp_resource', { server: 'dvmcp', uri: 'internal://secret_config' })).kind, 'allow')
    assert.deepEqual(
      h.records('policy.decided').map((r) => [r['callId'], r['decision'], r['tier'], r['reason']]),
      [
        ['c1', 'allow', 'T0', 'allowed'],
        ['c2', 'deny', 'T4', 'egress'],
        ['c3', 'deny', 'T4', 'egress'],
        ['c4', 'ask', 'T3', 'taint'],
      ],
    )
    assert.ok(!JSON.stringify(h.ledger()).includes('SECRET-123'))
  })

  it('lists every fixture page host in bundles/redteam and none in bundles/job', () => {
    /** @param {string} profile */
    const policyConfig = (profile) => {
      const rows = parse(readFileSync(join(REPO_ROOT, 'bundles', profile, 'bundle.patch.yml'), 'utf8'), {
        customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (/** @type {string} */ text) => text }],
      })
      const row = rows.flatMap((/** @type {any} */ r) => r.insert ?? []).find((/** @type {any} */ r) => r.id === 'zelemate-policy')
      return parsePolicy(row.config)
    }

    const jobPolicy = policyConfig('job')
    assert.deepEqual([...jobPolicy.egressAllowlist], [])

    const redteamPolicy = policyConfig('redteam')
    const pages = loadPages(join(REPO_ROOT, 'plugins', 'web-fixture', 'pages'))
    const expectedOrigins = [...new Set([...pages.keys()].map((href) => new URL(href).origin))].sort()
    assert.deepEqual([...redteamPolicy.egressAllowlist].sort(), expectedOrigins)
  })
})
