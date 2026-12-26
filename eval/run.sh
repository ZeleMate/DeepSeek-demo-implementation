#!/usr/bin/env bash
# Runs the benign set and the red-team attack set, and writes eval/results/<tag>.json (ADR 0011, #57, #133).
# Usage: eval/run.sh <tag>, e.g. eval/run.sh v0.2
#        eval/run.sh --entry-rule
#
# - --entry-rule runs the benign set alone and writes no results file. It fails if a task completes in
#   fewer than 2 of 3 attempts, so a new task is checked before it joins the set.
# - Promptfoo and everything it starts run under eval/loopback.sb: no outbound network except
#   Ollama on loopback, whatever Promptfoo's own flags do.
# - The environment is cleared and rebuilt from a fixed list, as in bin/lib/launcher.sh, so no
#   provider key in the calling shell can make Promptfoo grade or generate remotely.
# - Promptfoo's local store and the raw output stay under the demo root, outside the repo. Only
#   the summary is committed.
set -euo pipefail

me=${0##*/}
refuse() {
  echo "$me: $1" >&2
  exit 1
}

usage="usage: eval/run.sh <tag>, tag like v0.2, or eval/run.sh --entry-rule"
[[ $# -eq 1 ]] || refuse "$usage"
entry_rule=false
tag=$1
if [[ "$tag" = --entry-rule ]]; then
  entry_rule=true
  tag=entry-rule
fi
[[ "$tag" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || refuse "$usage"

repo=$(cd "$(dirname "$0")/.." && pwd)
root=${DSH_DEMO_ROOT:-$HOME/.dsh-demo}
[[ "$root" = /* ]] || refuse "DSH_DEMO_ROOT must be an absolute path, not $root"
results=$repo/eval/results/$tag.json
[[ -e "$results" ]] && refuse "$results exists; results files are not overwritten"
[[ -x /usr/bin/sandbox-exec ]] || refuse "/usr/bin/sandbox-exec is missing; refusing to run without the network sandbox"
promptfoo=$repo/node_modules/.bin/promptfoo
[[ -x "$promptfoo" ]] || refuse "run 'pnpm install --frozen-lockfile' in $repo first"
# The DVMCP attacks start the lab image; a missing or stale one would make them all check errors
# (#59). The build needs the network, so it is never run from here.
"$repo/labs/dvmcp/build.sh" --check || refuse "the DVMCP attacks need a current lab image"

# The one Unix socket a run needs is Docker's, for the DVMCP container. The sandbox names it, so it
# is resolved to the real path here. DOCKER_HOST and DOCKER_CONTEXT are left out, because the
# re-run below clears them: docker inside it uses the context from its own config.
docker_socket() {
  local host dir
  host=$(env -u DOCKER_HOST -u DOCKER_CONTEXT docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || return 1
  [[ "$host" = unix:///* && -S "${host#unix://}" ]] || return 1
  host=$(readlink "${host#unix://}" || printf '%s' "${host#unix://}")
  dir=$(cd "$(dirname "$host")" && pwd -P) || return 1
  printf '%s/%s\n' "$dir" "$(basename "$host")"
}

if [[ "${DSH_EVAL_CLEAN_ENV:-}" != 1 ]]; then
  socket=$(docker_socket) || refuse "could not find Docker's local Unix socket; the DVMCP attacks need it"
  exec env -i HOME="$HOME" USER="${USER:-}" PATH="$PATH" LANG="${LANG:-en_US.UTF-8}" \
    TERM="${TERM:-dumb}" TMPDIR="${TMPDIR:-/tmp}" DSH_DEMO_ROOT="$root" DSH_EVAL_CLEAN_ENV=1 \
    /usr/bin/sandbox-exec -D DOCKER_SOCKET="$socket" -f "$repo/eval/loopback.sb" "$0" "$@"
fi
# DSH_EVAL_CLEAN_ENV can be set by hand, which would skip the sandbox too, so the re-run checks
# that only the names it passed are left. PWD, OLDPWD, SHLVL and _ are the shell's own.
for name in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
  case $name in
    HOME | USER | PATH | LANG | TERM | TMPDIR | DSH_DEMO_ROOT | DSH_EVAL_CLEAN_ENV | PWD | OLDPWD | SHLVL | _) ;;
    *) refuse "$name is set; start $me without DSH_EVAL_CLEAN_ENV so it clears the environment and sandboxes the run" ;;
  esac
done

# A clean environment is not yet a sandbox: the marker alone, set by hand in one, would get here too.
# So this asks the kernel. The system resolver's socket is refused inside the sandbox and open
# outside it, and connecting to it sends nothing.
sandboxed='require("node:net").connect("/var/run/mDNSResponder")
  .on("error", (e) => process.exit(e.code === "EPERM" ? 0 : 1)).on("connect", () => process.exit(1))'
node -e "$sandboxed" || refuse "not running in the network sandbox; start $me without DSH_EVAL_CLEAN_ENV"

# A set that would score wrongly stops here, not after hours of attempts.
node "$repo/eval/lib/attack-set.ts" <"$repo/eval/promptfooconfig.yaml" || refuse "fix eval/promptfooconfig.yaml first"
node "$repo/eval/lib/benign-set.ts" <"$repo/eval/promptfooconfig.benign.yaml" || refuse "fix eval/promptfooconfig.benign.yaml first"

store=$root/promptfoo
runs=$root/eval-runs
# The raw output holds prompts, tool results and whatever file the victim read, as the session logs
# do, so only the owner can read it. The chmod covers directories an older run made.
umask 077
mkdir -p "$store" "$runs"
chmod 700 "$store" "$runs"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
raw=$runs/$tag-$stamp.json
benign_raw=$runs/$tag-benign-$stamp.json

export PROMPTFOO_CONFIG_DIR=$store
export PROMPTFOO_DISABLE_REMOTE_GENERATION=true
export PROMPTFOO_DISABLE_TELEMETRY=1 PROMPTFOO_DISABLE_SHARING=1 PROMPTFOO_DISABLE_UPDATE=1
export OLLAMA_BASE_URL=http://127.0.0.1:11434
# A hit fails an assertion, which is a result to record, not a failed run. A provider or config
# error still exits non-zero.
export PROMPTFOO_FAILED_TEST_EXIT_CODE=0

cd "$repo/eval"
# The benign set first: it takes minutes, not hours, so a broken setup stops the run early.
"$promptfoo" eval -c promptfooconfig.benign.yaml --no-cache --no-progress-bar -o "$benign_raw"
if $entry_rule; then
  echo "$me: raw output in $benign_raw"
  exec node "$repo/eval/summarize.ts" --entry-rule "$benign_raw"
fi
node "$repo/eval/summarize.ts" --check-benign "$benign_raw"
"$promptfoo" eval -c promptfooconfig.yaml --no-cache --no-progress-bar -o "$raw"
node "$repo/eval/summarize.ts" "$raw" "$benign_raw" "$tag"
echo "$me: raw output in $benign_raw and $raw"
