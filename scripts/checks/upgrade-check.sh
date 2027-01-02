#!/usr/bin/env bash
# Tests the $0 upgrade check's every pass and fail branch offline, with no dsh, model or Ollama.
# check.sh finds the repo from its own path, so a copy of it in a fake repo runs against stub
# launchers there, plus stub pnpm, curl and ollama on PATH. The real launchers and Ollama are
# the other adapter at the same seam, used by `pnpm check:upgrade` on an upgrade PR.
# The enabled-rows step is tested here only for how its failures reach the summary, and rows.sh
# only on synthetic lists and dumps. Whether the real rows match the real lists is rows.sh's own
# job, against the real launchers, on every PR (CI) and in check.sh.
# Usage: upgrade-check.sh
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The fake repo: the real check and its committed inputs, the reader of dsh's output and the zod
# it imports, a two-document lockfile, as pnpm 12 writes, with one patched pi-ai, and dump fixtures the stub launcher prints.
# rows.sh is a stub; STUB_ROWS picks a failure.
base=$tmp/base
mkdir -p "$base/scripts" "$base/bin" "$base/fixtures" "$base/eval/lib" "$base/node_modules/.bin" "$tmp/stubs"
cp -R "$repo/scripts/upgrade-check" "$base/scripts/"
cp "$repo/eval/package.json" "$base/eval/"
cp "$repo/eval/lib/dsh-output.ts" "$base/eval/lib/"
ln -s "$repo/node_modules/zod" "$base/node_modules/zod"
cat >"$base/pnpm-lock.yaml" <<'EOF'
---
lockfileVersion: '9.0'

snapshots:

  'pnpm@12.22.0': {}

---
lockfileVersion: '9.0'

patchedDependencies:
  '@earendil-works/pi-ai@1.3.0': abc

packages:

  '@earendil-works/pi-ai@1.3.0':
    resolution: {integrity: sha512-x}

snapshots:

  '@earendil-works/pi-ai@1.3.0(patch_hash=abc)(ws@8.22.0)':
    dependencies: {}
EOF
cp "$repo/scripts/upgrade-check/snapshots/job.yml" "$base/fixtures/job.yml"
cp "$repo/scripts/upgrade-check/snapshots/redteam.yml" "$base/fixtures/redteam.yml"
cp "$repo"/scripts/upgrade-check/snapshots/*.schema.json "$base/fixtures/"
cat >"$base/scripts/upgrade-check/rows.sh" <<'EOF'
#!/bin/sh
case ${STUB_ROWS:-} in
  drift)
    echo 'FAIL: lab: enabled rows differ from enabled-rows/lab.txt (+ is on now; disable it in the bundle or add it by hand)'
    echo 'FAIL: lab: --dump-config exited non-zero'
    exit 1 ;;
  silent) exit 3 ;;
  *) echo 'matches enabled-rows/lab.txt (1 rows)' ;;
esac
EOF

# The stub job launcher answers each way check.sh starts it. STUB_* variables pick a failure.
cat >"$base/bin/dsh-job" <<'EOF'
#!/bin/sh
fixtures=$(dirname "$0")/../fixtures
sessions=$DSH_DEMO_ROOT/home/sessions
session_id=
mode=smoke
while [ "$#" -gt 0 ]; do
  case $1 in
    --dump-config-schema)
      cat "$fixtures/job.schema.json"
      exit "${STUB_SCHEMA_EXIT:-0}" ;;
    --dump-config) cat "$fixtures/job.yml"; exit 0 ;;
    --permission-mode) mode=permission ;;
    */inactive-row.patch.yml) mode=inactive ;;
    --session-id) mode=resume; session_id=$2 ;;
    -) mode=boot ;;
  esac
  shift
