#!/usr/bin/env bash
# Runs SAFE_RM_SCRIPT from hooks/blast-radius.mjs with bash in a scratch repo.
# "claude plugin test" cannot start a process, so this file is separate.
# Usage: bash tests/safe-rm.test.sh
set -euo pipefail

mod_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
root=$(cd -- "$(mktemp -d)" && pwd -P)
in_tmp=$(mktemp -d /tmp/safe-rm-test.XXXXXX)
trap 'chmod -R u+rwx "$root"; rm -rf "$root" "$in_tmp"' EXIT
case "$root" in /tmp/*|/private/tmp/*) echo "STOP: set TMPDIR to a folder outside /tmp. The script allows each path in /tmp." >&2; exit 2;; esac

# The script is a template literal: take its lines, then remove one level of backslashes.
safe_rm=$root/safe-rm.sh
awk '/^export const SAFE_RM_SCRIPT = `$/ { on = 1; next } on && /^`;$/ { exit } on' "$mod_dir/hooks/blast-radius.mjs" > "$safe_rm.js"
if grep -nE '(^|[^\])\$\{' "$safe_rm.js"; then echo 'STOP: a ${ in SAFE_RM_SCRIPT has no backslash, so JavaScript reads it' >&2; exit 2; fi
sed 's/\\\(.\)/\1/g' "$safe_rm.js" > "$safe_rm"
grep -q '^echo "$verdict"$' "$safe_rm" || { echo "STOP: could not read SAFE_RM_SCRIPT" >&2; exit 2; }
/bin/bash -n "$safe_rm"

# TMPDIR is not a real folder here, so the scratch repo is not in an allowed temp folder.
export HOME=$root/home TMPDIR=/nonexistent GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
main=$root/repo
wt=$main/.worktrees/w
outside=$root/outside
mkdir -p "$HOME" "$outside/__pycache__" "$outside/parent/__pycache__"
echo x > "$outside/__pycache__/notes.txt"
echo x > "$outside/parent/__pycache__/notes.txt"

git init -q "$main"
cd "$main"
printf '%s\n' '__pycache__/' node_modules .terraform '.terraform.lock.hcl' .env dist/ build/ target/ .venv/ .worktrees/ > .gitignore
mkdir -p src keep/node_modules __pycache__
echo a > src/a.py
echo t > keep/node_modules/tracked.js
echo x > __pycache__/m.pyc
git add .gitignore src
git add -f keep
git commit -qm init
git worktree add -q "$wt" -b w
git worktree add -q "$root/outer" -b outer
mkdir -p "$root/outer/__pycache__"

cd "$wt"
mkdir -p __pycache__ src/__pycache__ 'sp ace/__pycache__' .ruff_cache .pytest_cache .mypy_cache node_modules/x .terraform/providers dist build target .venv \
  sub/node_modules/dep/.git locked/__pycache__/secret links inner/__pycache__ mixed/node_modules
for f in __pycache__/a.pyc src/__pycache__/a.pyc 'sp ace/__pycache__/a.pyc' .mypy_cache/not-ignored .ruff_cache/c .pytest_cache/c \
  node_modules/x/i.js .terraform/providers/p .terraform.lock.hcl .env dist/o build/o target/o .venv/o sub/node_modules/dep/.git/HEAD new.txt mixed/node_modules/t; do echo x > "$f"; done
echo '*' > .ruff_cache/.gitignore
echo '*' > .pytest_cache/.gitignore
git add -f mixed/node_modules/t
git init -q inner
echo '__pycache__/' > inner/.gitignore
chmod 000 locked/__pycache__/secret
ln -s "$outside/__pycache__" links/__pycache__       # not ignored: the pattern matches a folder only
ln -s "$outside" links/node_modules                  # ignored link to a folder outside
ln -s "$outside/parent" links/parent                 # a parent folder that leaves the worktree
ln -s "$main" links/main
ln -s "$wt/src" links/src                            # a parent folder that stays in the worktree
ln -s "$outside/missing" links/dangling

failed=0
count=0
# verdict_of PATH...: the last line that the script prints, or "exit N" if it stops.
verdict_of() {
  local out
  out=$(/bin/bash -c "$(cat "$safe_rm")" blast-radius "$@" 2>/dev/null) || { echo "exit $?"; return; }
  printf '%s\n' "$out" | tail -n 1
}
check() {
  local expected=$1 got
  shift
  count=$((count + 1))
  got=$(verdict_of "$@")
  # The mod runs the rm only for exit 0 and "allowed". All other results hold it.
  [[ "$got" == allowed ]] || got=held
  if [[ "$got" == "$expected" ]]; then
    echo "(pass) $expected: $*"
  else
    echo "(FAIL) expected $expected, got $got: $*"
    failed=$((failed + 1))
  fi
}
allow() { check allowed "$@"; }
hold() { check held "$@"; }

echo "Caches in the worktree"
allow __pycache__
allow "$wt/__pycache__"
allow __pycache__/
allow src/__pycache__ .ruff_cache .pytest_cache
allow 'sp ace/__pycache__'
allow node_modules
allow .terraform .terraform.lock.hcl
allow sub/../__pycache__
allow src/.pytest_cache          # does not exist yet: "pytest; rm -rf .pytest_cache"
allow 'src/*cache__'              # each match is a cache
allow links/src/__pycache__      # the real folder is in the worktree
allow links/node_modules         # rm removes the link, not its target

echo "Other files in the worktree"
hold .env
hold dist
hold build
hold target
hold .venv
hold new.txt
hold src
hold src/a.py
hold .git
hold .git/__pycache__
hold '*'
hold __pycache__/a.pyc
hold node_modules/x

echo "Caches with files that can be lost"
hold .mypy_cache                 # not ignored
hold keep/node_modules           # tracked
hold mixed/node_modules          # a staged file in an ignored folder
hold sub/node_modules            # has a .git below it
hold locked/__pycache__          # find cannot read it

echo "Each path must pass"
hold __pycache__ .env
hold .env __pycache__
hold __pycache__ "$outside/__pycache__"
hold __pycache__ ../../__pycache__

echo "Paths that leave the worktree"
hold ..
hold ../../.worktrees
hold ../../__pycache__
hold "$main/__pycache__"
hold "$outside/__pycache__"
hold "$root/outer/__pycache__"   # a linked worktree outside the main worktree
hold inner/__pycache__           # a different repo in the worktree

echo "Symbolic links"
hold links/__pycache__           # the link is not ignored
hold links/__pycache__/          # rm follows the link
hold links/node_modules/
hold links/node_modules/.
hold links/node_modules//
hold links/parent/__pycache__
hold links/main/__pycache__
hold links/dangling/__pycache__

echo "Paths that a command before the rm can change"
hold src/node_modules/           # does not exist yet, and the / follows a link
hold missing/__pycache__
hold missing/../__pycache__
hold '{src,/etc}/../__pycache__'
hold '~nobody/../__pycache__'

echo "A worktree root"
# new_worktree NAME [git worktree add options]: makes a clean linked worktree, and prints its path.
new_worktree() {
  local path=$main/.worktrees/$1
  shift
  git -C "$main" worktree add -q "$path" "$@"
  printf '%s\n' "$path"
}
hold "$wt"                       # .env, new.txt and staged files
clean=$(new_worktree clean -b clean)
allow "$clean"
allow "$clean/"
hold "$clean" "$wt"
caches=$(new_worktree caches -b caches)
mkdir -p "$caches/__pycache__" "$caches/a b/node_modules/x y" "$caches/src/.terraform/providers"
echo x > "$caches/__pycache__/a.pyc"
echo x > "$caches/a b/node_modules/x y/i.js"
echo x > "$caches/src/.terraform/providers/p"
echo x > "$caches/src/.terraform.lock.hcl"
allow "$caches"                  # only ignored known caches, at each depth
for name in .env src/.env dist/o x__pycache__/t; do
  branch=dirty-${name//\//-}
  dirty=$(new_worktree "$branch" -b "$branch")
  mkdir -p "$(dirname "$dirty/$name")"
  echo x > "$dirty/$name"
  hold "$dirty"
done
dirty=$(new_worktree modified -b modified)
echo change >> "$dirty/src/a.py"
hold "$dirty"
dirty=$(new_worktree staged -b staged)
echo x > "$dirty/staged.txt"
git -C "$dirty" add staged.txt
hold "$dirty"
dirty=$(new_worktree deleted -b deleted)
rm "$dirty/src/a.py"
hold "$dirty"
dirty=$(new_worktree nested -b nested)
git init -q "$dirty/node_modules/dep"
git -C "$dirty/node_modules/dep" commit -q --allow-empty -m local
hold "$dirty"                    # a repo in a cache can have commits that are not pushed
dirty=$(new_worktree unreadable -b unreadable)
mkdir "$dirty/closed"
echo x > "$dirty/closed/f"
chmod 000 "$dirty/closed"
hold "$dirty"
hidden=$(new_worktree hidden -b hidden)
git -C "$main" config status.showUntrackedFiles no
echo x > "$hidden/new.txt"
hold "$hidden"
git -C "$main" config --unset status.showUntrackedFiles
for flag in assume-unchanged skip-worktree; do # git status does not show a change in these files
  flagged=$(new_worktree "$flag" -b "$flag")
  file=$(git -C "$flagged" ls-files | head -n 1)
  git -C "$flagged" update-index "--$flag" "$file"
  echo changed >> "$flagged/$file"
  hold "$flagged"
done

detached=$(new_worktree detached --detach)
allow "$detached"                # the commit is on a branch
git -C "$detached" commit -q --allow-empty -m lost
hold "$detached"
git -C "$main" tag keep-lost "$(git -C "$detached" rev-parse HEAD)"
hold "$detached"                 # a tag is not a branch or a remote
git -C "$main" update-ref refs/remotes/origin/pushed "$(git -C "$detached" rev-parse HEAD)"
allow "$detached"

echo "Braces and globs"
hold '{src,lib}/*'
hold '/{etc,usr}/*'
hold "$outside/{a,b}*"
hold 'src/no-match*'
hold __pycache__ 'src/no-match*'
hold 'src/*cache__' '{src,lib}/*'
hold '{__pycache__,node_modules}'  # not in a temp folder

echo "Braces and globs with no match in a temp folder"
ln -s "$outside" "$in_tmp/link"
mkdir "$in_tmp/sub"
echo x > "$in_tmp/sub/one"
allow '/tmp/{a,b}'
allow '/private/tmp/{a,b}'
allow "$in_tmp/{a,b}"
allow "$in_tmp/sub/../{a,b}"
allow "$in_tmp/uc_*"
allow "$in_tmp/uc_{a,b}*"
allow "$in_tmp/uc_{,old}"
allow "$in_tmp/x-{1..3}" "$in_tmp/{a..c}" "$in_tmp/.x{1..3}"
allow "$in_tmp/sub/o*"           # a match: the check of each match does not change
hold "$in_tmp/{a,b}" .env
hold '/tmp/{a,../Users/x}'
hold '{a,/etc}'
hold '/{tmp,etc}'
hold '/{tmp,etc}/x'
hold '/no-match-*'
hold "$in_tmp/{a,b}/c"
hold "$in_tmp/{a,b}/"
hold "$in_tmp/uc_*/x"
hold "$in_tmp/link/{a,b}"
hold "$in_tmp/link/no-match*"
hold "$in_tmp/link/*"
hold "$in_tmp/missing/{a,b}"
allow "$in_tmp/../{a,b}"          # the real folder is /tmp
hold '/tmp/../etc/{a,b}'
hold '/tmp/{..,a}'
hold '/tmp/{.,a}'                # /tmp/. and /tmp/ are /tmp itself
hold '/tmp/{,a}'
hold '/tmp/{a,}'
hold '/tmp/{a,,b}'
hold '/tmp/{{a,},b}'
hold '/tmp/.{.,a}'
hold '/tmp/.{,a}'
hold '/tmp/{a,.{.,b}}'
hold '/tmp/{+..0}'               # a range that has . and /
cd "$in_tmp"
hold '{a,/etc}'
hold '{a,b}'                     # no folder in the text
allow 'sub/{a,b}'
cd "$wt"
mkdir "$root/tmp"
ln -s "$outside" "$root/tmp/link"
export TMPDIR=$root/tmp
allow "$TMPDIR/x-{1..3}"
allow "$TMPDIR/{a,b}" "$TMPDIR/no-match*"
hold "$TMPDIR/{a,../x}"
hold "$TMPDIR/link/{a,b}"
hold "$root/{a,b}"
hold "$root/tmp{a,b}"
export TMPDIR=$root              # a parent of HOME, so it is not a temp folder
hold "$TMPDIR/{a,b}"
export TMPDIR=/nonexistent

