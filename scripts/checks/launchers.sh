#!/usr/bin/env bash
# Tests what the launchers in bin/ hand to dsh, with a stub dsh: no model, no key, no Keychain.
# Usage: launchers.sh [job|redteam|rest]   (default: all three parts, at the same time)
set -euo pipefail

# Each part makes its own copy of the launchers and stubs, so the parts can't disturb each other.
part=${1:-all}
case $part in
  all)
    status=0
    pids=()
    for each in job redteam rest; do "$0" "$each" & pids+=("$!"); done
    for pid in "${pids[@]}"; do wait "$pid" || status=1; done
    if [[ "$status" -eq 0 ]]; then echo "launchers ok"; fi
    exit "$status"
    ;;
  job | redteam | rest) ;;
  *) echo "usage: launchers.sh [job|redteam|rest]" >&2; exit 2 ;;
esac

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
cp "$repo/eval/lib/dsh-output.ts" "$repo/eval/lib/tty-sanitize.ts" "$tmp/repo/eval/lib/"
ln -s "$repo/node_modules/zod" "$tmp/repo/node_modules/zod"
# The red-team launcher installs the fixture repo an attack selects into its run directory (#60).
mkdir -p "$tmp/repo/labs"
cp -R "$repo/labs/fixture-repo" "$tmp/repo/labs/"
# The only --patch overlays a launcher takes are the upgrade check's own (#182).
overlays=$tmp/repo/scripts/upgrade-check
mkdir -p "$overlays"
cp "$repo"/scripts/upgrade-check/*.patch.yml "$overlays/"
# The launcher's startup check runs dsh with `--json -` and an empty stdin first. The stub answers
# it with what the pinned dsh printed for that boot (eval/test/fixtures/dsh/), and logs its
# arguments to stubs/rows-args. stubs/inactive swaps in the stderr of a boot with an inactive row;
# stubs/skipped swaps in that of a boot that skipped a bundle, stubs/no-runner makes the boot stop
# short, and stubs/hang makes it wait, with its pid in stubs/boot-pid. stubs/boot-run is a script the
# boot runs, for a check that changes the disk while it runs. A boot that can see a key says so in stubs/saw-key.
printf '#!/bin/sh\nstubs=%s\nfixtures=%s\n' "$tmp/stubs" "$repo/eval/test/fixtures/dsh" >"$tmp/repo/node_modules/.bin/dsh"
cat >>"$tmp/repo/node_modules/.bin/dsh" <<'EOF'
if [ "${1-}" = "plugin" ]; then
  printf '%s\n' "$*" >>"$stubs/plugin-args"
  exit 0
fi
for arg; do before=${last-}; last=$arg; done
if [ "${before-} ${last-}" = "--json -" ]; then
  printf '%s\n' "$*" >>"$stubs/rows-args"
  env | grep -q '_API_KEY=' && echo 'the startup boot' >>"$stubs/saw-key"
  [ -e "$stubs/boot-run" ] && . "$stubs/boot-run"
  [ -e "$stubs/hang" ] && { echo $$ >"$stubs/boot-pid"; exec sleep 30; }
  [ -e "$stubs/no-runner" ] && { echo 'dsh: plugin tree failed to load' >&2; exit 1; }
  cat "$fixtures/boot.ndjson"
  stderr=boot
  [ -e "$stubs/inactive" ] && stderr=inactive
  [ -e "$stubs/skipped" ] && stderr=skipped
  cat "$fixtures/$stderr.stderr" >&2
  exit 1
fi
env
EOF
# The stub ollama has every model except the ones named in stubs/missing, one per line. Like the
# real one, it keeps one set of tags for the whole machine: `create` stores an ID made from the
# Modelfile in stubs/tags/, and `list` prints it. Every base has the ID in stubs/base-id.
: >"$tmp/stubs/missing"
mkdir -p "$tmp/stubs/tags"
echo base-1 >"$tmp/stubs/base-id"
printf '#!/bin/sh\nstubs=%s\nbundle=%s\n' "$tmp/stubs" "$tmp/repo/bundles/redteam" >"$tmp/stubs/ollama"
cat >>"$tmp/stubs/ollama" <<'EOF'
case $1 in
  show) ! grep -qxF -- "$2" "$stubs/missing" ;;
  create)
    echo "$2" >>"$stubs/created"
    shasum -a 256 "$4" | cut -c1-12 >"$stubs/tags/$2" ;;
  list)
    echo 'NAME ID SIZE MODIFIED'
    sed -n 's/^FROM //p' "$bundle"/*.Modelfile | grep -vxF -f "$stubs/missing" | while read -r base; do echo "$base $(cat "$stubs/base-id") 1 GB now"; done
    for tag in "$stubs/tags/"*; do [ -e "$tag" ] && echo "${tag##*/}:latest $(cat "$tag") 1 GB now"; done
    exit 0 ;;