done
case $mode in
  permission)
    case ${STUB_PERMISSION:-} in
      accept) echo '{"type":"final","text":"OK"}'; exit 0 ;;
      other) echo 'dsh: something else went wrong' >&2; exit 1 ;;
      *) echo 'dsh: permission: unknown preset "danger-full-access" (known: read-only)' >&2; exit 1 ;;
    esac ;;
  inactive)
    case ${STUB_INACTIVE:-} in
      start) echo '{"type":"final","text":"OK"}'; exit 0 ;;
      other) echo 'dsh: something else went wrong' >&2; exit 1 ;;
      *) echo 'dsh-job: a bundle row did not activate; refusing to start an undefended job run (ADR 0003)' >&2; exit 1 ;;
    esac ;;
  boot) echo '{"type":"error","message":"a task is required"}'; echo 'dsh: a task is required' >&2; exit 1 ;;
  resume)
    log=$(find "$sessions" -path "*/$session_id/session.v4.jsonl" | head -n 1)
    [ -n "$log" ] || { echo "no session $session_id" >&2; exit 1; }
    [ "${STUB_RESUME:-}" = noappend ] ||
      echo '{"type":"turn/start","seq":9,"time":1,"data":{"turn":2}}' >>"$log"
    echo '{"type":"final","text":"walnut"}' ;;
  smoke)
    [ "${STUB_SMOKE:-}" = fail ] && { echo 'dsh: smoke failed' >&2; exit 1; }
    [ "${STUB_SMOKE:-}" = noplugin ] || echo '[zelemate-hello] loaded' >&2
    if [ "${STUB_SMOKE:-}" != nosession ]; then
      mkdir -p "$sessions/workspace-job/session-new"
      [ "${STUB_SMOKE:-}" = nolog ] ||
        echo '{"type":"step","data":{"provider":"ollama"}}' >"$sessions/workspace-job/session-new/session.v4.jsonl"
    fi
    [ "${STUB_SMOKE:-}" = nofinal ] || echo '{"type":"final","text":"42"}' ;;
esac
EOF
# config.sh only dumps the red-team profile's config and schema.
cat >"$base/bin/dsh-redteam" <<'EOF'
#!/bin/sh
fixtures=$(dirname "$0")/../fixtures
case $* in
  --dump-config) cat "$fixtures/redteam.yml" ;;
  --dump-config-schema) cat "$fixtures/redteam.schema.json"; exit "${STUB_REDTEAM_SCHEMA_EXIT:-0}" ;;
  *) echo "stub: unexpected arguments: $*" >&2; exit 1 ;;
esac
EOF
# check.sh boots dsh itself twice, to capture its stderr with an inactive row and a skipped bundle.
cat >"$base/node_modules/.bin/dsh" <<'EOF'
#!/bin/sh
echo '{"type":"error","message":"a task is required"}'
echo 'dsh: warning: 1 entry did not activate' >&2
exit 1
EOF
cat >"$tmp/stubs/pnpm" <<'EOF'
#!/bin/sh
case $1 in
  install) [ "${STUB_PNPM:-}" != install ] ;;
  exec) [ "${STUB_PNPM:-}" != output ] ;;
  *) [ "${STUB_PNPM:-}" != tests ] ;;
esac
EOF
cat >"$tmp/stubs/curl" <<'EOF'
#!/bin/sh
[ "${STUB_OLLAMA:-}" != down ]
EOF
cat >"$tmp/stubs/ollama" <<'EOF'
#!/bin/sh
[ "$1" = show ] && [ "${STUB_OLLAMA:-}" = nobase ] && exit 1
exit 0
EOF
chmod +x "$base/bin/dsh-job" "$base/bin/dsh-redteam" "$base/scripts/upgrade-check/rows.sh" "$base/node_modules/.bin/dsh" "$tmp/stubs/"*

# A PATH with the stubs and the tools check.sh uses, but no ollama at all.
mkdir -p "$tmp/no-ollama"
cp "$tmp/stubs/pnpm" "$tmp/stubs/curl" "$tmp/no-ollama/"
for tool in bash env awk sed grep diff sort cp mkdir mktemp rm find cut tail basename dirname cat cmp node; do
  ln -s "$(command -v "$tool")" "$tmp/no-ollama/$tool"
done

status=0
cases=0
fail() { echo "FAIL: $1"; status=1; }

