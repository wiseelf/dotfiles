"""Run: uvx pytest claude/.claude/skills/orchestrate/tests"""

import json
import os
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import orch

FAKE_REX = """#!/bin/sh
echo "$@" >> "$FAKE_LOG"
case "$1 $2" in
  "window new") [ "$3" = --json ] && echo '{"window_id": "window:1", "block_ids": ["block:1"]}' ;;
  "capture -b") [ -e "$FAKE_LOG.gone" ] && exit 1; echo "static pane" ;;
esac
"""


@pytest.fixture
def run(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> orch.Run:
    tools = tmp_path / "bin"
    tools.mkdir()
    for name, text in (("rex", FAKE_REX), ("claude", "#!/bin/sh\n")):
        (tools / name).write_text(text)
        (tools / name).chmod(0o755)
    monkeypatch.setenv("PATH", f"{tools}:/usr/bin:/bin")
    monkeypatch.setenv("FAKE_LOG", str(tmp_path / "rex.log"))
    monkeypatch.setenv("REX_BLOCK", "block:orchestrator")
    monkeypatch.setenv("ORCH_ROOT", str(tmp_path / "state"))
    folder = tmp_path / "state" / "demo"
    folder.mkdir(parents=True)
    (folder / "handoff-one.md").write_text("task")
    return orch.Run("demo")


def start(run: orch.Run, tmp_path: Path) -> int:
    return orch.main(["start", run.name, "one", "--cwd", str(tmp_path), "--tab", "First task"])


def test_start_opens_a_silent_worker_tab(run: orch.Run, tmp_path: Path) -> None:
    assert start(run, tmp_path) == 0
    call = (tmp_path / "rex.log").read_text()
    assert "window new --json First task -s block:orchestrator" in call
    assert "--focus=false" in call
    assert "-u REX_BLOCK CLAUDE_WORKER=1 CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1" in call
    assert "-n demo-one" in call
    assert run.status("one") == "RUNNING"
    assert run.load("one").block == "block:1"


def test_start_adds_the_denied_tools_of_the_project(run: orch.Run, tmp_path: Path) -> None:
    assert orch.main(["start", run.name, "one", "--cwd", str(tmp_path), "--deny", "mcp__a__write", "--deny", "mcp__b"]) == 0
    assert "Bash(glab mr merge *),mcp__a__write,mcp__b -- " in (tmp_path / "rex.log").read_text()


def test_start_needs_a_handoff_and_a_new_name(run: orch.Run, tmp_path: Path) -> None:
    assert orch.main(["start", run.name, "two", "--cwd", str(tmp_path)]) == 1
    assert start(run, tmp_path) == 0
    assert start(run, tmp_path) == 1


def test_names_cannot_leave_the_run_folder() -> None:
    with pytest.raises(SystemExit):
        orch.main(["show", "../other"])


def test_shares_divide_only_the_overlap() -> None:
    spans = {"a": (orch.Segment(0, 100),), "b": (orch.Segment(50, 150),), "c": (orch.Segment(200, 210),)}
    result = orch.shares(spans)
    assert result == {"a": 75, "b": 75, "c": 10}
    assert sum(result.values()) == 160


def test_time_stops_when_the_worker_ends(run: orch.Run) -> None:
    status = run.path("status", "one")
    status.write_text("DONE\n")
    os.utime(status, (150, 150))
    worker = orch.Worker("one", "w", "b", (orch.Segment(100),))
    assert orch.close_segment(run, worker, 1000).segments == (orch.Segment(100, 150),)
    status.write_text("WAITING\n")
    assert orch.close_segment(run, worker, 1000).segments == (orch.Segment(100, 1000),)


def test_close_refuses_a_worker_that_is_not_done(run: orch.Run, tmp_path: Path) -> None:
    start(run, tmp_path)
    assert orch.main(["close", run.name, "one"]) == 1
    run.path("status", "one").write_text("DONE\n")
    assert orch.main(["close", run.name, "one"]) == 0
    assert run.load("one").is_closed
    assert orch.main(["resume", run.name, "one"]) == 1


def test_resume_adds_a_segment(run: orch.Run, tmp_path: Path) -> None:
    start(run, tmp_path)
    orch.main(["pause", run.name, "one"])
    orch.main(["resume", run.name, "one"])
    first, second = run.load("one").segments
    assert first.end is not None
    assert second.end is None


def events(run: orch.Run, capsys: pytest.CaptureFixture[str], *options: str) -> list[str]:
    capsys.readouterr()
    orch.main(["watch", run.name, "--poll", "0.01", *options])
    return capsys.readouterr().out.splitlines()


def test_watch_reports_an_idle_worker_one_time(run: orch.Run, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    start(run, tmp_path)
    lines = events(run, capsys, "--idle", "0", "--limit", "0.3")
    assert lines == ["IDLE one: the pane did not change, status RUNNING", "WATCH LIMIT: start the watch again"]


def test_watch_does_not_end_when_a_status_is_missing(run: orch.Run, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    start(run, tmp_path)
    run.path("status", "one").unlink()
    lines = events(run, capsys, "--idle", "99", "--limit", "0.2")
    assert lines[0].startswith("STATUS one MISSING")
    assert "ALL ENDED" not in lines


def test_watch_ends_when_each_worker_ended(run: orch.Run, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    start(run, tmp_path)
    run.path("status", "one").write_text("DONE\n")
    assert events(run, capsys, "--limit", "5") == ["STATUS one DONE", "ALL ENDED"]


def test_watch_reports_a_closed_tab(run: orch.Run, tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    start(run, tmp_path)
    (tmp_path / "rex.log.gone").touch()
    lines = events(run, capsys, "--limit", "0.2")
    assert lines[0] == "GONE one: rex capture failed"


def test_worker_file_is_plain_json(run: orch.Run, tmp_path: Path) -> None:
    start(run, tmp_path)
    assert json.loads(run.path("worker", "one", ".json").read_text())["window"] == "window:1"


def session(monkeypatch: pytest.MonkeyPatch, session_id: str, worker: str | None = None) -> None:
    monkeypatch.setenv("CLAUDE_CODE_SESSION_ID", session_id)
    for name, value in (("ORCH_RUN", "demo"), ("ORCH_WORKER", worker)):
        if worker:
            monkeypatch.setenv(name, value or "")
        else:
            monkeypatch.delenv(name, raising=False)


def test_start_registers_the_worker_for_the_mod(run: orch.Run, tmp_path: Path) -> None:
    assert start(run, tmp_path) == 0
    call = (tmp_path / "rex.log").read_text()
    assert f"ORCH_RUN=demo ORCH_WORKER=one ORCH_ROOT={tmp_path / 'state'}" in call
    saved = json.loads((run.folder / "session-one.json").read_text())
    assert (saved["run"], saved["role"], saved["name"]) == ("demo", "worker", "one")
    assert saved["ready"] == str(run.folder / "ready-one")
    assert saved["status"] == str(run.folder / "status-one")
    assert saved["handoff"] == str(run.folder / "progress-one.md")
    for name in ("worker-protocol.md", "handoff-one.md", "progress-one.md", "report-one.md", "demo-orchestrator"):
        assert name in saved["restart"]
    assert [w.name for w in run.workers()] == ["one"]


def test_start_refuses_the_name_of_the_orchestrator(run: orch.Run, tmp_path: Path) -> None:
    (run.folder / "handoff-orchestrator.md").write_text("task")
    assert orch.main(["start", run.name, "orchestrator", "--cwd", str(tmp_path)]) == 1


def test_register_saves_the_orchestrator_and_replaces_its_old_session(run: orch.Run, monkeypatch: pytest.MonkeyPatch) -> None:
    folder = run.folder.parent / ".sessions"
    session(monkeypatch, "aaa-1")
    assert orch.main(["register", run.name]) == 0
    assert orch.main(["register", "other"]) == 0
    assert orch.main(["register", run.name]) == 0
    session(monkeypatch, "bbb-2")
    assert orch.main(["register", run.name]) == 0
    assert [p.name for p in folder.iterdir()] == ["bbb-2.json"]
    saved = json.loads((folder / "bbb-2.json").read_text())
    assert saved["restart"] == "/orchestrate continue demo"
    assert saved["handoff"] == str(run.folder / "RESUME.md")
    assert saved["status"] is None


def test_register_needs_a_safe_session_id(run: orch.Run, monkeypatch: pytest.MonkeyPatch) -> None:
    session(monkeypatch, "../x")
    assert orch.main(["register", run.name]) == 1


def test_ready_needs_a_registration_and_a_new_handoff(run: orch.Run, monkeypatch: pytest.MonkeyPatch) -> None:
    marker, resume = run.folder / "ready-orchestrator", run.folder / "RESUME.md"
    session(monkeypatch, "aaa-1")
    assert orch.main(["ready", run.name]) == 1
    orch.main(["register", run.name])
    assert orch.main(["ready", run.name]) == 1
    resume.write_text("state")
    os.utime(resume, (100, 100))
    assert orch.main(["ready", run.name]) == 1
    assert not marker.exists()
    os.utime(resume)
    assert orch.main(["ready", run.name]) == 0
    assert marker.exists()


def test_ready_of_a_worker_uses_its_progress_file(run: orch.Run, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    start(run, tmp_path)
    session(monkeypatch, "ccc-3", worker="one")
    (run.folder / "progress-one.md").write_text("state")
    assert orch.main(["ready", "other"]) == 1
    assert orch.main(["ready", run.name]) == 0
    assert (run.folder / "ready-one").exists()


def test_a_new_watch_replaces_the_old_one(run: orch.Run, tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch) -> None:
    start(run, tmp_path)
    monkeypatch.setattr(orch.time, "sleep", lambda _: (run.folder / "watch").write_text("a newer watch"))
    assert events(run, capsys, "--limit", "5") == ["WATCH REPLACED: a newer watch runs"]