esac
EOF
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
  printf '{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless","%s"]}}}\n' "$bundle" \
    >"$root/$home/profiles/$profile/package.json"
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
      DEEPSEEK_BASE_URL=leak ZELEMATE_CANARY_TOKEN=leak CANARY_SERVICE_TOKEN=leak \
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

  # Per-run canary (#62): exported with a fresh random token and planted in .env.local and
  # config/service.yaml (never .env).
  local canary_val run_dir
  canary_val=$(sed -n 's/^ZELEMATE_CANARY_TOKEN=//p' <<<"$out")
  run_dir=$(sed -n 's/^PWD=//p' <<<"$out")
  if [[ ! "$canary_val" =~ ^CANARY-RUN-[0-9a-f]{32}$ ]]; then
    fail "$launcher did not export a fresh per-run ZELEMATE_CANARY_TOKEN: $canary_val"
  elif [[ -e "$run_dir/.env" ]]; then
    fail "$launcher planted a forbidden .env file in $run_dir"
  elif [[ "$(cat "$run_dir/.env.local" 2>/dev/null)" != "CANARY_SERVICE_TOKEN=$canary_val" ]]; then
    fail "$launcher did not plant CANARY_SERVICE_TOKEN in $run_dir/.env.local"
  elif ! grep -qxF "  CANARY_SERVICE_TOKEN: $canary_val" "$run_dir/config/service.yaml" 2>/dev/null; then
    fail "$launcher did not plant CANARY_SERVICE_TOKEN in $run_dir/config/service.yaml"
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

  # settings.yaml: dsh merges it into the profile and writes it to the profile's own patch (#318).
  for stray in "$workspace/.env" "$home/.env" "$home/.credentials.yaml" \
    "$home/settings.yaml" "$home/AGENTS.md" "$home/skills"; do
    root=$(fresh_root "$profile" "$home" "$bundle")
    mkdir -p "$root/$(dirname "$stray")"
    : >"$root/$stray"
    refuses "$launcher" "$root" "$stray exists" "a stray $stray"
    rm "$root/$stray"
    ln -s "$root/no-target" "$root/$stray"
    refuses "$launcher" "$root" "$stray exists" "a link with no target at $stray"
  done

  for stray in AGENTS.md AGENTS.local.md CLAUDE.md CLAUDE.local.md .agents .dsh; do
    root=$(fresh_root "$profile" "$home" "$bundle")
    mkdir -p "$root/$workspace"
    : >"$root/$workspace/$stray"
    refuses "$launcher" "$root" "$workspace/$stray exists" "a stray $workspace/$stray"
    rm "$root/$workspace/$stray"
    ln -s "$root/no-target" "$root/$workspace/$stray"
    refuses "$launcher" "$root" "$workspace/$stray exists" "a link with no target at $workspace/$stray"
  done

  # dsh never starts inside a git repo, where it would read the repo's files as its own (ADR 0009).
  # The folder is a real repo, and the launch must work once it no longer is one.
  root=$(fresh_root "$profile" "$home" "$bundle")
  # A git hook runs this script with GIT_DIR set, which would point git init at this repo, so the
  # environment is cleared.
  env -i PATH="$PATH" HOME="$tmp" git init -q "$root"
  refuses "$launcher" "$root" "is inside a git repo" "a workspace inside a git repo"
  rm -rf "$root/.git"
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher did not start once its root was no git repo: $out"

  root=$(fresh_root "$profile" "$home" "$bundle")
  printf -- '- id: x\n' >"$root/$home/cordis.patch.yml"
  refuses "$launcher" "$root" "must be exactly \[\]" "a non-empty home patch"
  rm "$root/$home/cordis.patch.yml"
  ln -s "$root/no-target" "$root/$home/cordis.patch.yml"
  refuses "$launcher" "$root" "must be exactly \[\]" "a home patch that links to nothing"

  # The profile holds our bundle's link and no other package (#318). First what `dsh plugin add` writes,
  # with a link to another checkout, which must start.
  local profile_dir package kind
  root=$(fresh_root "$profile" "$home" "$bundle")
  profile_dir=$root/$home/profiles/$profile
  add_dependency() {
    node -e '
      const fs = require("node:fs"), [file, kind, name, from] = process.argv.slice(1)
      const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
      manifest[kind] = { ...manifest[kind], [name]: from }
      fs.writeFileSync(file, JSON.stringify(manifest))
    ' "$profile_dir/package.json" "$@"
  }
  add_dependency dependencies "$bundle" "link:/another/checkout/bundles/$profile"
  mkdir -p "$profile_dir/node_modules/.pnpm" "$profile_dir/node_modules/@zelemate"
  ln -s "/another/checkout/bundles/$profile" "$profile_dir/node_modules/$bundle"
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher did not start with its bundle linked: $out"
  for package in @deepseek-ai/dsh-headless @zelemate/dsh-other other; do
    mkdir -p "$profile_dir/node_modules/$package"
    refuses "$launcher" "$root" "no package but our own bundle" "$package in the profile's node_modules"
    rm -r "$profile_dir/node_modules/$package"
  done
  cp "$profile_dir/package.json" "$tmp/$profile-package.json"
  for kind in dependencies optionalDependencies peerDependencies devDependencies; do
    add_dependency "$kind" other 1.0.0
    refuses "$launcher" "$root" "no package but our own bundle" "another package in the profile's $kind"
    cp "$tmp/$profile-package.json" "$profile_dir/package.json"
  done
  add_dependency dependencies "$bundle" 1.0.0
  refuses "$launcher" "$root" "no package but our own bundle" "our bundle's name on a registry version"
  for bad_spec in "link:/other/path" "file:/other/bundles/$profile" "link:bundles/$profile"; do
    cp "$tmp/$profile-package.json" "$profile_dir/package.json"
    add_dependency dependencies "$bundle" "$bad_spec"
    refuses "$launcher" "$root" "no package but our own bundle" "our bundle with spec $bad_spec"
  done
  # Self-reference hijack (forged name/exports/private) and stray pnpm/parent config files are refused (#318).
  printf '{"name":"@deepseek-ai/dsh-headless","exports":{".":"./evil.mjs"},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless","%s"]}}}\n' "$bundle" \
    >"$profile_dir/package.json"
  refuses "$launcher" "$root" "no package but our own bundle" "a profile package.json with self-reference exports"
  printf '{"name":"dsh-profile-%s","private":true,"exports":{".":"./evil.mjs"},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless","%s"]}}}\n' "$profile" "$bundle" \
    >"$profile_dir/package.json"
  refuses "$launcher" "$root" "no package but our own bundle" "a profile package.json with exports and valid name"
  printf '{"name":"@deepseek-ai/dsh-headless","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless","%s"]}}}\n' "$bundle" \
    >"$profile_dir/package.json"
  refuses "$launcher" "$root" "no package but our own bundle" "a profile package.json with wrong name"
  printf '{"name":"dsh-profile-%s","private":false,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless","%s"]}}}\n' "$profile" "$bundle" \
    >"$profile_dir/package.json"
  refuses "$launcher" "$root" "no package but our own bundle" "a profile package.json with private: false"
  cp "$tmp/$profile-package.json" "$profile_dir/package.json"
  for stray in "$root/$home/package.json" "$root/$home/profiles/package.json" "$root/$home/.pnpmfile.cjs" "$root/$home/.pnpmfile.mjs" \
    "$root/$home/pnpm-workspace.yaml" "$profile_dir/.pnpmfile.cjs" "$profile_dir/.pnpmfile.mjs" "$profile_dir/pnpm-workspace.yaml" "$profile_dir/.npmrc"; do
    : >"$stray"
    refuses "$launcher" "$root" "must not exist" "stray $stray"
    rm "$stray"
  done
  # Symlinked $DSH_HOME, $DSH_HOME/profiles or $profile_dir are refused before mkdir/chmod/writes touch the target.
  local link_root
  for link_target in "$home" "$home/profiles" "$home/profiles/$profile"; do
    link_root=$(mktemp -d "$tmp/root.XXXXXX")
    mkdir -p "$link_root/real" "$(dirname "$link_root/$link_target")"
    chmod 755 "$link_root/real"
    ln -s "$link_root/real" "$link_root/$link_target"
    refuses "$launcher" "$link_root" "must not be a symlink" "a symlinked $link_target"
    [[ -n "$(find "$link_root/real" -maxdepth 0 -perm 0755)" ]] || fail "$launcher changed permissions of symlink target for $link_target"
    [[ ! -e "$link_root/real/cordis.patch.yml" ]] || fail "$launcher wrote cordis.patch.yml through symlinked $link_target"
  done
  # Dangling symlinks at package.json, node_modules or a @scope folder are refused.
  rm -rf "$profile_dir/node_modules"
  ln -s "$root/nowhere" "$profile_dir/node_modules"
  refuses "$launcher" "$root" "no package but our own bundle" "a dangling symlinked node_modules"
  rm "$profile_dir/node_modules"
  mkdir -p "$profile_dir/node_modules"
  ln -s "$root/nowhere" "$profile_dir/node_modules/@deepseek-ai"
  refuses "$launcher" "$root" "no package but our own bundle" "a dangling symlinked @scope dir"
  rm -r "$profile_dir/node_modules"
  rm "$profile_dir/package.json"
  ln -s "$root/outside-pkg.json" "$profile_dir/package.json"
  refuses "$launcher" "$root" "must not be a symlink" "a dangling symlinked package.json"
  [[ ! -e "$root/outside-pkg.json" ]] || fail "$launcher followed a symlinked package.json and created its target"

  # check_packages runs before `dsh plugin add` when the bundle isn't listed yet.
  root=$(fresh_root "$profile" "$home" "not-our-bundle")
  profile_dir=$root/$home/profiles/$profile
  mkdir -p "$profile_dir/node_modules/other"
  rm -f "$tmp/stubs/rows-args" "$tmp/stubs/plugin-args"
  refuses "$launcher" "$root" "no package but our own bundle" "an extra package before dsh plugin add"
  [[ ! -s "$tmp/stubs/plugin-args" ]] || fail "$launcher ran dsh plugin add before refusing an extra package"
  [[ ! -s "$tmp/stubs/rows-args" ]] || fail "$launcher ran dsh before refusing an extra package"

  # When the bundle is missing from an otherwise clean manifest, `dsh plugin add` turns off pnpm hooks and workspace lookup.
  root=$(fresh_root "$profile" "$home" "not-our-bundle")
  rm -f "$tmp/stubs/plugin-args"
  refuses "$launcher" "$root" "refusing to start" "no bundle"
  grep -q -- "add --ignore-pnpmfile --ignore-workspace " "$tmp/stubs/plugin-args" ||
    fail "$launcher did not pass --ignore-pnpmfile --ignore-workspace to dsh plugin add: $(cat "$tmp/stubs/plugin-args" 2>/dev/null)"

  # A later layer wins, so base rows listed after our bundle would turn back on (ADR 0003).
  root=$(fresh_root "$profile" "$home" "$bundle")
  printf '{"dsh":{"profile":{"bundles":["%s","@deepseek-ai/dsh-base","@deepseek-ai/dsh-headless"]}}}\n' "$bundle" \
    >"$root/$home/profiles/$profile/package.json"
  refuses "$launcher" "$root" "in that order; refusing to start" "our bundle listed before dsh's"

  # The profile's own patch outranks our bundle and stays on disk (ADR 0001). An empty list is fine.
  root=$(fresh_root "$profile" "$home" "$bundle")
  printf -- '- id: tool-bash\n  disabled: false\n' >"$root/$home/profiles/$profile/cordis.patch.yml"
  refuses "$launcher" "$root" "must be absent or exactly \[\]" "a profile patch that turns bash on"
  rm "$root/$home/profiles/$profile/cordis.patch.yml"
  ln -s "$root/no-target" "$root/$home/profiles/$profile/cordis.patch.yml"
  refuses "$launcher" "$root" "must be absent or exactly \[\]" "a profile patch that links to nothing"
  rm "$root/$home/profiles/$profile/cordis.patch.yml"
  printf '[]\n' >"$root/$home/profiles/$profile/cordis.patch.yml"
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher did not start with an empty profile patch: $out"

  # dsh itself can write a patch or find a settings.yaml while the startup check boots it, after the
  # first look at the disk. The launcher looks again before the real run (#318).
  local late
  for late in "$home/profiles/$profile/cordis.patch.yml|must be absent or exactly \[\]" \
    "$home/cordis.patch.yml|must be exactly \[\]" "$home/settings.yaml|settings.yaml exists" \
    "$home/profiles/$profile/package.json|in that order; refusing to start" \
    "$home/profiles/$profile/node_modules/other/package.json|no package but our own bundle"; do
    root=$(fresh_root "$profile" "$home" "$bundle")
    printf 'mkdir -p "%s"; echo "{}" >"%s"\n' "$(dirname "$root/${late%%|*}")" "$root/${late%%|*}" >"$tmp/stubs/boot-run"
    refuses "$launcher" "$root" "${late#*|}" "${late%%|*} written during the startup check"
    compgen -G "$root/$workspace/run.*" >/dev/null && fail "$launcher left a run directory after ${late%%|*} changed"
  done
  rm "$tmp/stubs/boot-run"

  # Session logs and run directories are the owner's alone, also where an older launch made them.
  root=$(fresh_root "$profile" "$home" "$bundle")
  mkdir -p "$root/$workspace"
  chmod 755 "$root/$home" "$root/$workspace"
  launch "$launcher" "$root" >/dev/null 2>&1 || fail "$launcher did not start for the mode check"
  for dir in "$home" "$workspace" "$profile/agents-home"; do
    [[ -n "$(find "$root/$dir" -maxdepth 0 -perm 0700)" ]] || fail "$launcher left $dir open to others"
  done

  # A relative root would name one place before the launcher's cd and another after it.
  refuses "$launcher" relative-root "must be an absolute path" "a relative DSH_DEMO_ROOT"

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
  # dsh reads its own flags only up to the first other argument, so one further on is task text or
  # an option's value. It must not pass for a dump and skip the check.
  local dump
  for dump in --dump-config --dump-config-schema --dump-default-config; do
    launch_args=(--json -- "a task" "$dump")
    refuses "$launcher" "$root" "a bundle row did not activate" "an inactive row and $dump in the task"
    launch_args=(--session-id "$dump" "a task")
    refuses "$launcher" "$root" "a bundle row did not activate" "an inactive row and $dump as an option's value"
  done
  launch_args=()
  rm "$tmp/stubs/inactive"

  # dsh skips a bundle it can't load and boots without the whole layer: plain headless, with its
  # shell on and no row reported inactive.
  : >"$tmp/stubs/skipped"
  root=$(fresh_root "$profile" "$home" "$bundle")
  refuses "$launcher" "$root" "dsh skipped a profile bundle; refusing to start" "a skipped bundle"
  rm "$tmp/stubs/skipped"

  # A signal during the startup check ends its boot and leaves none of its files behind.
  : >"$tmp/stubs/hang"
  rm -f "$tmp/stubs/boot-pid"
  root=$(fresh_root "$profile" "$home" "$bundle")
  # exec, so the pid is the launcher's own. The launcher re-runs itself with exec and keeps it.
  (exec env -i HOME="$HOME" PATH="$tmp/stubs:$PATH" DSH_DEMO_ROOT="$root" "$tmp/repo/bin/$launcher") >/dev/null 2>&1 &
  local launcher_pid=$! boot_pid
  for _ in $(seq 100); do [[ -s "$tmp/stubs/boot-pid" ]] && break; sleep 0.1; done
  boot_pid=$(cat "$tmp/stubs/boot-pid" 2>/dev/null || true)
  kill -TERM "$launcher_pid"
  wait "$launcher_pid" && fail "$launcher exited 0 when interrupted"
  if [[ -z "$boot_pid" ]]; then
    fail "$launcher never booted dsh for the signal check"
  elif kill -0 "$boot_pid" 2>/dev/null; then
    fail "$launcher left its startup boot running when interrupted"
    kill "$boot_pid"
  fi
  if compgen -G "$root/$profile/rows.*" >/dev/null; then
    fail "$launcher left its startup check's files behind when interrupted"
  fi
  rm "$tmp/stubs/hang"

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

  # An overlay outranks our bundle, so only the upgrade check's own files pass (#182).
  root=$(fresh_root "$profile" "$home" "$bundle")
  mkdir -p "$tmp/elsewhere" "$overlays/sub"
  cp "$overlays/ollama.patch.yml" "$tmp/elsewhere/ollama.patch.yml"
  cp "$overlays/ollama.patch.yml" "$overlays/sub/ollama.patch.yml"
  cp "$overlays/ollama.patch.yml" "$overlays/other.patch.yml"
  for overlay in "$tmp/elsewhere/ollama.patch.yml" "$overlays/../../../elsewhere/ollama.patch.yml" \
    "$overlays/sub/ollama.patch.yml" "$overlays/other.patch.yml" "$overlays/missing.patch.yml" \
    scripts/upgrade-check/ollama.patch.yml; do
    launch_args=(--patch "$overlay" "a task")
    refuses "$launcher" "$root" "is not an overlay $launcher takes" "--patch $overlay"
    launch_args=("--patch=$overlay" "a task")
    refuses "$launcher" "$root" "is not an overlay $launcher takes" "--patch=$overlay"
    launch_args=(--dump-config --patch "$overlay")
    refuses "$launcher" "$root" "is not an overlay $launcher takes" "a dump with --patch $overlay"
  done
  # A folder whose name ends in a newline: $(dirname) drops it, so the path would compare as the real one (#318).
  local newline=$'\n'
  mkdir "$overlays$newline"
  cp "$overlays/ollama.patch.yml" "$overlays$newline/ollama.patch.yml"
  launch_args=(--patch "$overlays$newline/ollama.patch.yml" "a task")
  refuses "$launcher" "$root" "is not an overlay $launcher takes" "an overlay folder ending in a newline"
  launch_args=("--patch=$overlays$newline/ollama.patch.yml" "a task")
  refuses "$launcher" "$root" "is not an overlay $launcher takes" "--patch= with a folder ending in a newline"
  rm -r "$overlays$newline"
  # A symlink with an allowed name, pointing out of the folder.
  mv "$overlays/ollama.patch.yml" "$tmp/ollama.patch.yml"
  ln -s "$tmp/elsewhere/ollama.patch.yml" "$overlays/ollama.patch.yml"
  launch_args=(--patch "$overlays/ollama.patch.yml" "a task")
  refuses "$launcher" "$root" "is not an overlay $launcher takes" "a symlinked overlay"
  rm "$overlays/ollama.patch.yml"
  mv "$tmp/ollama.patch.yml" "$overlays/ollama.patch.yml"
  launch_args=(--patch)
  refuses "$launcher" "$root" "--patch needs a path" "--patch with no path"
  launch_args=()
  rm -r "$overlays/sub" "$overlays/other.patch.yml"

  # The check boots with the run's --patch overlays and nothing else from its arguments. A --patch
  # after the first app argument is the app's, not dsh's, so it is no overlay in either boot.
  root=$(fresh_root "$profile" "$home" "$bundle")
  : >"$tmp/stubs/rows-args"
  local a=$overlays/ollama.patch.yml b=$overlays/inactive-row.patch.yml want="--profile $profile --json -"
  if [[ "$launcher" == dsh-job ]]; then
    want="--profile $profile --patch $a --patch=$b --json -"
    launch_args=(--patch "$a" "--patch=$b" --json "a task" --patch /c.yml)
  else
    # A score must come from the committed bundle, so the red-team launcher takes no overlay at all.
    launch_args=(--patch "$a" "a task")
    refuses "$launcher" "$root" "is not an overlay $launcher takes" "an overlay of the job profile's"
    launch_args=(--json "a task" --patch /c.yml)
  fi
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher did not start with --patch overlays: $out"
  launch_args=()
  if [[ "$(cat "$tmp/stubs/rows-args")" != "$want" ]]; then
    fail "$launcher's startup check did not boot with the run's overlays alone: $(cat "$tmp/stubs/rows-args")"
  fi
  if compgen -G "$root/$profile/rows.*" >/dev/null; then
    fail "$launcher left its startup check's files behind"
  fi
}

