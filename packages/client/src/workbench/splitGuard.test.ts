import { afterEach, describe, expect, it } from "vitest";
import {
  GROUP_ADDING_COMMANDS,
  SPLIT_UNAVAILABLE,
  refuseEditorSplits,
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

describe("editor split guard", () => {
  it("covers all three families that add a group, not just the button's own", () => {
    // A named check rather than a comment, because the list is the whole fix: the button reaches
    // `splitEditor`, but `newGroup*` and `duplicateActiveEditorGroup*` add a group too and are one
    // palette entry away. Trimming any family back reopens the bug on that route alone.
    expect(GROUP_ADDING_COMMANDS.filter((id) => id.includes("splitEditor"))).toHaveLength(6);
    expect(GROUP_ADDING_COMMANDS.filter((id) => id.includes("newGroup"))).toHaveLength(4);
    expect(GROUP_ADDING_COMMANDS.filter((id) => id.includes("duplicateActiveEditorGroup"))).toHaveLength(4);
    expect(new Set(GROUP_ADDING_COMMANDS).size).toBe(GROUP_ADDING_COMMANDS.length);
  });

  it("answers every command that would add a column", () => {
    const commands = new FakeCommands();
    refuseEditorSplits(commands);

    for (const id of GROUP_ADDING_COMMANDS) {
      resetWorkbenchProblems();
      commands.run(id);
      expect(workbenchProblems().map((problem) => problem.what), id).toEqual([SPLIT_UNAVAILABLE]);
    }
  });

  it("leaves the splits that add no column alone", () => {
    const commands = new FakeCommands();
    let ran = 0;
    commands.registerCommand({ id: "workbench.action.splitEditorInGroup", handler: () => void ran++ });
    commands.registerCommand({ id: "workbench.action.splitEditorToNextGroup", handler: () => void ran++ });

    refuseEditorSplits(commands);
    commands.run("workbench.action.splitEditorInGroup");
    commands.run("workbench.action.splitEditorToNextGroup");

    expect(ran).toBe(2);
    expect(workbenchProblems()).toEqual([]);
  });

  it("hands the real commands back when buddy mode stops", () => {
    const commands = new FakeCommands();
    const split: string[] = [];
    for (const id of GROUP_ADDING_COMMANDS) {
      commands.registerCommand({ id, handler: () => split.push(id) });
    }

    const unguard = refuseEditorSplits(commands);
    commands.run("workbench.action.splitEditor");
    expect(split).toEqual([]);

    unguard();
    for (const id of GROUP_ADDING_COMMANDS) commands.run(id);

    expect(split).toEqual([...GROUP_ADDING_COMMANDS]);
    // The refusal reported while it was installed is not retracted by uninstalling: the user
    // pressed the button and got an answer, and Dismiss is theirs to press.
    expect(workbenchProblems().map((problem) => problem.what)).toEqual([SPLIT_UNAVAILABLE]);
  });

  it("says the same thing however many times it is pressed", () => {
    const commands = new FakeCommands();
    refuseEditorSplits(commands);

    commands.run("workbench.action.splitEditor");
    commands.run("workbench.action.splitEditorRight");
    commands.run("workbench.action.splitEditor");

    // Keyed by `what`, so a button a frustrated user clicks three times is still one message.
    expect(workbenchProblems()).toHaveLength(1);
  });
});
