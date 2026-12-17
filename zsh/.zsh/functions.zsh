function xtitle() {
  builtin print -n -- "\e]0;$@\a"
}

function precmd() {
  xtitle "$(print -P \[%2~\])"
}

# cs: go to a Claude Code session of the current folder. A new session starts Claude Code.
#   cs          The main session of the folder. In $HOME, the session is "home".
#   cs -n       A new session: <name>-2, <name>-3, and so on.
#   cs <label>  The session <name>-<label>.
#   cs -p       A picker of all sessions.
# In Rex ($REX_BLOCK is set), cs uses Rex sessions. Elsewhere, cs uses tmux.

# _cs_rex_id: print the ID of the Rex session with label $1. Print nothing if there is no such session.
function _cs_rex_id() {
  # pipefail: if rex ls fails, return its error, so that cs does not make a duplicate session.
  setopt local_options pipefail
  rex ls --json --short=false | jq -r --arg label "$1" 'first(.sessions[] | select(.label == $label) | .session_id) // empty'
}

# _cs_has: return 0 if the session $1 exists.
function _cs_has() {
  if [[ -n ${REX_BLOCK-} ]]; then
    [[ -n $(_cs_rex_id "$1") ]]
  else
    tmux has-session -t "=$1" 2>/dev/null
  fi
}

# _cs_rex_open: show the Rex session $1. Create it with Claude Code if it does not exist.
function _cs_rex_open() {
  local id
  id=$(_cs_rex_id "$1") || return
  if [[ -z $id ]]; then
    id=$(rex new "$1" -c "$PWD" --json -- "${commands[claude]}" | jq -er '.session_id') || return
  fi
  rex do session.select session_id="$id"
}

function cs() {
  local usage="Usage: cs [-n | -p | <label>]"
  (( $# <= 1 )) || { print -u2 -- "$usage"; return 2; }

  case ${1-} in
    -p)
      if [[ -n ${REX_BLOCK-} ]]; then rex do session.switch; else ~/.config/tmux/pick-session.sh; fi
      return ;;
    -h|--help) print -- "$usage"; return ;;
  esac

  local base name
  if [[ -n ${REX_BLOCK-} ]]; then
    # Rex does not show the folder of a session, so a name clash is not resolved here.
    [[ $PWD == "$HOME" ]] && base=home || base=${${PWD:t}//[.:]/_}
  else
    base=$(~/.config/tmux/session-name.sh "$PWD") || return
  fi

  case ${1-} in
    "") name=$base ;;
    -n)
      local -i index=2
      while _cs_has "$base-$index"; do (( index++ )); done
      name="$base-$index"
      ;;
    -*) print -u2 -- "$usage"; return 2 ;;
    # tmux does not accept '.' or ':' in a session name.
    *) name="$base-${1//[.:]/_}" ;;
  esac

  if [[ -n ${REX_BLOCK-} ]]; then
    _cs_rex_open "$name"
    return
  fi

  tmux has-session -t "=$name" 2>/dev/null || tmux new-session -d -s "$name" -c "$PWD" "${commands[claude]}"
  if [[ -n $TMUX ]]; then
    tmux switch-client -t "=$name"
  else
    tmux attach-session -t "=$name"
  fi
}
