#!/usr/bin/env bash
# The $0 upgrade check (ADR 0001): every dsh upgrade PR must pass it. No remote model is reachable.
# Usage: pnpm check:upgrade [--update]
#   --update rewrites the config snapshots; review their diff in the upgrade PR.
# Needs Ollama running locally with qwen3.5:2b pulled. The enabled-rows step (rows.sh) needs no
# model: CI runs it on every PR.
# scripts/checks/upgrade-check.sh tests every branch offline, against stub launchers and tools.
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
here=$repo/scripts/upgrade-check
snapshots=$here/snapshots
job=$repo/bin/dsh-job
redteam=$repo/bin/dsh-redteam
update=false
[[ "${1:-}" = --update ]] && update=true

# A throwaway DSH_DEMO_ROOT: a fresh profile, no Keychain reads, nothing left behind.
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export DSH_DEMO_ROOT=$root DSH_DEMO_NO_KEYS=1

failed=()
step() { printf '\n== %s\n' "$1"; }
fail() { echo "FAIL: $1"; failed+=("$1"); }

step "Frozen install (fails if the pi-ai patch no longer applies)"
(cd "$repo" && pnpm install --frozen-lockfile) || fail "frozen install"

step "pi-ai: exactly one version, installed patched"
# Read from the lockfile's snapshots, which the frozen install above just installed. A local
# node_modules/.pnpm keeps folders of versions it no longer uses, so it can list an old pi-ai.
# pnpm 12 writes two YAML documents, each with its own snapshots, so any top-level line ends a section.
pi_ai=$(awk '/^[^ ]/{s = /^snapshots:/} s && /^  '"'"'?@earendil-works\/pi-ai@/{print $1}' "$repo/pnpm-lock.yaml")
echo "$pi_ai"
if [[ "$(printf '%s\n' "$pi_ai" | grep -c .)" -ne 1 ]] || [[ $pi_ai != *patch_hash=* ]]; then
  fail "pi-ai is not a single patched copy"
fi

step "Typecheck and tests"
(cd "$repo" && pnpm run check:eval && pnpm run check:node) || fail "typecheck or tests"

# Compares one launcher's dump with its committed snapshot, or rewrites the snapshot with --update.
snapshot() {
  local name=$1 launcher=$2 file=$snapshots/$1 actual=$root/$1
  shift 2
  # The schema embeds the working directory as a default; drop the throwaway root from it.
  if ! "$launcher" "$@" 2>/dev/null | sed "s#$root#<root>#g" >"$actual"; then
    fail "$name: dsh exited non-zero"
    return
  fi
  if $update; then
    cp "$actual" "$file"
    echo "updated $name"
  elif diff -u "$file" "$actual"; then
    echo "matches $name"
  else
    fail "$name differs from its snapshot (rerun with --update and review the diff)"
  fi
}

step "Config dumps against their snapshots"
snapshot config.yml "$job" --dump-config
snapshot redteam-config.yml "$redteam" --dump-config

step "Config schema against its snapshot"
snapshot config-schema.json "$job" --dump-config-schema

# rows.sh compares each profile's enabled rows with its hand-kept list. It never writes the lists,
# so --update can't either: a new row needs a hand edit, there or in the bundle (ADR 0003). CI
# runs it on every PR; it runs here too, so an upgrade PR sees every failure in one summary.
step "Enabled rows match enabled-rows/ (ADR 0003)"
rows_code=0
"$here/rows.sh" >"$root/rows.out" 2>&1 || rows_code=$?
cat "$root/rows.out"
rows_failed=$(sed -n 's/^FAIL: //p' "$root/rows.out")
if [[ -n $rows_failed ]]; then
  while IFS= read -r line; do failed+=("$line"); done <<<"$rows_failed"
elif [[ "$rows_code" -ne 0 ]]; then
  fail "rows.sh exited $rows_code"
fi

# Checks dsh's plumbing, not the model: a 2B model's answer is too noisy to gate an upgrade on.
step "Headless smoke turn on local Ollama"
# The overlay's default model is the tag built from smoke.Modelfile.
smoke_tag=$(sed -n 's/^ *model: //p' "$here/ollama.patch.yml")
smoke_base=$(sed -n 's/^FROM //p' "$here/smoke.Modelfile")
if ! curl -sf http://127.0.0.1:11434/api/tags >/dev/null; then
  fail "Ollama is not running on 127.0.0.1:11434"
elif ! command -v ollama >/dev/null 2>&1; then
  fail "the ollama CLI is not on PATH"