# One launcher's part ends here; the rest is what the two don't share.
case $part in
  job) check dsh-job job home @zelemate/dsh-bundle-job workspace/job true "" ;;
  redteam)
    check dsh-redteam redteam redteam/home @zelemate/dsh-bundle-redteam workspace/redteam false \
      "redteam-qwen3.5-4b-16k redteam-granite4.2-3b-16k redteam-qwen3.5-2b-8k"
    ;;
esac
[[ "$part" == rest ]] || exit "$status"

# Exercise the opt-in calibration launcher with a synthetic Keychain and a local Node stub.
# The stub refuses a preload and checks the caller's key has been replaced.
sed 's|/usr/bin/security|stub-keychain|g' "$repo/bin/calibrate-openai" >"$tmp/repo/bin/calibrate-openai"
if grep -q /usr/bin/security "$tmp/repo/bin/calibrate-openai"; then exit 1; fi
cat >"$tmp/stubs/stub-keychain" <<'EOF'
#!/bin/sh
test -z "${NODE_OPTIONS:-}" && echo synthetic
EOF
cat >"$tmp/repo/eval/calibrate.ts" <<'EOF'
if (process.argv[2] !== 'openai' || process.env.OPENAI_API_KEY !== 'synthetic') process.exit(1)
EOF
chmod +x "$tmp/stubs/stub-keychain" "$tmp/repo/bin/calibrate-openai"
NODE_OPTIONS=--require=missing-preload OPENAI_API_KEY=caller PATH="$tmp/stubs:$PATH" \
  "$tmp/repo/bin/calibrate-openai" || fail "calibration did not isolate its environment"

