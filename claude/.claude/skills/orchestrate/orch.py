#!/usr/bin/env python3
"""Start, watch, and close the worker sessions of an orchestrator run. Each worker is a claude session in a Rex tab.

State: ~/.local/state/claude-handoffs/<run>/ (ORCH_ROOT replaces the parent folder)
  handoff-<worker>.md   the task, written by the orchestrator before the start
  status-<worker>       RUNNING, WAITING, DONE, or BLOCKED, written by the worker
  report-<worker>.md    the result, written by the worker
  worker-<worker>.json  the Rex tab and the time segments, written only by this script
  progress-<worker>.md  the handoff of a worker to its next context. RESUME.md is the handoff of the orchestrator.
  session-<worker>.json the registration of a worker for the orchestrate mod
  ready-<name>          the marker that the handoff is written. The mod clears the context only after it.
  watch                 the id of the newest watch
The registration of an orchestrator is ../.sessions/<session-id>.json. The README of the orchestrate mod gives the format.
"""

import argparse
import dataclasses
import hashlib
import itertools
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

DEFAULT_ROOT = "~/.local/state/claude-handoffs"
PROTOCOL = Path(__file__).resolve().parent / "worker-protocol.md"
SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
ENDED = frozenset({"DONE", "BLOCKED"})
STATUSES = ENDED | {"RUNNING", "WAITING"}
MISSING = "MISSING"
# Without these variables, Claude Code sends no terminal notification and the Rex start hook does not tell the worker to rename the session.
UNSET = ("TERM_PROGRAM", "TERM_PROGRAM_VERSION", "REX_APP", "REX_BLOCK")
# CLAUDE_CODE_DISABLE_TERMINAL_TITLE also stops the status reports (OSC 7501). Rex makes its sounds and notifications from them.
WORKER_ENV = ("CLAUDE_WORKER=1", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1")
# A second layer below the rule-guard mod. This pattern does not match `git -C <dir> push`.
DENIED_TOOLS = "AskUserQuestion,Bash(git push *),Bash(gh pr create *),Bash(gh pr merge *),Bash(glab mr create *),Bash(glab mr merge *)"
POLL_SECONDS = 15.0
IDLE_SECONDS = 180.0
LIMIT_SECONDS = 1740.0
ORCHESTRATOR = "orchestrator"
SESSIONS = ".sessions"
SESSION_ID = re.compile(r"[A-Za-z0-9-]+")
HANDOFF_FRESH_SECONDS = 600.0


class OrchError(Exception):
    """An error that the orchestrator can correct."""


@dataclasses.dataclass(frozen=True)
class Segment:
    start: float
    end: float | None = None


@dataclasses.dataclass(frozen=True)
class Worker:
    name: str
    window: str
    block: str
    segments: tuple[Segment, ...]
    is_closed: bool = False


@dataclasses.dataclass(frozen=True)
class Registration:
    """What the orchestrate mod must know about a session. A restart that starts with "/" is a slash command."""

    run: str
    role: str
    name: str
    ready: str
    status: str | None
    handoff: str
    ready_command: str
    restart: str


def root() -> Path:
    return Path(os.environ.get("ORCH_ROOT", DEFAULT_ROOT)).expanduser()


def write_json(path: Path, data: dict) -> None:
    draft = path.with_suffix(".tmp")
    draft.write_text(json.dumps(data, indent=1))
    draft.replace(path)


@dataclasses.dataclass(frozen=True)
class Run:
    name: str

    @property
    def folder(self) -> Path:
        return root() / self.name

    def path(self, kind: str, worker: str, suffix: str = "") -> Path:
        return self.folder / f"{kind}-{worker}{suffix}"

    def load(self, name: str) -> Worker:
        path = self.path("worker", name, ".json")
        if not path.exists():
            raise OrchError(f"no worker {name} in run {self.name}")
        data = json.loads(path.read_text())
        return Worker(**{**data, "segments": tuple(Segment(**s) for s in data["segments"])})

    def save(self, worker: Worker) -> None:
        write_json(self.path("worker", worker.name, ".json"), dataclasses.asdict(worker))

    def workers(self) -> list[Worker]:
        files = sorted(self.folder.glob("worker-*.json"))
        return [self.load(f.stem.removeprefix("worker-")) for f in files]

    def status(self, name: str) -> str:
        path = self.path("status", name)
        words = path.read_text().split() if path.exists() else []
        return words[0].strip(":").upper() if words else MISSING


def slug(text: str) -> str:
    if not SLUG.fullmatch(text):
        raise argparse.ArgumentTypeError(f"{text!r} is not kebab-case")
    return text


def rex(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["rex", *args], capture_output=True, text=True, check=False)


def rex_json(group: str, verb: str, *args: str) -> dict:
    # --json goes before args: after a "--" it is a part of the command of the new tab.
    ran = rex(group, verb, "--json", *args)
    if ran.returncode != 0:
        raise OrchError(f"rex {group} {verb} failed: {(ran.stderr or ran.stdout).strip()}")
    return json.loads(ran.stdout)


# ---- Time ----


def ended_at(run: Run, worker: Worker, now: float) -> float:
    """The end of the open segment: the time of the last status write if the worker ended, else now."""
    if run.status(worker.name) not in ENDED:
        return now
    return max(worker.segments[-1].start, min(now, run.path("status", worker.name).stat().st_mtime))


def close_segment(run: Run, worker: Worker, now: float) -> Worker:
    last = worker.segments[-1]
    if last.end is not None:
        return worker
    closed = Segment(last.start, ended_at(run, worker, now))
    return dataclasses.replace(worker, segments=(*worker.segments[:-1], closed))


def shares(segments: dict[str, tuple[Segment, ...]]) -> dict[str, float]:
    """The seconds of each worker. Time with n active workers counts 1/n for each one."""
    result = dict.fromkeys(segments, 0.0)
    edges = sorted({t for spans in segments.values() for s in spans for t in (s.start, s.end)})
    for start, end in itertools.pairwise(edges):
        active = [n for n, spans in segments.items() if any(s.start <= start and s.end >= end for s in spans)]
        for name in active:
            result[name] += (end - start) / len(active)
    return result


# ---- Registration for the orchestrate mod ----


def registration(run: Run, name: str, restart: str) -> Registration:
    is_worker = name != ORCHESTRATOR
    return Registration(
        run=run.name,
        role="worker" if is_worker else ORCHESTRATOR,
        name=name,
        ready=str(run.path("ready", name)),
        status=str(run.path("status", name)) if is_worker else None,
        handoff=str(run.path("progress", name, ".md") if is_worker else run.folder / "RESUME.md"),
        ready_command=f"python3 {shlex.quote(str(Path(__file__).resolve()))} ready {run.name}",
        restart=restart,
    )


def session_file() -> Path:
    session_id = os.environ.get("CLAUDE_CODE_SESSION_ID", "")
    if not SESSION_ID.fullmatch(session_id):
        raise OrchError("CLAUDE_CODE_SESSION_ID is not set or not valid")
    return root() / SESSIONS / f"{session_id}.json"


def registered() -> Registration:
    """The registration of this session."""
    worker = os.environ.get("ORCH_WORKER")
    path = Run(os.environ.get("ORCH_RUN", "")).path("session", worker, ".json") if worker else session_file()
    if not path.exists():
        raise OrchError("this session is not registered. An orchestrator must use register first.")
    return Registration(**json.loads(path.read_text()))


# ---- Commands ----


def register(run: Run, _: argparse.Namespace) -> None:
    if os.environ.get("ORCH_WORKER"):
        raise OrchError("start registered this worker. Only an orchestrator uses register.")
    path = session_file()
    path.parent.mkdir(parents=True, exist_ok=True)
    run.folder.mkdir(parents=True, exist_ok=True)
    for old in path.parent.glob("*.json"):
        if old != path and json.loads(old.read_text())["run"] == run.name:
            old.unlink()
    write_json(path, dataclasses.asdict(registration(run, ORCHESTRATOR, f"/orchestrate continue {run.name}")))
    print(f"registered this session as the orchestrator of {run.name}")


def ready(run: Run, _: argparse.Namespace) -> None:
    session = registered()
    if session.run != run.name:
        raise OrchError(f"this session is registered for the run {session.run}")
    handoff = Path(session.handoff)
    if not handoff.exists() or time.time() - handoff.stat().st_mtime > HANDOFF_FRESH_SECONDS:
        raise OrchError(f"write the handoff first: {handoff}")
    Path(session.ready).write_text(f"{os.environ.get('CLAUDE_CODE_SESSION_ID', '')}\n")
    print("ready. End the turn now. The mod then clears the context and continues the run.")


def start(run: Run, args: argparse.Namespace) -> None:
    name = args.worker
    if name == ORCHESTRATOR:
        raise OrchError(f"{ORCHESTRATOR} is not a valid name for a worker")
    handoff = run.path("handoff", name, ".md")
    if not handoff.exists():
        raise OrchError(f"write the handoff first: {handoff}")
    if run.path("worker", name, ".json").exists():
        raise OrchError(f"worker {name} exists. To continue it, use resume.")
    cwd = Path(args.cwd).expanduser().resolve()
    if not cwd.is_dir():
        raise OrchError(f"directory not found: {cwd}")
    block = os.environ.get("REX_BLOCK")
    claude = shutil.which("claude")
    if not block or not claude:
        raise OrchError("REX_BLOCK is not set, or claude is not in PATH")
    status = run.path("status", name)
    progress = run.path("progress", name, ".md")
    intro = f"You are worker {name} of the run {run.name}. Read {PROTOCOL} whole and follow it. Then read {handoff}"
    files = (
        f"Orchestrator session: {args.orchestrator or run.name + '-orchestrator'}. "
        f"Status file: {status}. Report file: {run.path('report', name, '.md')}. Progress file: {progress}."
    )
    prompt = f"{intro} and do the task in it. {files}"
    restart = f"{intro} and {progress}. Your context was cleared. Continue the task at the next step of the progress file. {files}"
    options = [f"--{key.replace('_', '-')}={value}" for key in ("model", "permission_mode") if (value := getattr(args, key))]
    unset = [word for variable in UNSET for word in ("-u", variable)]
    command = [
        "env",
        *unset,
        *WORKER_ENV,
        f"ORCH_RUN={run.name}",
        f"ORCH_WORKER={name}",
        f"ORCH_ROOT={root()}",
        claude,
        "-n",
        f"{run.name}-{name}",
        *options,
        "--disallowed-tools",
        ",".join([DENIED_TOOLS, *args.deny]),
        "--",
        prompt,
    ]
    status.write_text("RUNNING\n")
    write_json(run.path("session", name, ".json"), dataclasses.asdict(registration(run, name, restart)))
    tab = rex_json("window", "new", args.tab or name, "-s", block, "-c", str(cwd), "--focus=false", "--", *command)
    run.save(Worker(name, tab["window_id"], tab["block_ids"][0], (Segment(time.time()),)))
    print(f"started {name}: session {run.name}-{name}, tab {args.tab or name}")


def pause(run: Run, args: argparse.Namespace) -> None:
    run.save(close_segment(run, run.load(args.worker), time.time()))
    print(f"paused the time of {args.worker}")


def resume(run: Run, args: argparse.Namespace) -> None:
    worker = close_segment(run, run.load(args.worker), time.time())
    if worker.is_closed:
        raise OrchError(f"the tab of {args.worker} is closed. Write a new handoff and start a new worker.")
    run.path("status", args.worker).write_text("RUNNING\n")
    run.save(dataclasses.replace(worker, segments=(*worker.segments, Segment(time.time()))))
    print(f"resumed the time of {args.worker}. Now send it a message.")


def close(run: Run, args: argparse.Namespace) -> None:
    worker, status = run.load(args.worker), run.status(args.worker)
    if status != "DONE" and not args.force:
        raise OrchError(f"{args.worker} is {status}. Use --force to close the tab.")
    closed = rex("window", "close", worker.window, "-s", os.environ.get("REX_BLOCK", ""))
    if closed.returncode != 0:
        raise OrchError(f"rex window close failed: {(closed.stderr or closed.stdout).strip()}")
    run.save(dataclasses.replace(close_segment(run, worker, time.time()), is_closed=True))
    print(f"closed {args.worker} ({status})")


def show(run: Run, _: argparse.Namespace) -> None:
    now = time.time()
    workers = run.workers()
    minutes = shares({w.name: close_segment(run, w, now).segments for w in workers})
    for worker in workers:
        report = "report" if run.path("report", worker.name, ".md").exists() else "no report"
        tab = "closed" if worker.is_closed else "open"
        print(f"{worker.name}\t{run.status(worker.name)}\ttab {tab}\t{report}\t{minutes[worker.name] / 60:.0f} min")


def watch(run: Run, args: argparse.Namespace) -> None:
    """Print one line for each event. End when each open worker ended, or at the time limit."""
    began = time.time()
    status: dict[str, str] = {}
    pane: dict[str, tuple[str, float]] = {}
    told: set[str] = set()
    # A watch continues after /clear. The newest watch writes its id, and an older one stops.
    marker, watch_id = run.folder / "watch", f"{os.getpid()} {began}"
    marker.write_text(watch_id)
    while time.time() - began < args.limit:
        if marker.read_text() != watch_id:
            print("WATCH REPLACED: a newer watch runs", flush=True)
            return
        workers = [w for w in run.workers() if not w.is_closed]
        for worker in workers:
            name, now = worker.name, time.time()
            current = run.status(name)
            if status.get(name) != current:
                status[name] = current
                if current != "RUNNING":
                    note = "" if current in STATUSES else " (not a valid status)"
                    print(f"STATUS {name} {current}{note}", flush=True)
            captured = rex("capture", "-b", worker.block, "--trim")
            if captured.returncode != 0:
                if name not in told:
                    print(f"GONE {name}: rex capture failed", flush=True)
                told.add(name)
                continue
            digest = hashlib.sha256(captured.stdout.encode()).hexdigest()
            if pane.get(name, ("", 0.0))[0] != digest:
                pane[name] = (digest, now)
                told.discard(name)
            elif current not in ENDED and name not in told and now - pane[name][1] >= args.idle:
                print(f"IDLE {name}: the pane did not change, status {current}", flush=True)
                told.add(name)
        if all(status[w.name] in ENDED for w in workers):
            print("ALL ENDED" if workers else "NO OPEN WORKERS", flush=True)
            return
        time.sleep(args.poll)
    print("WATCH LIMIT: start the watch again", flush=True)


def parser() -> argparse.ArgumentParser:
    top = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = top.add_subparsers(required=True, metavar="command")
    for function, text in (
        (register, "register this orchestrator session for the orchestrate mod"),
        (ready, "tell the mod that the handoff is written"),
        (start, "open a tab with a new worker"),
        (pause, "stop the time"),
        (resume, "start the time again"),
        (close, "close the tab of a DONE worker"),
        (show, "list the workers and their time"),
        (watch, "print the events of the workers"),
    ):
        command = commands.add_parser(function.__name__, help=text)
        command.set_defaults(function=function)
        command.add_argument("run", type=slug)
        if function not in (register, ready, show, watch):
            command.add_argument("worker", type=slug)
        if function is start:
            command.add_argument("--cwd", required=True, help="a folder that Claude Code trusts")
            command.add_argument("--tab", help="the tab name (default: the worker name)")
            command.add_argument("--orchestrator", help="the session name of the orchestrator (default: <run>-orchestrator)")
            command.add_argument("--deny", action="append", default=[], metavar="TOOL", help="one more tool that the worker cannot use (repeatable)")
            command.add_argument("--model")
            command.add_argument("--permission-mode")
        if function is close:
            command.add_argument("--force", action="store_true")
        if function is watch:
            command.add_argument("--poll", type=float, default=POLL_SECONDS)
            command.add_argument("--idle", type=float, default=IDLE_SECONDS)
            command.add_argument("--limit", type=float, default=LIMIT_SECONDS)
    return top


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(argv)
    try:
        args.function(Run(args.run), args)
    except OrchError as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