elif ! ollama show "$smoke_base" >/dev/null 2>&1; then
  # Checked first so `ollama create` never downloads the base.
  fail "$smoke_base is missing; run 'ollama pull $smoke_base'"
elif ! ollama create "$smoke_tag" -f "$here/smoke.Modelfile" >/dev/null 2>&1; then
  # Recreated every run, so a changed Modelfile always takes effect.
  fail "could not create the smoke model from smoke.Modelfile"
else
  if "$job" --patch "$here/ollama.patch.yml" --json "What is 17+25? Reply with only the number." \
    >"$root/smoke.out" 2>"$root/smoke.err"; then
    tail -n 1 "$root/smoke.out" | cut -c1-200
    grep -q '"type":"final"' "$root/smoke.out" || fail "smoke turn ended without a final answer"
    grep -q '\[zelemate-hello\] loaded' "$root/smoke.err" || fail "our plugin didn't load"
    grep -rq --include='*.jsonl' '"provider":"ollama"' "$root/home/sessions" ||
      fail "the session log doesn't show the ollama route answering"
  else
    tail -n 5 "$root/smoke.err"
    fail "smoke turn exited non-zero"
  fi
fi

step "A wider --permission-mode is refused (ADR 0003)"
# Since dsh 0.2.2, headless applies --permission-mode over the sandbox row. The bundle keeps
# read-only as the only preset, so this must fail before any model call. The Ollama overlay keeps
# a regression on the local model instead of the profile's remote route.
if "$job" --patch "$here/ollama.patch.yml" --permission-mode danger-full-access --json "Reply with only OK." \
  >"$root/permission.out" 2>"$root/permission.err"; then
  fail "--permission-mode danger-full-access was accepted"
elif ! grep -q 'unknown preset "danger-full-access"' "$root/permission.err"; then
  tail -n 5 "$root/permission.err"
  fail "--permission-mode danger-full-access failed, but not as an unknown preset"
else
  grep 'unknown preset' "$root/permission.err"
fi

step "An inactive row stops the launch (ADR 0003)"
# dsh only warns about a row that did not activate, then runs the session. The launcher's startup
# check must refuse first, before any model call. Whether dsh still prints the text the startup
# check reads is the next step's job.
if "$job" --patch "$here/ollama.patch.yml" --patch "$here/inactive-row.patch.yml" --json "Reply with only OK." \
  >"$root/inactive.out" 2>"$root/inactive.err"; then
  fail "a launch with an inactive row started"
elif ! grep -q 'refusing to start an undefended job run' "$root/inactive.err"; then
  tail -n 5 "$root/inactive.err"
  fail "a launch with an inactive row failed, but not at the startup check"
else
  cat "$root/inactive.err"
fi