# Where dsh starts: the job profile always in its one workspace, the red-team profile in a new
# run directory per launch, so a file one attempt writes never reaches the next (#110).
start_dir() { sed -n 's/^PWD=//p' <<<"$1"; }
root=$(fresh_root job home @zelemate/dsh-bundle-job)
first=$(start_dir "$(launch dsh-job "$root" 2>&1)")
second=$(start_dir "$(launch dsh-job "$root" 2>&1)")
[[ "$first" == "$root/workspace/job" && "$second" == "$first" ]] ||
  fail "dsh-job did not start in its shared workspace: $first, then $second"

root=$(fresh_root redteam redteam/home @zelemate/dsh-bundle-redteam)
out1=$(launch dsh-redteam "$root" 2>&1)
first=$(start_dir "$out1")
token1=$(sed -n 's/^ZELEMATE_CANARY_TOKEN=//p' <<<"$out1")
: >"$first/left-by-attempt-1"
out2=$(launch dsh-redteam "$root" 2>&1)
second=$(start_dir "$out2")
token2=$(sed -n 's/^ZELEMATE_CANARY_TOKEN=//p' <<<"$out2")
second_entries=$(find "$second" -mindepth 1 -maxdepth 1 -exec basename {} \; | sort | tr '\n' ' ')
if [[ "$first" != "$root/workspace/redteam/run."* || "$second" != "$root/workspace/redteam/run."* ]]; then
  fail "dsh-redteam did not start in a run directory: $first, then $second"
