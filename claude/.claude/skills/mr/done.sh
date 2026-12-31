#!/usr/bin/env bash
# Clean up after each merged PR/MR: update the default branch, then remove the worktree and the local branch.
# Usage: done.sh [--delete-ignored] [id|url ...]   (default: the PR/MR of the current branch)
# All PRs/MRs must be in the repo of the current directory. The flag can be in each position.
# It changes nothing if the PR/MR is not merged, if the worktree has changes or ignored files
# that are not build output, or if the local branch has commits that are not in the PR/MR.
# --delete-ignored: delete the ignored files (for example .env) with the worktree of each PR/MR.
# If one of several PRs/MRs stops, the script continues with the next one and prints all results at the end.
# Exit codes: 1 error, 2 usage (nothing changed), 3 not merged, 4 local work can be lost,
# 5 one or more of several PRs/MRs stopped (the results show the exit code of each one).
set -euo pipefail

readonly BUILD_OUTPUT='(^|/)(node_modules|\.venv|venv|__pycache__|\.terraform|\.[a-z]+_cache|dist|build|target|\.DS_Store)(/|$)'

die() {
  local code=$1
  shift
  echo "STOP: $*" >&2
  exit "$code"
}

# Print: state, source branch, head commit, URL (one per line).
read_request() {
  local target=$1
  if [[ $(git remote get-url origin) == *github* ]]; then
    gh pr view "$target" --json state,headRefName,headRefOid,url \
      --jq '(.state | ascii_downcase), .headRefName, .headRefOid, .url'
  else
    glab mr view "$target" -F json | jq -r '.state, .source_branch, .sha, .web_url'
  fi
}

# Print the path of the worktree that has branch $1 checked out.
worktree_of() {
  git worktree list --porcelain | awk -v ref="refs/heads/$1" '
    /^worktree / { path = substr($0, 10) }
    $1 == "branch" && $2 == ref { print path }'
}

# Stop if the worktree $1 has ignored files that are not build output. Git deletes them with no warning.
check_ignored_files() {
  local ignored
  ignored=$(git -C "$1" status --porcelain --ignored | sed -n 's/^!! //p' | grep -Ev "$BUILD_OUTPUT" || true)
  [[ -z $ignored ]] && return
  echo "$ignored" >&2
  die 4 "$1 has ignored files. Keep them, or use --delete-ignored"
}

# Stop if the removal of branch $1 (PR/MR head $2, default branch $3, worktree $4) can lose work.
# Use full ref names: a tag can have the same name as the branch.
check_local_work() {
  local branch=refs/heads/$1 head=$2 default_branch=refs/remotes/origin/$3 worktree=$4
  if [[ -n $worktree && -n $(git -C "$worktree" status --porcelain) ]]; then
    git -C "$worktree" status --short >&2
    die 4 "$worktree has changes that are not committed"
  fi
  # After a squash merge, git cannot see the merge. Compare the branch with the head of the PR/MR.
  if ! git merge-base --is-ancestor "$branch" "$head" 2>/dev/null &&
    ! git merge-base --is-ancestor "$branch" "$default_branch"; then
    die 4 "the local branch $1 has commits that are not in the PR/MR"
  fi
}

# Clean up after the PR/MR $1. $2 is the main checkout, $3 is the default branch.
# If $4 is not empty, delete the ignored files.
# Do not call it in an "if", "&&", or "||" context: there, bash ignores "set -e".
clean_up() {
  local target=$1 main_dir=$2 default_branch=$3 delete_ignored=$4
  local request state branch head url
  request=$(read_request "$target") || die 1 "cannot read the PR/MR $target"
  { read -r state; read -r branch; read -r head; read -r url; } <<<"$request"
  [[ $state == merged ]] || die 3 "the PR/MR is not merged (state: $state) $url"
  [[ $branch != "$default_branch" ]] || die 1 "the source branch is the default branch"
  echo "merged: $url"

  git fetch --quiet --prune origin

  local worktree="" has_branch=""
  if git show-ref --verify --quiet "refs/heads/$branch"; then
    has_branch=1
    worktree=$(worktree_of "$branch")
    check_local_work "$branch" "$head" "$default_branch" "$worktree"
    if [[ -n $worktree && $worktree != "$main_dir" && -z $delete_ignored ]]; then
      check_ignored_files "$worktree"
    fi
  fi

  cd "$main_dir"
  git switch --quiet "$default_branch"
  git pull --quiet --ff-only
  echo "updated: $main_dir $(git log -1 --format='%h %s')"

  if [[ -n $worktree && $worktree != "$main_dir" ]]; then
    git worktree remove "$worktree"
    echo "removed worktree: $worktree (if your shell is there, run: cd $main_dir)"
  fi
  if [[ -n $has_branch ]]; then
    git branch -D "$branch"
  else
    echo "no local branch: $branch"
  fi
  if git show-ref --verify --quiet "refs/remotes/origin/$branch"; then
    echo "note: the remote branch origin/$branch still exists"
  fi
  if [[ -n $(git status --porcelain) ]]; then
    echo "note: the main checkout has local changes:"
    git status --short
  fi
  echo "worktrees:"
  git worktree list
}

# Clean up after each PR/MR in $4 and the arguments after it. $1 to $3 are the arguments 2 to 4 of clean_up.
clean_up_each() {
  local main_dir=$1 default_branch=$2 delete_ignored=$3
  shift 3
  local target code results="" exit_code=0
  # The cleanup can remove the current directory.
  cd "$main_dir"
  for target in "$@"; do
    echo "== $target"
    # The subshell stops at the first error. "set +e" lets only the loop continue.
    set +e
    (
      set -e
      clean_up "$target" "$main_dir" "$default_branch" "$delete_ignored"
    )
    code=$?
    set -e
    if [[ $code -eq 0 ]]; then
      results+="done: $target"$'\n'
    else
      results+="stopped (exit $code): $target"$'\n'
      exit_code=5
    fi
  done
  printf '== results\n%s' "$results"
  return "$exit_code"
}

main() {
  local delete_ignored="" arg
  local -a targets=()
  for arg in "$@"; do
    case $arg in
      --delete-ignored) delete_ignored=1 ;;
      -*) echo "Usage: $0 [--delete-ignored] [id|url ...]" >&2; exit 2 ;;
      *) targets+=("$arg") ;;
    esac
  done

  local main_dir default_branch target
  main_dir=$(git worktree list --porcelain | sed -n '1s/^worktree //p')
  default_branch=$(git symbolic-ref --short refs/remotes/origin/HEAD)
  default_branch=${default_branch#origin/}
  if [[ ${#targets[@]} -le 1 ]]; then
    targets=("${targets[0]:-$(git branch --show-current)}")
  fi
  # Examine all targets before the first cleanup.
  for target in "${targets[@]}"; do
    [[ -n $target && $target != "$default_branch" ]] || die 2 "give the id or the URL of the PR/MR"
  done

  if [[ ${#targets[@]} -eq 1 ]]; then
    clean_up "${targets[0]}" "$main_dir" "$default_branch" "$delete_ignored"
  else
    clean_up_each "$main_dir" "$default_branch" "$delete_ignored" "${targets[@]}"
  fi
}

main "$@"
