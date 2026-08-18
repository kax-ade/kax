import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GROUP_ADDING_COMMANDS,
  PREVIEW_SPLIT_COMMANDS,
  PREVIEW_UNAVAILABLE,
  SPLIT_UNAVAILABLE,
  installPreviewSplit,
  type CommandRegistryLike,
} from "./splitGuard.js";
import { resetWorkbenchProblems, workbenchProblems } from "./problems.js";

/**
 * A stand-in for `CommandsRegistry` with the one behaviour this depends on: the newest handler
 * for an id wins, and disposing a registration uncovers the one it displaced.
 */
class FakeCommands implements CommandRegistryLike {
  private readonly stacks = new Map<string, ((...args: never[]) => void)[]>();

  registerCommand(command: { id: string; handler: (...args: never[]) => void }): { dispose(): void } {
    const stack = this.stacks.get(command.id) ?? [];
    stack.unshift(command.handler);
    this.stacks.set(command.id, stack);
    return {
      dispose: () => {
        const held = this.stacks.get(command.id);
        if (!held) return;
        const at = held.indexOf(command.handler);
        if (at >= 0) held.splice(at, 1);
      },
    };
  }

  run(id: string): void {
    this.stacks.get(id)?.[0]?.();
  }
}

afterEach(() => {
  resetWorkbenchProblems();
});

/** Presses are queued rather than run where they land (see `installPreviewSplit`), so every
 * assertion about a toggle has to let the queue run first. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** An `installPreviewSplit` whose toggle is a spy, since every test here wants to see the calls. */
function install(commands: FakeCommands, togglePreview = vi.fn(() => {})) {
  const stop = installPreviewSplit(commands, { togglePreview });
  return { stop, togglePreview };
}