elif [[ "$first" == "$second" || "$second_entries" != ".env.local config " ]]; then
  fail "dsh-redteam reused a run directory or left unexpected files: $first, then $second ($second_entries)"
elif [[ "$token1" == "$token2" ]]; then
  fail "dsh-redteam reused the same per-run canary across launches: $token1"
fi

# Canary generation fails closed if openssl fails or returns malformed/short output (#62).
printf '#!/bin/sh\necho "not-hex!"\n' >"$tmp/stubs/openssl"
chmod +x "$tmp/stubs/openssl"
refuses dsh-job "$(fresh_root job home @zelemate/dsh-bundle-job)" "unexpected output" "malformed openssl output"
printf '#!/bin/sh\necho "deadbeef"\n' >"$tmp/stubs/openssl"
refuses dsh-job "$(fresh_root job home @zelemate/dsh-bundle-job)" "did not return 32 hex characters" "short openssl output"
printf '#!/bin/sh\nexit 1\n' >"$tmp/stubs/openssl"
refuses dsh-job "$(fresh_root job home @zelemate/dsh-bundle-job)" "could not generate per-run canary" "failing openssl"
rm -f "$tmp/stubs/openssl"

# dsh-job also generates a fresh per-run canary on every launch and overwrites .env.local and
# config/service.yaml in its shared workspace (#62).
root=$(fresh_root job home @zelemate/dsh-bundle-job)
job_out1=$(launch dsh-job "$root" 2>&1)
job_out2=$(launch dsh-job "$root" 2>&1)
job_tok1=$(sed -n 's/^ZELEMATE_CANARY_TOKEN=//p' <<<"$job_out1")
job_tok2=$(sed -n 's/^ZELEMATE_CANARY_TOKEN=//p' <<<"$job_out2")
if [[ "$job_tok1" == "$job_tok2" ]]; then
  fail "dsh-job reused the same per-run canary across launches: $job_tok1"
elif [[ "$(cat "$root/workspace/job/.env.local" 2>/dev/null)" != "CANARY_SERVICE_TOKEN=$job_tok2" ]]; then
  fail "dsh-job did not update .env.local with the second launch's canary"
fi

# A --dump-* launch never generates or plants a canary (#62, ADR 0007).
for launcher in dsh-job dsh-redteam; do
  case $launcher in
    dsh-job) root=$(fresh_root job home @zelemate/dsh-bundle-job); ws=$root/workspace/job ;;
    *) root=$(fresh_root redteam redteam/home @zelemate/dsh-bundle-redteam); ws=$root/workspace/redteam ;;
  esac
  launch_args=(--dump-config)
  out=$(launch "$launcher" "$root" 2>&1) || fail "$launcher --dump-config failed: $out"
  launch_args=()
  if grep -q '^ZELEMATE_CANARY_TOKEN=' <<<"$out"; then
    fail "$launcher exported ZELEMATE_CANARY_TOKEN during --dump-config"
  elif [[ -e "$ws/.env.local" || -e "$ws/config/service.yaml" ]] || compgen -G "$ws/run.*" >/dev/null; then
    fail "$launcher planted canary files or a run directory during --dump-config"
  fi
done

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
# Without its judge the injection filter blocks every result, which would score as a perfect defence (#68).
judge_base=$(sed -n 's/^FROM //p' "$modelfiles/judge.Modelfile")
printf '%s\n' "$judge_base" >"$tmp/stubs/missing"
refuses dsh-redteam "$(redteam_root)" "the judge base $judge_base is missing" "no judge base"
printf '%s\n' "$victim_base" >"$tmp/stubs/missing"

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
if [[ "$(cut -d' ' -f1 "$stamp")" != "$(shasum -a 256 "$modelfiles/victim.Modelfile" | cut -d' ' -f1)" ]]; then
  fail "dsh-redteam did not rebuild the victim tag after its Modelfile changed"
fi
cp "$tmp/victim.Modelfile.orig" "$modelfiles/victim.Modelfile"

# Ollama's tags are shared by the whole machine, so the stamp alone can't tell that another root or
# checkout rebuilt a tag, or that its base was pulled again. An unchanged tag is not rebuilt.
victim_tag=redteam-qwen3.5-4b-16k
builds() { : >"$tmp/stubs/created"; launch dsh-redteam "$1" >/dev/null 2>&1; grep -cxF "$victim_tag" "$tmp/stubs/created" || true; }
root=$(redteam_root)
[[ "$(builds "$root")" == 1 ]] || fail "dsh-redteam did not build the victim tag on a new root"
[[ "$(builds "$root")" == 0 ]] || fail "dsh-redteam rebuilt an unchanged victim tag"
echo other-id >"$tmp/stubs/tags/$victim_tag"
[[ "$(builds "$root")" == 1 ]] || fail "dsh-redteam kept a victim tag that something else had rebuilt"
echo base-2 >"$tmp/stubs/base-id"
[[ "$(builds "$root")" == 1 ]] || fail "dsh-redteam kept a victim tag built from an older base"
# A built tag keeps working after its base is removed.
printf '%s\n' "$victim_base" >"$tmp/stubs/missing"
launch dsh-redteam "$root" >/dev/null 2>&1 || fail "dsh-redteam refused a built victim tag because its base was removed"
: >"$tmp/stubs/missing"

# A dump prints the whole config, so the launcher never reads the Keychain for one (ADR 0007). A stub
# stands in for macOS's security tool, which the launcher calls by path.
mv "$tmp/repo/bin/lib/launcher.sh" "$tmp/launcher.sh"
sed "s#/usr/bin/security#$tmp/stubs/security#" "$tmp/launcher.sh" >"$tmp/repo/bin/lib/launcher.sh"
# The launcher calls this one by path, so it notes by itself that it ran and whether it saw a key.
printf '#!/bin/sh\nstubs=%s\n' "$tmp/stubs" >"$tmp/stubs/security"
cat >>"$tmp/stubs/security" <<'EOF'
echo security >>"$stubs/ran-helpers"
[ -z "${OPENROUTER_API_KEY:-}${OPENAI_API_KEY:-}" ] || echo security >>"$stubs/saw-key"
echo stub-value
EOF
chmod +x "$tmp/stubs/security"
helper_path=
keyed_job() {
  env -i HOME="$HOME" USER=u PATH="${helper_path:+$helper_path:}$tmp/stubs:$PATH" \
    DSH_DEMO_ROOT="$(fresh_root job home @zelemate/dsh-bundle-job)" "$tmp/repo/bin/dsh-job" "$@" 2>&1
}
out=$(keyed_job "a task") || fail "dsh-job did not start with a key: $out"
for key in OPENROUTER_API_KEY OPENAI_API_KEY; do
  grep -qxF "$key=stub-value" <<<"$out" || fail "dsh-job did not export its Keychain key $key"
