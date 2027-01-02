#!/usr/bin/env bash
# Tests the git hooks offline: each must refuse what it is there for, and let ordinary input
# through. The secrets are synthetic, in throwaway repos, and gitleaks is the real one.
# Usage: hooks.sh
set -euo pipefail

# Hooks set GIT_DIR/GIT_COMMON_DIR/GIT_WORK_TREE/etc.; clear every local git env var before any git call.
while IFS= read -r v; do unset "$v"; done < <(git rev-parse --local-env-vars)

repo=$(cd "$(dirname "$0")/../.." && pwd)
checks=$repo/scripts/checks
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

status=0
cases=0
# Expects a command to pass or fail. stdin goes to the command.
expect() { # pass|fail, label, command...
  local want=$1 label=$2 got=pass
  shift 2
  cases=$((cases + 1))
  "$@" >"$tmp/out" 2>&1 || got=fail
  if [[ "$got" != "$want" ]]; then
    echo "FAIL: $label: expected $want, got $got"
    sed 's/^/  /' "$tmp/out"
    status=1
  fi
}

# Expects that the last command didn't print the planted value: CI logs are public.
no_value() { # label
  cases=$((cases + 1))
  if grep -qE 'PLANTED|ghp_' "$tmp/out"; then echo "FAIL: $1: the value was printed"; status=1; fi
}

# --- forbidden-paths.sh, and .gitignore, which must cover the same names.
for path in .env .ENV a/.env prod.env a/prod.env .env.local .env-old .env_x .envrc a/key.pem x.key x.p12 x.pfx \
  .netrc a/.netrc id_rsa a/id_ed25519 credentials.yaml aws-credentials.yml a/.credentials.yaml a/sessions/w/s.jsonl \
  a/session.v4.jsonl session.v4.jsonl a/session.lock dsh-home/x cordis.patch.yml \
  eval/embargoed/x.json prototypes/p/out/x; do
  expect fail "forbidden-paths, $path" "$checks/forbidden-paths.sh" ok.txt "$path" </dev/null
  # Git ignores case only where the file system does, so it is asked about the lower-case name.
  lower=$(tr '[:upper:]' '[:lower:]' <<<"$path")
  expect pass ".gitignore, $path" git -C "$repo" check-ignore -q --no-index "$lower" </dev/null
done
# Refused, but not ignored: git must show a .gitattributes, or it would apply unseen.
for path in .gitattributes a/.gitattributes; do
  expect fail "forbidden-paths, $path" "$checks/forbidden-paths.sh" ok.txt "$path" </dev/null
done
# Refused because gitleaks never looks at them, or wrong case for exact root exemptions.
for path in logo.svg a/LOGO.SVG a.pdf a.xlsx font.woff2 package-lock.json a/pnpm-lock.yaml PNPM-LOCK.YAML go.sum yarn.lock \
  a/node_modules/x.js a/.gitleaks.toml .GITLEAKS.TOML gitleaks.toml vendor/github.com/x/y.go web/jquery-3.min.js \
  venv/lib/x.py lib/python3.13/x.py a/x-1.2.dist-info/METADATA; do
  expect fail "forbidden-paths, $path" "$checks/forbidden-paths.sh" ok.txt "$path" </dev/null
done
for path in pnpm-lock.yaml .gitleaks.toml .copier/uv.lock eval/lib/labs.ts labs/dvmcp/serve.py \
  scripts/bootstrap-github.sh vendor/readme.md docs/svg.md go.md; do
  expect pass "forbidden-paths, $path" "$checks/forbidden-paths.sh" "$path" </dev/null
done
for path in .env.example a/.env.example src/environment.ts eval/results/v0.2.json docs/keys.md \
  scripts/upgrade-check/resume/0.2.2-rc.2/session-1.v4.jsonl bundles/job/bundle.patch.yml; do
  expect pass "forbidden-paths, $path" "$checks/forbidden-paths.sh" "$path" </dev/null
done

# --- forbidden-patterns.sh, one line at a time.
pattern() { # pass|fail, line
  printf '%s\n' "$2" >"$tmp/line.sh"
  expect "$1" "forbidden-patterns, $2" "$checks/forbidden-patterns.sh" "$tmp/line.sh" </dev/null
}
for runner in npx pnpx pnx bunx 'bun x' 'pnpm dlx' 'yarn dlx' 'npm exec' 'npm x'; do
  pattern fail "$runner @deepseek-ai/dsh --version"
