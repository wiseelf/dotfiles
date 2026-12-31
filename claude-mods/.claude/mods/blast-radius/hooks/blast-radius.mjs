// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0
//
// Blast Radius: holds a risky Bash command and shows what it would change.
//
// tool.call (Bash): if the command is risky, work out its blast radius, open a
// pane with Proceed and Cancel, and hold the call until one is pressed.
// ui.render (Pane): draws the report. If the surface won't place the pane (a
// narrow terminal), the same report is drawn in the AbovePrompt band instead.
//
// Holding: a hook has 10 s of its own time, but time spent inside a `$` call is
// free. So the hold loop waits on a short `$.process.run(["sleep", ...])` until
// a button's onPress sets the decision.
//
// The host reads `on(...)` and `$.noun.method(...)` from source, so they are
// spelled literally, and helpers that take `$` are top-level functions.

const PANE_ID = "blast-radius";
const POLL_SECONDS = "0.25";
const HOLD_LIMIT_MS = 10 * 60 * 1000;
const LIST_MAX = 10;

// The call being held, or null. One at a time: Bash calls in a turn run in order.
let held = null;

export function register(on) {
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    const command = String(e.command ?? "");
    if (classifyAll(command).length === 0) {
      return next(e);
    }
    const sessionCwd = await $.session.cwd();
    // A variable not set on the line gets its value from the environment.
    const env = command.includes("$") ? await readEnv($, sessionCwd) : {};
    const risks = classifyAll(command, env);
    const risk = await firstHeldRisk($, risks, sessionCwd);
    if (risk === null) {
      return next(e);
    }
    // Nobody looks at the pane of a worker, so a hold there only waits for the timeout.
    if (await isWorker($)) {
      await logDecision($, { decision: "worker", risk, cwd: sessionCwd, command });
      return { deny: `Blast Radius did not run this command: ${risk.label} in a worker session. Send the orchestrator the exact command and the reason, then wait for the answer. Do not try a different command for the same effect.` };
    }
    // One hold at a time. If another risky call is already held (a subagent's,
    // say), wait until it is answered. `held` is claimed with no await between
    // the check and the claim, so two waiting calls can't both get through.
    while (held !== null) {
      if (next.signal.aborted) {
        await logDecision($, { decision: "interrupted", risk, cwd: sessionCwd, command });
        return { deny: "Blast Radius held this command and did not run it: the turn was interrupted. Do not retry it unless the user asks you to." };
      }
      await $.process.run(["sleep", POLL_SECONDS], { timeoutMs: 5000 });
    }
    const mine = { command: String(e.command), risk, report: null, decision: null, where: "pane" };
    held = mine;

    let opened = { isPlaced: false };
    let decision;
    let summary = risk.label;
    try {
      // Measure where the command will run: the session folder, moved by any
      // `cd dir &&` or `git -C dir` earlier in the same command line.
      const cwd = risk.dir && !targetsIgnoreDir(risk) ? await resolveDir($, sessionCwd, risk.dir) : sessionCwd;
      mine.cwd = cwd;
      mine.report = clipReport(cwd === null
        ? { summary: `${risk.label} in ${risk.dir}`, lines: [], note: `Couldn't find the folder ${risk.dir}, so I couldn't measure what this would change.` }
        : await measure($, risk, cwd));
      summary = mine.report.summary;

      opened = await $.ui.open({ id: PANE_ID, title: "Blast Radius", focus: true, rows: paneRows(mine) });
      if (!opened.isPlaced) {
        mine.where = "band";
      }
      $.ui.invalidate("ui.render");
      // The pane is not a permission prompt, so the Notification hook does not fire.
      await setAttentionState($, "waiting");

      const startedAt = await $.clock.now();
      while (mine.decision === null) {
        if (next.signal.aborted) {
          mine.decision = "interrupted";
          break;
        }
        if ((await $.clock.now()) - startedAt > HOLD_LIMIT_MS) {
          mine.decision = "timeout";
          break;
        }
        await $.process.run(["sleep", POLL_SECONDS], { timeoutMs: 5000 });
      }
    } catch {
      mine.decision = "error"; // anything unexpected refuses the command
    } finally {
      decision = mine.decision;
      // Close this call's pane before releasing the hold, so the next call's
      // pane can't be the one that gets closed.
      try {
        if (opened.isPlaced) {
          await $.ui.close({ id: PANE_ID });
        }
      } catch {
        // the pane is already gone
      }
      if (held === mine) {
        held = null;
      }
      $.ui.invalidate("ui.render");
      await setAttentionState($, "working");
      await logDecision($, { decision, risk, cwd: mine.cwd ?? sessionCwd, command: mine.command });
    }

    if (decision === "proceed") {
      $.ui.toast("Blast Radius: running it");
      return next(e);
    }
    const why = {
      cancel: "the user pressed Cancel",
      timeout: "no answer within 10 minutes",
      interrupted: "the turn was interrupted",
      error: "Blast Radius hit an error while holding it",
    }[decision] ?? "no answer was recorded";
    return {
      deny: `Blast Radius held this command and did not run it: ${why}. It would have: ${summary}. Do not retry it unless the user asks you to.`,
    };
  });

  on("ui.render", { component: "Pane" }, ($, e, next) => {
    if (e.requestId !== PANE_ID || held === null || held.report === null) {
      return next(e);
    }
    return draw($.ui.resolve(e), held);
  });

  on("ui.render", { component: "AbovePrompt" }, ($, e, next) => {
    if (held === null || held.report === null || held.where !== "band") {
      return next(e);
    }
    return draw($.ui.resolve(e), held);
  });
}

/** True in a worker session: the orchestrate skill starts each worker with CLAUDE_WORKER=1. If the check fails, the command is held. */
async function isWorker($) {
  try {
    const run = await $.process.run(["printenv", "CLAUDE_WORKER"], { timeoutMs: 5000 });
    return run.exitCode === 0 && run.stdout.trim() === "1";
  } catch {
    return false;
  }
}

// The tmux status bar shows the state of each session (see tmux/claude-state.sh).
// The script exits when Claude does not run in tmux. A failure only loses the marker.
const ATTENTION_SCRIPT = `
script="$HOME/.config/tmux/claude-state.sh"
[[ -x $script ]] && "$script" "$1"
exit 0
`;

/** Sets the tmux state of this session to "waiting" or "working". Never throws. */
async function setAttentionState($, state) {
  try {
    await $.process.run(["bash", "-c", ATTENTION_SCRIPT, "blast-radius", state], { timeoutMs: 5000 });
  } catch {
    // no tmux marker
  }
}

// ---- Decision log -----------------------------------------------------------
//
// Each held command adds one JSON line to $XDG_STATE_HOME/claude/blast-radius.log,
// or to ~/.claude/blast-radius.log when XDG_STATE_HOME is not set. The file is 0600.
// A write failure shows a toast. It does not change the decision.

const LOG_COMMAND_CHARS_MAX = 1000;
const LOG_TARGETS_MAX = 20;
const LOG_TIMEOUT_MS = 2000;
const LOG_FAILED_TOAST = "Blast Radius: couldn't write the decision log";
const MASK = "***";

// The record is read from stdin, so its text is never shell source.
const LOG_SCRIPT = `
umask 077
if [[ -n $XDG_STATE_HOME ]]; then dir="$XDG_STATE_HOME/claude"; else dir="$HOME/.claude"; fi
log="$dir/blast-radius.log"
mkdir -p "$dir" && cat >> "$log" && chmod 600 "$log"
`;