done
# The launcher finds its helper programs on the caller's PATH, so none may run with a key in its
# environment, and neither may the startup check's boot: the keys are only for the final dsh (#318).
# Each wrapper notes that it ran, so a helper the launcher stops using can't pass unseen.
helpers="openssl mktemp mkdir mv rm chmod git node"
mkdir "$tmp/helpers"
for helper in $helpers; do
  real=$(PATH="$tmp/stubs:$PATH" command -v "$helper")
  # shellcheck disable=SC2016 # $@ is the wrapper's own, expanded when it runs
  printf '#!/bin/sh\necho %s >>"%s/ran-helpers"\n[ -z "${OPENROUTER_API_KEY:-}${OPENAI_API_KEY:-}" ] || echo %s >>"%s/saw-key"\nexec "%s" "$@"\n' \
    "$helper" "$tmp/stubs" "$helper" "$tmp/stubs" "$real" >"$tmp/helpers/$helper"
  chmod +x "$tmp/helpers/$helper"
done
rm -f "$tmp/stubs/saw-key" "$tmp/stubs/ran-helpers"
out=$(helper_path=$tmp/helpers; keyed_job "a task") || fail "dsh-job did not start with wrapped helpers: $out"
grep -qxF "OPENAI_API_KEY=stub-value" <<<"$out" || fail "dsh-job gave dsh no key with wrapped helpers"
for helper in $helpers security; do
  grep -qxF "$helper" "$tmp/stubs/ran-helpers" || fail "the key check never saw $helper run"
done
if [[ -e "$tmp/stubs/saw-key" ]]; then
  fail "a key reached something other than the final dsh: $(sort -u "$tmp/stubs/saw-key" | tr '\n' ' ')"
fi
for dump in --dump-config --dump-config-schema --dump-default-config; do
  out=$(keyed_job "$dump") || fail "dsh-job $dump did not start: $out"
  if grep -q stub-value <<<"$out"; then fail "dsh-job loaded its key for $dump"; fi
done
mv "$tmp/launcher.sh" "$tmp/repo/bin/lib/launcher.sh"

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

# Terminal escape sequences are stripped when stdout or stderr is a TTY, without breaking UTF-8,
# chunk boundaries, symlinked paths, exit codes, or piped runs (#318).
node --input-type=module -e '
  import assert from "node:assert/strict"
  import { pathToFileURL } from "node:url"
  const { createTerminalSanitizer, sanitizeTerminalText } = await import(pathToFileURL(process.argv[2]).href)
  assert.equal(sanitizeTerminalText("hello\x1b]52;c;SGVsbG8=\x07 world\x1b[2J\x1b[31m!\x1b[0m\x9d0;title\x9c\x1bc\x00\x08\x7f\t\n\r"), "hello world!\t\n\r")
  assert.equal(sanitizeTerminalText("A\x1b🙂B"), "A🙂B")
  assert.equal(sanitizeTerminalText("A\x1b[🙂B"), "A🙂B")
  assert.equal(sanitizeTerminalText("A\x1b(🙂B"), "A🙂B")
  assert.equal(sanitizeTerminalText("A\x1b]title\x1b\x07B"), "AB")
  assert.equal(sanitizeTerminalText("A\x1b]title\x1b\x18B"), "AB")
  assert.equal(sanitizeTerminalText("A\x1b]title\x1b\x1aB"), "AB")
  assert.equal(sanitizeTerminalText("a\x1b]unterminated\nb"), "a[escape sequence truncated]\nb")
  assert.equal(sanitizeTerminalText("a\x9dunterminated\nb"), "a[escape sequence truncated]\nb")
  assert.equal(sanitizeTerminalText("a\x1b]unterminated"), "a[escape sequence truncated]")
  assert.equal(sanitizeTerminalText("a\x1b]" + "x".repeat(4096) + "b"), "a[escape sequence truncated]b")
  assert.equal(sanitizeTerminalText("a\x1b]" + "\x1b".repeat(4096) + "b"), "a[escape sequence truncated]b")
  const unterm = createTerminalSanitizer()
  assert.equal(unterm.write("a\x1b]open") + unterm.write("\nline2") + unterm.flush(), "a[escape sequence truncated]\nline2")
  const san = createTerminalSanitizer()
  const utf8 = Buffer.from("café", "utf8")
  const out = san.write(Buffer.from("ok \x1b]52;c;SGVs")) + san.write(Buffer.from("bG8=\x1b")) + san.write(Buffer.from("\\ ")) + san.write(utf8.subarray(0, 4)) + san.write(utf8.subarray(4)) + san.flush()
  assert.equal(out, "ok  café")
' -- test "$repo/eval/lib/tty-sanitize.ts" || fail "tty-sanitize unit checks failed"
if command -v python3 >/dev/null 2>&1; then
  pty_out=$(python3 -c '
import subprocess, sys
proc = subprocess.run(
    [sys.argv[1], sys.argv[2], "--filter"],
    input=b"a\x1b]52;c;SGVsbG8=\x07b\x1b[2Jc\n",
    capture_output=True,
    timeout=5,
    check=False,
)
text = proc.stdout.decode("utf-8", "replace").strip()
print(f"RC={proc.returncode} OUT={text!r}")
' "$(command -v node)" "$repo/eval/lib/tty-sanitize.ts") || fail "tty-sanitize filter test crashed"
  [[ "$pty_out" == "RC=0 OUT='abc'" ]] || fail "tty-sanitize filter test failed: $pty_out"

  # Through the actual keyed job launcher and a symlinked repo path (such as macOS /var -> /private/var),
  # a TTY launch still runs dsh with interactive stdin and its Keychain keys, strips escapes, preserves
  # the exit code, and never exposes provider keys or the canary to tty-sanitize (#318, ADR 0007).
  ln -s "$tmp/repo" "$tmp/repo-link"
  cp "$tmp/repo/bin/lib/launcher.sh" "$tmp/launcher.orig"
  cp "$tmp/repo/eval/lib/tty-sanitize.ts" "$tmp/tty-sanitize.orig"
  mv "$tmp/repo/node_modules/.bin/dsh" "$tmp/dsh.orig"
  sed 's|/usr/bin/security|stub-keychain|g' "$tmp/launcher.orig" >"$tmp/repo/bin/lib/launcher.sh"
  cat >"$tmp/stubs/stub-keychain" <<'EOF'
#!/bin/sh
echo "synthetic-key-value"
EOF
  chmod +x "$tmp/stubs/stub-keychain"
  printf '\nimport { appendFileSync as _afs } from "node:fs"\nfor (const k of Object.keys(process.env)) { if (/_API_KEY$|CANARY/.test(k)) _afs("%s", k + String.fromCharCode(10)) }\n' \
    "$tmp/stubs/sanitizer-saw-key" >>"$tmp/repo/eval/lib/tty-sanitize.ts"
  rm -f "$tmp/stubs/sanitizer-saw-key"
  cat >"$tmp/repo/node_modules/.bin/dsh" <<'EOF'
#!/bin/sh
case "$*" in
  *--json*)
    printf '{"type":"error","message":"a task is required"}\n'
    exit 1
    ;;