done
pattern fail 'npm i -g @deepseek-ai/dsh'
pattern fail 'npm install --global @deepseek-ai/dsh@latest'
pattern fail 'pnpm add -g "@deepseek-ai/dsh"'
pattern fail 'pnpm -g add @deepseek-ai/dsh'
pattern fail 'npm i @deepseek-ai/dsh@latest -g'
pattern fail 'npm install --location=global @deepseek-ai/dsh'
pattern fail 'yarn global add @deepseek-ai/dsh'
pattern fail 'dsh profile --from-default-profile job'
pattern fail 'env OPENROUTER_API_KEY=x dsh'
pattern fail 'env -i PATH=/bin my_token=x dsh'
pattern fail 'env my_token=PLANTED dsh'
no_value "forbidden-patterns, a key"
pattern pass 'pnpm exec dsh --version'
pattern pass 'pnpm add -D @deepseek-ai/dsh@0.2.2-rc.3'
pattern pass 'npm i -g pnpm # and then dsh, @deepseek-ai/dsh'
pattern pass 'npx @deepseek-ai/dsh-other'
pattern pass 'env -i HOME=/h dsh'

# --- file-hygiene.sh
hygiene() { # pass|fail, label, printf format
  # shellcheck disable=SC2059 # the format is the content, with its escapes
  printf "$3" >"$tmp/content"
  expect "$1" "file-hygiene, $2" "$checks/file-hygiene.sh" "$tmp/content" </dev/null
}
hygiene pass "plain text" 'árvíz\n'
hygiene pass "an empty file" ''
hygiene fail "a conflict marker" '<<<<<<< HEAD\n'
hygiene fail "a NUL byte" 'key = 1 //\0\n'
allow_comment='gitleaks'':allow' # split, so this line isn't one
hygiene fail "gitleaks' inline allow comment" "key = PLANTED # $allow_comment\\n"
no_value "file-hygiene, an allow comment"

# --- commit-message.sh
message() { # pass|fail, subject
  printf '%s\n' "$2" >"$tmp/message"
  expect "$1" "commit-message, $2" "$checks/commit-message.sh" "$tmp/message" </dev/null
}
message pass 'fix(eval): judge only finished attempts'
message pass 'feat!: drop a flag'
message pass 'Merge branch main'
message fail 'Fixed a bug'
message fail 'fix:no space'

