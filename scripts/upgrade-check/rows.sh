#!/usr/bin/env bash
# The enabled-rows check (ADR 0001, 0003): the rows each profile really runs, read from its
# launcher's --dump-config, must match its hand-kept list in enabled-rows/. The bundles turn base
# rows off one by one, so a row a dsh upgrade adds starts on (AgentTeam in 0.2.2-rc.2 did), and a
# bundle change that adds a row must update the list in the same PR.
# Usage: pnpm check:rows [profile...]   (default: every bin/dsh-<profile> launcher)
# Needs Node 24 and `pnpm install`, but no model, no key and no Ollama: a --dump-* launch skips
# the model build and the startup check, and DSH_DEMO_NO_KEYS skips the Keychain. CI runs it on every PR; check.sh runs it too.
# This script never writes the lists: a new row needs a hand edit, here or in the bundle.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
here=$repo/scripts/upgrade-check

# Every launcher in bin/ by default, so a new profile without a list fails instead of going
# unchecked.
profiles=()
for arg; do
  case $arg in
    -* | */* | "") echo "usage: rows.sh [profile...]" >&2; exit 2 ;;
  esac
  [[ -x "$repo/bin/dsh-$arg" ]] || { echo "rows.sh: no launcher bin/dsh-$arg" >&2; exit 2; }
  profiles+=("$arg")
done
if [[ "${#profiles[@]}" -eq 0 ]]; then
  for launcher in "$repo"/bin/dsh-*; do profiles+=("${launcher##*/dsh-}"); done
fi

# A throwaway DSH_DEMO_ROOT: a fresh profile each run, so an old one can't hide drift.
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export DSH_DEMO_ROOT=$root DSH_DEMO_NO_KEYS=1

# The one place a dump is turned into rows, one "<id> <package>" line each, by the one reader of
# dsh's output. It exits non-zero on a dump with no rows. Needs Node 24 and the install's zod.
enabled_rows() { node "$repo/eval/lib/dsh-output.ts" enabled-rows <"$1"; }

status=0
fail() { echo "FAIL: $1"; status=1; }

for profile in "${profiles[@]}"; do
  expected=$here/enabled-rows/$profile.txt
  actual=$root/enabled-rows.$profile.txt
  if [[ ! -f "$expected" ]]; then
    fail "$profile: no enabled-rows/$profile.txt; write one by hand from its --dump-config"
    continue
  fi
  if ! "$repo/bin/dsh-$profile" --dump-config >"$root/dump.$profile.yml" 2>"$root/dump.$profile.err"; then
    tail -n 5 "$root/dump.$profile.err"
    fail "$profile: --dump-config exited non-zero"
    continue
  fi
  # An empty dump means the parser or the dump format broke, never that no row runs.
  if ! enabled_rows "$root/dump.$profile.yml" | sort >"$actual"; then
    fail "$profile: could not read rows from --dump-config"
  elif [[ ! -s "$actual" ]]; then
    fail "$profile: --dump-config listed no rows"
  elif diff -u <(grep -v '^#' "$expected" | sort) "$actual"; then
    echo "matches enabled-rows/$profile.txt ($(grep -c . "$actual") rows)"
  else
    fail "$profile: enabled rows differ from enabled-rows/$profile.txt (+ is on now; disable it in the bundle or add it by hand)"
  fi
done
exit "$status"
