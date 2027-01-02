#!/usr/bin/env bash
# Refuses commits whose content gitleaks can't read or would skip: a file with a NUL byte, a
# .gitattributes, or an added line with gitleaks' inline allow comment. file-hygiene.sh and
# forbidden-paths.sh see only the files as they are now, so a secret added this way and removed in
# the next commit would stay in a public history that every scan calls clean.
# Prints the commit and the file, never the line: it may hold the secret.
# Usage: hidden-content.sh <git log range>...   (pre-push passes the pushed range; CI passes HEAD)
set -euo pipefail
export LC_ALL=C

[[ $# -gt 0 ]] || { echo "usage: hidden-content.sh <git log range>..."; exit 1; }
# The empty tree as the source of attributes, so no .gitattributes changes what git reports here.
GIT_ATTR_SOURCE=$(git hash-object -t tree /dev/null)
export GIT_ATTR_SOURCE
allow_comment='gitleaks'':allow' # split, so this line isn't one
# "separate" compares a merge with each of its parents in turn, so what the merge itself added is checked too.
log=(git log --diff-merges=separate --root --no-renames --no-ext-diff --no-textconv --no-color --format='commit %h')

# Fails closed: if git can't list the commits, nothing was checked.
# In --numstat, git writes "-<tab>-<tab>path" for a file it can't show as text.
if ! found=$("${log[@]}" --numstat "$@" | awk -F'\t' '
  /^commit / { commit = $0; next }
  $1 == "-" && $2 == "-" { print commit ": " $3 " has a NUL byte" }
  tolower($3) ~ /(^|\/|")\.gitattributes"?$/ { print commit ": " $3 " can hide files from a diff" }
' | sort -u); then
  echo "hidden-content: could not list the commits"; exit 1
fi
if ! allowed=$("${log[@]}" -p -U0 "$@" | awk -v comment="$allow_comment" '
  /^commit / { commit = $0; next }
  /^diff --git / { file = $0; sub(/^diff --git /, "", file); next }
  /^\+/ && index($0, comment) { print commit ": " file " has an inline gitleaks allow comment" }
' | sort -u); then
  echo "hidden-content: could not read the commits"; exit 1
fi
if [[ -n "$found$allowed" ]]; then
  [[ -z "$found" ]] || printf '%s\n' "$found"
  [[ -z "$allowed" ]] || printf '%s\n' "$allowed"
  echo "^ gitleaks can't check these commits (ADR 0004). Removing the file in a later commit doesn't help: redo the branch without them."
  exit 1
fi
