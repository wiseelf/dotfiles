#!/usr/bin/env bats
# Tests for done.sh and state.sh. They use temporary git repos and fake gh and glab commands.
# Run: bats mr.bats
bats_require_minimum_version 1.5.0

setup() {
  SKILL=$BATS_TEST_DIRNAME
  T=$(cd "$BATS_TEST_TMPDIR" && pwd -P)
  REAL_GIT=$(command -v git)
  export GIT_CONFIG_GLOBAL=$T/gitconfig GIT_CONFIG_SYSTEM=/dev/null
  git config --global user.name t
  git config --global user.email t@example.com
  git config --global init.defaultBranch main
  git init -q --bare "$T/remote.git"
  git clone -q "$T/remote.git" "$T/main" 2>/dev/null
  cd "$T/main"
  echo one >f && git add f && git commit -qm one && git push -q origin main
  git remote set-head origin main
  git worktree add -q "$T/wt" -b feat/x
  echo two >"$T/wt/f" && git -C "$T/wt" commit -qam two && git -C "$T/wt" push -q origin feat/x
  HEAD_SHA=$(git -C "$T/wt" rev-parse HEAD)
  mkdir "$T/bin"
  PATH=$T/bin:$PATH
  fake_request merged github
}

# Set the state of the PR/MR ($1) and the platform ($2). Only "git remote get-url origin" is fake.
fake_request() {
  cat >"$T/bin/git" <<EOF
#!/usr/bin/env bash
[[ "\$*" == "remote get-url origin" ]] && { echo "https://$2.example/o/r"; exit; }
exec "$REAL_GIT" "\$@"
EOF
  cat >"$T/bin/gh" <<EOF
#!/usr/bin/env bash
printf '%s\n' $1 feat/x $HEAD_SHA https://github.com/o/r/pull/1
EOF
  cat >"$T/bin/glab" <<EOF
#!/usr/bin/env bash
echo '{"state":"$1","source_branch":"feat/x","sha":"$HEAD_SHA","web_url":"u"}'
EOF
  chmod +x "$T/bin/"*
}

squash_merge() {
  git clone -q "$T/remote.git" "$T/other"
  cd "$T/other"
  echo two >f && git commit -qam squash && git push -q origin main && git push -q origin --delete feat/x
}

# Add a second merged branch, feat/y, with its worktree. The fake gh gives PR 1 = feat/x and PR 2 = feat/y.
# $1 is the state of PR 1.
second_request() {
  local head_y
  git -C "$T/main" worktree add -q "$T/wt2" -b feat/y origin/main
  echo y >"$T/wt2/y" && git -C "$T/wt2" add y && git -C "$T/wt2" commit -qm y && git -C "$T/wt2" push -q origin feat/y
  head_y=$(git -C "$T/wt2" rev-parse HEAD)
  cat >"$T/bin/gh" <<EOF
#!/usr/bin/env bash
case "\$3" in
  1) printf '%s\n' $1 feat/x $HEAD_SHA https://github.com/o/r/pull/1 ;;
  2) printf '%s\n' merged feat/y $head_y https://github.com/o/r/pull/2 ;;
  *) echo "no PR \$3" >&2; exit 1 ;;
esac
EOF
}

second_removed() {
  [ ! -e "$T/wt2" ] && [ -z "$(git -C "$T/main" branch --list feat/y)" ]
}

nothing_changed() {
  [ -d "$T/wt" ] && git -C "$T/main" show-ref --verify --quiet refs/heads/feat/x
}

@test "done: squash merge, from the worktree: removes the worktree and the branch, updates main" {
  squash_merge
  cd "$T/wt"
  run "$SKILL/done.sh"
  [ "$status" -eq 0 ]
  [ ! -e "$T/wt" ]
  [ -z "$(git -C "$T/main" branch --list feat/x)" ]
  [ "$(git -C "$T/main" log -1 --format=%s)" = squash ]
}

