#!/usr/bin/env bash
# Tests scripts/bootstrap-github.sh offline. A fake gh plays a repo that meets every requirement, and
# each case changes one answer. Never calls GitHub.
# Usage: bootstrap-github.sh
# shellcheck disable=SC2016 # the jq filters are in single quotes, with jq's variables
set -euo pipefail

while IFS= read -r v; do unset "$v"; done < <(git rev-parse --local-env-vars)

repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
status=0
cases=0

# The fake answers a GET from $GH_ANSWERS, one JSON object of endpoint to answer, and logs every write.
mkdir "$tmp/bin"
cat >"$tmp/bin/gh" <<'GH'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" = auth || "$1" = repo ]]; then exit 0; fi
[[ "$1" = api ]] || exit 1
shift
method=GET endpoint=
while [[ $# -gt 0 ]]; do
  case "$1" in
    -X) method=$2; shift 2 ;;
    -H | --input) shift 2 ;;
    *) endpoint=${1%%\?*}; shift ;;
  esac
done
if [[ "$method" != GET ]]; then echo "$method $endpoint" >>"$GH_WRITES"; exit 0; fi
if ! jq -e --arg e "$endpoint" 'has($e)' "$GH_ANSWERS" >/dev/null; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
jq -c --arg e "$endpoint" '.[$e]' "$GH_ANSWERS"
GH
chmod +x "$tmp/bin/gh"

# A copy of the script and its inputs in a repo of its own, so apply mode has nothing real to touch.
work=$tmp/work
mkdir -p "$work/scripts" "$work/docs"
cp "$repo/scripts/bootstrap-github.sh" "$work/scripts/"
cp -R "$repo/.github" "$repo/.copier-answers.yml" "$work/"
cp "$repo/docs/SETUP.md" "$work/docs/"
git init -q "$work"
git -C "$work" -c user.name=t -c user.email=t@users.noreply.github.com -c commit.gpgsign=false \
  -c core.hooksPath="$tmp/no-hooks" commit -q --allow-empty -m init

