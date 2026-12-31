import { describe, expect, mock, test } from "claude-code/testing";

const OK = { exitCode: 0, stdout: "", stderr: "" };
const LOG_FAILED_TOAST = "Blast Radius: couldn't write the decision log";

type Setup = { button: "proceed" | "cancel"; isWriteFailing: boolean; command?: string; isWorker?: boolean };

/** Holds the command (`git reset --hard` by default), presses a button, and returns the hook result, the logged lines, the toasts and the texts of the pane. */
async function hold($: any, on: any, { button, isWriteFailing, command = "git reset --hard", isWorker = false }: Setup) {
  const records: string[] = [];
  const toasts: string[] = [];
  let paneTexts: string[] = [];
  let isPressed = false;
  mock.clock(on);
  on("session.cwd", () => ({ value: "/repo" }));
  on("ui.open", () => ({ value: { isPlaced: true } }));
  on("ui.close", () => ({ value: undefined }));
  on("ui.invalidate", () => ({ value: undefined }));
  on("ui.toast", (_: unknown, e: unknown) => (toasts.push(String((e as { text?: string }).text ?? e)), { value: undefined }));
  on("process.run", async (_: unknown, e: { argv: string[]; init?: { stdin?: string } }) => {
    if (e.argv.join(" ").includes("blast-radius.log")) {
      records.push(e.init?.stdin ?? "");
      if (isWriteFailing) {
        throw new Error("disk full");
      }
    }
    if (e.argv[0] === "printenv") {
      return { value: isWorker ? { ...OK, stdout: "1\n" } : { ...OK, exitCode: 1 } };
    }
    if (e.argv[0] === "sleep" && !isPressed) {
      isPressed = true;
      const pane = await $.ui.mount({ plugin: "blast-radius", surface: "terminal", component: "Pane", requestId: "blast-radius", props: {} });
      paneTexts = (await pane.findAll({ type: "Text" })).map((t: { text: string }) => t.text);
      await pane.press({ key: button });
      await pane.unmount();
    }
    return { value: OK };
  });
  on("tool.call", () => ({ result: "ran" }));
  const result = await $.tool.call({ tool: "Bash", command });
  return { result, records: records.map((r) => JSON.parse(r)), toasts, paneTexts };
}

describe("worker", () => {
  test("denies at once, with no pane, and logs the decision", async ($, on) => {
    const { result, records } = await hold($, on, { button: "proceed", isWriteFailing: false, isWorker: true });

    expect(result.deny).toContain("Send the orchestrator the exact command");
    expect(records.map((r) => r.decision)).toEqual(["worker"]);
  });
});

describe("decision log", () => {
  test("logs Proceed, and a failed write does not change the decision", async ($, on) => {
    const { result, records, toasts } = await hold($, on, { button: "proceed", isWriteFailing: true });

    expect(result).toEqual({ result: "ran" });
    expect(records.map((r) => [r.decision, r.kind, r.cwd])).toEqual([["proceed", "git-reset", "/repo"]]);
    expect(toasts).toContain(LOG_FAILED_TOAST);
  });

  test("logs Cancel once and shows no toast when the write works", async ($, on) => {
    const { result, records, toasts } = await hold($, on, { button: "cancel", isWriteFailing: false });

    expect(result.deny).toContain("the user pressed Cancel");
    expect(records.map((r) => r.decision)).toEqual(["cancel"]);
    expect(toasts).not.toContain(LOG_FAILED_TOAST);
  });

  test("logs a path with an unknown variable as written, not joined to the folder", async ($, on) => {
    const { records } = await hold($, on, { button: "cancel", isWriteFailing: false, command: 'rm -rf "$UNKNOWN_DIR"' });

    expect(records.map((r) => r.targets)).toEqual([["$UNKNOWN_DIR (unresolved)"]]);
  });
});

describe("pane", () => {
  const paneOf = async ($: any, on: any, command: string) => (await hold($, on, { button: "cancel", isWriteFailing: false, command })).paneTexts;

  test("shows the targets first, and no folder when each rm target is absolute or in ~", async ($, on) => {
    const texts = await paneOf($, on, "rm -rf /data/a ~/b");

    expect(texts.slice(0, 6)).toEqual(["⚠ Blast Radius · rm -rf", "Targets (2)", "  /data/a", "  ~/b", "Command", "rm -rf"]);
  });

  test("shows the folder when one rm target is relative", async ($, on) => {
    const texts = await paneOf($, on, "rm -rf /data/a build");

    expect(texts.slice(4, 6)).toEqual(["Command", "rm -rf in /repo"]);
  });

  test("shows the folder for a branch, because it tells which repo", async ($, on) => {
    const texts = await paneOf($, on, "git branch -D main");

    expect(texts.slice(1, 5)).toEqual(["Targets (1)", "  main", "Command", "git branch --delete in /repo"]);
  });

  test("shows the segment of a command with no targets", async ($, on) => {
    const texts = await paneOf($, on, "git reset --hard");

    expect(texts.slice(1, 3)).toEqual(["Command", "git reset --hard"]);
  });
});
