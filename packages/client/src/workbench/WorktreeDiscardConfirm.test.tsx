import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  requestWorktreeDiscard,
  resetWorktreeDiscard,
  setWorktreeActionHost,
  type WorktreeRootEntry,
} from "./explorerActions.js";
import { WorktreeDiscardConfirm } from "./WorktreeDiscardConfirm.js";

/**
 * The dialog that now stands between an Explorer right-click and a checkout being removed from disk.
 *
 * `explorerActions.ts` owns the decision to ask; this owns whether a reader can see what they are
 * being asked and answer it either way.
 */
const ENTRY: WorktreeRootEntry = {
  uri: "cadre://m-1/work/cadre-x",
  worktreeId: "wt-x",
  ref: "feat/x",
  path: "/work/cadre-x",
  canMerge: true,
  canDiscard: true,
};

describe("WorktreeDiscardConfirm", () => {
  afterEach(() => {
    resetWorktreeDiscard();
    setWorktreeActionHost(undefined);
  });

  it("renders nothing when nothing has been asked", () => {
    render(<WorktreeDiscardConfirm />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names the ref, and says what survives", () => {
    setWorktreeActionHost({ merge: vi.fn(), discard: vi.fn() });
    render(<WorktreeDiscardConfirm />);

    act(() => requestWorktreeDiscard(ENTRY));

    const dialog = screen.getByRole("dialog");
    // The ref is how the tree labels the root the reader right-clicked...
    expect(dialog.textContent).toContain("feat/x");
    // ...and the path is what makes it unambiguous: `main` and `develop` occur in every project, and
    // the mistake being guarded against is landing one row off.
    expect(dialog.textContent).toContain("/work/cadre-x");
    // Stated rather than left to be feared: `git worktree remove` refuses a dirty tree.
    expect(dialog.textContent).toMatch(/uncommitted/i);
  });

  it("discards only when the reader says so", async () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });
    render(<WorktreeDiscardConfirm />);
    act(() => requestWorktreeDiscard(ENTRY));

    await userEvent.click(screen.getByRole("button", { name: "Discard worktree" }));

    expect(discard).toHaveBeenCalledWith("wt-x");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("discards nothing when they cancel", async () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });
    render(<WorktreeDiscardConfirm />);
    act(() => requestWorktreeDiscard(ENTRY));

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(discard).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  /** Escape is the reflex for a dialog opened by accident, and it must mean no rather than yes. */
  it("treats dismissing the dialog as declining", async () => {
    const discard = vi.fn();
    setWorktreeActionHost({ merge: vi.fn(), discard });
    render(<WorktreeDiscardConfirm />);
    act(() => requestWorktreeDiscard(ENTRY));

    await userEvent.keyboard("{Escape}");

    expect(discard).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