describe("editor split guard", () => {
  it("covers all three families that add a group, one of them answered rather than refused", () => {
    // A named check rather than a comment, because the lists are the whole fix: the button reaches
    // `splitEditor`, but `newGroup*` and `duplicateActiveEditorGroup*` add a group too and are one
    // palette entry away. Trimming any family back reopens the bug on that route alone - and the
    // line between the two lists is a product decision (see the module docblock), not a detail.
    expect(PREVIEW_SPLIT_COMMANDS.filter((id) => id.includes("splitEditor"))).toHaveLength(6);
    expect(PREVIEW_SPLIT_COMMANDS).toHaveLength(6);
    expect(GROUP_ADDING_COMMANDS.filter((id) => id.includes("newGroup"))).toHaveLength(4);
    expect(GROUP_ADDING_COMMANDS.filter((id) => id.includes("duplicateActiveEditorGroup"))).toHaveLength(4);
    expect(GROUP_ADDING_COMMANDS).toHaveLength(8);
    const all = [...PREVIEW_SPLIT_COMMANDS, ...GROUP_ADDING_COMMANDS];
    expect(new Set(all).size).toBe(all.length);
  });

  it("opens the previewer from every route to Split Editor", async () => {
    const commands = new FakeCommands();
    const { togglePreview } = install(commands);

    for (const id of PREVIEW_SPLIT_COMMANDS) commands.run(id);
    await flush();

    expect(togglePreview).toHaveBeenCalledTimes(PREVIEW_SPLIT_COMMANDS.length);
    // A press that was answered is not a problem to report, however many times it happened.
    expect(workbenchProblems()).toEqual([]);
  });

  /*
   * Nothing awaits a command handler, so a toggle that rejects would otherwise be an unhandled
   * rejection and a button that did nothing with no trace. The user pressed something; they get an
   * answer either way.
   */
  it("reports a previewer that fails to open instead of rejecting into nowhere", async () => {
    const commands = new FakeCommands();
    installPreviewSplit(commands, {
      togglePreview: () => Promise.reject(new Error("no editor service")),
    });

    commands.run("workbench.action.splitEditor");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(workbenchProblems().map((problem) => problem.what)).toEqual([PREVIEW_UNAVAILABLE]);
  });

  /*
   * The palette-only half keeps refusing. `duplicateActiveEditorGroupRight` says "this group
   * again", and quietly opening a file previewer from it would be a lie about what it does.
   */
  it("still answers every command that would add a column and mean nothing else", () => {
    const commands = new FakeCommands();
    const { togglePreview } = install(commands);

    for (const id of GROUP_ADDING_COMMANDS) {
      resetWorkbenchProblems();
      commands.run(id);
      expect(workbenchProblems().map((problem) => problem.what), id).toEqual([SPLIT_UNAVAILABLE]);
    }
    expect(togglePreview).not.toHaveBeenCalled();
  });

  it("leaves the splits that add no column alone", () => {
    const commands = new FakeCommands();
    let ran = 0;
    commands.registerCommand({ id: "workbench.action.splitEditorInGroup", handler: () => void ran++ });
    commands.registerCommand({ id: "workbench.action.splitEditorToNextGroup", handler: () => void ran++ });

    install(commands);
    commands.run("workbench.action.splitEditorInGroup");
    commands.run("workbench.action.splitEditorToNextGroup");

    expect(ran).toBe(2);
    expect(workbenchProblems()).toEqual([]);
  });

  /*
   * Two presses in the same tick are two presses, and the second one has to decide from what the
   * first one left behind. Without the queue both read "only a placeholder is open", both plan to
   * open one, and a double press on an empty previewer leaves it open - the opposite of a toggle.
   */
  it("lets one press finish before the next one reads the layout", async () => {
    const commands = new FakeCommands();
    const order: string[] = [];
    let release = (): void => {};
    const togglePreview = vi.fn(() => {
      order.push("start");
      return new Promise<void>((resolve) => {
        release = () => {
          order.push("end");
          resolve();
        };
      });
    });
    installPreviewSplit(commands, { togglePreview });

    commands.run("workbench.action.splitEditor");
    commands.run("workbench.action.splitEditorRight");
    await flush();
    expect(togglePreview).toHaveBeenCalledTimes(1);

    release();
    await flush();

    expect(togglePreview).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["start", "end", "start"]);
  });

  it("hands the real commands back when buddy mode stops", async () => {
    const commands = new FakeCommands();
    const taken = [...PREVIEW_SPLIT_COMMANDS, ...GROUP_ADDING_COMMANDS];
    const split: string[] = [];
    for (const id of taken) {
      commands.registerCommand({ id, handler: () => split.push(id) });
    }

    const { stop, togglePreview } = install(commands);
    commands.run("workbench.action.splitEditor");
    commands.run("workbench.action.newGroupRight");
    expect(split).toEqual([]);

    stop();
    for (const id of taken) commands.run(id);
    await flush();

    expect(split).toEqual(taken);
    // Zero, not one: `split` above is what proves our handlers are gone, and the press made before
    // `stop()` was still queued when the layout went away. See the test below for why it is dropped.
    expect(togglePreview).not.toHaveBeenCalled();
    // The refusal reported while it was installed is not retracted by uninstalling: the user
    // pressed the button and got an answer, and Dismiss is theirs to press.
    expect(workbenchProblems().map((problem) => problem.what)).toEqual([SPLIT_UNAVAILABLE]);
  });

  /*
   * A press is for the layout that was on screen when the button went down. By the time a queued
   * one resolves that layout can be gone - and a toggle acting on it then opens a placeholder into
   * a workbench with no enforcement loop to take it away again, where it survives into the saved
   * layout and returns next launch beside a real file.
   */
  it("drops a press that had not run by the time buddy mode stopped", async () => {
    const commands = new FakeCommands();
    const { stop, togglePreview } = install(commands);

    commands.run("workbench.action.splitEditor");
    stop();
    await flush();

    expect(togglePreview).not.toHaveBeenCalled();
  });

  it("says the same thing however many times it is pressed", () => {
    const commands = new FakeCommands();
    install(commands);

    commands.run("workbench.action.newGroupLeft");
    commands.run("workbench.action.duplicateActiveEditorGroupRight");
    commands.run("workbench.action.newGroupLeft");

    // Keyed by `what`, so a button a frustrated user clicks three times is still one message.
    expect(workbenchProblems()).toHaveLength(1);
  });
});
