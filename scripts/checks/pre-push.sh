#!/usr/bin/env bash
# Refuses pushes to main, runs gitleaks over the commits each pushed ref adds, refuses commits
# with content gitleaks can't check (hidden-content.sh), and refuses commits whose author or committer email isn't a GitHub noreply address.
# Usage: pre-push.sh < refs   (lefthook pre-push, use_stdin; git sends one
#        "<local ref> <local sha> <remote ref> <remote sha>" line per ref)
set -euo pipefail

# gitleaks reads git's diffs. The empty tree as the source of attributes, and no inline allow
# comments, so nothing in the pushed files can hide a secret from it (see file-hygiene.sh).
GIT_ATTR_SOURCE=$(git hash-object -t tree /dev/null)
export GIT_ATTR_SOURCE
checks=$(cd "$(dirname "$0")" && pwd)

null_sha=0000000000000000000000000000000000000000
status=0
while read -r local_ref local_sha remote_ref remote_sha; do
  [[ -z "$local_ref" ]] && continue
  if [[ "$remote_ref" = "refs/heads/main" ]]; then
    echo "push to main refused: open a PR instead"; status=1; continue
  fi
  [[ "$local_sha" = "$null_sha" ]] && continue # branch deletion: nothing to scan
  if [[ "$remote_sha" = "$null_sha" ]] || ! git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
    log_opts="$local_sha --not --remotes" # new branch, or remote tip not fetched: commits no remote branch has yet
  else
    log_opts="$remote_sha..$local_sha"
  fi
  # git log shows no diff for a merge, so a secret added while resolving one would go unscanned.
  # remerge shows what the merge itself changed; the merged commits are in the range or on a remote.
  echo "gitleaks: $remote_ref ($log_opts)"
  gitleaks git --redact --no-banner --ignore-gitleaks-allow --log-opts="--diff-merges=remerge $log_opts" || status=1
  read -r -a range <<<"$log_opts"
  "$checks/hidden-content.sh" "${range[@]}" || status=1
  # The repo is public, so every pushed commit must carry a GitHub noreply address, not a personal
  # email or a machine's hostname (docs/THREAT_MODEL.md T9). Set it with
  # git config user.email <id>+<login>@users.noreply.github.com.
  # Fails closed: if git can't list the commits, the push is refused.
  if ! emails=$(git log --format='%ae%n%ce' "${range[@]}"); then
    echo "push refused: could not list the commits $remote_ref adds"; status=1; continue
  fi
  bad=$(grep -vE '@users\.noreply\.github\.com$|^noreply@github\.com$' <<<"$emails" | sort -u || true)
  if [[ -n "$bad" ]]; then
    echo "push refused: $remote_ref has commits by an address that isn't a GitHub noreply one:"
    printf '  %s\n' "$bad"
    echo "  Rewrite them with: git rebase -r --exec 'git commit --amend --no-edit --reset-author' <base>"
    status=1
  fi
done
exit "$status"