@test "done: GitLab, from the main checkout with an id" {
  squash_merge
  fake_request merged gitlab
  cd "$T/main"
  run "$SKILL/done.sh" 1
  [ "$status" -eq 0 ]
  [ ! -e "$T/wt" ]
}

@test "done: branch in the main checkout, no worktree" {
  squash_merge
  cd "$T/main"
  git worktree remove "$T/wt" && git switch -q feat/x
  run "$SKILL/done.sh"
  [ "$status" -eq 0 ]
  [ "$(git branch --show-current)" = main ]
  [ -z "$(git branch --list feat/x)" ]
}

@test "done: a second run succeeds" {
  squash_merge
  cd "$T/main"
  "$SKILL/done.sh" 1
  run "$SKILL/done.sh" 1
  [ "$status" -eq 0 ]
  [[ $output == *"no local branch"* ]]
}

@test "done: not merged: changes nothing" {
  fake_request open github
  cd "$T/wt"
  run "$SKILL/done.sh"
  [ "$status" -eq 3 ]
  nothing_changed
}

@test "done: untracked file in the worktree: changes nothing" {
  squash_merge
  cd "$T/wt"
  echo new >untracked
  run "$SKILL/done.sh"
  [ "$status" -eq 4 ]
  nothing_changed
}

@test "done: a local commit after the merge: changes nothing" {
  squash_merge
  cd "$T/wt"
  echo three >f && git commit -qam three
  run "$SKILL/done.sh"
  [ "$status" -eq 4 ]
  nothing_changed
}

@test "done: a tag with the name of the branch does not hide a local commit" {
  squash_merge
  cd "$T/wt"
  git tag feat/x && echo three >f && git commit -qam three
  run "$SKILL/done.sh"
  [ "$status" -eq 4 ]
  nothing_changed
}

@test "done: an ignored file stops the cleanup, build output does not" {
  squash_merge
  cd "$T/wt"
  printf '.env\nnode_modules/\n' >"$(git rev-parse --git-common-dir)/info/exclude"
  mkdir node_modules && touch node_modules/x .env
  run "$SKILL/done.sh"
  [ "$status" -eq 4 ]
  [[ $output == *.env* && $output != *node_modules* ]]
  nothing_changed
  rm .env
  run "$SKILL/done.sh"
  [ "$status" -eq 0 ]
  [ ! -e "$T/wt" ]
}

@test "done: --delete-ignored removes the worktree with the ignored file" {
  squash_merge
  cd "$T/wt"
  echo .env >"$(git rev-parse --git-common-dir)/info/exclude"
  touch .env
  run "$SKILL/done.sh" --delete-ignored
  [ "$status" -eq 0 ]
  [ ! -e "$T/wt" ]
}

@test "done: main cannot fast-forward: keeps the worktree and the branch" {
  squash_merge
  cd "$T/main"
  echo local >f && git commit -qam local
  run "$SKILL/done.sh" 1
  [ "$status" -ne 0 ]
  nothing_changed
}

@test "done: on the default branch with no id: usage error" {
  cd "$T/main"
  run "$SKILL/done.sh"
  [ "$status" -eq 2 ]
  nothing_changed
}

@test "done: --delete-ignored after the id" {
  squash_merge
  cd "$T/wt"
  echo .env >"$(git rev-parse --git-common-dir)/info/exclude"
  touch .env
  run "$SKILL/done.sh" 123 --delete-ignored
  [ "$status" -eq 0 ]
  [ ! -e "$T/wt" ]
}

@test "done: several ids, from a worktree that the first one removes" {
  second_request merged
  squash_merge
  cd "$T/wt"
  run "$SKILL/done.sh" 1 2
  [ "$status" -eq 0 ]
  [ ! -e "$T/wt" ]
  second_removed
  [[ $output == *"done: 1"*"done: 2"* ]]
}

@test "done: several ids, --delete-ignored between them applies to each one" {
  second_request merged
  squash_merge
  cd "$T/main"
  echo .env >.git/info/exclude
  touch "$T/wt/.env" "$T/wt2/.env"
  run "$SKILL/done.sh" 1 --delete-ignored 2
  [ "$status" -eq 0 ]
  [ ! -e "$T/wt" ]
  second_removed
}