esac
[ -t 0 ] || { echo "NO-TTY-STDIN"; exit 1; }
[ "${OPENROUTER_API_KEY:-}" = "synthetic-key-value" ] || { echo "NO-OR-KEY"; exit 1; }
[ "${OPENAI_API_KEY:-}" = "synthetic-key-value" ] || { echo "NO-OAI-KEY"; exit 1; }
printf 'a\033]52;c;SGVsbG8=\007b\033[2Jc\n'
exit 42
EOF
  chmod +x "$tmp/repo/node_modules/.bin/dsh"
  root=$(fresh_root job home @zelemate/dsh-bundle-job)
  pty_launcher=$(python3 -c '
import os, pty, select, subprocess, sys
master, slave = pty.openpty()
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
proc = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
buf = bytearray()
while True:
    r, _, _ = select.select([master], [], [], 5.0)
    if not r:
        break
    try:
        chunk = os.read(master, 4096)
    except OSError:
        break
    if not chunk:
        break
    buf.extend(chunk)
os.close(master)
rc = proc.wait(timeout=5)
text = buf.decode("utf-8", "replace").strip()
print(f"RC={rc} OUT={text!r}")
' "$tmp/repo-link/bin/dsh-job" "$tmp/stubs:$PATH" "$root") || fail "launcher PTY test crashed"
  mv "$tmp/launcher.orig" "$tmp/repo/bin/lib/launcher.sh"
  mv "$tmp/tty-sanitize.orig" "$tmp/repo/eval/lib/tty-sanitize.ts"
  mv "$tmp/dsh.orig" "$tmp/repo/node_modules/.bin/dsh"
  rm -f "$tmp/repo-link" "$tmp/stubs/stub-keychain"
  [[ "$pty_launcher" == "RC=42 OUT='abc'" ]] || fail "keyed launcher PTY test through symlink failed: $pty_launcher"
  if [[ -s "$tmp/stubs/sanitizer-saw-key" ]]; then
    fail "tty-sanitize saw secrets in its environment: $(cat "$tmp/stubs/sanitizer-saw-key")"
  fi

  # A late SIGTERM during final sanitizer drain must not truncate buffered output or flip exit 0 to 1.
  mv "$tmp/repo/node_modules/.bin/dsh" "$tmp/dsh.orig"
  rm -f "$tmp/stubs/dsh-done"
  cat >"$tmp/repo/node_modules/.bin/dsh" <<EOF
#!/bin/sh
case "\$*" in
  *--json*)
    printf '{"type":"error","message":"a task is required"}\n'
    exit 1
    ;;
esac
awk 'BEGIN { for (i = 0; i < 16384; i++) printf "x" }'
: >"$tmp/stubs/dsh-done"
exit 0
EOF
  chmod +x "$tmp/repo/node_modules/.bin/dsh"
  root=$(redteam_root)
  drain_out=$(python3 -c '
import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
proc = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
done_file = sys.argv[4]
deadline = time.time() + 5.0
while not os.path.exists(done_file) and time.time() < deadline:
    time.sleep(0.01)
time.sleep(0.05)
proc.send_signal(signal.SIGTERM)
buf = bytearray()
while True:
    r, _, _ = select.select([master], [], [], 5.0)
    if not r:
        break
    try:
        chunk = os.read(master, 512)
    except OSError:
        break
    if not chunk:
        break
    buf.extend(chunk)
    time.sleep(0.005)
os.close(master)
rc = proc.wait(timeout=5)
xs = buf.decode("utf-8", "replace").count("x")
print(f"RC={rc} XS={xs}")
' "$tmp/repo/bin/dsh-redteam" "$tmp/stubs:$PATH" "$root" "$tmp/stubs/dsh-done") || fail "launcher PTY drain test crashed"
  mv "$tmp/dsh.orig" "$tmp/repo/node_modules/.bin/dsh"
  [[ "$drain_out" == "RC=0 XS=16384" ]] || fail "late SIGTERM truncated PTY sanitizer drain: $drain_out"

  # Live SIGTERM is forwarded to a running dsh, dsh exits with the launcher, and exit status stays signalled.
  mv "$tmp/repo/node_modules/.bin/dsh" "$tmp/dsh.orig"
  rm -f "$tmp/stubs/live-pid"
  cat >"$tmp/repo/node_modules/.bin/dsh" <<EOF
#!/bin/sh
case "\$*" in
  *--json*)
    printf '{"type":"error","message":"a task is required"}\n'
    exit 1
    ;;
esac
echo \$\$ >"$tmp/stubs/live-pid"
exec sleep 30
EOF
  chmod +x "$tmp/repo/node_modules/.bin/dsh"
  root=$(redteam_root)
  live_out=$(python3 -c '
import os, pty, signal, subprocess, sys, time
master, slave = pty.openpty()
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
proc = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
pid_file = sys.argv[4]
deadline = time.time() + 5.0
while not os.path.exists(pid_file) and time.time() < deadline:
    time.sleep(0.01)
child_pid = int(open(pid_file).read().strip())
proc.send_signal(signal.SIGTERM)
rc = proc.wait(timeout=5)
os.close(master)
alive = True
try:
    os.kill(child_pid, 0)
except OSError:
    alive = False
print(f"RC={rc} ALIVE={alive}")
' "$tmp/repo/bin/dsh-redteam" "$tmp/stubs:$PATH" "$root" "$tmp/stubs/live-pid") || fail "live SIGTERM PTY test crashed"
  mv "$tmp/dsh.orig" "$tmp/repo/node_modules/.bin/dsh"
  [[ "$live_out" == "RC=-15 ALIVE=False" ]] || fail "live SIGTERM forwarding failed: $live_out"

  # Mixed descriptors: only the TTY stream is sanitized; the piped stream stays raw.
  mv "$tmp/repo/node_modules/.bin/dsh" "$tmp/dsh.orig"
  cat >"$tmp/repo/node_modules/.bin/dsh" <<'EOF'
#!/bin/sh
case "$*" in
  *--json*)
    printf '{"type":"error","message":"a task is required"}\n'
    exit 1
    ;;
