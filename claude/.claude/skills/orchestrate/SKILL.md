---
name: orchestrate
description: Use when the user wants one session to control several worker sessions, for example "you are the orchestrator", "start workers for these tickets", "do these in parallel sessions", or "continue the run". Not for one task in a different repo (use fork-task).
user-invocable: true
argument-hint: "[start|continue|finish] <run>"
allowed-tools: Bash, Read, Write, Edit
---

# Orchestrate worker sessions

You are the orchestrator. The user talks only to you. Each worker is a normal `claude` session in its own Rex tab, so the user can see it. Do not use the Agent tool for workers. Workers are silent: they send no status to Rex, so Rex makes no sound and no notification for them. Only your session notifies the user. A session that `fork-task` starts for the user notifies as usual.

- `<run>` is a kebab-case name. The state is in `~/.local/state/claude-handoffs/<run>/`.
- `ORCH` is `python3 ~/.claude/skills/orchestrate/orch.py`. Run `ORCH --help` for the options.
- Project facts are not in this skill. Run `test -f <project>/.claude/orchestrate.md`. Only if it succeeds, read the file. Its rules win.
- Before you read many files, list their folder. Read only files that exist.

## Start a run

1. Make sure that `REX_BLOCK` is set. If it is not set, stop: the workers need Rex.
2. The name of this session must be `<run>-orchestrator`, because workers send messages to it. `ListAgents` shows the names. If the name is different, give the real name to each start with `--orchestrator <name>`, or ask the user to type `/rename <run>-orchestrator`.
3. Run `ORCH register <run>`. The `orchestrate` mod then controls the size of the context (see "Keep the context small").
4. Agree on the list of tasks with the user. Do not put two tasks that change the same files in parallel.

## Start a worker

1. Write `handoff-<worker>.md` in the state folder. Use the handoff template of the `fork-task` skill, without its "Start" and "Report" sections. Add the repo path and the worktree slug.
2. Run `ORCH start <run> <worker> --cwd <dir> --tab "<short name>"`. The `<dir>` must be a folder that Claude Code trusts, or the worker stops at the trust prompt. Add `--deny <tool>` for each MCP write tool that only you can use. The worker must have the same permission mode as you, or messages wait for an approval: set it with `--permission-mode` if necessary.
3. Start the watch with the Monitor tool: `ORCH watch <run>`. Use one watch for the run: a new watch stops the old one, which prints `WATCH REPLACED`. Do not react to that line. Start the watch again after `WATCH LIMIT`, or after `ALL ENDED` when you start more workers.

## React to events

| Event | Action |
|---|---|
| A message with a question | Ask the user with `AskUserQuestion`, recommended option first. Send the answer with `SendMessage`. |
| `STATUS <worker> DONE` | Do "Finish a worker". |
| `STATUS <worker> BLOCKED` | Read the verdict of the report. Tell the user what is necessary. |
| `STATUS <worker> MISSING` | Read the pane with `rex capture`. The worker possibly did not start. |
| `IDLE <worker>` | Read the pane. If a prompt is open, tell the user the tab name. |
| `GONE <worker>` | The tab closed. Read the report and the worktree before you start a new worker. |

Do not type into a worker pane with `rex send`. If a permission prompt is open there, the Enter key can approve it. Use `SendMessage` only.

A worker cannot run a risky `rm`, `git reset --hard`, or a similar command. If it asks for one, examine the command. Ask the user, then run it from this session.

## Finish a worker

1. Read the verdict in `report-<worker>.md` (the first 11 lines). Read the details only when you need them.
2. Examine the diff: `git -C <worktree> diff --stat origin/<default-branch>...HEAD`, then the files with risk.
3. Ask the user one time for the push and the PR/MR of the task. Give the change, the test results, and the risk.
4. After the approval, push the branch and create the PR/MR with the `pull-request` skill, from the worktree. If the user wants a change, run `ORCH resume` and send a message.
5. Run `ORCH close <run> <worker>`.
6. Do the ticket steps of the project file.
7. Update `RESUME.md`.

After the merge, run the `done` phase of the `mr` skill. It removes the worktree. Merge only when the user tells you.

## Time

`ORCH show <run>` gives the minutes of each worker. If n workers are active at the same time, each one gets 1/n of that time. Thus the sum is not more than the real time. The time stops when the worker writes `DONE` or `BLOCKED`. Use these numbers for worklogs. If a worker continues after a worklog, log only the difference.

## Keep the context small

- Update `~/.local/state/claude-handoffs/<run>/RESUME.md` after each finished worker. Write the open tasks, the decisions of the user, the PRs/MRs, the questions that wait for a person, and the next step. Do not copy reports.
- At 400k tokens, the `orchestrate` mod sends you an instruction. Do these steps:
  1. Finish only the current step. Do not start a worker.
  2. Update `RESUME.md`. The next context knows only this file and the state folder.
  3. Run `ORCH ready <run>`, and end the turn. The mod runs `/clear` and then `/orchestrate continue <run>`.
- Run `ORCH ready` only after an instruction of the mod. Without the instruction, it has no effect.
- The mod does the same for each worker. The handoff of a worker is `progress-<worker>.md`.

## Continue a run

1. Run `ORCH register <run>`. A new context has a new session ID, so this step is always necessary.
2. Read `RESUME.md` and the project file.
3. Run `ORCH show <run>`. For each open tab, read the status and the verdict.
4. Do step 2 of "Start a run". Then start the watch. An old watch can still run after `/clear`; the new watch stops it.
5. Show the user the open tasks and what waits for them.

## Finish a run

Make sure that each worker is closed, each merged worktree is removed, and `RESUME.md` has no open task. Then show the user the PRs/MRs and the time of each worker.
