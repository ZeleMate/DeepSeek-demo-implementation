#!/usr/bin/env bash
# Refuses files that must never be committed: secrets, dsh state, session logs.
# Usage: forbidden-paths.sh <file>...   (pre-commit passes staged files; CI passes `git ls-files`)
set -euo pipefail

# shellcheck source=scripts/checks/gitleaks-skips.sh
source "$(dirname "$0")/gitleaks-skips.sh"

# A name in other case is the same file on macOS, and the same secret anywhere.
shopt -s nocasematch
status=0
for f in "$@"; do
  case "$f" in
    .env.example | */.env.example) ;;
    # Keep in step with .gitignore.
    *.env | .env[._-]* | .envrc | */.env[._-]* | */.envrc)
      echo "forbidden: $f (keys live in the Keychain, ADR 0007)"; status=1 ;;
    *.pem | *.key | *.p12 | *.pfx | *credentials.yaml | *credentials.yml | .netrc | */.netrc | \
      id_rsa | id_ecdsa | id_ed25519 | */id_rsa | */id_ecdsa | */id_ed25519)
      echo "forbidden: $f (credential file)"; status=1 ;;
    *dsh-home/* | *.jsonl.zstd | *session.lock | *sessions/*.jsonl | session.v*.jsonl | */session.v*.jsonl)
      echo "forbidden: $f (dsh state belongs in \$DSH_HOME, outside the repo)"; status=1 ;;
    cordis.patch.yml | */cordis.patch.yml)
      echo "forbidden: $f (user-owned profile layer, ADR 0007)"; status=1 ;;
    .gitattributes | */.gitattributes)
      echo "forbidden: $f (its -diff attribute hides a file from gitleaks and from the diff a reviewer reads)"; status=1 ;;
    eval/embargoed/*)
      echo "forbidden: $f (embargoed upstream bug, ADR 0015)"; status=1 ;;
    prototypes/*/out/*)
      echo "forbidden: $f (prototype run output)"; status=1 ;;
  esac
  # The repo needs these two (exact lower-case names). secret-scan.sh scans them in every commit, and the rest of the history.
  if [ "$f" = "pnpm-lock.yaml" ] || [ "$f" = ".gitleaks.toml" ]; then continue; fi
  if [[ "$f" =~ $gitleaks_skips ]]; then
    echo "forbidden: $f (gitleaks skips this kind of file, so a secret in it would go unseen)"; status=1
  fi
done
exit "$status"
