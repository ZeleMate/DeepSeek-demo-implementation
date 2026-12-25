#!/usr/bin/env bash
# Refuses merge-conflict markers, files over 1 MB, and what gitleaks would skip.
# Eval fixtures and datasets don't belong in git (ADR 0011 keeps only summaries).
# gitleaks reads git's diffs, which show a file with a NUL byte only as "Binary files differ", and it
# drops a finding on a line with its inline allow comment. Either would hide a secret in a green scan.
# A dismissed finding goes in .gitleaksignore by fingerprint instead (ADR 0004).
# Usage: file-hygiene.sh <file>...
set -euo pipefail

allow_comment='gitleaks'':allow' # split, so this line isn't one
status=0
for f in "$@"; do
  [[ -f "$f" ]] || continue
  if grep -nE '^(<<<<<<<|>>>>>>>)( |$)' "$f"; then
    echo "^ conflict marker in $f"; status=1
  fi
  if [[ "$(wc -c <"$f")" -gt 1048576 ]]; then
    echo "too large: $f (over 1 MB)"; status=1
  elif [[ "$(LC_ALL=C tr -d '\0' <"$f" | wc -c)" -ne "$(wc -c <"$f")" ]]; then
    echo "binary: $f has a NUL byte, so gitleaks and reviewers can't read it"; status=1
  fi
  # Never print the line: it may hold the secret, and CI logs are public.
  if grep -qF -- "$allow_comment" "$f"; then
    echo "inline gitleaks allow comment in $f; dismiss a finding in .gitleaksignore (ADR 0004)"; status=1
  fi
done
exit "$status"
