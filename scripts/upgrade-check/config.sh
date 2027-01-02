#!/usr/bin/env bash
# The config check (ADR 0001, 0003): each profile's whole composed config, from its launcher's
# --dump-config, must match its snapshot in snapshots/<profile>.yml, and dsh's config schema for that
# profile must match snapshots/<profile>.schema.json. The dump shows only the values a layer sets, so
# a changed dsh default shows up only in the schema (#318). rows.sh sees only which rows are on. This also sees what they
# are set to, such as the sandbox mode or the approval policy, so a bundle change that widens one
# shows up as a snapshot diff in its own PR.
# Usage: pnpm check:config [--update]
#   --update rewrites the snapshots; review their diff in the PR.
# Needs Node 24 and `pnpm install`, but no model, no key and no Ollama, like rows.sh. CI runs it on
# every PR; check.sh runs it too. eval/test/profiles.test.ts then compares the snapshots with each other.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
snapshots=$repo/scripts/upgrade-check/snapshots
update=false
case "$#:${1:-}" in
  0:) ;;
  1:--update) update=true ;;
  *) echo "usage: config.sh [--update]" >&2; exit 2 ;;
esac

root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

# Prints one launcher's dump. Each gets a throwaway DSH_DEMO_ROOT of its own, so they can run at the
# same time. The schema embeds the working directory as a default, so the root is replaced by <root>:
# first as dsh resolves it, since macOS's /var is a link to /private/var and Linux's /tmp is no link.
dump() {
  local own=$root/$1.root launcher=$2 flag=$3 real
  mkdir "$own"
  real=$(cd "$own" && pwd -P)
  DSH_DEMO_ROOT=$own DSH_DEMO_NO_KEYS=1 "$launcher" "$flag" 2>"$root/$1.err" | sed -e "s#$real#<root>#g" -e "s#$own#<root>#g" >"$root/$1"
}

# Every launcher in bin/, so a new profile without its two snapshots fails instead of going unchecked.
# Each has its own schema, because a schema covers only the rows its profile loads.
names=()
pids=()
for launcher in "$repo"/bin/dsh-*; do
  profile=${launcher##*/dsh-}
  names+=("$profile.yml" "$profile.schema.json")
  dump "$profile.yml" "$launcher" --dump-config & pids+=("$!")
  dump "$profile.schema.json" "$launcher" --dump-config-schema & pids+=("$!")
done

status=0
fail() { echo "FAIL: $1"; status=1; }

# dsh exits 1 on --dump-config-schema whenever any base row uses a schema construct it cannot
# project (e.g. upstream-skills's transform callback), setting x-cordis.complete to false with
# warning diagnostics while still printing the full schema. Any error diagnostic, crash, empty
# output or non-1 exit still fails; any new warning also shows up in the schema snapshot's diff.
schema_warnings_only() {
  node -e '
    const d = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    const x = d?.["x-cordis"]
    const ok = x?.complete === false && Array.isArray(x.diagnostics) && x.diagnostics.length > 0 &&
      x.diagnostics.every((item) => item?.level === "warning")
    process.exit(ok ? 0 : 1)
  ' "$1" 2>/dev/null
}

for i in "${!names[@]}"; do
  name=${names[$i]}
  code=0
  wait "${pids[$i]}" || code=$?
  if [[ "$code" -ne 0 ]] && ! { [[ "$name" = *.schema.json && "$code" -eq 1 ]] && schema_warnings_only "$root/$name"; }; then
    tail -n 5 "$root/$name.err"
    fail "$name: dsh exited non-zero"
  elif [[ ! -s "$root/$name" ]]; then
    fail "$name: dsh printed nothing"
  elif $update; then
    cp "$root/$name" "$snapshots/$name"
    echo "updated $name"
  elif [[ ! -f "$snapshots/$name" ]]; then
    fail "$name has no snapshot (run 'pnpm check:config --update' and review the file)"
  elif diff -u "$snapshots/$name" "$root/$name"; then
    echo "matches $name"
  else
    fail "$name differs from its snapshot (run 'pnpm check:config --update' and review the diff)"
  fi
done
exit "$status"