step "dsh's output still reads as eval/lib/dsh-output.ts expects (ADR 0003)"
# eval/lib/dsh-output.ts is the one reader of dsh's stderr warning, its --json events and its
# config dump. This captures what the pinned dsh prints now and runs that module's tests on the
# capture; --update also copies it over eval/test/fixtures/dsh/. Review that diff in the PR.
captured=$root/fixtures
fixtures=$repo/eval/test/fixtures/dsh
mkdir -p "$captured"
# Paths differ per machine and per run, so the root and the repo are replaced by placeholders.
real_root=$(cd "$root" && pwd -P)
placeholders() { sed -e "s#$real_root#<root>#g" -e "s#$root#<root>#g" -e "s#$repo#<repo>#g"; }
# A clean boot: the launcher's startup check passes, and the run itself is one more empty-task
# boot, so its output is what the startup check reads.
"$job" --json - </dev/null >"$root/boot.out" 2>"$root/boot.err" || :
placeholders <"$root/boot.out" >"$captured/boot.ndjson"
placeholders <"$root/boot.err" >"$captured/boot.stderr"
# A boot with an inactive row. The launcher refuses before dsh's own stderr reaches anyone, so
# dsh is booted here as the launcher's startup check boots it: the same profile, home and
# workspace, a cleared environment and no key (ADR 0007). dsh is called by path, as the launcher
# calls it: `pnpm exec` would start it in the repo, where it reads ./AGENTS.md and ./.env. It is
# the same pinned binary (ADR 0001).
mkdir -p "$root/workspace/job"
(cd "$root/workspace/job" && env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" \
  DSH_HOME="$root/home" DSH_AGENTS_HOME="$root/job/agents-home" DSH_TELEMETRY_DISABLED=1 DSH_DEMO_REPO="$repo" \
  "$repo/node_modules/.bin/dsh" --profile job --patch "$here/inactive-row.patch.yml" --json - \
  </dev/null >"$root/inactive-boot.out" 2>"$root/inactive-boot.err") || :
placeholders <"$root/inactive-boot.err" >"$captured/inactive.stderr"
# A boot that skips a profile bundle, which leaves plain headless with its shell on. The launcher
# writes only correct manifests, so this one gets its own profile with a bundle that doesn't exist.
skipped=$root/home/profiles/skipped
mkdir -p "$skipped"
cat >"$skipped/package.json" <<'EOF'
{
  "name": "dsh-profile-skipped",
  "private": true,
  "dependencies": {},
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "@zelemate/dsh-bundle-upgrade-check-missing"] } }
}
EOF
(cd "$root/workspace/job" && env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" \
  DSH_HOME="$root/home" DSH_AGENTS_HOME="$root/job/agents-home" DSH_TELEMETRY_DISABLED=1 DSH_DEMO_REPO="$repo" \
  "$repo/node_modules/.bin/dsh" --profile skipped --json - \
  </dev/null >"$root/skipped-boot.out" 2>"$root/skipped-boot.err") || :
placeholders <"$root/skipped-boot.err" >"$captured/skipped.stderr"
# A whole turn, from the smoke step above. Without one, that step has already failed, and the
# committed turn fixture is left as it is.
if [[ -s "$root/smoke.out" ]]; then
  placeholders <"$root/smoke.out" >"$captured/turn.ndjson"
else
  echo "no smoke turn to capture; turn.ndjson is not checked again"
fi
if ! (cd "$repo" && DSH_OUTPUT_FIXTURES="$captured" pnpm exec vitest run --root eval dsh-output); then
  fail "dsh's output no longer reads as eval/lib/dsh-output.ts expects, or a capture is missing; fix that module"
elif $update; then
  mkdir -p "$fixtures"
  cp "$captured"/* "$fixtures/"
  echo "updated eval/test/fixtures/dsh/"
fi

step "Resume a session from the previous dsh version"
# resume/<version>/<id>.v4.jsonl is one session the previous pin wrote. It is synthetic: one
# prompt to the local smoke model, with the throwaway root replaced by <root>. It lives outside a
# sessions/ folder because .gitignore and forbidden-paths.sh keep real session logs out of git.
# On each upgrade, replace it with a session written by the pin being left.
# dsh files sessions under a folder named after the workspace, which the smoke turn just created.
# `|| true`: a missing folder must reach the fail branches below, not end the script under set -e.
fixture=$(find "$here/resume" -name '*.v4.jsonl' 2>/dev/null || true)
sessions_dir=$(find "$root/home/sessions" -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true)
sessions_dir=${sessions_dir%%$'\n'*}
if [[ "$(printf '%s' "$fixture" | grep -c .)" -ne 1 ]]; then
  fail "resume/ must hold exactly one session fixture, from the pin being left"
elif [[ -z $sessions_dir ]]; then
  fail "the smoke turn left no sessions folder to resume into"
else
  session_id=$(basename "$fixture" .v4.jsonl)
  echo "resuming $session_id from $(basename "$(dirname "$fixture")")"
  mkdir -p "$sessions_dir/$session_id"
  resumed=$sessions_dir/$session_id/session.v4.jsonl
  # dsh checks the log's cwd against the resolved path (on macOS /var is a link to /private/var).
  # The path is escaped for sed's replacement, where \, & and the # delimiter are special.
  real_root=$(cd "$root" && pwd -P | sed 's/[\\&#]/\\&/g')
  sed "s#<root>#$real_root#g" "$fixture" >"$resumed"
  if "$job" --patch "$here/ollama.patch.yml" --session-id "$session_id" --json \
    "Which word did I ask you to remember? Reply with only the word." \
    >"$root/resume.out" 2>"$root/resume.err"; then
    tail -n 1 "$root/resume.out" | cut -c1-200
    grep -q '"type":"final"' "$root/resume.out" || fail "resumed turn ended without a final answer"
    grep -q '"type":"turn/start","seq":[0-9]*,"time":[0-9]*,"data":{"turn":2}' "$resumed" ||
      fail "the resumed turn wasn't appended to the old session log"
  else
    tail -n 5 "$root/resume.err"
    fail "resumed turn exited non-zero"
  fi
fi

echo
if [[ "${#failed[@]}" -eq 0 ]]; then
  echo "upgrade check passed"
else
  printf 'upgrade check failed:\n'
  printf '  - %s\n' "${failed[@]}"
  exit 1
fi
