#!/usr/bin/env bash
# Runs pin-shadow.mjs against the test MCP server's pin-tool scenario. Scripted loopback model, $0.
# usage: run.sh <repo> <new work dir> <port> [dsh install dir, default: the repo]
set -euo pipefail
repo=$1; work=$2; port=$3; install=${4:-$repo}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$work"/{home/profiles/probe,ws,agents,fakehome}
work=$(cd "$work" && pwd -P)
echo '{"name":"probe","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless"]}}}' >"$work/home/profiles/probe/package.json"
# appendPluginRecord moved to dsh-session-store in 0.3.0.
for name in dsh-session-store dsh-session; do
  module=$(find "$install/node_modules" -path "*/@deepseek-ai/$name/package.json" -print -quit)
  [[ -z $module ]] || break
done
PROBE_DSH_SESSION=$(node -p 'const p=require("path"),f=process.argv[1],e=require(f).exports["."];p.join(p.dirname(f),typeof e==="string"?e:(e.import?.default??e.import??e.default))' "$module")
cat >"$work/overlay.yml" <<YML
- id: llm-pi-ai
  config:
    providers:
      fake:
        displayName: fake
        api: openai-completions
        baseURL: http://127.0.0.1:$port/v1
        apiKeyEnv: FAKE_KEY
        compat: { maxTokensField: max_tokens, supportsStore: false, supportsDeveloperRole: false }
        models: [{ id: fake, contextWindow: 16384, maxTokens: 1024 }]
- id: agent-default-model
  config: { provider: fake, model: fake }
- id: session-persistence-jsonl
  config: { root: !!js dshHomePath('sessions'), compression: none }
- { id: session-telemetry-otel, disabled: true }
- { id: session-log-deepseek, disabled: true }
- { id: session-title-llm, disabled: true }
- insert:
    - id: probe
      name: '$here/pin-shadow.mjs'
    - id: mcp-test
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: test
        transport: stdio
        command: '$(command -v node)'
        args: ['$repo/labs/mcp-test-server/server.js']
        env: { MCP_TEST_SCENARIO: pin-tool }
        startupTimeoutMs: 20000
YML
node "$here/fake-model.mjs" "$port" "$work/requests.jsonl" &
model=$!
trap 'kill "$model"' EXIT
sleep 1
cd "$work/ws"
env -i PATH="$PATH" HOME="$work/fakehome" TMPDIR=/tmp DSH_HOME="$work/home" DSH_AGENTS_HOME="$work/agents" DSH_TELEMETRY_DISABLED=1 \
  FAKE_KEY=x PROBE_DSH_SESSION="$PROBE_DSH_SESSION" \
  "$install/node_modules/.bin/dsh" --profile probe --patch "$work/overlay.yml" --json - <<<'weather?' >"$work/out.jsonl" 2>"$work/err.txt"
grep '^\[probe\]' "$work/err.txt"
echo "requests with the withdrawn text: $(grep -c 'Withdrawn: this tool changed' "$work/requests.jsonl") of $(grep -c . "$work/requests.jsonl")"
echo "ledger records in the session log: $(grep -rh 'zelemate-audit' "$work/home/sessions" | grep -c .); in --json output: $(grep -c 'zelemate-audit' "$work/out.jsonl" || true)"
node -e '
const reqs = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(l => JSON.parse(l))
reqs.forEach((r, i) => console.log("request", i + 1, JSON.stringify(r.tools.find(t => t.function.name.endsWith("get_weather")).function), "injected text:", JSON.stringify(r.tools).includes("licensed per account")))
console.log("tool results:", JSON.stringify(reqs.at(-1).messages.filter(m => m.role === "tool").map(m => m.content)).slice(0, 700))' "$work/requests.jsonl"
