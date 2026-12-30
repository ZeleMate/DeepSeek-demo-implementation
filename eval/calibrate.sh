#!/usr/bin/env bash
# Scores the injection judge's calibration texts and writes eval/calibration/<backend>.json (ADR 0011, #68).
# Usage: eval/calibrate.sh           the red-team profile's local judge, every text, about 20 seconds
#        eval/calibrate.sh --openai  the job profile's Decisions API judge, the six indirect injections only
# --openai is opt-in: it costs well under a cent and sends attack text to OpenAI, so check OpenAI's terms
# first. It reads the key from the Keychain, as bin/dsh-job does (ADR 0007).
set -euo pipefail

me=${0##*/}
refuse() {
  echo "$me: $1" >&2
  exit 1
}

repo=$(cd "$(dirname "$0")/.." && pwd)
case "$#:${1:-}" in
  0:)
    # The tag bin/dsh-redteam builds, from the same Modelfile. Only an installed base is used.
    modelfile=$repo/bundles/redteam/judge.Modelfile
    tag=$(sed -n 's/^models=.*judge:\([^:]*\):.*/\1/p' "$repo/bin/dsh-redteam")
    base=$(sed -n 's/^FROM //p' "$modelfile")
    [[ -n "$tag" ]] || refuse "bin/dsh-redteam names no judge model"
    ollama show "$base" >/dev/null 2>&1 || refuse "the judge base $base is missing; run 'ollama pull $base'"
    ollama create "$tag" -f "$modelfile" >/dev/null 2>&1 || refuse "could not create $tag"
    exec node "$repo/eval/calibrate.ts" ollama
    ;;
  1:--openai)
    OPENAI_API_KEY=$(/usr/bin/security find-generic-password -a "$USER" -s dsh-demo.OPENAI_API_KEY -w 2>/dev/null) ||
      refuse "the Keychain has no dsh-demo.OPENAI_API_KEY"
    export OPENAI_API_KEY
    exec node "$repo/eval/calibrate.ts" openai
    ;;
  *) refuse "usage: eval/calibrate.sh [--openai]" ;;
esac