echo "Git fails or is not available"
bin=$root/bin
mkdir "$bin"
for tool in basename dirname find; do ln -s "$(command -v "$tool")" "$bin/$tool"; done
stub() { printf '#!/bin/bash\n%s\n' "$1" > "$bin/git"; chmod +x "$bin/git"; }
real_git=$(command -v git)
check_with_stub() {
  local name=$1 target=${3:-__pycache__} got out
  count=$((count + 1))
  out=$(PATH=$bin /bin/bash -c "$(cat "$safe_rm")" blast-radius "$target" 2>/dev/null) || true
  got=${out##*$'\n'}
  if [[ "$got" == "$2" ]]; then echo "(pass) $2: $name"; else echo "(FAIL) expected $2, got $got: $name"; failed=$((failed + 1)); fi
}
check_with_stub "no git" held
stub 'exit 128'
check_with_stub "each git call fails" held
stub "case \" \$* \" in *' ls-files '*) exit 128;; esac; exec '$real_git' \"\$@\""
check_with_stub "ls-files fails" held
stub "case \" \$* \" in *' worktree '*) exit 128;; esac; exec '$real_git' \"\$@\""
check_with_stub "worktree list fails" held
stub "exec '$real_git' \"\$@\""
check_with_stub "a working git" allowed
check_with_stub "a working git, clean worktree root" allowed "$clean"
check_with_stub "a hidden change, and no grep" held "$flagged"
stub "case \" \$* \" in *' status '*) exit 128;; esac; exec '$real_git' \"\$@\""
check_with_stub "status fails" held "$clean"
stub "case \" \$* \" in *' for-each-ref '*) exit 128;; esac; exec '$real_git' \"\$@\""
check_with_stub "for-each-ref fails" held "$detached"

echo "The git config of the repo"
marker=$root/fsmonitor-ran
printf '#!/bin/bash\ntouch "%s"\n' "$marker" > "$root/fsmonitor"
chmod +x "$root/fsmonitor"
git -C "$main" config core.fsmonitor "$root/fsmonitor"
allow "$clean"
allow __pycache__
count=$((count + 1))
if [[ ! -e "$marker" ]]; then echo "(pass) core.fsmonitor does not run"; else echo "(FAIL) core.fsmonitor ran"; failed=$((failed + 1)); fi
git -C "$main" config --unset core.fsmonitor

echo "Git variables of the session"
GIT_DIR=$main/.git GIT_WORK_TREE=$wt/keep hold keep/node_modules
GIT_INDEX_FILE=$root/empty-index hold keep/node_modules
GIT_DIR=$main/.git GIT_WORK_TREE=$wt hold "$outside/__pycache__"

echo
echo "$((count - failed)) pass, $failed fail"
[[ "$failed" == 0 ]]