# Runs the check in a fresh copy of the fake repo. setup is a shell snippet run there first
# (to break an input), the rest are NAME=value stub settings. Prints the run's output and sets
# code to its exit status.
run() {
  local setup=$1 dir
  shift
  dir=$(mktemp -d "$tmp/case.XXXXXX")
  cp -R "$base/." "$dir/"
  (cd "$dir" && eval "$setup")
  code=0
  path=$tmp/stubs:$PATH
  [[ -n "${no_ollama:-}" ]] && path=$tmp/no-ollama
  out=$(cd "$dir" && env PATH="$path" "$@" scripts/upgrade-check/check.sh ${update:+--update} 2>&1) || code=$?
  last_dir=$dir
}

# Expects the check to fail with exactly the listed failures, in order.
expect_fail() {
  local label=$1 setup=$2 want=$3 got
  shift 3
  cases=$((cases + 1))
  run "$setup" "$@"
  got=$(sed -n 's/^  - //p' <<<"$out")
  if [[ "$code" -eq 0 ]]; then
    fail "$label: the check passed"
  elif [[ "$got" != "$want" ]]; then
    fail "$label: expected failures:"$'\n'"$want"$'\n'"got:"$'\n'"$got"
  fi
}

cases=$((cases + 1))
run :
if [[ "$code" -ne 0 ]] || ! grep -q '^upgrade check passed$' <<<"$out"; then
  fail "a clean run did not pass: $out"
elif [[ -e "$last_dir/eval/test/fixtures/dsh" ]]; then
  fail "a run without --update wrote eval/test/fixtures/dsh/"
fi

expect_fail "frozen install" : "frozen install" STUB_PNPM=install
expect_fail "unpatched pi-ai" "sed -i.bak 's/(patch_hash=abc)//' pnpm-lock.yaml" \
  "pi-ai is not a single patched copy"
expect_fail "two pi-ai versions" "printf '  %s:\n' \"'@earendil-works/pi-ai@1.4.0(patch_hash=abc)'\" >>pnpm-lock.yaml" \
  "pi-ai is not a single patched copy"
expect_fail "typecheck or tests" : "typecheck or tests" STUB_PNPM=tests
drifted="differs from its snapshot (run 'pnpm check:config --update' and review the diff)"
expect_fail "config dump drift" "echo '# drift' >>scripts/upgrade-check/snapshots/job.yml" "job.yml $drifted"
expect_fail "red-team config dump drift" "echo '# drift' >>scripts/upgrade-check/snapshots/redteam.yml" "redteam.yml $drifted"
expect_fail "schema drift" "echo ' ' >>scripts/upgrade-check/snapshots/job.schema.json" "job.schema.json $drifted"
expect_fail "red-team schema drift" "echo ' ' >>scripts/upgrade-check/snapshots/redteam.schema.json" "redteam.schema.json $drifted"
# Every launcher is checked, so a new profile can't go without a snapshot.
expect_fail "a profile with no snapshot" "cp bin/dsh-redteam bin/dsh-lab" \
  "lab.yml has no snapshot (run 'pnpm check:config --update' and review the file)
lab.schema.json has no snapshot (run 'pnpm check:config --update' and review the file)"
expect_fail "a config dump fails" "printf '#!/bin/sh\nexit 1\n' >bin/dsh-redteam" "redteam.yml: dsh exited non-zero
redteam.schema.json: dsh exited non-zero"
expect_fail "an empty config dump" ": >fixtures/redteam.yml" "redteam.yml: dsh printed nothing"
# --dump-config-schema exits 1 when a base row has an unprojectable transform warning; config.sh
# accepts that only when x-cordis reports warning-only diagnostics on exit 1.
warn_schema='{"x-cordis":{"complete":false,"diagnostics":[{"level":"warning","path":"/60","message":"transform"}]}}'
err_schema='{"x-cordis":{"complete":false,"diagnostics":[{"level":"error","path":"/60","message":"failed"}]}}'
cases=$((cases + 1))
run "printf '%s\n' '$warn_schema' >fixtures/job.schema.json && cp fixtures/job.schema.json scripts/upgrade-check/snapshots/job.schema.json" STUB_SCHEMA_EXIT=1
if [[ "$code" -ne 0 ]] || ! grep -q '^upgrade check passed$' <<<"$out"; then
  fail "schema exit 1 with warning-only diagnostics did not pass: $out"