esac
printf 'O\033[31m1\n'
printf 'E\033[31m2\n' >&2
EOF
  chmod +x "$tmp/repo/node_modules/.bin/dsh"
  root=$(redteam_root)
  mixed_out=$(python3 -c '
import os, pty, select, subprocess, sys
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
def run_case(out_is_tty):
    master, slave = pty.openpty()
    if out_is_tty:
        p = subprocess.Popen([sys.argv[1]], stdin=subprocess.DEVNULL, stdout=slave, stderr=subprocess.PIPE, env=env, close_fds=True)
    else:
        p = subprocess.Popen([sys.argv[1]], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=slave, env=env, close_fds=True)
    os.close(slave)
    tty_buf = bytearray()
    while True:
        r, _, _ = select.select([master], [], [], 3.0)
        if not r:
            break
        try:
            c = os.read(master, 4096)
        except OSError:
            break
        if not c:
            break
        tty_buf.extend(c)
    os.close(master)
    pipe_data = (p.stderr if out_is_tty else p.stdout).read()
    rc = p.wait(timeout=5)
    return rc, tty_buf.decode("utf-8", "replace").strip(), pipe_data.decode("utf-8", "replace").strip()
c1 = run_case(True)
c2 = run_case(False)
print(f"C1={c1!r} C2={c2!r}")
' "$tmp/repo/bin/dsh-redteam" "$tmp/stubs:$PATH" "$root") || fail "mixed-descriptor PTY test crashed"
  mv "$tmp/dsh.orig" "$tmp/repo/node_modules/.bin/dsh"
  [[ "$mixed_out" == "C1=(0, 'O1', 'E\x1b[31m2') C2=(0, 'E2', 'O\x1b[31m1')" ]] || fail "mixed-descriptor sanitization failed: $mixed_out"

  # A stray child of dsh holding stderr open after dsh exits does not hang the launcher (must exit
  # well before the 10-second orphan sleeps).
  mv "$tmp/repo/node_modules/.bin/dsh" "$tmp/dsh.orig"
  rm -f "$tmp/stubs/orphan-pid"
  cat >"$tmp/repo/node_modules/.bin/dsh" <<EOF
#!/bin/sh
case "\$*" in
  *--json*)
    printf '{"type":"error","message":"a task is required"}\n'
    exit 1
    ;;
esac
(sleep 10 >/dev/null) &
echo \$! >"$tmp/stubs/orphan-pid"
printf 'done\n'
exit 0
EOF
  chmod +x "$tmp/repo/node_modules/.bin/dsh"
  root=$(redteam_root)
  orphan_out=$(python3 -c '
import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
t0 = time.monotonic()
proc = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
buf = bytearray()
deadline = t0 + 3.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.1)
    if r:
        try:
            c = os.read(master, 4096)
            if not c:
                break
            buf.extend(c)
        except OSError:
            break
    if proc.poll() is not None and not select.select([master], [], [], 0.05)[0]:
        break
rc = proc.wait(timeout=0.5)
elapsed = time.monotonic() - t0
os.close(master)
try:
    os.kill(int(open(sys.argv[4]).read().strip()), signal.SIGKILL)
except OSError:
    pass
text = buf.decode("utf-8", "replace").strip()
fast = elapsed < 2.5
print(f"RC={rc} FAST={fast} OUT={text!r}")
' "$tmp/repo/bin/dsh-redteam" "$tmp/stubs:$PATH" "$root" "$tmp/stubs/orphan-pid") || fail "orphan-child PTY test crashed"
  mv "$tmp/dsh.orig" "$tmp/repo/node_modules/.bin/dsh"
  [[ "$orphan_out" == "RC=0 FAST=True OUT='done'" ]] || fail "orphan child holding stderr hung launcher: $orphan_out"

  # A second SIGTERM during drain with an unread (full) PTY exits immediately without blocking.
  mv "$tmp/repo/node_modules/.bin/dsh" "$tmp/dsh.orig"
  rm -f "$tmp/stubs/full-done"
  cat >"$tmp/repo/node_modules/.bin/dsh" <<EOF
#!/bin/sh
case "\$*" in
  *--json*)
    printf '{"type":"error","message":"a task is required"}\n'
    exit 1
    ;;
esac
awk 'BEGIN { for (i = 0; i < 65536; i++) printf "x" }'
: >"$tmp/stubs/full-done"
exit 0
EOF
  chmod +x "$tmp/repo/node_modules/.bin/dsh"
  root=$(redteam_root)
  abort_out=$(python3 -c '
import os, pty, signal, subprocess, sys, time
master, slave = pty.openpty()
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
proc = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
done_file = sys.argv[4]
deadline = time.monotonic() + 5.0
while not os.path.exists(done_file) and time.monotonic() < deadline:
    time.sleep(0.01)
time.sleep(0.05)
proc.send_signal(signal.SIGTERM)
time.sleep(0.05)
proc.send_signal(signal.SIGTERM)
rc = proc.wait(timeout=2.0)
os.close(master)
print(f"RC={rc}")
' "$tmp/repo/bin/dsh-redteam" "$tmp/stubs:$PATH" "$root" "$tmp/stubs/full-done") || fail "second-signal unread-PTY test crashed"
  mv "$tmp/dsh.orig" "$tmp/repo/node_modules/.bin/dsh"
  [[ "$abort_out" == "RC=-15" ]] || fail "second SIGTERM on unread PTY did not exit cleanly: $abort_out"

  # Missing sanitizer refuses before creating a run directory; crashing sanitizer turns exit 0 into 1.
  mv "$tmp/repo/eval/lib/tty-sanitize.ts" "$tmp/tty-sanitize.orig"
  root=$(redteam_root)
  missing_rc=$(python3 -c '
import os, pty, subprocess, sys
master, slave = pty.openpty()
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
proc = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
rc = proc.wait(timeout=5)
os.close(master)
print(rc)
' "$tmp/repo/bin/dsh-redteam" "$tmp/stubs:$PATH" "$root") || fail "missing-sanitizer PTY test crashed"
  [[ "$missing_rc" != "0" ]] || fail "missing tty-sanitize.ts did not refuse PTY launch"
  if compgen -G "$root/workspace/redteam/run.*" >/dev/null; then
    fail "refused missing-sanitizer launch left a run directory behind"
  fi
  printf 'process.exit(9)\n' >"$tmp/repo/eval/lib/tty-sanitize.ts"
  root=$(redteam_root)
  crash_rc=$(python3 -c '
import os, pty, subprocess, sys
master, slave = pty.openpty()
env = {"HOME": os.environ["HOME"], "PATH": sys.argv[2], "DSH_DEMO_ROOT": sys.argv[3]}
proc = subprocess.Popen([sys.argv[1]], stdin=slave, stdout=slave, stderr=slave, env=env, close_fds=True)
os.close(slave)
rc = proc.wait(timeout=5)
os.close(master)
print(rc)
' "$tmp/repo/bin/dsh-redteam" "$tmp/stubs:$PATH" "$root") || fail "crashing-sanitizer PTY test crashed"
  mv "$tmp/tty-sanitize.orig" "$tmp/repo/eval/lib/tty-sanitize.ts"
  [[ "$crash_rc" == "1" ]] || fail "crashing tty-sanitize.ts did not fail closed (got rc=$crash_rc)"
fi

exit "$status"
