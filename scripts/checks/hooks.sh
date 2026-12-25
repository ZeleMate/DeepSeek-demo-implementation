#!/usr/bin/env bash
# Tests the git hooks offline: each must refuse what it is there for, and let ordinary input
# through. A stub stands in for gitleaks.
# Usage: hooks.sh
set -euo pipefail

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
  if grep -q PLANTED "$tmp/out"; then echo "FAIL: $1: the value was printed"; status=1; fi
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

# --- pre-push.sh, in a repo of its own. The stub reads the log gitleaks would read, and calls the
# word PLANTED a leak.
mkdir "$tmp/stubs"
cat >"$tmp/stubs/gitleaks" <<'EOF'
#!/usr/bin/env bash
for arg in "$@"; do
  case $arg in --log-opts=*) opts=${arg#--log-opts=} ;; esac
done
read -r -a range <<<"$opts"
[[ " $* " = *" --ignore-gitleaks-allow "* ]] || exit 1
log=$(git log -p -U0 "${range[@]}") || exit 1
if grep -q '^+.*PLANTED' <<<"$log"; then exit 1; fi
EOF
chmod +x "$tmp/stubs/gitleaks"
null=0000000000000000000000000000000000000000
work=$tmp/work
mail=t@users.noreply.github.com
# Hooks that set GIT_DIR must not point these commands at the real repo.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
g() {
  git -C "$work" -c user.name=t -c user.email="$mail" -c commit.gpgsign=false -c core.hooksPath="$tmp/no-hooks" "$@"
}
commit() { # file, content
  printf '%s\n' "$2" >"$work/$1"
  g add -A
  g commit -qm "$1"
}
push() { # pass|fail, label, the ref line git sends
  expect "$1" "pre-push, $2" env -C "$work" PATH="$tmp/stubs:$PATH" "$checks/pre-push.sh" <<<"$3"
}
git init -q -b main "$work"
commit a one
base=$(g rev-parse HEAD)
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
commit a PLANTED
push fail "a secret added while resolving a merge" "refs/heads/topic $(g rev-parse HEAD) refs/heads/topic $topic"
g switch -qc secret "$base"
commit c PLANTED
push fail "a secret in a commit" "refs/heads/secret $(g rev-parse HEAD) refs/heads/secret $base"
g switch -qc attributes "$base"
commit .gitattributes 'c -diff'
commit c PLANTED
push fail "a secret in a file .gitattributes hides from diffs" "refs/heads/attributes $(g rev-parse HEAD) refs/heads/attributes $base"
# Hidden in one commit and gone in the next, so nothing shows in the files as they are now. The direct
# run shows that hidden-content.sh itself refuses it, and not only the gitleaks stub.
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

[[ "$status" -eq 0 ]] && echo "hooks ok ($cases cases)"
exit "$status"