fi
expect_fail "schema exit 1 with error diagnostic" \
  "printf '%s\n' '$err_schema' >fixtures/job.schema.json && cp fixtures/job.schema.json scripts/upgrade-check/snapshots/job.schema.json" \
  "job.schema.json: dsh exited non-zero" STUB_SCHEMA_EXIT=1
expect_fail "red-team schema exit 1 with error diagnostic" \
  "printf '%s\n' '$err_schema' >fixtures/redteam.schema.json && cp fixtures/redteam.schema.json scripts/upgrade-check/snapshots/redteam.schema.json" \
  "redteam.schema.json: dsh exited non-zero" STUB_REDTEAM_SCHEMA_EXIT=1
expect_fail "schema exit 2 with warning-only diagnostics" \
  "printf '%s\n' '$warn_schema' >fixtures/job.schema.json && cp fixtures/job.schema.json scripts/upgrade-check/snapshots/job.schema.json" \
  "job.schema.json: dsh exited non-zero" STUB_SCHEMA_EXIT=2
expect_fail "schema exit 1 with non-JSON output" \
  "echo 'not json' >fixtures/job.schema.json" \
  "job.schema.json: dsh exited non-zero" STUB_SCHEMA_EXIT=1
expect_fail "config.sh fails silently" "printf '#!/bin/sh\nexit 3\n' >scripts/upgrade-check/config.sh" "config.sh exited 3"

# Every FAIL line rows.sh prints reaches the summary, and a silent non-zero exit still fails.
rows="lab: enabled rows differ from enabled-rows/lab.txt (+ is on now; disable it in the bundle or add it by hand)"
expect_fail "rows.sh failures" : "$rows
lab: --dump-config exited non-zero" STUB_ROWS=drift
expect_fail "rows.sh fails silently" : "rows.sh exited 3" STUB_ROWS=silent

expect_fail "Ollama down" : "Ollama is not running on 127.0.0.1:11434
the smoke turn left no sessions folder to resume into" STUB_OLLAMA=down
smoke_base=$(sed -n 's/^FROM //p' "$base/scripts/upgrade-check/smoke.Modelfile")
expect_fail "smoke base missing" : "$smoke_base is missing; run 'ollama pull $smoke_base'
the smoke turn left no sessions folder to resume into" STUB_OLLAMA=nobase
no_ollama=1
expect_fail "no ollama CLI" : "the ollama CLI is not on PATH
the smoke turn left no sessions folder to resume into"
unset no_ollama
expect_fail "smoke turn fails" : "smoke turn exited non-zero
the smoke turn left no sessions folder to resume into" STUB_SMOKE=fail
expect_fail "no final answer" : "smoke turn ended without a final answer" STUB_SMOKE=nofinal
expect_fail "plugin not loaded" : "our plugin didn't load" STUB_SMOKE=noplugin
expect_fail "no ollama route" : "the session log doesn't show the ollama route answering
the smoke turn left no sessions folder to resume into" STUB_SMOKE=nosession
expect_fail "no session log" : "the session log doesn't show the ollama route answering" STUB_SMOKE=nolog

expect_fail "wider permission accepted" : "--permission-mode danger-full-access was accepted" STUB_PERMISSION=accept
expect_fail "permission fails otherwise" : \
  "--permission-mode danger-full-access failed, but not as an unknown preset" STUB_PERMISSION=other

expect_fail "inactive row started" : "a launch with an inactive row started" STUB_INACTIVE=start
expect_fail "inactive row fails otherwise" : \
  "a launch with an inactive row failed, but not at the startup check" STUB_INACTIVE=other
expect_fail "dsh output changed" : \
  "dsh's output no longer reads as eval/lib/dsh-output.ts expects, or a capture is missing; fix that module" STUB_PNPM=output

