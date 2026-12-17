#!/usr/bin/env bash
# Start `claude` with a first prompt in <target-dir>. The focus stays on the current window.
# In Rex (REX_SERVER is set):
#   --tab      claude starts in a new background tab of the current Rex session. Use it for a related task.
#   --session  claude starts in the Rex session LABEL. If no session has LABEL, a new session starts. Default.
# Else claude starts in the tmux session of <target-dir>, and --tab and --session have no effect.
# The tmux session name is the one `cs` uses. If the tmux session exists, claude starts in a new window of it.
# Usage: open-session.sh [--tab | --session] [--label LABEL] <target-dir> <prompt>
set -euo pipefail

readonly SESSION_NAME_SCRIPT="$HOME/.config/tmux/session-name.sh"
readonly WINDOW_NAME="fork"

usage() {
  echo "Usage: $0 [--tab | --session] [--label LABEL] <target-dir> <prompt>" >&2
  exit 2
}

fail() {
  echo "Error: $1" >&2
  exit 1
}

# Quote a value for a POSIX shell: wrap it in single quotes and escape the inner single quotes.
shell_quote() {
  local escaped=${1//\'/\'\\\'\'}
  printf "'%s'" "$escaped"
}

# Print the ID of the Rex session with label $1. Print nothing if no session has it.
rex_session_id() {
  rex ls --json | jq -r --arg label "$1" 'first(.sessions[] | select(.label == $label) | .session_id) // empty'
}

# Start claude in Rex. $1: tab or session. $2: the label. $3: the directory. $4: the prompt.
start_in_rex() {
  local mode=$1 label=$2 target_dir=$3 prompt=$4 claude_path session_id
  claude_path=$(command -v claude) || fail "claude is not in PATH"

  if [[ $mode == tab ]]; then
    rex window new "$label" -c "$target_dir" --focus=false -- "$claude_path" "$prompt" >/dev/null \
      || fail "rex window new failed"
    echo "Started claude in Rex tab '$label' of the current Rex session."
    return
  fi

  command -v jq >/dev/null || fail "jq is not installed"
  session_id=$(rex_session_id "$label")
  if [[ -n $session_id ]]; then
    rex window new -s "$session_id" "$WINDOW_NAME" -c "$target_dir" --focus=false -- "$claude_path" "$prompt" >/dev/null \
      || fail "rex window new failed"
    echo "Started claude in tab '$WINDOW_NAME' of the existing Rex session '$label'."
  else
    rex new "$label" -c "$target_dir" --window "$WINDOW_NAME" -- "$claude_path" "$prompt" >/dev/null \
      || fail "rex new failed"
    echo "Started Rex session '$label'."
  fi
  echo "Go to it with: Cmd+K, then select '$label'."
}

start_in_tmux() {
  local target_dir=$1 prompt=$2
  command -v tmux >/dev/null || fail "tmux is not installed"
  [[ -x $SESSION_NAME_SCRIPT ]] || fail "$SESSION_NAME_SCRIPT not found. Stow the tmux package."
  local claude_path
  claude_path=$(command -v claude) || fail "claude is not in PATH"

  local name claude_command
  name=$("$SESSION_NAME_SCRIPT" "$target_dir")
  claude_command="$(shell_quote "$claude_path") $(shell_quote "$prompt")"

  if tmux has-session -t "=$name" 2>/dev/null; then
    tmux new-window -d -t "=$name:" -n "$WINDOW_NAME" -c "$target_dir" "$claude_command"
    echo "Started claude in window '$WINDOW_NAME' of the existing tmux session '$name'."
  else
    tmux new-session -d -s "$name" -c "$target_dir" "$claude_command"
    echo "Started tmux session '$name'."
  fi
  echo "Go to it with: cd $(shell_quote "$target_dir") && cs"
}

main() {
  local mode=session label=""
  while [[ $# -gt 0 ]]; do
    case $1 in
      --tab) mode=tab; shift ;;
      --session) mode=session; shift ;;
      --label) [[ $# -ge 2 ]] || usage; label=$2; shift 2 ;;
      --) shift; break ;;
      -*) usage ;;
      *) break ;;
    esac
  done
  [[ $# -eq 2 ]] || usage
  local target_dir=$1 prompt=$2

  [[ -d $target_dir ]] || fail "directory not found: $target_dir"
  # The server can have a different working directory, so a relative path must become absolute.
  target_dir=$(cd "$target_dir" && pwd)

  if [[ -n ${REX_SERVER:-} ]] && command -v rex >/dev/null; then
    [[ -n $label ]] || label=$(basename "$target_dir")
    start_in_rex "$mode" "$label" "$target_dir" "$prompt"
    return
  fi
  start_in_tmux "$target_dir" "$prompt"
}

main "$@"
