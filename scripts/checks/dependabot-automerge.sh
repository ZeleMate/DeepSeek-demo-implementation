#!/usr/bin/env bash
# Tests the script in dependabot-automerge.yml offline: it may turn on auto-merge only when every update
# in the PR is known to be minor or patch. A fake gh stands in for GitHub.
# Usage: dependabot-automerge.sh
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
status=0
cases=0

# The run block of the workflow's last step, without its indentation.
awk 'found { sub(/^          /, ""); print } /^        run: \|$/ { found = 1 }' \
  "$repo/.github/workflows/dependabot-automerge.yml" >"$tmp/step.sh"
grep -q 'gh pr merge --auto' "$tmp/step.sh" || { echo "FAIL: the automerge script was not found in the workflow"; exit 1; }

mkdir "$tmp/bin"
cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  "pr merge "*) echo "$*" >>"$GH_MERGES" ;;
  *"/files "*) echo "$GH_CHANGED" ;;
  *"/rules/branches/"*) echo '[["merge"]]' ;;
  "api repos/o/r --jq "*) echo '["squash","merge"]' ;;
  *) exit 1 ;;
esac
GH
chmod +x "$tmp/bin/gh"

expect() { # merge|wait, label, updated-dependencies-json, changed file
  local got=wait code=0
  cases=$((cases + 1))
  : >"$tmp/merges"
  env PATH="$tmp/bin:$PATH" GH_MERGES="$tmp/merges" GH_CHANGED="${4:-pnpm-lock.yaml}" GITHUB_REPOSITORY=o/r PR_NUMBER=1 \
    PR_URL=https://example.test/1 BASE=main UPDATES="$3" bash -e "$tmp/step.sh" >"$tmp/out" 2>&1 || code=$?
  [[ ! -s "$tmp/merges" ]] || got=merge
  if [[ "$got" != "$1" || "$code" -ne 0 ]]; then
    echo "FAIL: $2: expected $1, got $got (exit $code)"; sed 's/^/  /' "$tmp/out"; status=1
  fi
}
update() { printf '{"dependencyName":"%s","updateType":"%s"}' "$1" "$2"; }
minor=$(update a version-update:semver-minor)
patch=$(update b version-update:semver-patch)
major=$(update c version-update:semver-major)
expect merge "one patch" "[$patch]"
expect merge "a minor and a patch" "[$minor,$patch]"
expect wait "a major and a patch" "[$major,$patch]"
expect wait "an empty type and a patch" "[$(update c ''),$patch]"
expect wait "a patch and an unknown type" "[$patch,$(update c version-update:other)]"
expect wait "a missing type and a patch" "[{\"dependencyName\":\"c\"},$patch]"
expect wait "a null type and a patch" "[{\"updateType\":null},$patch]"
expect wait "an entry that is no object" "[\"x\",$patch]"
expect wait "no updates" '[]'
expect wait "no metadata" ''
expect wait "metadata that is no list" "$patch"
expect wait "two documents" "[$patch] [$major]"
expect wait "broken JSON" "[$patch"
expect wait "a change to the automerge workflow" "[$patch]" .github/workflows/dependabot-automerge.yml

[[ "$status" -eq 0 ]] && echo "dependabot-automerge ok ($cases cases)"
exit "$status"