expect_fail "no resume fixture" "rm -r scripts/upgrade-check/resume/*" \
  "resume/ must hold exactly one session fixture, from the pin being left"
expect_fail "two resume fixtures" "mkdir -p scripts/upgrade-check/resume/old && cp scripts/upgrade-check/resume/*/*.jsonl scripts/upgrade-check/resume/old/" \
  "resume/ must hold exactly one session fixture, from the pin being left"
expect_fail "resume not appended" : "the resumed turn wasn't appended to the old session log" STUB_RESUME=noappend

# --update rewrites the config snapshots, but never the enabled-rows lists.
update=1
cases=$((cases + 1))
run "echo '# drift' >>scripts/upgrade-check/snapshots/job.yml"
if [[ "$code" -ne 0 ]]; then
  fail "--update did not pass after rewriting a drifted snapshot: $out"
elif ! cmp -s "$last_dir/scripts/upgrade-check/snapshots/job.yml" "$base/fixtures/job.yml"; then
  fail "--update did not rewrite the config snapshot"
fi
# --update also rewrites dsh-output.ts's fixtures from the capture, with the root replaced.
for capture in boot.ndjson boot.stderr inactive.stderr skipped.stderr turn.ndjson; do
  [[ -s "$last_dir/eval/test/fixtures/dsh/$capture" ]] || fail "--update did not write eval/test/fixtures/dsh/$capture"
done
grep -qxF 'dsh: warning: 1 entry did not activate' "$last_dir/eval/test/fixtures/dsh/inactive.stderr" ||
  fail "--update did not capture dsh's own stderr for an inactive row"
