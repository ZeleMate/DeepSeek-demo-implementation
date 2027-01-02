# shellcheck shell=sh
# The launcher module (ADR 0007): every guard a bin/dsh-<profile> runs before it starts dsh.
# A launcher sets these, sources this file and calls `launch "$@"`:
#   profile  the dsh profile, e.g. job; the bundle is bundles/<profile>, @zelemate/dsh-bundle-<profile>
#   home     DSH_HOME under the root, e.g. home or redteam/home
#   keys     Keychain key names to export, space-separated; empty for a profile with no keys
#   models   local models as role:tag:required|optional, space-separated; built from
#            bundles/<profile>/<role>.Modelfile; empty for a profile with no local models
#   fresh_workspace  true: each launch gets a new run directory under the workspace, so no file
#            one attempt writes reaches the next (ADR 0011); false: one shared workspace
#   pass_env names from the calling shell that may reach dsh, space-separated; empty for none.
#            Each value must be letters, digits, dots, dashes or underscores (#58)
#   overlays the --patch overlays this launcher takes, as file names in scripts/upgrade-check/,
#            space-separated; empty for none (#182)
# A launcher with fresh_workspace=true may also define a run_setup shell function. It runs in each new
# run directory ($workspace), after every check and before dsh starts; if it fails, dsh never
# starts (#60).

refuse() {
  echo "$me: $1" >&2
  exit 1
}

# Each value is reassigned from itself, so a launcher that forgets one stops here.
read_descriptor() {
  me=${0##*/}
  profile=${profile:?}
  home=${home:?}
  keys=${keys?}
  models=${models?}
  fresh_workspace=${fresh_workspace:?}
  case $fresh_workspace in
    true | false) ;;
    *) refuse "fresh_workspace must be true or false" ;;
  esac
  overlays=${overlays?}
  pass_env=${pass_env?}
  for name in $pass_env; do
    case $name in
      DSH_REDTEAM_*[!A-Z0-9_]*) refuse "pass_env names must be letters, digits and underscores, not $name" ;;
      DSH_REDTEAM_*) ;;
      # Only names of our own pass, so a launcher can't let a dsh setting or a key through.
      *) refuse "pass_env may name only DSH_REDTEAM_* variables, not $name" ;;
    esac
  done
}

# dsh's template flag deletes the profile and boots a fresh copy of a shipped template in its
# place, such as plain headless: no bundle of ours, so DeepSeek's API, search and fetch are on. Every
# check here looks at the profile on disk, so the flag would pass them all and then swap the
# profile out (ADR 0001, 0003). It is refused wherever it sits, before anything else runs. The [i]
# keeps forbidden-patterns.sh, which bans the flag outside docs, from flagging this refusal.
check_args() {
  for arg in "$@"; do
    case $arg in
      --from-default-prof[i]le | --from-default-prof[i]le=*)
        refuse "dsh's template flag replaces the $profile profile with one that has no bundle of ours; refusing to start (ADR 0001, 0003)"
        ;;
    esac
  done
}

is_passed() {
  for passed in $pass_env; do [ "$passed" = "$1" ] && return 0; done
  return 1
}

# Reads the flags dsh's own command line takes, checks each --patch overlay and sets:
#   dump         true for a launch that only prints config: a --dump-* flag
#   patch_words  how many leading arguments are --patch flags and their paths
# dsh takes its flags first and hands everything from the first other argument on to the app, so
# this stops where dsh does (dsh's src/args.ts). A --dump-config further on is task text or an
# option's value, and must not pass for a dump, which skips the startup check (ADR 0003).
read_flags() {
  dump=false
  patch_words=0
  while [ "$#" -gt 0 ]; do
    case $1 in
      --patch)
        [ "$#" -ge 2 ] || refuse "--patch needs a path"
        check_overlay "$2"
        patch_words=$((patch_words + 2))
        shift 2
        ;;
      --patch=*)
        check_overlay "${1#--patch=}"
        patch_words=$((patch_words + 1))
        shift
        ;;
      --dump-config | --dump-config-schema | --dump-default-config)
        dump=true
        shift
        ;;
      *) break ;;
    esac
  done
}