# --- pre-push.sh, in a repo of its own. The token is made up, and split so this file holds none.
planted="token = ghp""_PLANTED7rK2mXq9Wb4TzN8vLc3HdY6sJf1Ga"
null=0000000000000000000000000000000000000000
work=$tmp/work
mail=t@users.noreply.github.com
g() {
  git -C "$work" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false -c core.hooksPath="$tmp/no-hooks" "$@"
}
commit() { # file, content
  printf '%s\n' "$2" >"$work/$1"
  g add -A
  g commit -qm "$1"
}
push() { # pass|fail, label, the ref line git sends
  expect "$1" "pre-push, $2" env -C "$work" "$checks/pre-push.sh" <<<"$3"
}
git init -q -b main "$work"
git -C "$work" config log.diffMerges off # a user's own setting must not hide a merge from the checks
git -C "$work" config color.ui always
git -C "$work" config log.showRoot false
commit a one
base=$(g rev-parse HEAD)
# Pushing a tag pointing directly to a blob (not a commit) must fail closed.
blob_sha=$(printf '%s\n' "$planted" | git -C "$work" hash-object -w --stdin)
push fail "a tag pointing to a blob" "refs/tags/blobtag $blob_sha refs/tags/blobtag $null"
# A shallow clone must fail closed in secret-scan.sh.
shallow=$tmp/shallow
git clone -q --depth=1 "file://$work" "$shallow"
expect fail "secret-scan, a shallow clone" env -C "$shallow" "$checks/secret-scan.sh" HEAD </dev/null
# .git/info/attributes with -diff must not blind secret-scan.sh.
attr_repo=$tmp/attr-repo
git init -q -b main "$attr_repo"
printf '* -diff\n' >>"$attr_repo/.git/info/attributes"
printf '%s\n' "$planted" >"$attr_repo/secret.txt"
git -C "$attr_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false add -A
git -C "$attr_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false commit -qm secret
expect fail "secret-scan, .git/info/attributes -diff" env -C "$attr_repo" "$checks/secret-scan.sh" HEAD </dev/null
no_value "secret-scan, .git/info/attributes -diff"
# log.showRoot=false must not hide secrets, skipped-file secrets, or inline allow comments in a root commit.
root_secret=$tmp/root-secret
git init -q -b main "$root_secret"
git -C "$root_secret" config log.showRoot false
printf '%s\n' "$planted" >"$root_secret/secret.txt"
git -C "$root_secret" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false add -A
git -C "$root_secret" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false commit -qm root-secret
expect fail "secret-scan, root commit under log.showRoot=false" env -C "$root_secret" "$checks/secret-scan.sh" HEAD </dev/null
no_value "secret-scan, root commit under log.showRoot=false"
root_lock=$tmp/root-lock
git init -q -b main "$root_lock"
git -C "$root_lock" config log.showRoot false
printf '%s\n' "$planted" >"$root_lock/pnpm-lock.yaml"
git -C "$root_lock" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false add -A
git -C "$root_lock" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false commit -qm root-lock
expect fail "secret-scan, root-commit lockfile under log.showRoot=false" env -C "$root_lock" "$checks/secret-scan.sh" HEAD </dev/null
no_value "secret-scan, root-commit lockfile under log.showRoot=false"
root_allow=$tmp/root-allow
git init -q -b main "$root_allow"
git -C "$root_allow" config log.showRoot false
printf 'x # gitleaks:%s\n' "allow" >"$root_allow/a.txt"
git -C "$root_allow" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false add -A
git -C "$root_allow" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false commit -qm root-allow
expect fail "hidden-content, root commit under log.showRoot=false" env -C "$root_allow" "$checks/hidden-content.sh" HEAD </dev/null
# A local diff textconv driver must not mask secrets from secret-scan.sh.
tc_repo=$tmp/textconv-repo
git init -q -b main "$tc_repo"
printf '*.txt diff=hide\n' >>"$tc_repo/.git/info/attributes"
git -C "$tc_repo" config diff.hide.textconv "printf clean"
printf '%s\n' "$planted" >"$tc_repo/secret.txt"
git -C "$tc_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false add -A
git -C "$tc_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false commit -qm textconv-secret
expect fail "secret-scan, local diff textconv driver" env -C "$tc_repo" "$checks/secret-scan.sh" HEAD </dev/null
no_value "secret-scan, local diff textconv driver"
# A local git replace ref must not hide a commit containing a secret.
rep_repo=$tmp/replace-repo
git init -q -b main "$rep_repo"
printf 'clean\n' >"$rep_repo/a.txt"
git -C "$rep_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false add -A
git -C "$rep_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false commit -qm clean
clean_sha=$(git -C "$rep_repo" rev-parse HEAD)
printf '%s\n' "$planted" >"$rep_repo/a.txt"
git -C "$rep_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false add -A
git -C "$rep_repo" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false commit -qm secret
bad_sha=$(git -C "$rep_repo" rev-parse HEAD)
git -C "$rep_repo" replace "$bad_sha" "$clean_sha"
expect fail "secret-scan, git replace ref hiding a secret" env -C "$rep_repo" "$checks/secret-scan.sh" HEAD </dev/null
no_value "secret-scan, git replace ref hiding a secret"
g switch -qc topic
commit b two
commit a topic
topic=$(g rev-parse HEAD)
push pass "a clean branch" "refs/heads/topic $topic refs/heads/topic $base"
push pass "a clean new branch" "refs/heads/topic $topic refs/heads/topic $null"
push fail "a push to main" "refs/heads/topic $topic refs/heads/main $base"
push pass "a branch deletion, which has nothing to scan" "(delete) $null refs/heads/topic $base"
g switch -q main
commit a main
g switch -q topic
if g merge main >/dev/null 2>&1; then echo "FAIL: the test merge did not conflict"; status=1; fi
commit a "$planted"
push fail "a secret added while resolving a merge" "refs/heads/topic $(g rev-parse HEAD) refs/heads/topic $topic"
no_value "pre-push, a merge"
# Merges of three parents, which git can't re-merge. Each adds one file that no parent has.
octopus() { # label, file, printf format
  g switch -qC octopus "$base"
  # shellcheck disable=SC2059 # the format is the content, with its escapes
  printf "$3" >"$work/$2"
  g add -A
  merge=$(g commit-tree "$(g write-tree)" -p "$topic" -p "$base" -p main -m octopus)
  g reset -q --hard
}
octopus "a clean file" new 'three\n'
push pass "a clean merge of three parents" "refs/heads/octopus $merge refs/heads/octopus $null"
octopus "a secret" new "$planted\\n"
push fail "a secret added by a merge of three parents" "refs/heads/octopus $merge refs/heads/octopus $null"
no_value "pre-push, a merge of three parents"
octopus "a NUL byte" new 'three\0\n'
expect fail "hidden-content, a NUL byte added by a merge of three parents" env -C "$work" "$checks/hidden-content.sh" "$merge" </dev/null
g switch -qc secret "$base"
commit c "$planted"
push fail "a secret in a commit" "refs/heads/secret $(g rev-parse HEAD) refs/heads/secret $base"
g switch -qc attributes "$base"
commit .gitattributes 'c -diff'
commit c "$planted"
push fail "a secret in a file .gitattributes hides from diffs" "refs/heads/attributes $(g rev-parse HEAD) refs/heads/attributes $base"
# In a file gitleaks skips by path, alone, added by a merge, and behind a PDF's first bytes.
for file in pnpm-lock.yaml logo.svg 'a"b.svg'; do
  g switch -qC skipped "$base"
  commit "$file" clean
  push pass "$file without a secret" "refs/heads/skipped $(g rev-parse HEAD) refs/heads/skipped $base"
  commit "$file" "$planted"
  g rm -q "$file"
  g commit -qm remove
  push fail "a secret in $file, removed again" "refs/heads/skipped $(g rev-parse HEAD) refs/heads/skipped $base"
  no_value "pre-push, $file"