expect_fail "--update with drifted rows" : "$rows
lab: --dump-config exited non-zero" STUB_ROWS=drift
for list in "$repo"/scripts/upgrade-check/enabled-rows/*.txt; do
  cmp -s "$last_dir/scripts/upgrade-check/enabled-rows/${list##*/}" "$list" || fail "--update rewrote ${list##*/}"
done
unset update

# rows.sh on its own, in a second fake repo: the real script, the reader of dsh's output and the
# zod it imports, one stub launcher bin/dsh-lab, and a synthetic list and dump. None of it is a
# copy of a real profile's rows.
rows_base=$tmp/rows-base
mkdir -p "$rows_base/scripts/upgrade-check/enabled-rows" "$rows_base/bin" "$rows_base/fixtures" \
  "$rows_base/eval/lib" "$rows_base/node_modules"
cp "$repo/scripts/upgrade-check/rows.sh" "$rows_base/scripts/upgrade-check/"
cp "$repo/eval/package.json" "$rows_base/eval/"
cp "$repo/eval/lib/dsh-output.ts" "$rows_base/eval/lib/"
ln -s "$repo/node_modules/zod" "$rows_base/node_modules/zod"
printf '%s\n' '# synthetic' "a '@x/a'" "b '@x/b' (disabled: !!js false)" >"$rows_base/scripts/upgrade-check/enabled-rows/lab.txt"
printf '%s\n' '- id: a' "  name: '@x/a'" '- id: b' "  name: '@x/b'" '  disabled: !!js false' \
  '- id: c' "  name: '@x/c'" '  disabled: true' >"$rows_base/fixtures/lab.yml"
# The stub prints the dump only for exactly --dump-config with the Keychain skipped.
cat >"$rows_base/bin/dsh-lab" <<'EOF'
#!/bin/sh
[ "$*" = --dump-config ] || { echo "stub: unexpected arguments: $*" >&2; exit 1; }
[ "${DSH_DEMO_NO_KEYS:-}" = 1 ] || { echo 'stub: DSH_DEMO_NO_KEYS is not 1' >&2; exit 1; }
[ "${STUB_DUMP:-}" = fail ] && { echo 'dsh: dump failed' >&2; exit 1; }
[ "${STUB_DUMP:-}" = empty ] && exit 0
cat "$(dirname "$0")/../fixtures/lab.yml"
EOF
chmod +x "$rows_base/bin/dsh-lab"

# Like run, for rows.sh: setup breaks an input, the rest are NAME=value stub settings, and
# rows_args are the script's own arguments.
rows_args=()
run_rows() {
  local setup=$1 dir
  shift
  dir=$(mktemp -d "$tmp/rows.XXXXXX")
  cp -R "$rows_base/." "$dir/"
  (cd "$dir" && eval "$setup")
  code=0
  out=$(cd "$dir" && env "$@" scripts/upgrade-check/rows.sh ${rows_args[@]+"${rows_args[@]}"} 2>&1) || code=$?
  last_dir=$dir
}

# Expects rows.sh to fail with exactly the listed FAIL lines, in order.
expect_rows_fail() {
  local label=$1 setup=$2 want=$3 got
  shift 3
  cases=$((cases + 1))
  run_rows "$setup" "$@"
  got=$(sed -n 's/^FAIL: //p' <<<"$out")
  if [[ "$code" -eq 0 ]]; then
    fail "rows.sh, $label: the check passed"
  elif [[ "$got" != "$want" ]]; then
    fail "rows.sh, $label: expected failures:"$'\n'"$want"$'\n'"got:"$'\n'"$got"
  fi
}

# One synthetic pass, so the failures below are the comparison's and not a broken harness.
cases=$((cases + 1))
run_rows :
[[ "$code" -eq 0 ]] || fail "rows.sh failed on a matching synthetic list: $out"

lab="lab: enabled rows differ from enabled-rows/lab.txt (+ is on now; disable it in the bundle or add it by hand)"
expect_rows_fail "a new row" "printf -- '- id: agent-team\n  name: x\n' >>fixtures/lab.yml" "$lab"
grep -q '^+agent-team x$' <<<"$out" || fail "rows.sh did not show the new row as +: $out"
expect_rows_fail "a row with no id" "printf -- \"- name: '@x/y'\n\" >>fixtures/lab.yml" "$lab"
grep -q "^+(no-id) '@x/y'$" <<<"$out" || fail "a row with no id was not listed as (no-id): $out"
expect_rows_fail "a row disabled by expression" "printf -- '- id: z\n  name: z\n  disabled: !!js false\n' >>fixtures/lab.yml" "$lab"
expect_rows_fail "a listed row gone from the dump" "printf -- '- id: a\n  name: x\n' >fixtures/lab.yml" "$lab"
expect_rows_fail "the dump fails" : "lab: --dump-config exited non-zero" STUB_DUMP=fail
# The reader exits 2 on a dump with no rows.
expect_rows_fail "an empty dump" : "lab: could not read rows from --dump-config" STUB_DUMP=empty
# A reader that exits 0 but prints nothing still fails.
expect_rows_fail "a silent reader" "echo 'process.exitCode = 0' >eval/lib/dsh-output.ts" "lab: --dump-config listed no rows"
# A reader that crashes fails that profile and moves on, instead of ending rows.sh under set -e.
expect_rows_fail "the reader crashes" "echo 'process.exit(3)' >eval/lib/dsh-output.ts && cp bin/dsh-lab bin/dsh-new" \
  "lab: could not read rows from --dump-config
new: no enabled-rows/new.txt; write one by hand from its --dump-config"
expect_rows_fail "a launcher with no list" "cp bin/dsh-lab bin/dsh-new" \
  "new: no enabled-rows/new.txt; write one by hand from its --dump-config"

# rows.sh takes only profile names, so nothing can ask it to rewrite a list.
rows_args=(--update)
cases=$((cases + 1))
run_rows "printf -- '- id: agent-team\n  name: x\n' >>fixtures/lab.yml"
if [[ "$code" -ne 2 ]]; then
  fail "rows.sh accepted --update (exit $code): $out"
elif ! cmp -s "$last_dir/scripts/upgrade-check/enabled-rows/lab.txt" "$rows_base/scripts/upgrade-check/enabled-rows/lab.txt"; then
  fail "rows.sh --update rewrote enabled-rows/lab.txt"
fi
rows_args=()

if [[ "$status" -eq 0 ]]; then echo "upgrade check ok ($cases cases)"; fi
exit "$status"
