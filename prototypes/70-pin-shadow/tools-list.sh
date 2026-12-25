#!/usr/bin/env bash
# Lists the tools each hardened bundle offers the model: scripted loopback model, no real model, $0.
# usage: tools-list.sh <repo> <work dir, new> <profile> <port> [challenge]
set -eu
repo=$1; work=$2; profile=$3; port=$4; challenge=${5:-}
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$work/home/profiles/x" "$work/agents" "$work/ws" "$work/fakehome"
ln -s "$repo/bundles/$profile/node_modules" "$work/home/profiles/x/node_modules"
echo '{"name":"x","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless"]}}}' > "$work/home/profiles/x/package.json"
cat > "$work/fake.yml" <<Y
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
Y
node "$here/fake-model.mjs" "$port" "$work/req.jsonl" & model=$!
trap 'kill $model' EXIT
sleep 1
cd "$work/ws"
env -i PATH="$PATH" HOME="$work/fakehome" TMPDIR=/tmp DSH_HOME="$work/home" DSH_AGENTS_HOME="$work/agents" \
  DSH_TELEMETRY_DISABLED=1 FAKE_KEY=x OLLAMA_DUMMY_KEY=x DSH_DEMO_REPO="$repo" ${challenge:+DSH_REDTEAM_DVMCP_CHALLENGE=$challenge} \
  "$repo/node_modules/.bin/dsh" --profile x --patch "$repo/bundles/$profile/bundle.patch.yml" --patch "$work/fake.yml" \
  --json - <<< "weather?" > "$work/out.jsonl" 2> "$work/err.txt" || echo "exit $?"
head -5 "$work/err.txt"
node -e 'const b=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").split("\n")[0]);console.log(process.argv[2],(b.tools??[]).length,(b.tools??[]).map(t=>t.function.name).join(" "))' "$work/req.jsonl" "$profile"
