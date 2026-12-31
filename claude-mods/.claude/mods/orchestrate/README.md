# orchestrate

A timer that starts a fresh context in the sessions of an orchestrator run (the `orchestrate` skill). It acts only in registered interactive sessions. Every 10 s it reads the state and does one step:

| Condition | Action |
|---|---|
| The context has 400,000 tokens | It sends one instruction: finish the current step, write the handoff, run `orch.py ready <run>`, and end the turn. |
| The turn ended and there is no marker | It repeats the instruction one time, if the first one went into a running turn. |
| The `ready` marker is newer than the instruction, and the session is idle | It runs `/clear`, deletes the marker, and sends the restart command. |
| A turn started after the marker | It asks for a new handoff, because the old one can miss facts of that turn. |
| The context has 500,000 tokens and there is no marker | It repeats the instruction one time and shows a warning. |

It does not clear while a question or a permission prompt is open, or while the prompt box has text. It tries again at the next step of the timer. It does nothing for a worker with the status `WAITING`, `DONE`, or `BLOCKED`.

It never clears without the marker. If a call fails, it shows a warning and stops until the next context. The session continues as normal.

In a running turn, the instruction is a row for the next model request (`$.session.append`). `$.prompt.submit({ wait: false })` is not used: with the REPL, it can wait until the turn ends.

The limits are constants in `hooks/register.ts`. A model with a context window below 400,000 tokens never gets to the limit: auto-compact is the safety net.

## Contract with orch.py

The root is `ORCH_ROOT`, or `~/.local/state/claude-handoffs`.

The registration is a JSON file:

- Orchestrator: `<root>/.sessions/<session-id>.json`. `orch.py register <run>` writes it. `/clear` gives a new session ID, so `/orchestrate continue` must register again.
- Worker: `<root>/<run>/session-<worker>.json`. `orch.py start` writes it, and sets `ORCH_RUN`, `ORCH_WORKER`, and `ORCH_ROOT` in the environment of the worker.

| Key | Value |
|---|---|
| `run`, `role`, `name` | The run, `orchestrator` or `worker`, and the name of the worker (or `orchestrator`) |
| `ready` | The path of the marker: `<root>/<run>/ready-<name>` |
| `status` | The path of the status file of the worker, or `null` |
| `handoff` | The path of `RESUME.md` or `progress-<worker>.md` |
| `ready_command` | The command that writes the marker |
| `restart` | A slash command if it starts with `/`, else a prompt |

`orch.py ready <run>` writes the marker. It refuses if the handoff does not exist or is older than 10 minutes. The mod uses only the modification time of the marker.

## Check

```bash
claude plugin validate .
claude plugin test .
```