// A shell word: double-quoted, single-quoted, or bare.
const WORD = String.raw`"[^"]*"|'[^']*'|[^\s;&|)'"]+`;
const SECRET_PATTERNS = [
  // user:password@ or token@ in a URL
  [/(:\/\/)[^\s/@]+@/g, `$1${MASK}@`],
  // Authorization: Bearer xyz
  [/(authorization:\s*(?:bearer\s+|basic\s+|token\s+)?)[^\s"']+/gi, `$1${MASK}`],
  // --token x, --password=x, --api-key x, -client-secret x
  [new RegExp(`(^|\\s)(--?[\\w-]*(?:token|passw(?:or)?d|secret|api[-_]?key|access[-_]?key|private[-_]?key|credentials?)[\\w-]*)(=|\\s+)(?:${WORD})`, "gi"), `$1$2$3${MASK}`],
  // NAME=value: an env assignment, a terraform -var, a query parameter
  [new RegExp(`(^|[\\s;&|('"=?])([A-Za-z_]\\w*)=(?:${WORD})?`, "g"), `$1$2=${MASK}`],
];

/** The text with heredoc bodies removed and secret-looking values replaced by ***. */
export function maskSecrets(text) {
  return SECRET_PATTERNS.reduce((masked, [pattern, replacement]) => masked.replace(pattern, replacement), stripHeredocs(text));
}

function logText(text) {
  return clip(maskSecrets(text), LOG_COMMAND_CHARS_MAX);
}

/** The log record of one held command. at is the time in milliseconds. */
export function decisionRecord({ at, decision, risk, cwd, command }) {
  const targets = riskTargets(risk);
  return {
    ts: new Date(at).toISOString(),
    decision,
    kind: risk.kind,
    label: risk.label,
    cwd,
    segment: risk.segment === undefined ? null : logText(risk.segment),
    targets: targets === null ? null : targets.slice(0, LOG_TARGETS_MAX).map(logText),
    command: logText(command),
  };
}

/** Appends the record of one held command to the log. Never throws. */
async function logDecision($, fields) {
  let isWritten = false;
  try {
    const line = JSON.stringify(decisionRecord({ ...fields, at: await $.clock.now() }));
    const run = await $.process.run(["bash", "-c", LOG_SCRIPT, "blast-radius"], { stdin: `${line}\n`, timeoutMs: LOG_TIMEOUT_MS });
    isWritten = run.exitCode === 0;
  } catch {
    // reported below
  }
  if (isWritten) {
    return;
  }
  try {
    $.ui.toast(LOG_FAILED_TOAST);
  } catch {
    // the session has no UI left
  }
}

// ---- What counts as risky -------------------------------------------------

// sudo options that take a value, so the value isn't read as the command.
const SUDO_VALUE_OPTIONS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]);
// Commands that only read, so a bare word "migrate" in them isn't a migration.
const READ_ONLY = new Set(["ls", "cat", "echo", "printf", "grep", "rg", "find", "less", "head", "tail", "cd", "git"]);

/** A folder a later `cd arg` moves to, given the folder so far (null = the session folder). */
function joinDir(dir, arg) {
  if (arg === undefined || arg === "~" || arg.startsWith("/") || arg.startsWith("~/")) {
    return arg ?? "~";
  }
  return dir ? `${dir}/${arg}` : arg;
}

/** The first risky segment of a shell command, or null. */
export function classify(command) {
  return classifyAll(command)[0] ?? null;
}

// Separators after which, or before which, a segment possibly does not run in this shell.
const CONDITIONAL_BEFORE = new Set(["&&", "||", "|"]);

/** Every risky segment of a shell command, in order. env gives the values of variables not set on the line. */
export function classifyAll(command, env = {}) {
  const risks = [];
  let dir = null; // where a `cd` earlier on the line moved to; null means the session folder
  const scopes = []; // dir to restore when a ( subshell ) closes
  const pushed = []; // pushd stack, for popd
  const shell = newShellState(env, stripHeredocs(command));
  // Odd indexes are the separators, so each segment knows what is around it.
  const parts = stripHeredocs(command).split(/(&&|\|\||;|\||\n)/);
  for (let i = 0; i < parts.length; i += 2) {
    const raw = parts[i];
    const opens = (raw.match(/^\s*\(+/)?.[0].trim().length) ?? 0;
    // Trailing redirects and & don't hide a closing ) : `(cd sub && make) > log`.
    const tail = raw.replace(/(?:\s*(?:\d*>>?|&>>?|<)\s*\S+|\s*&)+\s*$/, "");
    const closes = subshellCloses(tail);
    for (let k = 0; k < opens; k += 1) {
      scopes.push(dir);
    }
    const isConditional = scopes.length > 0 || CONDITIONAL_BEFORE.has(parts[i - 1]) || parts[i + 1] === "|";
    trackVariables(raw, shell, isConditional);
    const risk = classifySegment(raw, dir, pushed, shell);
    if (risk !== null && risk.cd === undefined) {
      risks.push({ ...risk, segment: raw.trim() });
    } else if (risk !== null) {
      dir = risk.cd; // a cd, pushd or popd moved the folder
    }
    for (let k = 0; k < closes && scopes.length > 0; k += 1) {
      dir = scopes.pop(); // a cd inside ( ... ) doesn't outlive it
    }
  }
  return risks;
}

// `<<EOF`, `<<-EOF`, `<< 'EOF'`, `<<"EOF"`; not the here-string `<<<`.
const HEREDOC_START = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][\w-]*)\1/g;

/** The command without heredoc bodies: their lines are data, not commands. */
export function stripHeredocs(command) {
  const kept = [];
  const ends = []; // delimiters still open, in order
  for (const line of command.split("\n")) {
    if (ends.length > 0) {
      if (line.replace(/^\t+/, "") === ends[0]) {
        ends.shift();
      }
      continue;
    }
    kept.push(line);
    ends.push(...[...line.matchAll(HEREDOC_START)].map((m) => m[2]));
  }
  return kept.join("\n");
}

// Words that can come before the real command without changing what it does.
const PREFIXES = new Set(["command", "exec", "env", "nohup", "time", "then", "do", "else", "!"]);

/** One segment: a risk, { cd } for a folder change, or null. */
function classifySegment(segment, dir, pushed, shell) {
  {
    const words = tokenize(stripGrouping(segment));
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      words.shift(); // leading VAR=value
    }
    if (words[0] === "sudo") {
      words.shift();
      while (words.length > 0 && words[0].startsWith("-")) {
        const option = words.shift();
        if (SUDO_VALUE_OPTIONS.has(option)) {
          words.shift();
        }
      }
    }
    while (words.length > 0 && (PREFIXES.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      words.shift();
    }
    if (words[0] === "nice") {
      words.shift();
      if (words[0] === "-n") {
        words.splice(0, 2);
      } else if (/^-\d+$/.test(words[0] ?? "")) {
        words.shift();
      }
    }
    const [first, ...args] = words;
    if (first === undefined) {
      return null;
    }
    const cmd = first.replace(/^\\/, ""); // \rm skips aliases; it's still rm
    if (cmd === "cd") {
      return { cd: args[0] === "-" ? "-" : joinDir(dir, args[0]) };
    }
    if (cmd === "pushd") {
      pushed.push(dir);
      return { cd: joinDir(dir, args[0]) };
    }
    if (cmd === "popd") {
      return { cd: pushed.length > 0 ? pushed.pop() : "-" };
    }
    if (cmd === "rm" || cmd.endsWith("/rm")) {
      // After `--`, every word is a path, even one that starts with "-".
      const end = args.indexOf("--");
      const options = end === -1 ? args : args.slice(0, end);
      const flags = options.filter((a) => a.startsWith("-") && a !== "-");
      const recursive = flags.some((f) => f === "--recursive" || (/^-[^-]/.test(f) && /[rR]/.test(f)));
      const force = flags.some((f) => f === "--force" || (/^-[^-]/.test(f) && f.includes("f")));
      if (recursive || force) {
        const written = [...options.filter((a) => !flags.includes(a)), ...(end === -1 ? [] : args.slice(end + 1))];
        const { targets, unresolved } = expandTargets(written, shell);
        return { kind: "rm", label: `rm ${flags.join(" ")}`.trim(), targets, written, unresolved, dir };
      }
    }
    if (cmd === "git") {
      // Git's own options come before the subcommand; -C moves where it runs.
      let gitDir = dir;
      let i = 0;
      while (i < args.length && args[i].startsWith("-")) {
        if (args[i] === "-C" && i + 1 < args.length) {
          gitDir = joinDir(gitDir, args[i + 1]);
          i += 2;
        } else if (args[i] === "-c" && i + 1 < args.length) {
          i += 2;
        } else {
          i += 1;
        }
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      if (sub === "reset" && rest.includes("--hard")) {
        return { kind: "git-reset", label: "git reset --hard", args: rest, dir: gitDir };
      }
      if (sub === "clean") {
        return { kind: "git-clean", label: "git clean", args: rest, dir: gitDir };
      }
      if (sub === "push") {
        return classifyPush(rest, gitDir);
      }
      if (sub === "branch") {
        return classifyBranchDelete(rest, gitDir);
      }
      const stagedOnly = sub === "restore" && rest.includes("--staged") && !rest.includes("--worktree") && !rest.includes("-W");
      if ((sub === "checkout" || sub === "restore") && rest.includes(".") && !stagedOnly) {
        return { kind: "git-checkout", label: `git ${sub} -- .`, args: rest, dir: gitDir };
      }
    }
    const toolRisk = TOOL_CLASSIFIERS.get(cmd)?.(cmd, args, dir) ?? null;
    if (toolRisk !== null) {
      return toolRisk;
    }
    const joined = words.join(" ");
    if (/\balembic\s+upgrade\b/.test(joined)) {
      return { kind: "migrate", tool: "alembic", label: "alembic upgrade", dir };
    }
    if (/\bdb:migrate(?!:status\b)/.test(joined)) {
      return { kind: "migrate", tool: "rails", label: "db:migrate", dir };
    }
    if (/\bprisma\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "prisma", label: "prisma migrate", dir };
    }
    if (/\bmanage\.py\s+migrate\b/.test(joined)) {
      return { kind: "migrate", tool: "django", label: "manage.py migrate", dir };
    }
    if (!READ_ONLY.has(cmd) && args.includes("migrate")) {
      return { kind: "migrate", tool: "unknown", label: "migrate", dir };
    }
  }
  return null;
}