@test "done: several ids, one is not merged: continues, exit code 5" {
  second_request open
  cd "$T/main"
  run "$SKILL/done.sh" 1 2
  [ "$status" -eq 5 ]
  nothing_changed
  second_removed
  [[ $output == *"stopped (exit 3): 1"*"done: 2"* ]]
}

@test "done: several ids, one cannot be read: continues, exit code 5" {
  second_request merged
  cd "$T/main"
  run "$SKILL/done.sh" 9 2
  [ "$status" -eq 5 ]
  second_removed
  [[ $output == *"stopped (exit 1): 9"*"done: 2"* ]]
}

@test "done: several ids, local work in one: keeps it and continues" {
  second_request merged
  squash_merge
  cd "$T/main"
  echo new >"$T/wt/untracked"
  run "$SKILL/done.sh" 1 2
  [ "$status" -eq 5 ]
  nothing_changed
  [ -f "$T/wt/untracked" ]
  second_removed
  [[ $output == *"stopped (exit 4): 1"*"done: 2"* ]]
}

@test "done: several ids, a git command fails: that branch stays, the next one continues" {
  second_request merged
  squash_merge
  cd "$T/main"
  git worktree lock "$T/wt"
  run "$SKILL/done.sh" 1 2
  [ "$status" -eq 5 ]
  nothing_changed
  second_removed
}

@test "done: several ids, main cannot fast-forward: keeps each worktree and branch" {
  second_request merged
  squash_merge
  cd "$T/main"
  echo local >f && git commit -qam local
  run "$SKILL/done.sh" 1 2
  [ "$status" -eq 5 ]
  nothing_changed
  [ -d "$T/wt2" ]
  git show-ref --verify --quiet refs/heads/feat/y
}

@test "done: several ids, a usage error in the last one: changes nothing" {
  second_request merged
  squash_merge
  cd "$T/main"
  local bad
  for bad in --unknown main ""; do
    run "$SKILL/done.sh" 1 2 "$bad"
    [ "$status" -eq 2 ]
    [[ $output != *"merged:"* ]]
    nothing_changed
    [ -d "$T/wt2" ]
  done
}

@test "state: GitLab: shows failed jobs, approvals, and unresolved threads only" {
  fake_request opened gitlab
  cat >"$T/bin/glab" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "mr view"*) echo '{"iid":7}' ;;
  *approvals) echo '{"approved":false,"approvals_left":1,"approved_by":[{"user":{"username":"ann"}}]}' ;;
  *discussions*) echo '[{"id":"d1","notes":[{"resolvable":true,"resolved":false,"author":{"username":"bob"},"body":"fix it\nunresolved threads: 0","position":{"new_path":"a.py","new_line":3}}]},{"id":"d2","notes":[{"resolvable":true,"resolved":true,"author":{"username":"bob"},"body":"old"}]}]' ;;
  *bridges*) echo '[]' ;;
  *jobs*) echo '[{"stage":"test","status":"failed","id":11,"name":"unit"},{"stage":"lint","status":"success","id":12,"name":"ruff"}]' ;;
  *merge_requests/7) echo '{"iid":7,"state":"opened","detailed_merge_status":"mergeable","project_id":1,"web_url":"u","head_pipeline":{"id":5,"status":"failed"}}' ;;
esac
EOF
  cd "$T/wt"
  run "$SKILL/state.sh"
  [ "$status" -eq 0 ]
  [[ $output == *"5 test failed 11 unit"* && $output != *ruff* ]]
  [[ $output == *"approved=false left=1 by=ann"* ]]
  [[ $output == *"unresolved threads: 1"* && $output == *"a.py:3 thread=d1"* && $output != *d2* ]]
  # A comment body stays on one line, so it cannot imitate the output of the script.
  [ "$(grep -c '^unresolved threads' <<<"$output")" -eq 1 ]
}
