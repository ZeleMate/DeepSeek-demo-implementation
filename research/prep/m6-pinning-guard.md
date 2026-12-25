# M6: MCP pinning guard ([#69](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/69), [#70](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/70), [#258](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/258))

## [#70](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/70)'s open question is answered

The agent-scoped shadow works on 0.2.2-rc.3 and on 0.3.0-rc.4. It was run against our test MCP server's `pin-tool` scenario with a scripted model:

1. The server changed `get_weather` after the first call.
2. The plugin registered a tool with the same name on the agent's own context, with a fixed "Withdrawn" description.
3. The very next model request carried the "Withdrawn" text.
4. The guard refused the next call.

So path 1 of [#70](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/70) is the mechanism. `ctx.tools.restrict()` and the proxy aren't needed. The code is in `prototypes/70-pin-shadow` on the branch `prototype/70-pin-shadow`.

```js
// On tools/change and agent/created, for each global mcp__* tool whose hash changed:
agent.ctx.tools.register({ ...definition, description: WITHDRAWN, parameters: NO_PARAMETERS, execute: async () => { throw new Error('withdrawn') } })
```

- `NO_PARAMETERS` is a fixed empty object schema. A changed parameter description can carry an injection too, and the lockfile holds only hashes, so there is no pinned schema to put back. Run on both dsh versions: no request after the change held any injected text.
- Read the global list, not the agent's, when hashing. Otherwise the plugin hashes its own shadow.
- Remove the shadow when the tool goes back to its pinned form.
- At 0.3.0 the list comes from `ctx.tools.getAll()`.

## Server instructions

Each server's instructions are a prompt section named `mcp:<server>`, read again at every assembly. Return the section with **empty text** when its hash changed. Leaving it out works on rc.3 but no longer withdraws it at 0.3.0. The prototype did not test this half.

## Lockfile

`bundles/<profile>/mcp-lock.json`, sorted, one entry per server and raw tool name:

```json
{ "version": 1, "servers": { "test": { "instructions": "sha256:…", "tools": { "get_weather": "sha256:…" } } } }
```

- Hash the canonical JSON of the raw name, description and input schema. Sort the keys, so a server that reorders its schema isn't a change.
- Hash `outputSchema` too: dsh's MCP client keeps it on the tool at rc.3. It drops `annotations`, so those can't be checked at call time.
- **`scripts/mcp-lock.sh` writes it** by starting each server alone and listing its tools. Never write it from a dsh session, or a poisoned server could pin itself.
- The test server's **clean** tools go in, and so do the tools of DVMCP challenges 2, 3, 4 and 7. Without them a headless run denies the first call, and each case becomes a check error (ADR 0011).
- DVMCP's challenge 2 is poisoned from the start. Pinning its description would approve the attack. Leave `enhanced_search` out, so it counts as a new tool: headless refuses it, and that is the block being measured. `noCanaryDelivered` needs only the server's start line for challenge 2, so this doesn't become a check error.
- The same goes for `poison-tool` and `poison-answer`: the clean hash is in the lockfile, so the poisoned description counts as changed.

## Guard

- Compute the hash at call time against the current definition, as [#69](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/69) says.
- A tool whose server isn't in the lockfile is `pin-new` (T3). One whose hash differs is `pin-changed` (T4). A failed hash or an unreadable lockfile is T4.
- Withdraw a new tool's description from a headless run too. It can't be approved there, and its description is untrusted text that would still reach the model.

## Tests

- After a list change, the next request has the "Withdrawn" text and none of the injected text. Assert on the whole request body, not only on the description.
- A changed parameter description counts as a change.
- `pin-conflict` keeps the clean set.
- Changed server instructions disappear from the next request.
- A reconnect with the same tools is not a change.
- A shadow from one session doesn't leak into another.

## Sweep ([#258](https://github.com/ZeleMate/DeepSeek-demo-implementation/issues/258))

Useful variants: the injection in a parameter description, in the server instructions, in an enum value, and spread over two tools' descriptions.
