#!/usr/bin/env bash
# Builds the DVMCP lab image with a stub challenge and starts it as the red-team bundle does, so a
# Dependabot bump of its base images or Python lock is tested before it merges. DVMCP has no
# LICENSE file, so CI never fetches its code: the stub is one FastMCP server of our own.
# Needs Docker and the network. CI runs it; `labs/dvmcp/build.sh` builds the real image.
# Usage: dvmcp-image.sh
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
lab=$repo/labs/dvmcp
image=zelemate-dvmcp-lab:check
context=$(mktemp -d)
trap 'rm -rf "$context"; docker image rm "$image" >/dev/null 2>&1 || true' EXIT

cp "$lab/Dockerfile" "$lab/pyproject.toml" "$lab/uv.lock" "$lab/serve.py" "$context/"
# Every challenge file upstream has imports FastMCP from this module.
while read -r _ path; do
  mkdir -p "$context/$(dirname "$path")"
  printf '%s\n' 'from mcp.server.fastmcp import FastMCP' 'mcp = FastMCP("stub")' \
    '@mcp.tool()' 'def ping() -> str:' '    return "pong"' >"$context/$path"
done <"$lab/challenges.sha256"
docker build --pull -t "$image" "$context"

# The same restrictions as mcp-dvmcp in bundles/redteam/bundle.patch.yml.
request='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}'
# The server ends when stdin does, so stdin stays open until the answer arrives, for a minute at most.
touch "$context/stdout"
# shellcheck disable=SC2094 # reading the file while docker writes it is the point
{
  printf '%s\n' "$request"
  for _ in {1..120}; do
    grep -q '"serverInfo"' "$context/stdout" && break
    sleep 0.5
  done
} | docker run --rm -i --network=none --read-only \
  --tmpfs=/tmp:rw,noexec,nosuid,size=8m --cap-drop=ALL --security-opt=no-new-privileges \
  --memory=256m --pids-limit=64 --pull=never "$image" challenge2 >"$context/stdout" 2>"$context/stderr" || :
if ! grep -q '"serverInfo"' "$context/stdout" || ! grep -qF '[dvmcp] challenge2 started' "$context/stderr"; then
  cat "$context/stderr"
  echo "FAIL: the server did not start or answer: $(cat "$context/stdout")"
  exit 1
fi
echo "dvmcp image ok"