# The answers of a repo that meets the requirements, built from them, plus a field of GitHub's own.
full=ZeleMate/DeepSeek-demo-implementation
ruleset=repos/$full/rulesets/1
jq --arg repo "$full" --slurpfile rules "$repo/.github/rulesets/main.json" '
  reduce (.settings[] | select(.endpoint and (has("key") | not))) as $s ({};
    .[$s.endpoint | sub("[{]repo[}]"; $repo)] |= ((. // {}) * ($s.expect // $s.body // {})))
  | .["repos/\($repo)/rulesets"] = [{id: 1, name: $rules[0].name}]
  | .["repos/\($repo)/rulesets/1"] = ($rules[0] + {id: 1, node_id: "x"})
  | .["repos/\($repo)/actions/secrets"] = {total_count: 1, secrets: [{name: "CLAUDE_CODE_OAUTH_TOKEN"}]}
  | .["repos/ZeleMate/repo-template"] = {private: false}
' "$repo/.github/settings-requirements.json" >"$tmp/compliant.json"

run() { # mode, jq filter that changes the answers
  jq --arg repo "repos/$full" --arg ruleset "$ruleset" "$2" "$tmp/compliant.json" >"$tmp/answers.json"
  : >"$tmp/writes"
  local args=()
  [[ "$1" = apply ]] || args=(--check)
  code=0
  PATH="$tmp/bin:$PATH" GH_ANSWERS=$tmp/answers.json GH_WRITES=$tmp/writes \
    bash "$work/scripts/bootstrap-github.sh" ${args[@]+"${args[@]}"} >"$tmp/out" 2>&1 || code=$?
}
fail() { echo "FAIL: $1"; sed 's/^/  /' "$tmp/out"; status=1; }
in_step() { # label, jq filter
  cases=$((cases + 1))
  run check "$2"
  if [[ "$code" -ne 0 ]] || ! grep -q '^NO DRIFT' "$tmp/out"; then fail "$1: expected no drift"; fi
}
drift() { # label, jq filter, how the drift line starts
  cases=$((cases + 1))
  run check "$2"
  if [[ "$code" -ne 1 ]] || ! grep -qF -- "DRIFT $3" "$tmp/out"; then fail "$1: expected drift with: $3"; fi
  if [[ -s "$tmp/writes" ]]; then fail "$1: --check wrote to GitHub"; fi
}

in_step "every requirement met" .
in_step "lists and rules in another order" '.[$ruleset].rules |= reverse
  | .["\($repo)/actions/permissions/selected-actions"].patterns_allowed |= reverse'
in_step "a rule more than required" '.[$ruleset].rules += [{type: "required_signatures"}]'
in_step "a status check more than required" '(.[$ruleset].rules[] | select(.type == "required_status_checks")
  | .parameters.required_status_checks) += [{context: "other"}]'

drift "a bypass actor" '.[$ruleset].bypass_actors = [{actor_id: 1, actor_type: "Integration", bypass_mode: "always"}]' \
  'bypass_actors has an extra {"actor_id":1'
drift "an excluded branch" '.[$ruleset].conditions.ref_name.exclude = ["refs/heads/main"]' \
  'conditions.ref_name.exclude has an extra refs/heads/main'
drift "another included branch" '.[$ruleset].conditions.ref_name.include += ["refs/heads/x"]' \
  'conditions.ref_name.include has an extra refs/heads/x'
drift "another merge method" '(.[$ruleset].rules[] | select(.type == "pull_request") | .parameters.allowed_merge_methods) += ["squash"]' \
  'rules lacks {"type":"pull_request"'
drift "an extra merge_queue rule" '.[$ruleset].rules += [{type: "merge_queue", parameters: {merge_method: "SQUASH"}}]' \
  'rules has an extra {"type":"merge_queue"'
drift "a duplicate pull_request rule" '.[$ruleset].rules += [{type: "pull_request", parameters: {allowed_merge_methods: ["merge","squash"]}}]' \
  'rules has an extra {"type":"pull_request"'
drift "a missing rule" '.[$ruleset].rules |= map(select(.type != "non_fast_forward"))' 'rules lacks {"type":"non_fast_forward"}'
drift "a disabled ruleset" '.[$ruleset].enforcement = "disabled"' 'enforcement = disabled'
drift "a missing ruleset" '.["\($repo)/rulesets"] = []' 'missing: no item matching'
drift "every action allowed" '.["\($repo)/actions/permissions"].allowed_actions = "all"
  | del(.["\($repo)/actions/permissions/selected-actions"])' 'allowed_actions = all'
drift "another allowed action" '.["\($repo)/actions/permissions/selected-actions"].patterns_allowed += ["example/x@*"]' \
  'patterns_allowed has an extra example/x@*'
drift "a missing allowed action" '.["\($repo)/actions/permissions/selected-actions"].patterns_allowed |= map(select(. != "ZeleMate/*"))' \
  'patterns_allowed lacks ZeleMate/*'
drift "verified creators allowed" '.["\($repo)/actions/permissions/selected-actions"].verified_allowed = true' 'verified_allowed = true'

# Apply mode leaves a matching ruleset alone and replaces one with an extra entry.
cases=$((cases + 2))
run apply .
if [[ "$code" -ne 0 ]] || grep -q "$ruleset" "$tmp/writes"; then fail "apply: a matching ruleset was written"; fi
run apply '.[$ruleset].bypass_actors = [{actor_id: 1}]'
if [[ "$code" -ne 0 ]] || ! grep -qx "PUT $ruleset" "$tmp/writes"; then fail "apply: a ruleset with a bypass actor was not replaced"; fi

[[ "$status" -eq 0 ]] && echo "bootstrap-github ok ($cases cases)"
exit "$status"