// ---- Protected branches -----------------------------------------------------
//
// Only a delete or a force push of a protected branch is held. A force push
// with no refspec goes to the current branch, which only the repo knows, so
// the hook resolves it (see firstHeldRisk).

const PROTECTED_BRANCHES = new Set(["main", "master"]);
const PUSH_VALUE_OPTIONS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

function isProtected(branch) {
  return PROTECTED_BRANCHES.has(branch.replace(/^refs\/heads\//, ""));
}

/** The remote and refspecs of `git push` args. */
function pushTargets(args) {
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    if (PUSH_VALUE_OPTIONS.has(args[i])) {
      i += 1;
    } else if (!args[i].startsWith("-")) {
      positionals.push(args[i]);
    }
  }
  const [remote, ...refspecs] = positionals;
  return { remote, refspecs };
}

function classifyPush(args, dir) {
  const { remote, refspecs } = pushTargets(args);
  const deletes = args.includes("--delete") || args.includes("-d");
  // `:main` deletes main; with --delete, each refspec is a branch to delete.
  const deleted = deletes ? refspecs : refspecs.filter((r) => r.startsWith(":")).map((r) => r.slice(1));
  const deletedProtected = deleted.filter(isProtected);
  if (deletedProtected.length > 0) {
    return { kind: "git-branch-delete", label: "git push --delete", remote: remote ?? "origin", branches: deletedProtected, dir };
  }
  const forced = args.some((a) => a === "--force" || a === "-f" || a.startsWith("--force-with-lease") || a === "--mirror")
    || refspecs.some((r) => r.startsWith("+"));
  if (!forced || deletes) {
    return null;
  }
  const label = "git push --force";
  if (args.includes("--all") || args.includes("--mirror")) {
    return { kind: "git-push-force", label, args, dir };
  }
  // The destination of `src:dst` is dst; of `src` alone, src. HEAD is the current branch.
  const destinations = refspecs.map((r) => r.replace(/^\+/, "").split(":").pop());
  if (destinations.length === 0 || destinations.includes("HEAD")) {
    return { kind: "git-push-force", label, args, dir, isCurrentBranch: true };
  }
  return destinations.some(isProtected) ? { kind: "git-push-force", label, args, dir } : null;
}

function classifyBranchDelete(args, dir) {
  const deletes = args.some((a) => a === "--delete" || /^-[a-zA-Z]*[dD]/.test(a));
  const branches = args.filter((a) => !a.startsWith("-") && isProtected(a));
  if (!deletes || branches.length === 0) {
    return null;
  }
  return { kind: "git-branch-delete", label: "git branch --delete", branches, dir };
}

/** The branch a push with no refspec goes to: its push target, else the current branch. */
async function currentPushBranch($, cwd) {
  const pushRef = await $.process.run(["git", "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{push}"], { cwd, timeoutMs: 10000 });
  if (pushRef.exitCode === 0 && pushRef.stdout.trim() !== "") {
    return pushRef.stdout.trim().replace(/^[^/]+\//, ""); // drop the remote name
  }
  const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
  return head.stdout.trim();
}

// Resolves a `cd` target to an absolute folder, or null if it doesn't exist.
// The target is passed as an argument, never as source.
const CD_SCRIPT = `unset CDPATH; d="$1"; case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/\${d#\\~/}";; esac; cd -- "$d" 2>/dev/null && pwd -P`;

async function resolveDir($, sessionCwd, dir) {
  if (dir === "-") {
    return null; // `cd -` depends on the shell's history
  }
  const run = await $.process.run(["bash", "-c", CD_SCRIPT, "blast-radius", dir], { cwd: sessionCwd, timeoutMs: 5000 });
  const out = run.stdout.trim();
  return run.exitCode === 0 && out !== "" ? out : null;
}

// ---- Allowed rm -------------------------------------------------------------
//
// An rm runs without a hold if each path it removes is inside /tmp, or is a
// linked worktree with no work to lose inside the main worktree of the repo (see
// is_worktree_disposable), or is a known cache in such a worktree. The parent folder is
// resolved, not the path itself, so a symlink is judged where it is, as rm
// removes the link and not its target. A path that ends in "/" is resolved in
// full, as rm then follows the link. A part of the path that does not exist is
// joined as text, with . and .. applied, so /tmp/new/dir is inside /tmp.
// The script prints the real path of each target, then "allowed" or "held".
export const SAFE_RM_SCRIPT = `
shopt -s nullglob dotglob
# These can make git examine a different repo or index than the one of the path.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
# The names of known caches, as a whole part of a path.
cache_re='(^|/)(__pycache__|[.]pytest_cache|[.]ruff_cache|[.]mypy_cache|node_modules|[.]terraform|[.]terraform[.]lock[.]hcl)(/|$)'
canon() { (cd -P -- "$1" 2>/dev/null && pwd -P); }
# The real path of folder $1: the deepest folder that exists, resolved, then the rest as text.
real_dir() {
  local p="$1" out part
  local rest=()
  [[ "$p" == /* ]] || p="$PWD/$p"
  until [[ -d "$p" ]]; do rest=("$(basename -- "$p")" "\${rest[@]}"); p=$(dirname -- "$p"); done
  out=$(canon "$p") || return 1
  for part in "\${rest[@]}"; do
    case "$part" in .|"") ;; ..) out=$(dirname -- "$out");; *) out="\${out%/}/$part";; esac
  done
  printf '%s\\n' "$out"
}
# True if $1 is a linked worktree inside the main worktree. Git runs in the
# parent folder, so the session folder can be outside the repo.
is_inner_worktree() {
  local line w main=""
  while IFS= read -r line; do
    case "$line" in "worktree "*)
      w=$(canon "\${line#worktree }") || continue
      if [[ -z "$main" ]]; then
        main="$w"
      elif [[ "$1" == "$w" && "$w" == "$main"/* ]]; then
        return 0
      fi;;
    esac
  done < <(git -C "$(dirname -- "$1")" worktree list --porcelain 2>/dev/null)
  return 1
}
# True if an rm of the worktree root $1 loses no work: git status shows only ignored files in
# known caches, and the commit is on a branch or a remote. Each failure of git returns 1.
is_worktree_disposable() {
  local line status refs files
  # git status does not show a change in a file with the flag assume-unchanged (a lowercase tag) or skip-worktree (S).
  files=$(git --no-optional-locks -c core.fsmonitor=false -C "$1" ls-files -v 2>/dev/null) || return 1
  # The letters are written out, because a range such as a-z can include capital letters in some locales.
  case $'\\n'"$files" in *$'\\n'[abcdefghijklmnopqrstuvwxyzS]" "*) return 1;; esac
  # 2>&1: a warning, for example for a folder that git cannot read, is a line that holds the rm.
  status=$(git --no-optional-locks -c core.fsmonitor=false -C "$1" status --porcelain --ignored --untracked-files=all --ignore-submodules=none 2>&1) || return 1
  while IFS= read -r line; do
    [[ -n "$line" ]] || continue
    [[ "$line" == "!! "* ]] || return 1
    line="\${line:3}"
    line="\${line#\\\"}" # git puts quotes around a name with a space
    line="\${line%\\\"}"
    # A / at the end is a different repo in the worktree. It can have its own commits.
    [[ "$line" != */ && "$line" =~ $cache_re ]] || return 1
  done <<< "$status"
  git -C "$1" symbolic-ref -q HEAD >/dev/null 2>&1 && return 0
  refs=$(git -C "$1" for-each-ref --contains HEAD refs/heads refs/remotes 2>/dev/null) || return 1
  [[ -n "$refs" ]]
}
# True if an rm of $1 (the real path) loses only a cache in a linked worktree: git has no
# tracked file and no file that is not ignored in it, and no .git is below it. $2 is the path
# as written. Each failure of git or find returns 1, so the rm is held.
is_cache_in_worktree() {
  local parent top files repos
  [[ "$(basename -- "$1")" =~ $cache_re ]] || return 1
  # The parent as written must exist. Text such as {a,b}/.. or new/.. can be a different folder when rm runs.
  [[ -d "$(dirname -- "$2")" ]] || return 1
  # With a / at the end, rm follows a link. So the path must be a real folder now.
  case "$2" in
    *//|*/.|*/..) return 1;;
    */) [[ -d "$1" && ! -L "\${2%/}" ]] || return 1;;
  esac
  parent=$(dirname -- "$1")
  top=$(git -C "$parent" rev-parse --show-toplevel 2>/dev/null) && top=$(canon "$top") || return 1
  is_inner_worktree "$top" || return 1
  files=$(git --literal-pathspecs -c core.fsmonitor=false -C "$top" ls-files --cached --others --exclude-standard -- "$1" 2>/dev/null) || return 1
  [[ -z "$files" ]] || return 1
  # A path that does not exist yet has nothing to lose: "pytest; rm -rf .pytest_cache".
  [[ -e "$1" || -L "$1" ]] || return 0
  repos=$(find "$1" -name .git -print 2>/dev/null) || return 1
  [[ -z "$repos" ]]
}
# The temp folder of the user (on macOS, /var/folders/…/T). Not / and not a parent of $HOME.
tmp_dir=$(canon "\${TMPDIR:-/nonexistent}") || tmp_dir=""
home_dir=$(canon "$HOME") || home_dir=""
case "$home_dir/" in "\${tmp_dir%/}/"*) tmp_dir="";; esac
# True if $1 is a folder in which each name is temporary: /tmp, $TMPDIR, or a folder below them.
is_temp_folder() {
  case "$1" in /tmp|/tmp/*|/private/tmp|/private/tmp/*) return 0;; esac
  [[ -n "$tmp_dir" ]] && [[ "$1" == "$tmp_dir" || "$1" == "$tmp_dir"/* ]]
}
# For a target with a { or a glob with no match: its paths are not known. True if each path that
# the shell can make from it is directly in one real temp folder, and is not that folder.
is_pattern_in_temp() {
  local head="\${1%%[{*?[]*}" folder rest lead
  [[ "$head" == */* ]] || return 1
  rest="\${1:\${#head}}"
  rest="\${head##*/}$rest"
  [[ -n "\${head%/*}" && "$rest" != */* ]] || return 1
  folder=$(canon "\${head%/*}") && is_temp_folder "$folder" || return 1
  # A range such as {1..3} has no name with a dot in it.
  rest=$(printf '%s' "$rest" | sed -E 's/[{][A-Za-z0-9]+[.][.][A-Za-z0-9]+[}]/s/g') || return 1
  [[ "$rest" != *..* ]] || return 1
  # The names must not be empty, . or .. : these are the folder itself or its parent.
  lead="\${rest%%[{*?[]*}"
  [[ "$lead" != *[!.]* ]] || return 0
  [[ -z "$lead" ]] || return 1
  case "$rest" in *"{,"*|*",,"*|*",}"*|*"{."*|*",."*) return 1;; esac
}
# $1 is the real path, $2 the path as written.
allowed() {
  case "$1" in /tmp/?*|/private/tmp/?*) return 0;; esac
  [[ -n "$tmp_dir" && "$1" == "$tmp_dir"/?* ]] && return 0
  if is_inner_worktree "$1"; then
    is_worktree_disposable "$1"
    return
  fi
  is_cache_in_worktree "$1" "$2"
}
(( $# > 0 )) || { echo held; exit 1; }
verdict=allowed
for t in "$@"; do
  case "$t" in "~"|"~/"*) t="$HOME\${t#\\~}";; esac
  matches=()
  if [[ "$t" == *"{"* ]]; then
    : # compgen does not expand {a,b}, so its matches are not the paths that rm gets
  elif [[ "$t" == *[*?[]* ]]; then
    while IFS= read -r m; do matches+=("$m"); done < <(compgen -G "$t")
  else
    matches=("$t")
  fi
  if (( \${#matches[@]} == 0 )); then
    printf 'path\\t%s\\n' "$t"
    is_pattern_in_temp "$t" || verdict=held
    continue
  fi
  for m in "\${matches[@]}"; do
    p=""
    case "$m" in
      */|.|..|*/.|*/..) p=$(real_dir "$m");;
      *) d=$(real_dir "$(dirname -- "$m")") && p="\${d%/}/$(basename -- "$m")";;
    esac
    printf 'path\\t%s\\n' "\${p:-$m}"
    [[ -n "$p" ]] && allowed "$p" "$m" || verdict=held
  done
done
echo "$verdict"
`;

/** The environment that a Bash command gets, as { NAME: value }. An error gives {}, so each variable is unknown. */
async function readEnv($, cwd) {
  try {
    const run = await $.process.run(["env", "-0"], { cwd, timeoutMs: 5000 });
    const pairs = run.stdout.split("\0").filter((l) => l.includes("="));
    return Object.fromEntries(pairs.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  } catch {
    return {};
  }
}

/** Runs SAFE_RM_SCRIPT: { isAllowed, paths }, where paths are the real paths rm would remove. */
async function checkRm($, risk, cwd) {
  const run = await $.process.run(["bash", "-c", SAFE_RM_SCRIPT, "blast-radius", ...risk.targets], { cwd, timeoutMs: 10000 });
  const lines = run.stdout.split("\n").filter((l) => l !== "");
  const paths = lines.filter((l) => l.startsWith("path\t")).map((l) => l.slice(5));
  return { isAllowed: run.exitCode === 0 && lines.at(-1) === "allowed", paths };
}

/** The first risk that must be held, or null if each one is allowed. */
async function firstHeldRisk($, risks, sessionCwd) {
  for (const risk of risks) {
    const check = await isAllowed($, risk, sessionCwd);
    if (!check.isAllowed) {
      return check.paths.length > 0 ? { ...risk, paths: check.paths } : risk;
    }
  }
  return null;
}

/** True for an rm whose targets are all absolute or in ~, so the folder of an earlier cd does not change them. */
export function targetsIgnoreDir(risk) {
  return risk.kind === "rm" && risk.targets.every((t) => t.startsWith("/") || t === "~" || t.startsWith("~/"));
}

/**
 * { isAllowed, paths } for one risk. Allowed: an rm of allowed paths, or a force
 * push to a branch that is not protected. paths: the real paths of an rm.
 */
async function isAllowed($, risk, sessionCwd) {
  const held = { isAllowed: false, paths: [] };
  if (risk.kind !== "rm" && !risk.isCurrentBranch) {
    return held;
  }
  try {
    const cwd = risk.dir && !targetsIgnoreDir(risk) ? await resolveDir($, sessionCwd, risk.dir) : sessionCwd;
    if (cwd === null) {
      return held;
    }
    if (risk.isCurrentBranch) {
      const branch = await currentPushBranch($, cwd);
      return { isAllowed: branch !== "" && branch !== "HEAD" && !isProtected(branch), paths: [] };
    }
    // A path with a variable the mod can't know is never allowed, and is shown as written.
    const resolved = risk.targets.filter((t) => !risk.unresolved.includes(t));
    const check = resolved.length > 0 ? await checkRm($, { ...risk, targets: resolved }, cwd) : { isAllowed: false, paths: [] };
    const unresolved = risk.unresolved.map((t) => `${t} ${UNRESOLVED_MARK}`);
    return { isAllowed: check.isAllowed && unresolved.length === 0, paths: [...check.paths, ...unresolved] };
  } catch {
    return held; // anything unexpected holds the command
  }
}

/** The index of the quote that closes the quote at index start, or the text length. */
function quoteEnd(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i += 1) {
    if (quote === '"' && text[i] === "\\") {
      i += 1;
    } else if (text[i] === quote) {
      return i;
    }
  }
  return text.length;
}

/** The index after the ) that closes the $( at index start, or the text length. Quoted parens do not count. */
function substitutionEnd(text, start) {
  let depth = 0;
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
    } else if (text[i] === "'" || text[i] === '"') {
      i = quoteEnd(text, i);
    } else if (text[i] === "(") {
      depth += 1;
    } else if (text[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return text.length;
}

/**
 * How many open and close characters are shell syntax: not quoted, not escaped,
 * and not inside a $( ). So echo "(" and \( do not count.
 */
function countUnquoted(text, open, close) {
  const counts = { open: 0, close: 0 };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
    } else if (ch === "'" || ch === '"') {
      i = quoteEnd(text, i);
    } else if (ch === "$" && text[i + 1] === "(") {
      i = substitutionEnd(text, i) - 1;
    } else if (ch === open) {
      counts.open += 1;
    } else if (ch === close) {
      counts.close += 1;
    }
  }
  return counts;
}

/** The ) characters at the end of a segment that close a ( subshell ), not a $( ) or a quoted ). */
function subshellCloses(tail) {
  const body = tail.trim().replace(/^[(\s]+/, "");
  const trailing = body.match(/\)+\s*$/)?.[0].trim().length ?? 0;
  const { open, close } = countUnquoted(body, "(", ")");
  return Math.min(trailing, Math.max(0, close - open));
}

/** The segment without the ( { that open a group and the ) } that close it. A $( ) or ${ } stays. */
function stripGrouping(segment) {
  let text = segment.trim().replace(/^[({]+\s*/, "");
  while (/[)}]$/.test(text)) {
    const counts = text.endsWith(")") ? countUnquoted(text, "(", ")") : countUnquoted(text, "{", "}");
    if (counts.close <= counts.open) {
      break;
    }
    text = text.slice(0, -1).trimEnd();
  }
  return text;
}

/**
 * Splits one segment into words as the shell does: quotes are removed and the
 * parts of a word are joined, so /tmp/"$d" is one word /tmp/$d. A $ in single
 * quotes stays, so it is treated as a variable: that can only hold more.
 */
function tokenize(text) {
  const words = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < text.length && '"\\$`'.includes(text[i + 1])) word += text[++i];
      else word += ch;
    } else if (ch === "$" && text[i + 1] === "(") {
      const end = substitutionEnd(text, i);
      word = (word ?? "") + text.slice(i, end);
      i = end - 1;
    } else if (/\s/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (ch === "\\" && i + 1 < text.length) {
      word = (word ?? "") + text[++i];
    } else {
      word = (word ?? "") + ch;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

// ---- Shell variables in rm paths ------------------------------------------
//
// A path like /tmp/$d is checked with each value that $d can have on this
// command line. A value comes from NAME=value, export/local/readonly NAME=value,
// or `for NAME in words`. A name with no assignment on the line gets its value
// from the environment. An assignment that possibly does not run (in if, while
// or case, after && or ||, in a pipe or in a subshell) keeps the old value too.
// A value the mod can't know ($(...), read, eval, a prefix assignment) makes the
// path unresolved, and an rm with an unresolved path is always held.

const MAX_PATHS = 50;
// Added after a path that has a variable the mod can't know, in the pane and the log.
const UNRESOLVED_MARK = "(unresolved)";
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const VAR_REF_RE = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/;
const BLOCK_STARTS = new Set(["if", "while", "until", "case", "select"]);
const BLOCK_ENDS = new Set(["fi", "done", "esac"]);
const BLOCK_WORDS = new Set(["then", "do", "else", "elif", "!"]);
const DECLARES = new Set(["export", "local", "readonly", "declare", "typeset"]);
const READS_INTO = new Set(["read", "mapfile", "readarray", "getopts", "unset"]);
// `$(mktemp)` with only -d, -q and -t PREFIX: a new name directly in $TMPDIR. A bare
// TEMPLATE, -p and --tmpdir=DIR can put the name in another folder, so they stay unknown.
const MKTEMP_RE = /^\$\(\s*mktemp(?:\s+(?:-[dq]+|-[dq]*t\s+[^\s/()$`]+))*\s*\)/;
// A stand-in for the random name that mktemp makes. It is one path part, never . or ..
const MKTEMP_NAME = "mktemp.XXXXXXXXXX";
// A word that is one variable and nothing more: $d or ${d}.
const BARE_VAR_RE = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;
// After one of these, any variable can have any value.
const OPAQUE = new Set(["eval", "source", ".", "let", "function"]);

// A line that matches can change what an unquoted $d splits into (IFS) or define a
// shell function, so any variable on the line can have any value.
const OPAQUE_LINE_RE = /\bIFS\b|\b[A-Za-z_][\w-]*\s*\(\s*\)/;
// Words that can make $(mktemp) run something other than the real mktemp.
const MKTEMP_REDEFINERS = new Set(["alias", "hash", "enable", "shopt", "function", "builtin"]);
// A line that matches can make $(mktemp) run something other than the real mktemp.
const MKTEMP_REDEFINED_RE = /\bmktemp\s*\(|\b(?:alias|hash|enable|shopt|function|builtin)\b|\b(?:PATH|BASH_ENV|ENV)\b/;

/** Variable state of one command line. A Set holds the possible values; null means unknown. */
function newShellState(env, command = "") {
  return {
    vars: new Map(),
    env,
    isOpaque: OPAQUE_LINE_RE.test(command),
    isMktempTrusted: !MKTEMP_REDEFINED_RE.test(command),
    depth: 0,
  };
}

function valuesOf(state, name) {
  if (state.isOpaque) {
    return null;
  }
  if (state.vars.has(name)) {
    return state.vars.get(name);
  }
  const value = state.env[name];
  return value === undefined ? null : new Set([value]);
}

function assign(state, name, values, isConditional) {
  if (values === null || !isConditional) {
    state.vars.set(name, values);
    return;
  }
  const before = valuesOf(state, name);
  state.vars.set(name, before === null ? null : new Set([...before, ...values]));
}

/** Each value a word can have after $NAME and ${NAME} are put in, or null if one can't be known. */
function expandWord(word, state) {
  let results = [""];
  let i = 0;
  while (i < word.length) {
    const ch = word[i];
    if (ch === "`") {
      return null;
    }
    if (ch !== "$") {
      results = results.map((r) => r + ch);
      i += 1;
      continue;
    }
    const mktemp = MKTEMP_RE.exec(word.slice(i));
    if (mktemp !== null) {
      const path = mktempPath(state);
      if (path === null) {
        return null;
      }
      results = results.map((r) => r + path);
      i += mktemp[0].length;
      continue;
    }
    const ref = VAR_REF_RE.exec(word.slice(i));
    const values = ref === null ? null : valuesOf(state, ref[1] ?? ref[2]);
    if (values === null) {
      return null; // $(...), ${x:-y}, $1, $?, or a name with no known value
    }
    results = results.flatMap((r) => [...values].map((v) => r + v));
    if (results.length > MAX_PATHS) {
      return null;
    }
    i += ref[0].length;
  }
  return new Set(results);
}

function expandWords(words, state) {
  const all = new Set();
  for (const word of words) {
    const values = expandWord(word, state);
    if (values === null) {
      return null;
    }
    values.forEach((v) => all.add(v));
  }
  return all;
}

/** Updates the variable state with the assignments of one segment. */
function trackVariables(segment, state, isConditional) {
  const words = tokenize(stripGrouping(segment));
  // Quotes are removed, so e''val and mktemp''() are found, and a prefix (command eval) does not hide a word.
  if (words.some((w) => OPAQUE.has(w) || w.includes("()"))) {
    state.isOpaque = true;
  }
  if (words.some((w) => MKTEMP_REDEFINERS.has(w) || /^(?:PATH|BASH_ENV|ENV)=/.test(w) || w.startsWith("mktemp("))) {
    state.isMktempTrusted = false;
  }
  while (words.length > 0 && BLOCK_WORDS.has(words[0])) {
    words.shift();
  }
  if (words.length === 0) {
    return;
  }
  if (BLOCK_ENDS.has(words[0])) {
    state.depth = Math.max(0, state.depth - 1);
    return;
  }
  if (OPAQUE.has(words[0]) || /\(\)$/.test(words[0]) || segment.includes("((")) {
    state.isOpaque = true;
    return;
  }
  const inBlock = isConditional || state.depth > 0;
  if (words[0] === "for") {
    const [, name, keyword, ...list] = words;
    if (name !== undefined && NAME_RE.test(name)) {
      const isLiteralList = keyword === "in" && list.length > 0 && list.every((w) => !/[*?[]/.test(w));
      assign(state, name, isLiteralList ? expandWords(list, state) : null, inBlock);
    }
    state.depth += 1;
    return;
  }
  if (BLOCK_STARTS.has(words[0])) {
    state.depth += 1;
    words.shift();
  }
  const isConditionalHere = inBlock || state.depth > 0;
  if (words.every((w) => ASSIGN_RE.test(w))) {
    for (const w of words) {
      const [, name, value] = ASSIGN_RE.exec(w);
      assign(state, name, expandWord(value, state), isConditionalHere);
    }
    return;
  }
  if (DECLARES.has(words[0])) {
    for (const w of words.slice(1).filter((a) => !a.startsWith("-"))) {
      const m = ASSIGN_RE.exec(w);
      if (m !== null) {
        assign(state, m[1], expandWord(m[2], state), isConditionalHere);
      } else if (NAME_RE.test(w)) {
        assign(state, w, null, false);
      }
    }
    return;
  }
  // Any other way to set a name: read d, printf -v d, a case arm `a) d=x`, or
  // a prefix `d=x cmd` (it does not change $d in the words of cmd).
  const setsNames = READS_INTO.has(words[0]) || (words[0] === "printf" && words.includes("-v"));
  for (const w of words) {
    const m = ASSIGN_RE.exec(w);
    if (m !== null) {
      assign(state, m[1], null, false);
    } else if (setsNames && NAME_RE.test(w)) {
      assign(state, w, null, false);
    }
  }
}

/**
 * True for a $(mktemp) path that is not the bare variable alone: "$d"/*, "$d/sub", "$HOME/x$d".
 * If mktemp fails, $d is empty, so the text around it is the real path: "$d"/* is /*.
 * A bare "$d" is then "", and rm removes nothing.
 */
function isUnsafeMktempPath(target, path, state) {
  return path.includes(MKTEMP_NAME) && !(BARE_VAR_RE.test(target) && path === mktempPath(state));
}

/**
 * The stand-in path of a new $(mktemp) name, or null. TMPDIR must come from the
 * environment: a TMPDIR set on the line can point anywhere. The line must not redefine mktemp. TMPDIR must be absolute with no "..".
 */
function mktempPath(state) {
  const tmpDir = state.env.TMPDIR;
  if (state.isOpaque || !state.isMktempTrusted || state.vars.has("TMPDIR") || typeof tmpDir !== "string" || !tmpDir.startsWith("/") || tmpDir.split("/").includes("..")) {
    return null;
  }
  return `${tmpDir.replace(/\/+$/, "")}/${MKTEMP_NAME}`;
}

/** rm targets with variables put in: { targets, unresolved }. */
function expandTargets(targets, state) {
  const expanded = [];
  const unresolved = [];
  for (const target of targets) {
    if (!/[$`]/.test(target)) {
      expanded.push(target);
      continue;
    }
    const values = expandWord(target, state);
    if (values === null || [...values].some((v) => isUnsafeMktempPath(target, v, state))) {
      unresolved.push(target);
      expanded.push(target);
    } else {
      expanded.push(...values);
    }
  }
  return { targets: expanded, unresolved };
}

// ---- Infrastructure tools (local additions) -------------------------------
//
// To hold another tool: add a classifier to TOOL_CLASSIFIERS that returns
// { kind, label, dir, ... } or null. Then add a branch for that kind to measure().
// The host reads $ calls from source, so measure() must call each measurer by name.

const TERRAFORM_VALUE_FLAGS = new Set(["-var", "-var-file", "-target", "-exclude"]);
const KUBECTL_VALUE_FLAGS = new Set([
  "-n", "--namespace", "--context", "--cluster", "--kubeconfig", "--user", "-s", "--server",
  "-l", "--selector", "--field-selector", "-f", "--filename", "-k", "--kustomize",
  "-o", "--output", "--grace-period", "--timeout", "--as", "--token", "--request-timeout",
]);
// The only flags that the preview copies from the held command. An allowlist, because the preview
// runs before the user answers: --server, --token, --kubeconfig or --as can send credentials to an
// attacker or run an exec plugin.
const KUBECTL_PREVIEW_FLAGS = new Set([
  "-n", "--namespace", "--context", "-l", "--selector", "--field-selector",
  "-A", "--all-namespaces", "-f", "--filename", "-R", "--recursive",
]);
const HELM_VALUE_FLAGS = new Set(["-n", "--namespace", "--kube-context", "--kubeconfig", "--timeout", "--cascade", "--description"]);
const HELM_PREVIEW_FLAGS = new Set(["-n", "--namespace", "--kube-context"]);
const HELM_UNINSTALL = new Set(["uninstall", "delete", "del", "un"]);
const KUBE_NAMESPACE_KINDS = new Set(["ns", "namespace", "namespaces"]);

/** Splits CLI args into flags, each with its value tokens, and positionals. */
function parseArgs(args, valueFlags) {
  const flags = [];
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith("-") || a === "-") {
      positionals.push(a);
      continue;
    }
    const name = a.split("=")[0];
    const takesNext = !a.includes("=") && valueFlags.has(name) && i + 1 < args.length;
    flags.push({ name, tokens: takesNext ? [a, args[i + 1]] : [a] });
    if (takesNext) {
      i += 1;
    }
  }
  return { flags, positionals };
}

/** The tokens of the flags that the predicate keeps, in order. */
function flagTokens(flags, keep) {
  return flags.filter((f) => keep(f.name)).flatMap((f) => f.tokens);
}

/** True if a --dry-run flag makes the command change nothing. */
function isDryRun(flags) {
  return flags.some((f) => f.name === "--dry-run" && f.tokens.join("=") !== "--dry-run=none");
}

function classifyTerraform(cmd, args, dir) {
  const { flags, positionals } = parseArgs(args, TERRAFORM_VALUE_FLAGS);
  const sub = positionals[0];
  const destroys = sub === "destroy" || (sub === "apply" && flags.some((f) => f.name === "-destroy" || f.name === "--destroy"));
  if (!destroys) {
    return null;
  }
  return { kind: "terraform-destroy", tool: cmd, label: `${cmd} ${sub === "apply" ? "apply -destroy" : "destroy"}`, flags, dir };
}

function classifyKubectl(cmd, args, dir) {
  const { flags, positionals } = parseArgs(args, KUBECTL_VALUE_FLAGS);
  if (positionals[0] !== "delete" || isDryRun(flags)) {
    return null;
  }
  return { kind: "kubectl-delete", tool: cmd, label: "kubectl delete", flags, targets: positionals.slice(1), dir };
}

function classifyHelm(cmd, args, dir) {
  const { flags, positionals } = parseArgs(args, HELM_VALUE_FLAGS);
  if (!HELM_UNINSTALL.has(positionals[0]) || isDryRun(flags)) {
    return null;
  }
  return { kind: "helm-uninstall", tool: cmd, label: "helm uninstall", flags, releases: positionals.slice(1), dir };
}

// A Map, so a command named like an Object method ("constructor") can't match.
const TOOL_CLASSIFIERS = new Map([
  ["terraform", classifyTerraform],
  ["tofu", classifyTerraform],
  ["kubectl", classifyKubectl],
  ["helm", classifyHelm],
]);

// ---- Measuring the blast radius -------------------------------------------

/** { summary, lines, note } for the pane. Never throws: a failed read is said, not hidden. */
async function measure($, risk, cwd) {
  try {
    if (risk.kind === "rm") {
      return await measureRm($, risk, cwd);
    }
    if (risk.kind === "migrate") {
      return notMeasured(risk, "the migration list");
    }
    if (risk.kind === "terraform-destroy") {
      return notMeasured(risk, `${risk.tool} plan`);
    }
    if (risk.kind === "kubectl-delete") {
      return await measureKubectl($, risk, cwd);
    }
    if (risk.kind === "helm-uninstall") {
      return await measureHelm($, risk, cwd);
    }
    return await measureGit($, risk, cwd);
  } catch (error) {
    return { summary: `${risk.label} (could not measure it)`, lines: [], note: `Could not measure: ${String(error?.message ?? error).slice(0, 200)}` };
  }
}

// The paths are passed to bash as arguments, never as source, so nothing in
// them runs. compgen -G expands a glob without command substitution.
const RM_SCRIPT = `
shopt -s nullglob dotglob
paths=()
for p in "$@"; do
  case "$p" in "~"|"~/"*) p="$HOME\${p#\\~}";; esac
  if [[ "$p" == *[*?[]* ]]; then
    while IFS= read -r m; do paths+=("$m"); done < <(compgen -G "$p")
  elif [[ -e "$p" || -L "$p" ]]; then
    paths+=("$p")
  fi
done
if (( \${#paths[@]} == 0 )); then echo "0 0 0"; exit 0; fi
# A relative path gets ./ in front, so find never reads a name like -delete as an action.
for i in "\${!paths[@]}"; do case "\${paths[$i]}" in /*) ;; *) paths[$i]="./\${paths[$i]}";; esac; done
files=$(find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | wc -l | tr -d ' ')
kb=$(du -skc "\${paths[@]}" 2>/dev/null | tail -n1 | cut -f1)
echo "$files $(( \${kb:-0} * 1024 )) \${#paths[@]}"
find "\${paths[@]}" \\( -type f -o -type l \\) 2>/dev/null | head -n ${LIST_MAX}
`;

/** The note under an rm report: the paths as written and, if they differ, as resolved. */
function rmPathsNote(risk) {
  const written = risk.written ?? risk.targets;
  const real = risk.paths ?? risk.targets;
  return written.join(" ") === real.join(" ") ? `Paths: ${real.join(" ")}` : `Paths: ${written.join(" ")} → ${real.join(" ")}`;
}

async function measureRm($, risk, cwd) {
  if (risk.unresolved?.length > 0) {
    return { summary: `${risk.label} ${risk.unresolved.join(" ")}`, lines: [], note: `I can't know the value of a variable in ${risk.unresolved.join(" ")}, so I can't find the exact path.` };
  }
  if (risk.targets.length === 0) {
    return { summary: "rm with no paths", lines: [], note: "No paths to expand." };
  }
  const run = await $.process.run(["bash", "-c", RM_SCRIPT, "blast-radius", ...risk.targets], { cwd, timeoutMs: 15000 });
  const [head, ...rest] = run.stdout.split("\n").filter((l) => l !== "");
  const [files, bytes, found] = (head ?? "0 0 0").split(" ").map(Number);
  if (!found) {
    const what = risk.targets.length === 1 ? risk.targets[0] : `the ${risk.targets.length} paths`;
    return { summary: `delete nothing: no file matches ${what}`, lines: [], note: "The paths don't exist, so rm has nothing to remove." };
  }
  if (!files) {
    return { summary: `delete ${found} ${found === 1 ? "path" : "paths"} with no files in ${found === 1 ? "it" : "them"}`, lines: [], note: rmPathsNote(risk) };
  }
  return {
    summary: `delete ${files} ${files === 1 ? "file" : "files"} (about ${size(bytes)})`,
    lines: rest.map((l) => l.replace(/^\.\//, "")),
    more: Math.max(0, files - rest.length),
    note: rmPathsNote(risk),
  };
}

async function measureGit($, risk, cwd) {
  if (risk.kind === "git-push-force") {
    return await measurePush($, risk, cwd);
  }
  if (risk.kind === "git-branch-delete") {
    return await measureBranchDelete($, risk, cwd);
  }
  if (risk.kind === "git-clean") {
    const flags = [];
    const paths = [];
    for (let i = 0; i < risk.args.length; i += 1) {
      const a = risk.args[i];
      if (a === "--") {
        paths.push(...risk.args.slice(i + 1));
        break;
      }
      if (a === "-e" || a === "--exclude") {
        flags.push(a, risk.args[i + 1] ?? "");
        i += 1;
      } else if (a.startsWith("--exclude=") || /^-e./.test(a)) {
        flags.push(a);
      } else if (/^-[a-zA-Z]+$/.test(a)) {
        const kept = a.replace(/[finq]/g, ""); // -n is added below; -f, -i and -q would change the dry run
        if (kept !== "-") {
          flags.push(kept);
        }
      } else if (!a.startsWith("-")) {
        paths.push(a);
      }
    }
    const run = await $.process.run(["git", "clean", "-n", ...flags, "--", ...paths], { cwd, timeoutMs: 15000 });
    if (run.exitCode !== 0) {
      return { summary: "git clean (could not dry-run it)", lines: [], note: run.stderr.trim().slice(0, 200) };
    }
    const gone = run.stdout.split("\n").filter((l) => l.startsWith("Would remove ")).map((l) => l.slice(13));
    return {
      summary: gone.length === 0 ? "remove nothing: no untracked files match" : `remove ${gone.length} untracked ${gone.length === 1 ? "path" : "paths"}`,
      lines: gone.slice(0, LIST_MAX),
      more: Math.max(0, gone.length - LIST_MAX),
      note: "From git clean -n. Untracked files are not in git, so they can't be recovered.",
    };
  }
  const status = await $.process.run(["git", "status", "--porcelain"], { cwd, timeoutMs: 15000 });
  if (status.exitCode !== 0) {
    return { summary: `${risk.label} (not a git repo here?)`, lines: [], note: status.stderr.trim().slice(0, 200) };
  }
  const rows = status.stdout.split("\n").filter((l) => l.length > 3 && !l.startsWith("??"));
  // reset --hard drops staged and unstaged changes; checkout -- . drops unstaged ones.
  const lost = risk.kind === "git-reset" ? rows : rows.filter((l) => l[1] !== " ");
  const stat = await $.process.run(["git", "diff", "--shortstat", risk.kind === "git-reset" ? "HEAD" : "--"], { cwd, timeoutMs: 15000 });
  return {
    summary: lost.length === 0 ? "discard nothing: no uncommitted changes" : `discard uncommitted changes in ${lost.length} ${lost.length === 1 ? "file" : "files"}`,
    lines: lost.slice(0, LIST_MAX).map((l) => `${l.slice(0, 2)} ${l.slice(3)}`),
    more: Math.max(0, lost.length - LIST_MAX),
    note: stat.stdout.trim() !== "" ? `${stat.stdout.trim()}. Uncommitted changes can't be recovered.` : "From git status --porcelain.",
  };
}

async function measureBranchDelete($, risk, cwd) {
  const refs = risk.remote ? risk.branches.map((b) => `${risk.remote}/${b}`) : risk.branches;
  const lines = [];
  for (const ref of refs) {
    const tip = await $.process.run(["git", "log", "-1", "--oneline", "--no-decorate", ref], { cwd, timeoutMs: 10000 });
    lines.push(tip.exitCode === 0 ? `${ref}: ${tip.stdout.trim()}` : `${ref}: no local copy`);
  }
  return {
    summary: `delete the protected ${refs.length === 1 ? "branch" : "branches"} ${refs.join(" ")}`,
    lines,
    note: risk.remote ? "The remote branch goes for every clone." : "Commits only on this branch are lost.",
  };
}

async function measurePush($, risk, cwd) {
  const positional = risk.args.filter((a) => !a.startsWith("-"));
  const remote = positional[0] ?? "origin";
  // A refspec is src:dst. With no colon, the local branch of the same name is pushed.
  const spec = (positional[1] ?? "").replace(/^\+/, "");
  let [source, branch] = spec.includes(":") ? spec.split(":") : [spec, spec];
  branch = (branch ?? "").replace(/^refs\/heads\//, "");
  if (!branch) {
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  } else if (branch === "HEAD") {
    // `git push origin HEAD` pushes the current branch to its namesake.
    const head = await $.process.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10000 });
    branch = head.stdout.trim();
    source = "HEAD";
  }
  source = source || "HEAD";
  const ref = `${remote}/${branch}`;
  const known = await $.process.run(["git", "rev-parse", "--verify", "--quiet", ref], { cwd, timeoutMs: 10000 });
  if (known.exitCode !== 0) {
    return { summary: `force-push to ${ref}`, lines: [], note: `No local copy of ${ref}, so I can't tell which commits the push would drop. Run git fetch first.` };
  }
  const log = await $.process.run(["git", "log", "--oneline", "--no-decorate", `${source}..${ref}`], { cwd, timeoutMs: 15000 });
  const dropped = log.stdout.split("\n").filter((l) => l !== "");
  return {
    summary: dropped.length === 0 ? `force-push to ${ref}: drops no commits` : `force-push to ${ref}: drops ${dropped.length} ${dropped.length === 1 ? "commit" : "commits"}`,
    lines: dropped.slice(0, LIST_MAX),
    more: Math.max(0, dropped.length - LIST_MAX),
    note: `Commits on ${ref} that ${source} doesn't have, as of the last fetch.`,
  };
}

const KUBE_TIMEOUT_MS = 30000;

// terraform plan and the migration listers run code from the folder (providers, external data,
// manage.py, bin/rails). The agent can write that folder, so the hook does not run them.
function notMeasured(risk, tool) {
  return { summary: `${risk.label} (not measured)`, lines: [], note: `The hook does not run ${tool} before you answer, because it runs code from the folder.` };
}

/** The kubectl get argv that lists what a held kubectl delete removes. */
export function kubectlPreviewArgv(risk) {
  const scope = flagTokens(risk.flags, (name) => KUBECTL_PREVIEW_FLAGS.has(name));
  return [risk.tool, "get", ...risk.targets, ...scope, "-o", "name"];
}

async function measureKubectl($, risk, cwd) {
  const argv = kubectlPreviewArgv(risk);
  const run = await $.process.run(argv, { cwd, timeoutMs: KUBE_TIMEOUT_MS });
  if (run.exitCode !== 0) {
    return { summary: `${risk.label} (could not list it)`, lines: [], note: `kubectl get failed: ${lastLine(run.stderr)}` };
  }
  const gone = run.stdout.split("\n").filter((l) => l !== "");
  const cascades = KUBE_NAMESPACE_KINDS.has(risk.targets[0]) || gone.some((l) => l.startsWith("namespace/"));
  return {
    summary: gone.length === 0 ? "delete nothing: no resource matches" : `delete ${gone.length} ${gone.length === 1 ? "resource" : "resources"}`,
    lines: gone.slice(0, LIST_MAX),
    more: Math.max(0, gone.length - LIST_MAX),
    note: cascades ? "A namespace delete also deletes every resource in it." : `From ${argv.join(" ")}.`,
  };
}

async function measureHelm($, risk, cwd) {
  if (risk.releases.length === 0) {
    return { summary: "helm uninstall with no release", lines: [], note: "No release names to look up." };
  }
  const scope = flagTokens(risk.flags, (name) => HELM_PREVIEW_FLAGS.has(name));
  const gone = [];
  const missing = [];
  for (const release of risk.releases) {
    const run = await $.process.run([risk.tool, "get", "manifest", release, ...scope], { cwd, timeoutMs: KUBE_TIMEOUT_MS });
    if (run.exitCode === 0) {
      gone.push(...manifestResources(run.stdout));
    } else {
      missing.push(release);
    }
  }
  return {
    summary: `delete ${gone.length} ${gone.length === 1 ? "resource" : "resources"} in ${risk.releases.length - missing.length} ${risk.releases.length - missing.length === 1 ? "release" : "releases"}`,
    lines: gone.slice(0, LIST_MAX),
    more: Math.max(0, gone.length - LIST_MAX),
    note: missing.length > 0 ? `Couldn't read the manifest of: ${missing.join(" ")}.` : "From helm get manifest. Resources with helm.sh/resource-policy: keep stay.",
  };
}

/** kind/name for each document of a rendered Kubernetes manifest. */
export function manifestResources(manifest) {
  return manifest.split(/^---\s*$/m).flatMap((doc) => {
    const kind = doc.match(/^kind:\s*(\S+)/m)?.[1];
    const name = doc.match(/^metadata:\s*\n(?:[ \t]+.*\n)*?[ \t]+name:\s*["']?([^"'\s]+)/m)?.[1];
    return kind && name ? [`${kind.toLowerCase()}/${name}`] : [];
  });
}

function lastLine(text) {
  return text.trim().split("\n").pop()?.slice(0, 200) ?? "";
}

function size(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${bytes || 0} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = -1;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

// ---- Drawing --------------------------------------------------------------

// The pane shows the risky segment, not the whole command, and caps each text.
// A pane taller than its rows scrolls, and then ↑/↓ scroll instead of moving
// between the buttons. The pane width is not known here, so wrapped text gets
// a row for each TEXT_ROW_CHARS characters.
const SEGMENT_CHARS_MAX = 240;
const SUMMARY_CHARS_MAX = 120;
const NOTE_CHARS_MAX = 240;
const TEXT_ROW_CHARS = 80;
const FIXED_ROWS = 11; // border, title, labels, gaps, buttons, hint
const PANE_LIST_MAX = 5;
const PANE_ROWS_MAX = 30;

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The report with its summary and note cut, so neither the pane nor the deny message grows. */
function clipReport(report) {
  return { ...report, summary: clip(report.summary, SUMMARY_CHARS_MAX), note: report.note && clip(report.note, NOTE_CHARS_MAX) };
}

function textRows(text) {
  return text ? Math.ceil(text.length / TEXT_ROW_CHARS) : 0;
}

/** The paths, resources or branches a risk acts on, or null if it has none to list. */
export function riskTargets(risk) {
  switch (risk.kind) {
    case "rm":
      return risk.paths ?? risk.targets; // the real paths, after variables and .. are resolved
    case "kubectl-delete":
      return risk.targets;
    case "helm-uninstall":
      return risk.releases;
    case "git-branch-delete":
      return risk.branches;
    case "git-push-force":
      return pushTargets(risk.args).refspecs;
    default:
      return null;
  }
}

/** The first PANE_LIST_MAX items, and how many more there are. */
function capList(items, extra = 0) {
  return { shown: items.slice(0, PANE_LIST_MAX), more: extra + Math.max(0, items.length - PANE_LIST_MAX) };
}

/**
 * What the command does, in one line: the tool, its flags and its folder. The
 * targets are listed above it. A kind with no targets shows its segment. An rm
 * shows no folder if each target is absolute, because the folder changes nothing.
 */
function commandLine(state) {
  if (riskTargets(state.risk) === null) {
    return clip(state.risk.segment ?? state.command, SEGMENT_CHARS_MAX);
  }
  return state.cwd && !targetsIgnoreDir(state.risk) ? `${state.risk.label} in ${state.cwd}` : state.risk.label;
}

/** A line that says the risky segment is part of a longer command, or null. */
function commandContext(state) {
  const lineCount = state.command.split("\n").length;
  if (lineCount > 1) {
    return `Part of a ${lineCount}-line command`;
  }
  return state.command.trim() === state.risk.segment ? null : "Part of a longer command";
}

function listRows({ shown, more }) {
  return shown.length + (more ? 1 : 0);
}

function paneRows(state) {
  const { report } = state;
  const targets = riskTargets(state.risk);
  const targetRows = targets === null ? 0 : 1 + listRows(capList(targets));
  const textRowCount = textRows(commandLine(state)) + textRows(report.summary) + textRows(report.note);
  return Math.min(PANE_ROWS_MAX, FIXED_ROWS + textRowCount + targetRows + listRows(capList(report.lines, report.more ?? 0)));
}

function listTexts(Text, prefix, { shown, more }) {
  const texts = shown.map((line, i) => Text({ key: `${prefix}${i}`, children: `  ${line}`, wrap: "truncate-end" }));
  return more ? [...texts, Text({ key: `${prefix}more`, dimColor: true, children: `  + ${more} more` })] : texts;
}

function draw(t, state) {
  const { Box, Text, Button } = t;
  const { report } = state;
  const targets = riskTargets(state.risk);
  const list = listTexts(Text, "l", capList(report.lines, report.more ?? 0));
  // The buttons answer the call this pane was drawn for, never whichever one is held now.
  const decide = (choice) => () => {
    if (state.decision === null) {
      state.decision = choice;
    }
  };
  return Box({
    flexDirection: "column",
    borderStyle: "round",
    borderColor: "yellow",
    paddingX: 1,
    children: [
      Text({ key: "title", bold: true, color: "yellow", children: `⚠ Blast Radius · ${state.risk.label}` }),
      targets === null ? null : Text({ key: "targets", dimColor: true, children: `Targets (${targets.length})` }),
      targets === null ? null : Box({ key: "target-list", flexDirection: "column", children: listTexts(Text, "t", capList(targets)) }),
      Text({ key: "cmd", dimColor: true, children: commandContext(state) ?? "Command" }),
      Text({ key: "cmd-text", bold: true, children: commandLine(state), wrap: "wrap" }),
      Text({ key: "sum", children: [Text({ dimColor: true, children: "Would    " }), Text({ color: "red", bold: true, children: report.summary })], wrap: "wrap" }),
      Box({ key: "list", flexDirection: "column", marginTop: 1, children: list }),
      report.note ? Text({ key: "note", dimColor: true, italic: true, children: report.note, wrap: "wrap" }) : null,
      // One button per row, so ↑/↓ move between them; ←/→ belong to the engine.
      Box({
        key: "buttons",
        flexDirection: "column",
        marginTop: 1,
        children: [
          Button({ key: "proceed", label: "Proceed", hotkey: "1", plain: true, onPress: decide("proceed") }),
          Button({ key: "cancel", label: "Cancel", hotkey: "2", plain: true, autoFocus: true, onPress: decide("cancel") }),
        ],
      }),
      Text({ key: "hint", dimColor: true, children: "Claude is waiting on your answer · ↑/↓ and Enter, or 1/2" }),
    ],
  });
}