done
g switch -qC skipped "$base"
commit a.pdf "%PDF-1.7 $planted"
push fail "a secret in a text file that starts like a PDF" "refs/heads/skipped $(g rev-parse HEAD) refs/heads/skipped $base"
octopus "a secret in a lockfile" pnpm-lock.yaml "$planted\\n"
push fail "a secret in a lockfile, added by a merge" "refs/heads/octopus $merge refs/heads/octopus $null"
expect fail "secret-scan, a range git can't read" env -C "$work" "$checks/secret-scan.sh" nosuch </dev/null
expect fail "secret-scan, no range" "$checks/secret-scan.sh" </dev/null
# Hidden in one commit and gone in the next, so nothing shows in the files as they are now. The direct
# run shows that hidden-content.sh itself refuses it, and not only gitleaks.
hidden() { # label, file, printf format
  g switch -qc "hidden-$2" "$base"
  # shellcheck disable=SC2059 # the format is the content, with its escapes
  printf "$3" >"$work/$2"
  g add -A
  g commit -qm add
  g rm -q "$2"
  g commit -qm remove
  local head; head=$(g rev-parse HEAD)
  push fail "$1, removed again" "refs/heads/hidden $head refs/heads/hidden $base"
  expect fail "hidden-content, $1, removed again" env -C "$work" "$checks/hidden-content.sh" HEAD </dev/null
  no_value "hidden-content, $1"
}
hidden "a NUL byte" nul 'key = PLANTED\0\n'
hidden "an inline allow comment" comment "key = PLANTED # $allow_comment\\n"
hidden "a .gitattributes" .gitattributes 'x -diff\n'
expect pass "hidden-content, a clean history" env -C "$work" "$checks/hidden-content.sh" "$topic" </dev/null
expect fail "hidden-content, a range git can't read" env -C "$work" "$checks/hidden-content.sh" nosuch </dev/null
expect fail "hidden-content, no range" "$checks/hidden-content.sh" </dev/null
g switch -qc private "$base"
mail=someone@example.com
commit d three
push fail "a commit by a private address" "refs/heads/private $(g rev-parse HEAD) refs/heads/private $base"

# --- .pre-commit-config.yaml: pip installs every Python hook, and what it builds with, after a week's wait.
# shellcheck disable=SC2016 # awk's fields, not the shell's
expect pass "pre-commit-config, each Python hook has the cooldown" awk '
  function done() { if (hook != "" && hook !~ /^(gitleaks|actionlint)$/ && !cooled) { print hook " has no cooldown"; bad = 1 } }
  /^ *- id: / { done(); hook = $3; cooled = 0 }
  /additional_dependencies: .*(--uploaded-prior-to=P7D|\*cooldown)/ { cooled = 1 }
  END { done(); exit bad }' "$repo/.pre-commit-config.yaml" </dev/null

[[ "$status" -eq 0 ]] && echo "hooks ok ($cases cases)"
exit "$status"