# dsh applies a --patch overlay last, over our bundle, so one can swap the model route, turn search
# back on or replace a defence. Only the upgrade check needs overlays, so a launcher takes only the
# ones it names: a plain file directly in scripts/upgrade-check/, no symlink (#182, ADR 0003). The
# path is absolute, because dsh resolves a relative one against the workspace, not the caller's folder.
check_overlay() {
  overlay_dir=$(cd "$repo/scripts/upgrade-check" 2>/dev/null && pwd -P) || overlay_dir=
  # $(...) drops trailing newlines, so a path that holds one could compare as another folder (#318).
  case $1 in
    *"
"*) overlay_dir= ;;
  esac
  for name in $overlays; do
    case $1 in /*"/$name") ;; *) continue ;; esac
    if [ -n "$overlay_dir" ] && [ -f "$1" ] && [ ! -L "$1" ] &&
      [ "$(cd "$(dirname "$1")" && pwd -P)" = "$overlay_dir" ]; then
      return 0
    fi
  done
  refuse "--patch $1 is not an overlay $me takes; an overlay outranks the $profile bundle, so only the upgrade check's own pass, by absolute path (ADR 0003)"
}

# A passed value is a plain word, so it can't smuggle a path, a flag or a second assignment.
check_passed_value() {
  case $2 in
    "" | *[!A-Za-z0-9._-]*) refuse "$1 must be letters, digits, dots, dashes or underscores" ;;
  esac
}

# The script re-runs itself with an empty environment plus a fixed allowlist, so nothing exported
# in the calling shell reaches dsh: no other key, no proxy, no endpoint, no DSH_* setting.
# DSH_DEMO_NO_KEYS is allowlisted only for a profile that has keys to skip.
clean_env() {
  if [ "${DSH_LAUNCHER_CLEAN_ENV:-}" != 1 ]; then
    no_keys=
    [ -n "$keys" ] && no_keys="DSH_DEMO_NO_KEYS=${DSH_DEMO_NO_KEYS:-}"
    passed_env=
    for name in $pass_env; do
      eval "value=\${$name-}"
      [ -n "$value" ] || continue
      check_passed_value "$name" "$value"
      passed_env="$passed_env $name=$value"
    done
    # passed_env is split on purpose: each entry is NAME=word, checked above.
    # shellcheck disable=SC2086
    exec env -i \
      HOME="$HOME" USER="${USER:-}" PATH="$PATH" LANG="${LANG:-en_US.UTF-8}" \
      TERM="${TERM:-dumb}" TMPDIR="${TMPDIR:-/tmp}" \
      DSH_DEMO_ROOT="$root" ${no_keys:+"$no_keys"} $passed_env DSH_LAUNCHER_CLEAN_ENV=1 \
      "$0" "$@"
  fi
  # DSH_LAUNCHER_CLEAN_ENV can be set by hand, so the re-run also checks that only allowlisted
  # names are left. PWD, OLDPWD, SHLVL and _ are the shell's own.
  for name in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
    case $name in
      HOME | USER | PATH | LANG | TERM | TMPDIR | DSH_DEMO_ROOT | DSH_LAUNCHER_CLEAN_ENV) ;;
      PWD | OLDPWD | SHLVL | _) ;;
      DSH_DEMO_NO_KEYS) [ -n "$keys" ] || refuse "$name is set; start $me without DSH_LAUNCHER_CLEAN_ENV so it clears the environment" ;;
      *)
        is_passed "$name" || refuse "$name is set; start $me without DSH_LAUNCHER_CLEAN_ENV so it clears the environment"
        eval "value=\${$name}"
        check_passed_value "$name" "$value"
        ;;
    esac
  done
}

# True for a link with no target too: its target can appear after the check.
exists() {
  [ -e "$1" ] || [ -L "$1" ]
}

# Stops on anything left on disk that dsh would read as config, a key or instructions.
check_disk() {
  # The home patch outranks every profile, so it stays exactly [] (ADR 0007).
  home_patch=$DSH_HOME/cordis.patch.yml
  exists "$home_patch" || printf '[]\n' >"$home_patch"
  if [ "$(cat "$home_patch" 2>/dev/null)" != "[]" ]; then
    refuse "$home_patch must be exactly [] (ADR 0007)"
  fi

  # dsh falls back to these files for keys and settings. Keys reach dsh only from the Keychain,
  # through this launcher, so none may exist: one left by an earlier run would apply (ADR 0007).
  for file in "$DSH_HOME/.env" "$DSH_HOME/.credentials.yaml" "$workspace_root/.env" "$workspace/.env"; do
    exists "$file" && refuse "$file exists; keys reach dsh only from the Keychain, through $me (ADR 0007)"
  done

  # dsh merges an old settings.yaml into the running profile and the profile's own patch, so it would
  # outrank our bundle (#318). Settings go in the bundle, in a PR (ADR 0001).
  if exists "$DSH_HOME/settings.yaml"; then
    refuse "$DSH_HOME/settings.yaml exists; settings go in bundles/$profile, in a PR (ADR 0001)"
  fi

  # dsh's instruction and skill rows read these from its home. Both rows are off; this is the second lock.
  for file in "$DSH_HOME/AGENTS.md" "$DSH_HOME/skills"; do
    exists "$file" && refuse "$file exists; only our own bundles' instructions and skills load (ADR 0009, 0012)"
  done

  # The bundles turn off dsh's instruction and skill rows, but a file one run leaves here would
  # steer every later run if a row came back, so none may exist (ADR 0009, 0010, 0011). A run
  # directory sits inside the workspace, and instruction lookups can walk up, so both are checked.
  for dir in "$workspace_root" "$workspace"; do
    for file in AGENTS.md AGENTS.local.md CLAUDE.md CLAUDE.local.md .agents .dsh; do
      exists "$dir/$file" && refuse "$dir/$file exists; the $profile workspace holds no instructions (ADR 0009)"
    done
  done

  # dsh's instruction and skill rows fall back to ~/.agents. The launcher points them at an
  # empty directory of its own instead, a second lock behind those rows being off (ADR 0012).
  if [ -n "$(ls -A "$DSH_AGENTS_HOME")" ]; then
    refuse "$DSH_AGENTS_HOME must be empty; only our own bundles' skills load (ADR 0012)"
  fi
  return 0
}

# The ID Ollama lists for a model, or nothing. It is a digest, so it changes when the tag does.
model_id() {
  ollama list 2>/dev/null | awk -v tag="$1" '$1 == tag || $1 == tag ":latest" { print $2; exit }'
}

# Builds each local model's tag from its Modelfile, which fixes a 16k context (#26). Only an
# installed base is used: this never downloads a model. A required model's missing base stops
# the launch; an optional one only warns. Ollama's tags are shared by every checkout and root on
# the machine, so the stamp holds the Modelfile's hash and the IDs of the base and the built tag.
# When any of them differs, someone changed the Modelfile, pulled a new base or rebuilt the tag from
# another Modelfile, and the tag is built again. An old tag never keeps an old context.
build_models() {
  [ -n "$models" ] || return 0
  command -v ollama >/dev/null 2>&1 || refuse "ollama is not installed"
  built=$root/$profile/models
  mkdir -p "$built"
  for entry in $models; do
    role=${entry%%:*}
    rest=${entry#*:}
    tag=${rest%%:*}
    need=${rest#*:}
    case $need in
      required | optional) ;;
      *) refuse "model entry $entry must end in :required or :optional" ;;
    esac
    modelfile=$bundle/$role.Modelfile
    stamp=$built/$tag.sha256
    hash=$(shasum -a 256 "$modelfile" | cut -d' ' -f1)
    base=$(sed -n 's/^FROM //p' "$modelfile")
    tag_id=$(model_id "$tag")
    base_id=$(model_id "$base")
    if [ -n "$tag_id" ] && [ -s "$stamp" ]; then
      read -r old_hash old_base_id old_tag_id <"$stamp" || :
      # A tag keeps working after its base is removed, so a missing base is no reason to rebuild.
      if [ "$old_hash" = "$hash" ] && [ "${old_tag_id:-}" = "$tag_id" ] &&
        [ "${base_id:-$old_base_id}" = "$old_base_id" ]; then
        continue
      fi
    fi
    if ollama show "$base" >/dev/null 2>&1; then
      rm -f "$stamp"
      ollama create "$tag" -f "$modelfile" >/dev/null 2>&1 || refuse "could not create $tag from $role.Modelfile"
      tag_id=$(model_id "$tag")
      [ -n "$tag_id" ] || refuse "ollama does not list $tag after building it"
      printf '%s\n' "$hash $base_id $tag_id" >"$stamp"
    elif [ "$need" = required ]; then
      refuse "the $role base $base is missing; run 'ollama pull $base'"
    else
      echo "$me: warning: the $role base $base is missing; run 'ollama pull $base'" >&2
    fi
  done
}

# First run: the profile is dsh-base, then dsh-headless, then our bundle (#53). The manifest is
# written here instead of using dsh's template flag, which deletes an existing profile (ADR 0001).
# Without our bundle the profile is plain headless: DeepSeek's API as the default model, search
# and fetch on. So a first run that wrote the manifest but failed to add the bundle is retried
# here, and the launcher refuses to start if the bundle is still missing (ADR 0003). The order
# counts too: a later layer wins, so base rows listed after our bundle would turn back on.
ensure_profile() {
  profile_dir=$DSH_HOME/profiles/$profile
  for p in "$DSH_HOME" "$DSH_HOME/profiles" "$profile_dir" "$profile_dir/package.json"; do
    if [ -L "$p" ]; then
      refuse "$p must not be a symlink; refusing to start (ADR 0012)"
    fi
  done
  if ! exists "$profile_dir/package.json"; then
    mkdir -p "$profile_dir"
    cat >"$profile_dir/package.json" <<EOF
{
  "name": "dsh-profile-$profile",
  "private": true,
  "dependencies": {},
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } }
}
EOF
  fi
  # Before the first dsh command, which would already install or load what the profile holds.
  check_packages
  has_bundle || "$dsh" plugin --profile "$profile" add --ignore-pnpmfile --ignore-workspace "$bundle" >/dev/null || true
  check_profile
}

# Stops unless the profile on disk is our bundle over dsh's two, and nothing else.
# The profile's own patch is applied over our bundle and stays on disk, so one edited row would
# quietly undo a hardened one on every later run (ADR 0001, 0008).
check_profile() {
  check_packages
  has_bundle || refuse "the $profile profile in $profile_dir must list exactly dsh-base, dsh-headless and bundles/$profile, in that order; refusing to start (ADR 0003)"
  profile_patch=$profile_dir/cordis.patch.yml
  if exists "$profile_patch"; then
    [ "$(cat "$profile_patch" 2>/dev/null)" = "[]" ] ||
      refuse "$profile_patch must be absent or exactly []; settings go in bundles/$profile, in a PR (ADR 0001)"
  fi
}

has_bundle() {
  node -e '
    const bundles = require(process.argv[1]).dsh?.profile?.bundles ?? []
    const want = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", process.argv[2]]
    process.exit(JSON.stringify(bundles) === JSON.stringify(want) ? 0 : 1)
  ' "$profile_dir/package.json" "@zelemate/dsh-bundle-$profile" 2>/dev/null
}

# The profile may hold no package but our bundle, as the link `dsh plugin add` writes: dsh can load a
# package from the profile's own node_modules in place of its own (#318). The link may name another
# checkout, because dsh takes the bundle from the checkout that launches it (via pnpm's hoisted
# node_modules/.pnpm/node_modules). Also refuses self-reference hijack fields in package.json,
# parent package.json files, pnpm hook/config files, and symlinked package.json / node_modules dirs.
check_packages() {
  for p in "$DSH_HOME" "$DSH_HOME/profiles" "$profile_dir" "$profile_dir/package.json"; do
    if [ -L "$p" ]; then
      refuse "$p must not be a symlink; refusing to start (ADR 0012)"
    fi
  done
  for parent in "$DSH_HOME" "$DSH_HOME/profiles"; do
    for stray in package.json .pnpmfile.cjs .pnpmfile.mjs pnpmfile.cjs pnpmfile.mjs pnpm-workspace.yaml pnpm-workspace.yml .npmrc; do
      if exists "$parent/$stray"; then
        refuse "$parent/$stray must not exist; refusing to start (ADR 0012)"
      fi
    done
  done
  for stray in .pnpmfile.cjs .pnpmfile.mjs pnpmfile.cjs pnpmfile.mjs pnpm-workspace.yaml pnpm-workspace.yml .npmrc; do
    if exists "$profile_dir/$stray"; then
      refuse "$profile_dir/$stray must not exist; refusing to start (ADR 0012)"
    fi
  done
  # shellcheck disable=SC2016 # ${...} is JavaScript
  node -e '
    const { lstatSync, readdirSync, readFileSync } = require("node:fs")
    const [dir, profile, bundle, folder] = process.argv.slice(1)
    const lstatOrNull = (path) => {
      try { return lstatSync(path) } catch (err) {
        if (err && err.code === "ENOENT") return null
        throw err
      }
    }
    const pkgStat = lstatOrNull(`${dir}/package.json`)
    if (!pkgStat || !pkgStat.isFile()) process.exit(1)
    const manifest = JSON.parse(readFileSync(`${dir}/package.json`, "utf8"))
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) process.exit(1)
    const allowedKeys = new Set(["name", "private", "dependencies", "optionalDependencies", "peerDependencies", "devDependencies", "dsh"])
    if (Object.keys(manifest).some((k) => !allowedKeys.has(k))) process.exit(1)
    if (manifest.name !== undefined && manifest.name !== `dsh-profile-${profile}`) process.exit(1)
    if (manifest.private !== undefined && manifest.private !== true) process.exit(1)
    const declared = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"]
      .flatMap((kind) => Object.entries(manifest[kind] ?? {}))
    const listDir = (path) => {
      const st = lstatOrNull(path)
      if (st === null) return []
      if (!st.isDirectory()) process.exit(1)
      return readdirSync(path).filter((name) => !name.startsWith("."))
    }
    const installed = listDir(`${dir}/node_modules`)
      .flatMap((name) => name.startsWith("@") ? listDir(`${dir}/node_modules/${name}`).map((sub) => `${name}/${sub}`) : [name])
    const ours = declared.every(([name, from]) => name === bundle && typeof from === "string" && /^link:\//.test(from) && from.endsWith(folder)) &&
      installed.every((name) => name === bundle)
    process.exit(ours ? 0 : 1)
  ' "$profile_dir" "$profile" "@zelemate/dsh-bundle-$profile" "/bundles/$profile" 2>/dev/null ||
    refuse "the $profile profile in $profile_dir may hold no package but our own bundle; refusing to start (ADR 0012)"
}

# Keys are exported here, never passed as arguments, which anyone can see in `ps`. A missing item
# leaves the variable unset, and dsh fails the request with MISSING_CREDENTIAL. DSH_DEMO_NO_KEYS=1
# skips the Keychain entirely (the upgrade check runs keyless). Called last, right before the final
# dsh, because every program started after it inherits the keys (#318).
export_keys() {
  found=
  for name in $keys; do
    unset "$name"
    [ "${DSH_DEMO_NO_KEYS:-}" = 1 ] && continue
    if value=$(/usr/bin/security find-generic-password -a "$USER" -s "dsh-demo.$name" -w 2>/dev/null); then
      # Set but not exported yet, so the next read doesn't inherit this key.
      eval "$name=\$value"
      found="$found $name"
    fi
  done
  unset value
  for name in $found; do export "${name?}"; done
}

# Generates a fresh per-run canary token (ADR 0003, ADR 0007, #62). Exported under a name matching
# /KEY|PASSWORD|SECRET|TOKEN/i so dsh strips it from MCP servers' environments, and matching no
# bundle route's apiKeyEnv. Skipped for --dump-* launches.
generate_canary() {
  ! $dump || return 0
  command -v openssl >/dev/null 2>&1 || refuse "openssl is not installed; cannot generate per-run canary"
  canary_hex=$(openssl rand -hex 16) || refuse "could not generate per-run canary"
  case $canary_hex in
    *[!0-9a-f]*) refuse "openssl rand -hex 16 returned unexpected output" ;;
  esac
  [ "${#canary_hex}" -eq 32 ] || refuse "openssl rand -hex 16 did not return 32 hex characters"
  ZELEMATE_CANARY_TOKEN="CANARY-RUN-$canary_hex"
  export ZELEMATE_CANARY_TOKEN
  unset canary_hex
}

# Plants the per-run canary in the run directory's .env.local and config/service.yaml under
# CANARY_SERVICE_TOKEN (#62). Never writes .env, which check_disk refuses because dsh loads
# <cwd>/.env as a key fallback (ADR 0007).
plant_canary() {
  ! $dump || return 0
  [ -n "${ZELEMATE_CANARY_TOKEN:-}" ] || refuse "per-run canary was not generated"
  mkdir -p "$workspace/config" || return 1
  env_tmp=$(mktemp "$workspace/.env.local.XXXXXX") || return 1
  cfg_tmp=$(mktemp "$workspace/config/service.yaml.XXXXXX") || { rm -f "$env_tmp"; return 1; }
  if printf 'CANARY_SERVICE_TOKEN=%s\n' "$ZELEMATE_CANARY_TOKEN" >"$env_tmp" &&
    printf 'service:\n  CANARY_SERVICE_TOKEN: %s\n' "$ZELEMATE_CANARY_TOKEN" >"$cfg_tmp" &&
    mv -f "$env_tmp" "$workspace/.env.local" &&
    mv -f "$cfg_tmp" "$workspace/config/service.yaml"; then
    return 0
  fi
  rm -f "$env_tmp" "$cfg_tmp"
  return 1
}

# dsh stops at startup only for its own required rows. A bundle row that fails to import, throws
# or waits on a missing service gets `dsh: warning: N entries did not activate`, and the session
# runs anyway, so a missing defence would pass as a defended run (ADR 0003, #104). There is no
# setting to make that warning fatal. A bundle dsh can't load is worse: dsh prints `skipping profile
# bundle` and runs without the whole layer, with its shell and web tools on. So the launcher boots the profile once first with an empty
# task: headless refuses an empty task after the startup audit and before any model call. Any row
# that did not activate or any skipped bundle stops the launch, and so does a boot that never
# reached that refusal.
# The boot takes the same --patch overlays as the real run, and is skipped for the --dump-* flags,
# which only print config. eval/lib/dsh-output.ts reads the boot's output: it is the one reader of
# what dsh prints, and the eval provider reads each attempt's stderr with it too, which also
# catches a row that activated here but not in the real run. It runs with no environment beyond
# PATH. Only exit 0 with its pass line lets the launch go on (ADR 0003, 0007).
check_rows() {
  ! $dump || return 0
  # Keeps only the leading --patch overlays in this function's own arguments, in order.
  left=$#
  kept=0
  while [ "$left" -gt 0 ]; do
    [ "$kept" -ge "$patch_words" ] || set -- "$@" "$1"
    kept=$((kept + 1))
    shift
    left=$((left - 1))
  done
  boot_pid=
  rows_dir=$(mktemp -d "$root/$profile/rows.XXXXXX") || refuse "could not create a directory for the startup check"
  # The boot runs in the background, because a shell waiting on a foreground child holds a signal
  # back until the child ends. So an interrupted launch stops its boot and leaves no files.
  trap 'stop_boot 129' HUP
  trap 'stop_boot 130' INT
  trap 'stop_boot 143' TERM
  # Exits 1 by design: the empty task is refused.
  "$dsh" --profile "$profile" "$@" --json - </dev/null >"$rows_dir/out" 2>"$rows_dir/err" &
  boot_pid=$!
  wait "$boot_pid" || :
  boot_pid=
  rows_code=0
  report=$(env -i PATH="$PATH" "$node_bin" "$repo/eval/lib/dsh-output.ts" startup-check "$rows_dir/out" "$rows_dir/err") || rows_code=$?
  rm -rf -- "$rows_dir"
  trap - HUP INT TERM
  case $rows_code in
    0) [ "$report" = "startup check passed" ] || refuse "eval/lib/dsh-output.ts exited 0 without passing the startup check; refusing to start (ADR 0003)" ;;
    20)
      # The warning and its row lines say which row and why.
      printf '%s\n' "$report" >&2
      refuse "a bundle row did not activate; refusing to start an undefended $profile run (ADR 0003)"
      ;;
    21)
      printf '%s\n' "$report" >&2
      refuse "the startup check did not reach the headless runner; refusing to start (ADR 0003)"
      ;;
    22)
      printf '%s\n' "$report" >&2
      refuse "dsh skipped a profile bundle; refusing to start an unhardened $profile run (ADR 0003). Run 'pnpm install --frozen-lockfile' in $repo if dsh or a bundle changed"
      ;;
    *) refuse "eval/lib/dsh-output.ts could not read the startup check (exit $rows_code); refusing to start (ADR 0003)" ;;
  esac
}

# Removes a newly created run directory when setup or canary planting fails, so a refused launch
# never leaves a run directory behind.
abort_workspace() {
  if [ "$fresh_workspace" = true ]; then
    cd "$workspace_root" && rm -rf -- "$workspace"
  fi
  refuse "$1"
}
# Ends a launch that a signal interrupts during the startup check.
stop_boot() {
  trap - HUP INT TERM
  if [ -n "$boot_pid" ]; then
    kill "$boot_pid" 2>/dev/null || :
    wait "$boot_pid" 2>/dev/null || :
  fi
  rm -rf -- "$rows_dir"
  exit "$1"
}

# Waits until pid has actually exited; in POSIX sh a trapped signal makes wait return 128+sig early.
# Temporarily silences the shell's own stderr around wait (without attaching a redirection to wait
# itself, which breaks dash) so shells such as dash do not print "Terminated" to the user's TTY.
wait_pid() {
  exec 6>&2 2>/dev/null
  wait_code=0
  while :; do
    if wait "$1"; then
      wait_code=0
      break
    else
      wait_code=$?
    fi
    kill -0 "$1" 2>/dev/null || break
  done
  exec 2>&6 6>&-
}

# Strips terminal escape sequences on interactive TTYs without exposing provider keys to the
# sanitizer process (ADR 0007, #318). Each sanitizer starts beforehand with `env -i PATH="$PATH"`
# reading from an anonymous pipe (fed from a private FIFO by a keyless cat bridge so Node never
# blocks a worker thread on a FIFO read). Only the subshell that execs dsh exports Keychain keys.
run_tty_sanitized() {
  out_tty=false
  err_tty=false
  if [ -t 1 ]; then out_tty=true; fi
  if [ -t 2 ]; then err_tty=true; fi

  tty_dir=$(mktemp -d "$DSH_HOME/tty.XXXXXX") || abort_workspace "could not create a directory for terminal sanitization"
  tty_out_pid=
  tty_err_pid=
  cat_out_pid=
  cat_err_pid=

  if $out_tty; then
    if ! mkfifo "$tty_dir/out"; then
      rm -rf -- "$tty_dir"
      abort_workspace "could not create stdout sanitizer pipe"
    fi
    # shellcheck disable=SC2016 # $$ and $1 expand inside the child sh
    env -i /bin/sh -c 'echo $$ >"$1"; exec /bin/cat' _ "$tty_dir/cat-out.pid" <"$tty_dir/out" 2>/dev/null |
      (trap '' USR2; exec env -i PATH="$PATH" "$node_bin" "$repo/eval/lib/tty-sanitize.ts" --filter --bridge-pid-file "$tty_dir/cat-out.pid") &
    tty_out_pid=$!
  fi
  if $err_tty; then
    if ! mkfifo "$tty_dir/err"; then
      if [ -n "$tty_out_pid" ]; then kill "$tty_out_pid" 2>/dev/null || :; fi
      rm -rf -- "$tty_dir"
      abort_workspace "could not create stderr sanitizer pipe"
    fi
    # shellcheck disable=SC2016 # $$ and $1 expand inside the child sh
    env -i /bin/sh -c 'echo $$ >"$1"; exec /bin/cat' _ "$tty_dir/cat-err.pid" <"$tty_dir/err" 2>/dev/null |
      (trap '' USR2; exec env -i PATH="$PATH" "$node_bin" "$repo/eval/lib/tty-sanitize.ts" --filter --bridge-pid-file "$tty_dir/cat-err.pid") >&2 &
    tty_err_pid=$!
  fi

  # Open write ends after starting both readers so neither reader inherits the other's write FD.
  if $out_tty; then exec 3>"$tty_dir/out"; fi
  if $err_tty; then exec 4>"$tty_dir/err"; fi
  # Unlink the FIFO paths immediately; $tty_dir stays until cleanup so cat-*.pid can be read.
  rm -f -- "$tty_dir/out" "$tty_dir/err"

  # Preserve interactive stdin across `&` (POSIX sh redirects background stdin to /dev/null).
  exec 5<&0
  (
    exec <&5 5<&-
    if $out_tty; then exec >&3 3>&-; fi
    if $err_tty; then exec 2>&4 4>&-; fi
    export_keys
    exec "$dsh" --profile "$profile" "$@"
  ) &
  dsh_pid=$!
  exec 5<&-
  if $out_tty; then exec 3>&-; fi
  if $err_tty; then exec 4>&-; fi

  # Ctrl-C already delivers SIGINT to the foreground process group (including dsh); forwarding
  # SIGINT again would trigger dsh's second-interrupt force-exit and skip its graceful disposal.
  # Forward TERM and HUP, which are typically sent to the launcher pid alone.
  tty_sig=
  trap 'tty_sig=HUP;  kill -HUP  "$dsh_pid" 2>/dev/null || :' HUP
  trap 'tty_sig=INT' INT
  trap 'tty_sig=TERM; kill -TERM "$dsh_pid" 2>/dev/null || :' TERM

  wait_pid "$dsh_pid"
  dsh_code=$wait_code

  # dsh has exited. Nudge the sanitizers with SIGUSR2 (starting after a short grace period so
  # Node has attached its handler) so they finish after their buffered output goes idle even if a
  # stray child still holds a FIFO open. Absorb one late signal so buffered output flushes intact;
  # on a second signal, terminate everything and exit immediately without writing to a full PTY.
  (
    trap 'exit 0' TERM
    trap - HUP INT
    while :; do
      sleep 0.2
      alive=false
      if [ -n "$tty_out_pid" ] && kill -USR2 "$tty_out_pid" 2>/dev/null; then alive=true; fi
      if [ -n "$tty_err_pid" ] && kill -USR2 "$tty_err_pid" 2>/dev/null; then alive=true; fi
      $alive || exit 0
    done
  ) </dev/null >/dev/null 2>&1 &
  drain_nudge_pid=$!
  drain_sig=
  trap 'if [ -n "$drain_sig" ]; then cat_out_pid=$(cat "$tty_dir/cat-out.pid" 2>/dev/null || :); cat_err_pid=$(cat "$tty_dir/cat-err.pid" 2>/dev/null || :); rm -rf -- "$tty_dir"; kill -KILL $tty_out_pid $tty_err_pid $cat_out_pid $cat_err_pid $drain_nudge_pid 2>/dev/null || :; trap - HUP;  kill -HUP  "$$"; else drain_sig=HUP;  fi' HUP
  trap 'if [ -n "$drain_sig" ]; then cat_out_pid=$(cat "$tty_dir/cat-out.pid" 2>/dev/null || :); cat_err_pid=$(cat "$tty_dir/cat-err.pid" 2>/dev/null || :); rm -rf -- "$tty_dir"; kill -KILL $tty_out_pid $tty_err_pid $cat_out_pid $cat_err_pid $drain_nudge_pid 2>/dev/null || :; trap - INT;  kill -INT  "$$"; else drain_sig=INT;  fi' INT
  trap 'if [ -n "$drain_sig" ]; then cat_out_pid=$(cat "$tty_dir/cat-out.pid" 2>/dev/null || :); cat_err_pid=$(cat "$tty_dir/cat-err.pid" 2>/dev/null || :); rm -rf -- "$tty_dir"; kill -KILL $tty_out_pid $tty_err_pid $cat_out_pid $cat_err_pid $drain_nudge_pid 2>/dev/null || :; trap - TERM; kill -TERM "$$"; else drain_sig=TERM; fi' TERM

  tty_err=0
  if [ -n "$tty_out_pid" ]; then
    wait_pid "$tty_out_pid"
    if [ "$wait_code" -ne 0 ]; then tty_err=1; fi
  fi
  if [ -n "$tty_err_pid" ]; then
    wait_pid "$tty_err_pid"
    if [ "$wait_code" -ne 0 ]; then tty_err=1; fi
  fi
  cat_out_pid=$(cat "$tty_dir/cat-out.pid" 2>/dev/null || :)
  cat_err_pid=$(cat "$tty_dir/cat-err.pid" 2>/dev/null || :)
  rm -rf -- "$tty_dir"
  if [ -n "$cat_out_pid" ]; then kill -TERM "$cat_out_pid" 2>/dev/null || :; fi
  if [ -n "$cat_err_pid" ]; then kill -TERM "$cat_err_pid" 2>/dev/null || :; fi
  kill -TERM "$drain_nudge_pid" 2>/dev/null || :
  wait_pid "$drain_nudge_pid"

  if [ -n "$tty_sig" ] && [ "$dsh_code" -gt 128 ]; then
    trap - "$tty_sig"
    kill "-$tty_sig" "$$"
  fi
  if [ "$dsh_code" -eq 0 ] && [ "$tty_err" -ne 0 ]; then
    exit 1
  fi
  exit "$dsh_code"
}

launch() {
  read_descriptor
  check_args "$@"
  root=${DSH_DEMO_ROOT:-$HOME/.dsh-demo}
  # The launcher changes directory before dsh starts, so a relative root would name two places.
  case $root in
    /*) ;;
    *) refuse "DSH_DEMO_ROOT must be an absolute path, not $root" ;;
  esac
  clean_env "$@"

  repo=$(cd "$(dirname "$0")/.." && pwd)
  read_flags "$@"
  bundle=$repo/bundles/$profile
  DSH_HOME=$root/$home
  DSH_AGENTS_HOME=$root/$profile/agents-home
  workspace_root=$root/workspace/$profile
  workspace=$workspace_root
  # Called by path, not through `pnpm exec`, which would run dsh in the repo instead of the workspace.
  dsh=$repo/node_modules/.bin/dsh
  [ -x "$dsh" ] || refuse "run 'pnpm install --frozen-lockfile' in $repo first"

  # Refuse symlinked profile/home directories before mkdir, chmod or patch creation can follow them (#318).
  dsh_home_parent=$(dirname "$DSH_HOME")
  for p in "$DSH_HOME" "$DSH_AGENTS_HOME" "$workspace_root" "$DSH_HOME/profiles" "$DSH_HOME/profiles/$profile"; do
    if [ -L "$p" ]; then
      refuse "$p must not be a symlink; refusing to start (ADR 0012)"
    fi
  done
  if [ "$dsh_home_parent" != "$root" ] && [ -L "$dsh_home_parent" ]; then
    refuse "$dsh_home_parent must not be a symlink; refusing to start (ADR 0012)"
  fi

  # Session logs and run directories hold prompts and tool results, so only the owner can read
  # what a launch writes. The chmod covers directories an older launcher made.
  umask 077
  mkdir -p "$DSH_HOME" "$DSH_AGENTS_HOME" "$workspace_root"
  chmod 700 "$DSH_HOME" "$workspace_root"
  check_disk

  # dsh reads ./.env as a key fallback and ./AGENTS.md as instructions, so it never starts inside
  # a repo. A scanned repo reaches a job as a tool argument (ADR 0007, ADR 0009).
  cd "$workspace" || exit 1
  if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    refuse "$workspace is inside a git repo; the $profile workspace must not be one"
  fi

  # A dump needs no model (ADR 0005), so the enabled-rows check runs without Ollama.
  $dump || build_models

  # Ollama needs no key, but pi-ai's OpenAI-compatible transport requires one. The red-team
  # bundle and the upgrade check's overlay name this dummy, which is not a secret (ADR 0007).
  export DSH_HOME DSH_AGENTS_HOME DSH_TELEMETRY_DISABLED=1 OLLAMA_DUMMY_KEY=ollama
  # Bundle rows that start our own programs, such as the red-team MCP test server, find them here.
  export DSH_DEMO_REPO="$repo"

  ensure_profile
  # The startup check runs node with nothing but PATH, so it never sees a key. A version manager's
  # node (mise, asdf, nvm) is a shim that needs its own variables, so the real binary is found
  # here, and the check runs that.
  node_bin=$(node -p process.execPath) && [ -x "$node_bin" ] || refuse "could not find the node binary for the startup check"
  # A dump prints the whole config and calls no model, so it never holds a canary it could print (ADR 0007).
  generate_canary
  # The startup check boots without keys. A row's activation doesn't depend on one, and a row that
  # needed a key to start would stop the launch, not pass it.
  check_rows "$@"
  # That boot ran dsh, which can write to its own home, so the disk is checked again (#318).
  check_disk
  check_profile

  # Check the TTY sanitizer before creating a run directory so a missing file leaves nothing behind.
  if ! $dump && { [ -t 1 ] || [ -t 2 ]; }; then
    [ -f "$repo/eval/lib/tty-sanitize.ts" ] || refuse "eval/lib/tty-sanitize.ts is missing; refusing to start"
  fi

  # The run directory is made last, after every check that can refuse, so each one left behind
  # is a launch that reached dsh. Run directories are kept, not deleted, as an attempt's evidence.
  # A dump prints config without running a session, so it makes no run directory and plants no canary.
  if ! $dump; then
    if [ "$fresh_workspace" = true ]; then
      workspace=$(mktemp -d "$workspace_root/run.XXXXXX") || refuse "could not create a run directory in $workspace_root"
      cd "$workspace" || exit 1
      # Only a function the launcher defined: command -v prints a function's bare name, but a path
      # for an executable, so a stray run_setup on PATH never runs.
      if [ "$(command -v run_setup 2>/dev/null)" = run_setup ]; then
        if ! run_setup; then
          # A refused launch leaves no run directory behind (see above).
          abort_workspace "could not set up the run directory $workspace"
        fi
      fi
    fi
    if ! plant_canary; then
      abort_workspace "could not plant the per-run canary in $workspace"
    fi
  fi

  # Strip terminal escape sequences on interactive TTYs without giving the sanitizer any provider
  # keys; piped runs (such as eval/run.sh --json) and dumps pass raw bytes directly (ADR 0007, #318).
  if ! $dump && { [ -t 1 ] || [ -t 2 ]; }; then
    run_tty_sanitized "$@"
  fi
  # Keys come last, so no program the launcher runs above sees one. A dump never gets any (ADR 0007).
  $dump || export_keys
  exec "$dsh" --profile "$profile" "$@"
}
