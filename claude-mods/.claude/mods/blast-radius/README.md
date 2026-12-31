# blast-radius

A fork of [blast-radius](https://github.com/anthropics/claude-code-playground/tree/main/claude-code/mods/blast-radius) (Apache-2.0), from upstream commit `569c528`.

## Local changes

The mod also holds these commands and shows what they change:

| Command | What the pane shows |
|---|---|
| `terraform`/`tofu destroy`, `apply -destroy` | Not measured. |
| `kubectl delete` | The resources from `kubectl get` with the same scope flags. |
| `helm uninstall` (`delete`, `del`, `un`) | The resources in `helm get manifest`. |

The preview runs before you answer, so it does not run code from the folder of the command. Thus the mod does not run `terraform plan` or the migration list (`manage.py`, `bin/rails`). The kubectl and helm previews keep only the namespace, context, selector and file flags. They remove `--server`, `--token`, `--as` and `--kubeconfig`, because these can send your credentials to a different server.

A `--dry-run` (not `none`) command runs and is not held.

An `rm -r`/`rm -f` runs and is not held if each path is one of these:

- A path inside `/tmp` (not `/tmp` itself).
- A path inside `$TMPDIR` (not `$TMPDIR` itself). On macOS, this is `/var/folders/…/T`. The mod ignores a `$TMPDIR` that is `/` or a parent of `$HOME`.
- A linked worktree inside the main worktree of its repo (for example `.worktrees/feature`), if it has no work that can be lost.
- A known cache inside such a worktree. Other files inside a worktree are still held.

A linked worktree has work that can be lost if one of these is true. If git fails, the mod holds the command:

- `git status --porcelain --ignored --untracked-files=all` shows a tracked change, an untracked file, or an ignored file that is not in a known cache (for example `.env`).
- A tracked file has the flag `assume-unchanged` or `skip-worktree` (also in a sparse checkout). `git status` does not show a change in it.
- There is a different git repo in it, also in a cache folder.
- HEAD is detached, and its commit is on no branch and no remote branch.

A known cache must pass all these checks. If a check fails or git is not available, the mod holds the command:

- The name is `__pycache__`, `.pytest_cache`, `.ruff_cache`, `.mypy_cache`, `node_modules`, `.terraform` or `.terraform.lock.hcl`.
- The real parent folder is in the linked worktree, not in a different repo below it. The parent folder as written must exist.
- Git has no tracked file at the path, and no file that is not ignored.
- There is no `.git` below the path.
- If the path ends in `/`, it is a real folder and not a symbolic link.

A cache that does not exist yet passes, so `pytest; rm -rf .pytest_cache` is not held. An ignored file that you put in a cache folder is lost with no hold.

The mod can't know the real paths of a path with a `{`, or of a glob that matches nothing. It splits the path at the last `/` before the first `{` or glob character. The command runs only if both parts pass:

- The first part is a folder that exists. Its real path is `/tmp` or `$TMPDIR`, or is below one of them.
- The rest has no `/` and no `..` (a range such as `{1..3}` is permitted), and it can't make an empty name or `.`.

So `/tmp/{a,b}`, `$TMPDIR/x-{1..3}` and `/tmp/old_*` with no match run. `/tmp/{a,../Users/x}`, `/tmp/{,a}`, `{a,/etc}` and `/tmp/{a,b}/c` are held.

If each path is absolute or starts with `~`, the mod ignores an earlier `cd` on the line. So `cd $d; rm -rf /tmp/x` is not held because of `$d`.

The mod checks the real path, not the text:

- It puts in each value that a variable can have on the line: `d=…`, `export d=…`, `for d in …`. A variable with no assignment on the line gets its value from the environment.
- An assignment that possibly does not run (in `if`/`while`/`case`, after `&&`/`||`, in a pipe or in `( )`) keeps the old value too. Each value must pass.
- It resolves the deepest folder that exists, symlinks included. Then it applies `.` and `..` to the rest. So `/tmp/$d` with `d=../Users/x` is `/private/Users/x` and is held.
- `$(mktemp)` with only `-d`, `-q` and `-t PREFIX` is a new path inside `$TMPDIR`. So `d=$(mktemp -d); …; rm -rf "$d"` is not held. The `rm` target must be the variable alone. Any text around it (`"$d"/*`, `"$d/sub"`, `"$HOME/x$d"`) makes the path unresolved, because a failed `mktemp` leaves `$d` empty. A template, `-p`, `--tmpdir=DIR`, or a `TMPDIR` set on the line also makes the path unresolved. If the assignment possibly does not run (`cd x && d=$(mktemp -d)`), the path stays unresolved too.
- A value it can't know (another `$(…)`, `` `…` ``, `read`, `eval`, `d=x rm …`) makes the path unresolved. An unresolved `rm` is always held.

The pane shows the real paths, and the note shows the paths as written.

The mod holds a git push or branch command only if it deletes or force-pushes `main` or `master`:

- `git push --force`, `-f`, `--force-with-lease`, or `+ref` to `main`/`master`. A force push with no refspec is held if the current branch pushes to `main`/`master`.
- `git push --mirror`, and `git push --force --all`.
- `git push --delete main`, `git push origin :main`, `git branch -D main`.

The mod examines every segment of a command line, so one allowed `rm` does not let a later risky segment run. The text of a heredoc is data, so the mod does not examine it.

The pane does not show the whole command, so it does not scroll. It shows the first 5 targets and the number of the others, then the tool, its flags and its folder. For an `rm`, it shows the folder only if a target is a relative path. A command with no targets (`git reset --hard`, migrations) shows its risky segment, cut at 240 characters. It shows one button on each row. Use ↑/↓ and Enter, or press `1` (Proceed) or `2` (Cancel).

When the pane waits for an answer, the mod sets the tmux state of the session to `waiting` with `~/.config/tmux/claude-state.sh`. The status bar then shows `●`. The pane is not a permission prompt, so the `Notification` hook does not fire for it.

## Worker sessions

If `CLAUDE_WORKER=1` is in the environment, the mod does not open the pane. It denies the command immediately and tells the worker to ask the orchestrator.

## Decision log

Each held command adds one JSON line to `~/.claude/blast-radius.log`. If `XDG_STATE_HOME` is set, the file is `$XDG_STATE_HOME/claude/blast-radius.log`. The mod creates the file with mode `0600`.

```json
{"ts":"2026-11-24T08:00:00.000Z","decision":"proceed","kind":"rm","label":"rm -rf","cwd":"/repo","segment":"rm -rf build","targets":["/repo/build"],"command":"make && rm -rf build"}
```

- `decision` is `proceed`, `cancel`, `timeout`, `interrupted`, `error` or `worker`.
- `targets` is the list from the pane (paths, resources, releases, branches), or `null`. An unresolved path shows as written, with ` (unresolved)` after it.
- The log removes heredoc bodies. The masking is best effort: a quoted value with spaces can keep its end. It masks secret flags (`--token`, `--password`, `--api-key`), `NAME=value` assignments, URL credentials and `Authorization` headers. Then it cuts each text at 1000 characters.
- If the write fails, the mod shows a toast. The decision does not change.

Count the decisions:

```bash
log=~/.claude/blast-radius.log
jq -r .decision "$log" | sort | uniq -c
jq -r '[.kind, .decision] | @tsv' "$log" | sort | uniq -c | sort -rn
```

Find the commands that you allow most, to add allow rules:

```bash
jq -r 'select(.decision == "proceed") | .segment' "$log" | sort | uniq -c | sort -rn | head -20
```

## Load

`settings.json` sets `CLAUDE_CODE_PLUGIN_DIRS` to `~/.claude/mods`. Stow links the `mods` folder there. Each session loads the mod and reloads it when a file changes.

## Add a command

1. Write a classifier `(cmd, args, dir) => risk | null` in `hooks/blast-radius.mjs`.
2. Add the classifier to `TOOL_CLASSIFIERS`.
3. Write a measurer `($, risk, cwd) => { summary, lines, more, note }`.
4. Add a branch for `risk.kind` to `measure()`. Call the measurer by name, because the validator reads `$` calls from source.
5. Add tests to `tests/classify.test.ts`.

## Check

```bash
claude plugin validate .
claude plugin test .
bash tests/safe-rm.test.sh
```

`claude plugin test` cannot start a process. So `safe-rm.test.sh` runs the `rm` check with bash in a scratch repo.
