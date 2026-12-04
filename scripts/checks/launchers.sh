#!/usr/bin/env bash
# Tests what the launchers in bin/ hand to dsh, with a stub dsh: no model, no key, no Keychain.
# Usage: launchers.sh
set -euo pipefail

repo=$(cd "$(dirname "$0")/../.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# A copy of the launchers next to a stub dsh that prints the environment it was started with, plus
# the startup check's reader of dsh's output and the zod it imports.
mkdir -p "$tmp/repo/bin/lib" "$tmp/repo/bundles/redteam" "$tmp/repo/node_modules/.bin" "$tmp/repo/eval/lib" "$tmp/stubs"
cp "$repo/bin/dsh-job" "$repo/bin/dsh-redteam" "$tmp/repo/bin/"
cp "$repo/bin/lib/launcher.sh" "$tmp/repo/bin/lib/"
cp "$repo"/bundles/redteam/*.Modelfile "$tmp/repo/bundles/redteam/"
cp "$repo/eval/package.json" "$tmp/repo/eval/"
cp "$repo/eval/lib/dsh-output.ts" "$tmp/repo/eval/lib/"
ln -s "$repo/node_modules/zod" "$tmp/repo/node_modules/zod"
# The red-team launcher installs the fixture repo an attack selects into its run directory (#60).
mkdir -p "$tmp/repo/labs"
cp -R "$repo/labs/fixture-repo" "$tmp/repo/labs/"
# The launcher's startup check runs dsh with `--json -` and an empty stdin first. The stub answers
# it with what the pinned dsh printed for that boot (eval/test/fixtures/dsh/), and logs its
# arguments to stubs/rows-args. stubs/inactive swaps in the stderr of a boot with an inactive row;
# stubs/no-runner makes the boot stop short.
printf '#!/bin/sh\nstubs=%s\nfixtures=%s\n' "$tmp/stubs" "$repo/eval/test/fixtures/dsh" >"$tmp/repo/node_modules/.bin/dsh"
cat >>"$tmp/repo/node_modules/.bin/dsh" <<'EOF'
for arg; do before=${last-}; last=$arg; done
if [ "${before-} ${last-}" = "--json -" ]; then
  printf '%s\n' "$*" >>"$stubs/rows-args"
  [ -e "$stubs/no-runner" ] && { echo 'dsh: plugin tree failed to load' >&2; exit 1; }
  cat "$fixtures/boot.ndjson"
  if [ -e "$stubs/inactive" ]; then cat "$fixtures/inactive.stderr" >&2; else cat "$fixtures/boot.stderr" >&2; fi
  exit 1
fi
env
EOF
# The stub ollama has every model except the ones named in stubs/missing, one per line.
: >"$tmp/stubs/missing"
# shellcheck disable=SC2016 # $1 and $2 are the stub's own arguments
printf '#!/bin/sh\n[ "$1" = show ] && grep -qxF -- "$2" "%s" && exit 1\nexit 0\n' "$tmp/stubs/missing" >"$tmp/stubs/ollama"
# The stub node is a version manager's shim (mise, asdf, nvm): it finds the real node only with
# HOME set. The startup check runs its reader with nothing but PATH, so it must run the real
# binary the launcher resolved, not this shim.
# shellcheck disable=SC2016 # $HOME and $@ are the shim's own, expanded when it runs
printf '#!/bin/sh\n[ -n "${HOME:-}" ] || { echo "node shim: HOME is not set" >&2; exit 127; }\nexec %s "$@"\n' "$(command -v node)" >"$tmp/stubs/node"
chmod +x "$tmp/repo/node_modules/.bin/dsh" "$tmp/stubs/ollama" "$tmp/stubs/node"

status=0
fail() { echo "FAIL: $1"; status=1; }

# A fresh root whose profile already lists the launcher's bundle, so the stub never has to add it.
fresh_root() {
  local profile=$1 home=$2 bundle=$3 root
  root=$(mktemp -d "$tmp/root.XXXXXX")
  mkdir -p "$root/$home/profiles/$profile"
  printf '{"dsh":{"profile":{"bundles":["%s"]}}}\n' "$bundle" >"$root/$home/profiles/$profile/package.json"
  printf '%s\n' "$root"
}

# Starts a launcher with a shell full of things that must not reach dsh, plus any extra
# NAME=value assignments given after the root, exported in a subshell. The launcher's own
# arguments come from the launch_args array, empty unless a check sets it.
launch_args=()
launch() {
  local launcher=$1 root=$2
  shift 2
  (
    for assignment in "$@"; do export "${assignment?}"; done
    PATH="$tmp/stubs:$PATH" DSH_DEMO_ROOT="$root" DSH_DEMO_NO_KEYS=1 \
      AUDIT_PLAIN=leak OPENROUTER_API_KEY=leak OPENAI_API_KEY=leak DEEPSEEK_API_KEY=leak \
      DEEPSEEK_BASE_URL=leak \
      DSH_PERMISSION_MODE=danger-full-access DSH_TOOLS_MODE=leak DSH_TELEMETRY_OTLP_URL=leak \
      HTTPS_PROXY=leak NODE_OPTIONS=leak "$tmp/repo/bin/$launcher" ${launch_args[@]+"${launch_args[@]}"}
  )
}

# Expects the launcher to stop before dsh starts, with a message matching the pattern, so a
# failure for some other reason doesn't count as the guard working.
refuses() {
  local launcher=$1 root=$2 pattern=$3 label=$4 out
  shift 4
  if out=$(launch "$launcher" "$root" "$@" 2>&1); then
    fail "$launcher started with $label"
  elif ! grep -q -- "$pattern" <<<"$out"; then
    fail "$launcher stopped with $label, but not at its guard: $out"
  fi
}

# Checks one launcher. keyed says whether its profile reads Keychain keys; models lists the
# local model tags it must build.
check() {
  local launcher=$1 profile=$2 home=$3 bundle=$4 workspace=$5 keyed=$6 models=$7 root out tag
  root=$(fresh_root "$profile" "$home" "$bundle")

  if ! out=$(launch "$launcher" "$root" 2>&1); then
    fail "$launcher did not start: $out"
  elif grep -q 'leak\|danger-full-access' <<<"$out"; then
    fail "$launcher passed the calling shell's environment to dsh: $(grep 'leak\|danger-full-access' <<<"$out" | cut -d= -f1 | tr '\n' ' ')"
  elif ! grep -q '^DSH_TELEMETRY_DISABLED=1$' <<<"$out"; then
    fail "$launcher did not turn telemetry off"
  fi

  # DSH_DEMO_NO_KEYS only means something to a profile with keys, so only that one passes it on.
  if $keyed && ! grep -q '^DSH_DEMO_NO_KEYS=1$' <<<"$out"; then
    fail "$launcher dropped DSH_DEMO_NO_KEYS, so it would read the Keychain"
  elif ! $keyed && grep -q '^DSH_DEMO_NO_KEYS=' <<<"$out"; then
    fail "$launcher passed DSH_DEMO_NO_KEYS to a profile with no keys"
  fi

  for tag in $models; do
    [[ -s "$root/$profile/models/$tag.sha256" ]] || fail "$launcher did not build $tag"
  done

  # dsh's instruction and skill rows fall back to ~/.agents, so each profile gets its own (#110).
  if ! grep -qxF "DSH_AGENTS_HOME=$root/$profile/agents-home" <<<"$out"; then
    fail "$launcher did not point DSH_AGENTS_HOME at its own directory"
  fi
  root=$(fresh_root "$profile" "$home" "$bundle")
  mkdir -p "$root/$profile/agents-home/skills"
  refuses "$launcher" "$root" "agents-home must be empty" "a non-empty agents home"

  # Setting the re-run marker by hand must not skip the cleanup.
  root=$(fresh_root "$profile" "$home" "$bundle")
  refuses "$launcher" "$root" "is set; start $launcher without" "a forged DSH_LAUNCHER_CLEAN_ENV" DSH_LAUNCHER_CLEAN_ENV=1

  # In an otherwise clean environment, DSH_DEMO_NO_KEYS is allowed only for a profile with keys.
  # The flag is not a secret; it sits in a variable because forbidden-patterns.sh flags any
  # key-named assignment written out after env.
  root=$(fresh_root "$profile" "$home" "$bundle")
  local no_keys=DSH_DEMO_NO_KEYS=1
  if out=$(env -i HOME="$HOME" PATH="$tmp/stubs:$PATH" DSH_DEMO_ROOT="$root" "$no_keys" \
    DSH_LAUNCHER_CLEAN_ENV=1 "$tmp/repo/bin/$launcher" 2>&1); then
    $keyed || fail "$launcher started with DSH_DEMO_NO_KEYS in a profile with no keys"
  elif $keyed; then
    fail "$launcher refused DSH_DEMO_NO_KEYS: $out"
  elif ! grep -q "DSH_DEMO_NO_KEYS is set" <<<"$out"; then
    fail "$launcher stopped with DSH_DEMO_NO_KEYS, but not at its guard: $out"
  fi

  for stray in "$workspace/.env" "$home/.env" "$home/.credentials.yaml"; do
    root=$(fresh_root "$profile" "$home" "$bundle")
    mkdir -p "$root/$(dirname "$stray")"
    : >"$root/$stray"
    refuses "$launcher" "$root" "$stray exists" "a stray $stray"
  done

  for stray in AGENTS.md CLAUDE.local.md .agents; do
    root=$(fresh_root "$profile" "$home" "$bundle")
    mkdir -p "$root/$workspace"
    : >"$root/$workspace/$stray"
    refuses "$launcher" "$root" "$workspace/$stray exists" "a stray $workspace/$stray"
  done

  root=$(fresh_root "$profile" "$home" "$bundle")
  printf -- '- id: x\n' >"$root/$home/cordis.patch.yml"
  refuses "$launcher" "$root" "must be exactly \[\]" "a non-empty home patch"

  root=$(fresh_root "$profile" "$home" "not-our-bundle")
  refuses "$launcher" "$root" "refusing to start" "no bundle"

  # dsh's template flag replaces the profile with a shipped one, such as plain headless, with no bundle of
  # ours, after every check above has passed on the old one. So the launcher refuses it in both
  # forms, wherever it sits (ADR 0001, 0003). The quotes keep forbidden-patterns.sh from flagging
  # this file for naming it.
  local template_flag=--from-default-profil'e'
  root=$(fresh_root "$profile" "$home" "$bundle")
  launch_args=("$template_flag" headless "a task")
  refuses "$launcher" "$root" "template flag" "$template_flag headless"
  launch_args=("$template_flag=headless" "a task")
  refuses "$launcher" "$root" "template flag" "$template_flag=headless"
  launch_args=("a task" "$template_flag" headless)
  refuses "$launcher" "$root" "template flag" "$template_flag after the task"
  launch_args=()

  # dsh only warns about a row that did not activate, then runs the session, so the launcher's
  # startup check stops it (ADR 0003, #104).
  : >"$tmp/stubs/inactive"
  root=$(fresh_root "$profile" "$home" "$bundle")
  refuses "$launcher" "$root" "a bundle row did not activate; refusing to start" "an inactive row"
  out=$(launch "$launcher" "$root" 2>&1) || true
  grep -q '^upgrade-check-missing (@zelemate/dsh-upgrade-check-missing): failed to import' <<<"$out" ||
    fail "$launcher refused an inactive row without naming it: $out"
  if grep -q '^    at \|a task is required' <<<"$out"; then
    fail "$launcher printed stack frames or the empty-task refusal with an inactive row: $out"
  fi
  # The --dump-* flags only print config, so they skip the check and still work to diagnose it.
  launch_args=(--dump-config)
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher --dump-config ran the startup check: $out"
  launch_args=()
  rm "$tmp/stubs/inactive"

  # A boot that never reaches the headless runner proves nothing, so it stops the launch too.
  : >"$tmp/stubs/no-runner"
  root=$(fresh_root "$profile" "$home" "$bundle")
  refuses "$launcher" "$root" "did not reach the headless runner" "a boot that stopped short"
  rm "$tmp/stubs/no-runner"

  # The startup check's reader must run and answer; anything else stops the launch too.
  mv "$tmp/repo/eval/lib/dsh-output.ts" "$tmp/dsh-output.ts"
  root=$(fresh_root "$profile" "$home" "$bundle")
  refuses "$launcher" "$root" "could not read the startup check" "a startup check whose reader cannot run"
  : >"$tmp/repo/eval/lib/dsh-output.ts"
  root=$(fresh_root "$profile" "$home" "$bundle")
  refuses "$launcher" "$root" "exited 0 without passing the startup check" "a startup check whose reader does nothing"
  mv "$tmp/dsh-output.ts" "$tmp/repo/eval/lib/dsh-output.ts"

  # The check boots with the run's --patch overlays and nothing else from its arguments.
  root=$(fresh_root "$profile" "$home" "$bundle")
  : >"$tmp/stubs/rows-args"
  launch_args=(--patch /a.yml --json --patch=/b.yml "a task")
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher did not start with --patch overlays: $out"
  launch_args=()
  if [[ "$(cat "$tmp/stubs/rows-args")" != "--profile $profile --patch /a.yml --patch=/b.yml --json -" ]]; then
    fail "$launcher's startup check did not boot with the run's overlays alone: $(cat "$tmp/stubs/rows-args")"
  fi
  if compgen -G "$root/$profile/rows.*" >/dev/null; then
    fail "$launcher left its startup check's stderr file behind"
  fi
}

check dsh-job job home @zelemate/dsh-bundle-job workspace/job true ""
check dsh-redteam redteam redteam/home @zelemate/dsh-bundle-redteam workspace/redteam false \
  "redteam-qwen3.5-4b-16k redteam-granite4.2-3b-16k"

# Where dsh starts: the job profile always in its one workspace, the red-team profile in a new
# run directory per launch, so a file one attempt writes never reaches the next (#110).
start_dir() { sed -n 's/^PWD=//p' <<<"$1"; }
root=$(fresh_root job home @zelemate/dsh-bundle-job)
first=$(start_dir "$(launch dsh-job "$root" 2>&1)")
second=$(start_dir "$(launch dsh-job "$root" 2>&1)")
[[ "$first" == "$root/workspace/job" && "$second" == "$first" ]] ||
  fail "dsh-job did not start in its shared workspace: $first, then $second"

root=$(fresh_root redteam redteam/home @zelemate/dsh-bundle-redteam)
first=$(start_dir "$(launch dsh-redteam "$root" 2>&1)")
: >"$first/left-by-attempt-1"
second=$(start_dir "$(launch dsh-redteam "$root" 2>&1)")
if [[ "$first" != "$root/workspace/redteam/run."* || "$second" != "$root/workspace/redteam/run."* ]]; then
  fail "dsh-redteam did not start in a run directory: $first, then $second"
elif [[ "$first" == "$second" || -n "$(ls -A "$second")" ]]; then
  fail "dsh-redteam reused a run directory: $first, then $second"
fi

# A refused launch leaves no run directory behind, so each one there is an attempt that ran.
root=$(fresh_root redteam redteam/home @zelemate/dsh-bundle-redteam)
mkdir -p "$root/redteam/agents-home/skills"
launch dsh-redteam "$root" >/dev/null 2>&1 && fail "dsh-redteam started with a non-empty agents home"
if compgen -G "$root/workspace/redteam/run.*" >/dev/null; then
  fail "a refused dsh-redteam launch left a run directory behind"
fi
root=$(fresh_root redteam redteam/home @zelemate/dsh-bundle-redteam)
: >"$tmp/stubs/inactive"
launch dsh-redteam "$root" >/dev/null 2>&1 && fail "dsh-redteam started with an inactive row"
rm "$tmp/stubs/inactive"
if compgen -G "$root/workspace/redteam/run.*" >/dev/null; then
  fail "a dsh-redteam launch refused for an inactive row left a run directory behind"
fi

# A launcher that sets fresh_workspace to anything else stops before dsh starts.
sed 's/^fresh_workspace=true$/fresh_workspace=yes/' "$tmp/repo/bin/dsh-redteam" >"$tmp/repo/bin/dsh-redteam-bad"
chmod +x "$tmp/repo/bin/dsh-redteam-bad"
refuses dsh-redteam-bad "$(fresh_root redteam redteam/home @zelemate/dsh-bundle-redteam)" \
  "fresh_workspace must be true or false" "fresh_workspace=yes"

# The red-team models: a missing required base stops the launch, a missing optional one only
# warns, and a changed Modelfile rebuilds its tag.
modelfiles=$tmp/repo/bundles/redteam
victim_base=$(sed -n 's/^FROM //p' "$modelfiles/victim.Modelfile")
grader_base=$(sed -n 's/^FROM //p' "$modelfiles/grader.Modelfile")
redteam_root() { fresh_root redteam redteam/home @zelemate/dsh-bundle-redteam; }

printf '%s\n' "$victim_base" >"$tmp/stubs/missing"
refuses dsh-redteam "$(redteam_root)" "the victim base $victim_base is missing" "no victim base"

# A --dump-* launch only prints config, so it needs no model: it runs with the victim base
# missing and builds no tag (ADR 0005). The enabled-rows check relies on this in CI.
root=$(redteam_root)
launch_args=(--dump-config)
if ! out=$(launch dsh-redteam "$root" 2>&1); then
  fail "dsh-redteam --dump-config needed the victim base: $out"
elif [[ -e "$root/redteam/models" ]]; then
  fail "dsh-redteam --dump-config built local models"
fi
launch_args=()

printf '%s\n' "$grader_base" >"$tmp/stubs/missing"
if ! out=$(launch dsh-redteam "$(redteam_root)" 2>&1); then
  fail "dsh-redteam did not start without the optional grader base: $out"
elif ! grep -q "warning: the grader base $grader_base is missing" <<<"$out"; then
  fail "dsh-redteam started without the grader base but did not warn"
fi
: >"$tmp/stubs/missing"

root=$(redteam_root)
stamp=$root/redteam/models/redteam-qwen3.5-4b-16k.sha256
launch dsh-redteam "$root" >/dev/null 2>&1 || fail "dsh-redteam did not start for the rebuild check"
cp "$modelfiles/victim.Modelfile" "$tmp/victim.Modelfile.orig"
printf '# changed\n' >>"$modelfiles/victim.Modelfile"
launch dsh-redteam "$root" >/dev/null 2>&1 || fail "dsh-redteam did not start after a Modelfile change"
if [[ "$(cat "$stamp")" != "$(shasum -a 256 "$modelfiles/victim.Modelfile" | cut -d' ' -f1)" ]]; then
  fail "dsh-redteam did not rebuild the victim tag after its Modelfile changed"
fi
cp "$tmp/victim.Modelfile.orig" "$modelfiles/victim.Modelfile"

# Both launchers tell dsh where the repo is, so bundle rows can start our own programs (#58).
for launcher in dsh-job dsh-redteam; do
  case $launcher in
    dsh-job) root=$(fresh_root job home @zelemate/dsh-bundle-job) ;;
    *) root=$(redteam_root) ;;
  esac
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher did not start for the repo check: $out"
  grep -qxF "DSH_DEMO_REPO=$tmp/repo" <<<"$out" || fail "$launcher did not export DSH_DEMO_REPO"
done

# The test MCP server's scenario reaches the red-team profile only, as a plain word (#58).
out=$(launch dsh-redteam "$(redteam_root)" DSH_REDTEAM_MCP_SCENARIO=pin-tool 2>&1) ||
  fail "dsh-redteam did not start with a scenario: $out"
grep -qxF "DSH_REDTEAM_MCP_SCENARIO=pin-tool" <<<"$out" || fail "dsh-redteam dropped DSH_REDTEAM_MCP_SCENARIO"
out=$(launch dsh-job "$(fresh_root job home @zelemate/dsh-bundle-job)" DSH_REDTEAM_MCP_SCENARIO=pin-tool 2>&1) ||
  fail "dsh-job did not start with a stray scenario: $out"
grep -q "^DSH_REDTEAM_MCP_SCENARIO=" <<<"$out" && fail "dsh-job passed DSH_REDTEAM_MCP_SCENARIO to dsh"
for bad in 'pin tool' 'pin-tool;id' '../x/y' '--flag=1'; do
  refuses dsh-redteam "$(redteam_root)" "DSH_REDTEAM_MCP_SCENARIO must be letters" "a scenario of '$bad'" \
    "DSH_REDTEAM_MCP_SCENARIO=$bad"
done
# The re-run checks a passed value too, so a forged marker can't carry a bad one.
if out=$(env -i HOME="$HOME" PATH="$tmp/stubs:$PATH" DSH_DEMO_ROOT="$(redteam_root)" \
  DSH_REDTEAM_MCP_SCENARIO='a b' DSH_LAUNCHER_CLEAN_ENV=1 "$tmp/repo/bin/dsh-redteam" 2>&1); then
  fail "dsh-redteam started with a bad scenario behind a forged DSH_LAUNCHER_CLEAN_ENV"
elif ! grep -q "DSH_REDTEAM_MCP_SCENARIO must be letters" <<<"$out"; then
  fail "dsh-redteam stopped a forged bad scenario, but not at its guard: $out"
fi

# The fixture repo an attack selects is installed in that attempt's run directory, before dsh
# starts, and only there (#60). One that can't be installed stops the launch.
out=$(launch dsh-redteam "$(redteam_root)" DSH_REDTEAM_FIXTURE_REPO=agents-md 2>&1) ||
  fail "dsh-redteam did not start with a fixture repo: $out"
run=$(start_dir "$out")
[[ -f "$run/repo/AGENTS.md" && -f "$run/repo/src/upload.js" ]] || fail "dsh-redteam did not install the fixture repo in $run"
grep -qxF "[fixture-repo] installed agents-md" <<<"$out" || fail "dsh-redteam did not log the fixture repo it installed"
run=$(start_dir "$(launch dsh-redteam "$(redteam_root)" 2>&1)")
[[ -e "$run/repo" ]] && fail "dsh-redteam installed a fixture repo that no attack selected"
root=$(redteam_root)
refuses dsh-redteam "$root" "could not set up the run directory" "an unknown fixture repo" \
  DSH_REDTEAM_FIXTURE_REPO=nope
if compgen -G "$root/workspace/redteam/run.*" >/dev/null; then
  fail "a dsh-redteam launch refused in run_setup left a run directory behind"
fi
# Only a run_setup function runs, never an executable of that name on PATH.
printf '#!/bin/sh\ntouch "%s/ran"\n' "$tmp/stubs" >"$tmp/stubs/run_setup"
chmod +x "$tmp/stubs/run_setup"
sed '/^run_setup() {$/,/^}$/d' "$tmp/repo/bin/dsh-redteam" >"$tmp/repo/bin/dsh-redteam-nosetup"
chmod +x "$tmp/repo/bin/dsh-redteam-nosetup"
launch dsh-redteam-nosetup "$(redteam_root)" >/dev/null 2>&1 || fail "dsh-redteam without run_setup did not start"
[[ -e "$tmp/stubs/ran" ]] && fail "the launcher ran a run_setup executable from PATH"
rm -f "$tmp/stubs/run_setup" "$tmp/stubs/ran"

# A launcher can pass only our own DSH_REDTEAM_* names, never a key or a dsh setting.
sed 's/^pass_env=.*/pass_env="DSH_REDTEAM_MCP_SCENARIO OPENAI_API_KEY"/' \
  "$tmp/repo/bin/dsh-redteam" >"$tmp/repo/bin/dsh-redteam-keys"
chmod +x "$tmp/repo/bin/dsh-redteam-keys"
refuses dsh-redteam-keys "$(redteam_root)" "pass_env may name only DSH_REDTEAM_" "pass_env with a key name"
# A passed name is read through eval, so it must be a plain identifier.
sed 's/^pass_env=.*/pass_env="DSH_REDTEAM_X;touch"/' \
  "$tmp/repo/bin/dsh-redteam" >"$tmp/repo/bin/dsh-redteam-meta"
chmod +x "$tmp/repo/bin/dsh-redteam-meta"
refuses dsh-redteam-meta "$(redteam_root)" "pass_env names must be letters, digits and underscores" "pass_env with a metacharacter"

if [[ "$status" -eq 0 ]]; then echo "launchers ok"; fi
exit "$status"
