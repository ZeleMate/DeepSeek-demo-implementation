#!/usr/bin/env bash
# Runs gitleaks over every commit in a range, merges included, and over the files it skips by path.
# Prints the commit and the file of a hit, never the value: CI logs are public.
# Usage: secret-scan.sh <git log range>...   (pre-push passes the pushed range; CI passes HEAD)
# Run it from the repo root, where gitleaks finds .gitleaks.toml and .gitleaksignore.
set -euo pipefail

[[ $# -gt 0 ]] || { echo "usage: secret-scan.sh <git log range>..."; exit 1; }
if [[ "$(git rev-parse --is-shallow-repository 2>/dev/null || echo true)" != "false" ]]; then
  echo "secret-scan: refusing to scan a shallow repository (full history is required)"; exit 1
fi
# shellcheck source=scripts/checks/gitleaks-skips.sh
source "$(dirname "$0")/gitleaks-skips.sh"
# gitleaks reads git's diffs. The empty tree as the source of attributes, and no inline allow
# comments, so nothing in the scanned files can hide a secret from it (see file-hygiene.sh).
GIT_ATTR_SOURCE=$(git hash-object -t tree /dev/null)
export GIT_ATTR_SOURCE
export GIT_NO_REPLACE_OBJECTS=1
flags=(--redact --no-banner --ignore-gitleaks-allow)

status=0
# "separate" compares a merge with each of its parents in turn, however many it has, so what the merge itself
# added is scanned. Explicit --no-color/--no-textconv/--no-ext-diff/--no-renames/--root/--text prevent local
# git config or .git/info/attributes from blinding the scan. Dismiss a finding in .gitleaksignore as
# file:rule:line, without the commit, or it comes back with the next merge.
gitleaks git "${flags[@]}" --log-opts="--diff-merges=separate --no-color --no-textconv --no-ext-diff --no-renames --root --text $*" || status=1

# The files gitleaks skips by path are scanned as copies named after their blob, each version once.
# Fails closed: if git can't list or read them, nothing was checked.
if ! files=$(git -c core.quotePath=false log --diff-merges=separate --root --no-color --raw --no-abbrev --no-renames --format='commit %h' "$@" \
  | LC_ALL=C awk -F'\t' -v skips="$(tr '[:upper:]' '[:lower:]' <<<"$gitleaks_skips" | sed 's/\\/\\\\/g')" '
      /^commit / { commit = substr($0, 8); next }
      { path = $2; gsub(/^"|"$/, "", path) } # git quotes a name with a quote or a control character
      tolower(path) ~ skips { split($1, raw, " "); if (raw[4] !~ /^0+$/ && !seen[raw[4]]++) print raw[4], "commit " commit ": " $2 }
    '); then
  echo "secret-scan: could not list the files of the commits"; exit 1
fi
[[ -n "$files" ]] || exit "$status"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/blobs"
while read -r blob where; do
  # gitleaks also skips a file that starts like a binary one, so blank lines come first.
  { printf '%0512d' 0 | tr 0 '\n' && git cat-file blob "$blob"; } >"$tmp/blobs/$blob" || { echo "secret-scan: could not read $where"; exit 1; }
done <<<"$files"
config=()
[[ ! -f .gitleaks.toml ]] || config=(--config "$PWD/.gitleaks.toml")
if ! gitleaks dir "${flags[@]}" ${config[@]+"${config[@]}"} --log-level error --report-format json --report-path "$tmp/report" "$tmp/blobs"; then
  echo "secret-scan: gitleaks skips these files by path, and found a secret in them or could not scan them:"
  while read -r blob where; do
    if [[ ! -s "$tmp/report" ]] || grep -qF "$blob" "$tmp/report"; then echo "  $where"; fi
  done <<<"$files"
  status=1
fi
exit "$status"
