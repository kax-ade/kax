import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { seedSession, seedTranscript, type SeedTranscriptEvent } from "../../scenarios/seed.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "../transcript/Transcript.js";
import { sessionEdits } from "../../diff/fileEdits.js";
import { turnOfRound } from "./TurnEditsCard.js";
import { resetIgnoredPaths } from "../../diff/useIgnoredPaths.js";
import { setMachinePlugins } from "../../workbench/pluginRegistry.js";
import { BUNDLED_MANIFESTS } from "#bundled-plugins/manifests";

const openReview = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../openReview.js", () => ({ openReview }));

const SESSION = "s-1";

const edit = (id: string, file: string, oldString: string, newString: string): SeedTranscriptEvent[] => [
  { kind: "tool_call", data: { toolCallId: id, name: "Edit", input: { file_path: file, old_string: oldString, new_string: newString } } },
  { kind: "tool_result", data: { toolCallId: id, output: "ok", isError: false } },
];
const idle: SeedTranscriptEvent = { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } };

function mount(events: SeedTranscriptEvent[], running = false, worktrees: WorktreeInfo[] = []) {
  const store = createSessionStore();
  seedSession(store, { sessionId: SESSION, machineId: "m-1", vendor: "claude-code", cwd: "/repo", name: "s", state: "alive", lastSeq: 0 } as unknown as SessionSummary);
  if (worktrees.length > 0) {
    store.getState().applyEvent({ type: "project.list.result", projects: [REPO] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: REPO.projectId, worktrees });
  }
  seedTranscript(store, SESSION, events);
  const seeded = store.getState().transcripts.get(SESSION) ?? [];
  const controller = { attach: vi.fn(), detach: vi.fn(), readVcsStatus: vcsStatus } as unknown as Controller;
  return Object.assign(render(
    <AppProvider value={{ store, controller }}>
      <TranscriptRuntimeProvider events={seeded} sessionId={SESSION}>
        <TranscriptThread running={running} />
      </TranscriptRuntimeProvider>
    </AppProvider>,
  ), { store });
}

const REPO = {
  projectId: "p-1", machineId: "m-1", name: "repo", path: "/repo", health: "ok",
  vcs: { kind: "git", refKind: "branch", capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } },
} as ProjectInfo;
const worktree = (path: string, isPrimary = false): WorktreeInfo => ({
  worktreeId: path, projectId: REPO.projectId, ref: "b", path, isPrimary, status: { state: "clean", changedFiles: 0 },
});
const WORKTREES = [worktree("/repo", true), worktree("/repo/.claude/worktrees/fix-a"), worktree("/repo-sibling")];
const turn = (...edits: SeedTranscriptEvent[][]): SeedTranscriptEvent[] => [
  { kind: "user_message", data: { text: "go" } }, ...edits.flat(), { kind: "assistant_text", data: { text: "ok" } }, idle,
];
const rows = (card: HTMLElement) => [...card.querySelectorAll<HTMLElement>("[data-turn-edits-file]")].map((row) => row.querySelector(".font-mono")!.textContent);

/** What the VCS says is ignored under each root, for the "Other files" cases. Reset per test. */
let ignoredUnder: Record<string, string[]> = {};
const vcsStatus = vi.fn(async (_machine: string, root: string) => ({
  type: "vcs.status.result" as const, requestId: "r", root, kind: "git", available: true,
  files: (ignoredUnder[root] ?? []).map((path) => ({ path, status: "ignored" as const })),
}));

const cards = () => [...document.querySelectorAll<HTMLElement>("[data-turn-edits]")];

beforeEach(() => {
  openReview.mockClear();
  vcsStatus.mockClear();
  ignoredUnder = {};
  resetIgnoredPaths();
  setMachinePlugins("m-1", BUNDLED_MANIFESTS.filter((manifest) => manifest.id === "cadre.git-panel").map((manifest) => ({ enabled: true, manifest })));
});

describe("the turn card", () => {
  const twoTurns: SeedTranscriptEvent[] = [
    { kind: "user_message", data: { text: "first" } },
    ...edit("e1", "/repo/src/a.ts", "a", "b"),
    { kind: "assistant_text", data: { text: "Done one." } },
    idle,
    { kind: "user_message", data: { text: "second" } },
    ...edit("e2", "/repo/src/b.ts", "x\ny", "x\nY\nZ"),
    ...edit("e3", "/repo/src/c.ts", "q", "r"),
    { kind: "assistant_text", data: { text: "Done two." } },
    idle,
  ];

  it("closes each turn that edited files with its file count, totals and per-file counts", () => {
    mount(twoTurns);
    expect(cards().map((c) => c.getAttribute("data-turn-edits"))).toEqual(["e1", "e2"]);
    const second = cards()[1]!;
    expect(second.textContent).toContain("Edited 2 files");
    expect(second.querySelector("[data-diff-counts]")!.getAttribute("data-diff-counts")).toBe("+3 -2");
    const rows = [...second.querySelectorAll("[data-turn-edits-file]")].map((row) => [
      row.textContent?.includes("src/b.ts") || row.textContent?.includes("src/c.ts"),
      row.querySelector("[data-diff-counts]")!.getAttribute("data-diff-counts"),
    ]);
    expect(rows).toEqual([
      [true, "+2 -1"],
      [true, "+1 -1"],
    ]);
  });

  it("orders the file list by first edit like the desktop review", () => {
    mount(turn(edit("z", "/repo/z.ts", "a", "b"), edit("a", "/repo/a.ts", "a", "b")));
    expect(rows(cards()[0]!)).toEqual(["a.ts", "z.ts"]);
  });

  it("opens the Review at its own turn, and at the file a row names", () => {
    mount(twoTurns);
    fireEvent.click(within(cards()[0]!).getByRole("button", { name: "View changes" }));
    expect(openReview).toHaveBeenLastCalledWith(SESSION, { kind: "turn", key: "e1" });
    fireEvent.click(cards()[1]!.querySelector('[data-turn-edits-file="/repo/src/c.ts"]')!);
    expect(openReview).toHaveBeenLastCalledWith(SESSION, { kind: "turn", key: "e2" }, "/repo/src/c.ts");
  });

  it("draws nothing for a turn that edited nothing, or while the turn is still running", () => {
    mount([{ kind: "user_message", data: { text: "hi" } }, { kind: "assistant_text", data: { text: "Hello." } }, idle]);
    expect(document.querySelector("[data-turn-summary]")?.children.length ?? 0).toBe(0);
    expect(cards()).toEqual([]);
  });

  it("waits for the round to end", () => {
    mount([{ kind: "user_message", data: { text: "go" } }, ...edit("e1", "/repo/a.ts", "a", "b")], true);
    expect(cards()).toEqual([]);
  });

  it("shows the first three files and expands or collapses only the rest", () => {
    const many = Array.from({ length: 8 }, (_, i) => edit(`m${i}`, `/repo/f${i}.ts`, "a", "b")).flat();
    mount([{ kind: "user_message", data: { text: "go" } }, ...many, { kind: "assistant_text", data: { text: "ok" } }, idle]);
    const card = cards()[0]!;
    expect(rows(card)).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
    const toggle = card.querySelector<HTMLElement>("[data-turn-edits-toggle]")!;
    expect(toggle.textContent).toContain("Show 5 more files");
    fireEvent.click(toggle);
    expect(card.querySelectorAll("[data-turn-edits-file]").length).toBe(8);
    expect(toggle.textContent).toContain("Show fewer files");
    fireEvent.click(toggle);
    expect(rows(card)).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
  });

  it("leaves a refused edit out of the count", () => {
    mount([
      { kind: "user_message", data: { text: "go" } },
      ...edit("e1", "/repo/a.ts", "a", "b"),
      { kind: "tool_call", data: { toolCallId: "e2", name: "Edit", input: { file_path: "/repo/b.ts", old_string: "a", new_string: "b" } } },
      { kind: "tool_result", data: { toolCallId: "e2", output: "denied", isError: true } },
      { kind: "assistant_text", data: { text: "ok" } },
      idle,
    ]);
    expect(cards()[0]!.textContent).toContain("Edited 1 file");
  });

  it("puts a reused tool call id's edit on its own round, not on the first call's", () => {
    mount([
      { kind: "user_message", data: { text: "look" } },
      { kind: "tool_call", data: { toolCallId: "x", name: "Read", input: { file_path: "/repo/a.ts" } } },
      { kind: "tool_result", data: { toolCallId: "x", output: "a" } },
      { kind: "assistant_text", data: { text: "Read it." } },
      idle,
      { kind: "user_message", data: { text: "change" } },
      { kind: "tool_call", data: { toolCallId: "x", name: "Edit", input: { file_path: "/repo/a.ts", old_string: "a", new_string: "b" } } },
      { kind: "tool_result", data: { toolCallId: "x", output: "ok", isError: false } },
      { kind: "assistant_text", data: { text: "Changed it." } },
      idle,
    ]);
    const all = cards();
    expect(all).toHaveLength(1);
    // The transcript renames the repeat `x#<seq>`; the card and the Review use the same name.
    expect(all[0]!.getAttribute("data-turn-edits")).toMatch(/^x#\d+$/);
    expect(document.body.textContent?.indexOf("Changed it.")).toBeLessThan(document.body.textContent!.indexOf("Edited 1 file"));
  });

  it("draws no card for a turn whose edits cancel out", () => {
    mount([
      { kind: "user_message", data: { text: "scratch" } },
      { kind: "tool_call", data: { toolCallId: "w", name: "Write", input: { file_path: "/repo/tmp.txt", content: "x" } } },
      { kind: "tool_result", data: { toolCallId: "w", output: "File created successfully at: /repo/tmp.txt", isError: false } },
      { kind: "tool_call", data: { toolCallId: "d", name: "apply_patch", input: { input: "*** Begin Patch\n*** Delete File: /repo/tmp.txt\n*** End Patch" } } },
      { kind: "tool_result", data: { toolCallId: "d", output: "ok" } },
      { kind: "assistant_text", data: { text: "Cleaned up." } },
      idle,
    ]);
    expect(cards()).toEqual([]);
  });
});

describe("where the turn's files lie", () => {
  it("counts only the workspace and folds the rest, temp files last and marked", () => {
    mount(turn(edit("e1", "/repo/src/a.ts", "a", "b\nc"), edit("e2", "/tmp/scratch.sh", "a", "b"), edit("e3", "/Users/me/.zshrc", "a", "b")));
    const card = cards()[0]!;
    expect(card.textContent).toContain("Edited 1 file");
    // The header totals are the listed files', not the scratch script's too.
    expect(card.querySelector("[data-diff-counts]")!.getAttribute("data-diff-counts")).toBe("+2 -1");
    expect(rows(card)).toEqual(["src/a.ts"]);
    const toggle = card.querySelector<HTMLElement>("[data-turn-edits-outside-toggle]")!;
    expect(toggle.textContent).toContain("2 other files");
    fireEvent.click(toggle);
    expect(rows(card)).toEqual(["src/a.ts", "/tmp/scratch.sh", "/Users/me/.zshrc"]);
    expect(card.querySelector('[data-turn-edits-file="/tmp/scratch.sh"] [data-turn-edits-temp]')).not.toBeNull();
    expect(card.querySelector('[data-turn-edits-file="/Users/me/.zshrc"] [data-turn-edits-temp]')).toBeNull();
  });

  it("lists a turn that only wrote outside the workspace rather than calling it zero files", () => {
    mount(turn(edit("e1", "/tmp/scratch.sh", "a", "b")));
    const card = cards()[0]!;
    expect(card.textContent).toContain("Edited 1 file");
    expect(rows(card)).toEqual(["/tmp/scratch.sh"]);
    expect(card.querySelector("[data-turn-edits-outside-toggle]")).toBeNull();
  });

  it("uses the worktree's branch in the preview and only its directory in the tooltip", () => {
    mount(turn(edit("e1", "/repo/.claude/worktrees/fix-a/crates/x.rs", "a", "b"), edit("e2", "/repo/.claude/worktrees/fix-a/README.md", "a", "b")), false, WORKTREES);
    const card = cards()[0]!;
    expect(rows(card)).toEqual(["crates/x.rs", "README.md"]);
    const badge = card.querySelector("[data-turn-edits-checkout]")!;
    expect(badge.getAttribute("data-turn-edits-checkout")).toBe(BUNDLED_MANIFESTS.length ? "worktree" : "folder");
    expect(card.textContent).not.toContain("fix-a");
    expect(badge.closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label")).toBe(BUNDLED_MANIFESTS.length ? "/repo/.claude/worktrees/fix-a" : undefined);
    expect(card.querySelector("[data-turn-edits-group]")).toBeNull();
    act(() => card.querySelector<HTMLElement>("[data-turn-edits-file]")!.focus());
    if (BUNDLED_MANIFESTS.length) {
      const previewBadge = document.querySelector("[data-checkout-preview] [data-turn-edits-checkout]");
      expect(previewBadge?.getAttribute("data-turn-edits-checkout")).toBe("worktree");
      expect(previewBadge?.textContent).toBe("b");
      act(() => (previewBadge as HTMLElement).focus());
      expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("/repo/.claude/worktrees/fix-a");
    }
  });

  it("uses a branch icon in the primary checkout when Git is enabled", () => {
    mount(turn(edit("e1", "/repo/src/a.ts", "a", "b")), false, WORKTREES);
    const badge = cards()[0]!.querySelector("[data-turn-edits-checkout]")!;
    expect(badge.getAttribute("data-turn-edits-checkout")).toBe(BUNDLED_MANIFESTS.length ? "branch" : "folder");
    expect(badge.closest("[data-tooltip-anchor]")).toBeNull();
    if (BUNDLED_MANIFESTS.length) {
      act(() => cards()[0]!.querySelector<HTMLElement>("[data-turn-edits-file]")!.focus());
      const previewBadge = document.querySelector('[data-checkout-preview] [data-turn-edits-checkout="branch"]');
      expect(previewBadge?.textContent).toBe("b");
      expect(previewBadge?.closest("[data-tooltip-anchor]")).toBeNull();
    }
    act(() => setMachinePlugins("m-1", []));
    expect(cards()[0]!.querySelector('[data-turn-edits-checkout="folder"]')).not.toBeNull();
  });

  it("groups by checkout when one turn edits several, so two README.md stay two", () => {
    mount(turn(edit("e1", "/repo/README.md", "a", "b"), edit("e2", "/repo/.claude/worktrees/fix-a/README.md", "a", "b"), edit("e3", "/repo-sibling/README.md", "a", "b")), false, WORKTREES);
    const card = cards()[0]!;
    expect(card.textContent).toContain("Edited 3 files");
    const groups = [...card.querySelectorAll<HTMLElement>("[data-turn-edits-group]")];
    expect(groups.map((group) => [group.getAttribute("data-turn-edits-group"), rows(group)])).toEqual([
      ["repo", ["README.md"]], ["fix-a", ["README.md"]], ["repo-sibling", ["README.md"]],
    ]);
    expect(card.querySelectorAll("[data-turn-edits-checkout]")).toHaveLength(3);
    expect(card.querySelector("[data-turn-edits-toggle]")).toBeNull();
  });

  it("caps the combined list when the worktree listing arrives after the card", () => {
    const many = Array.from({ length: 7 }, (_, i) => edit(`w${i}`, `/repo-sibling/f${i}.ts`, "a", "b"));
    const { store } = mount(turn(...many, edit("e1", "/repo/a.ts", "a", "b")));
    const card = () => cards()[0]!;
    // Before the listing the sibling is a stranger's folder: one file in the workspace, list open.
    expect(card().textContent).toContain("Edited 1 file");
    expect(rows(card())).toEqual(["a.ts"]);
    act(() => {
      store.getState().applyEvent({ type: "project.list.result", projects: [REPO] });
      store.getState().applyEvent({ type: "worktree.list.result", projectId: REPO.projectId, worktrees: WORKTREES });
    });
    expect(card().textContent).toContain("Edited 8 files");
    expect(rows(card())).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
    expect(card().textContent).toContain("Show 5 more files");
    fireEvent.click(card().querySelector("[data-turn-edits-toggle]")!);
    expect(rows(card())).toEqual(["f0.ts", "f1.ts", "f2.ts", "f3.ts", "f4.ts", "f5.ts", "f6.ts", "a.ts"]);
    expect(card().querySelectorAll('[data-turn-edits-group="repo-sibling"]')).toHaveLength(1);
  });

  /** By what the turn did (owner, 2026-10-21): created green, edited yellow, deleted red. */
  it("colours each file name by the turn's change to it", () => {
    mount(turn(
      edit("e1", "/repo/a.ts", "a", "b"),
      [
        { kind: "tool_call", data: { toolCallId: "w", name: "Write", input: { file_path: "/repo/new.ts", content: "x" } } },
        { kind: "tool_result", data: { toolCallId: "w", output: "File created successfully at: /repo/new.ts", isError: false } },
      ],
      [
        { kind: "tool_call", data: { toolCallId: "d", name: "apply_patch", input: { input: "*** Begin Patch\n*** Delete File: /repo/old.ts\n*** End Patch" } } },
        { kind: "tool_result", data: { toolCallId: "d", output: "ok" } },
      ],
      [
        { kind: "tool_call", data: { toolCallId: "r", name: "apply_patch", input: { input: "*** Begin Patch\n*** Update File: /repo/before.ts\n*** Move to: /repo/after.ts\n@@\n-x\n+y\n*** End Patch" } } },
        { kind: "tool_result", data: { toolCallId: "r", output: "ok" } },
      ],
    ));
    fireEvent.click(within(cards()[0]!).getByRole("button", { name: "Show 1 more file" }));
    const colour = (path: string) => cards()[0]!.querySelector(`[data-turn-edits-file="${path}"] [data-turn-edits-change]`)!.className;
    expect(cards()[0]!.querySelector('[data-turn-edits-file="/repo/after.ts"] [data-turn-edits-change]')!.getAttribute("data-turn-edits-change")).toBe("renamed");
    expect(colour("/repo/after.ts")).toContain("text-warn");
    expect(colour("/repo/a.ts")).toContain("text-warn");
    expect(colour("/repo/new.ts")).toContain("text-ok");
    expect(colour("/repo/old.ts")).toContain("text-destructive");
  });

  /**
   * Files the checkout's VCS ignores fold into "Other files" with the ones outside the workspace,
   * marked "ignored" (owner, 2026-10-21). A dot-file is *not* folded on its name: `.github/` is work.
   */
  it("folds files the VCS ignores into Other files, but not dot-files on their name", async () => {
    ignoredUnder = { "/repo": ["dist/", "debug.log"] };
    mount(turn(
      edit("e1", "/repo/src/a.ts", "a", "b"),
      edit("e2", "/repo/.github/ci.yml", "a", "b"),
      edit("e3", "/repo/dist/bundle.js", "a", "b"),
      edit("e4", "/repo/debug.log", "a", "b"),
    ));
    const card = cards()[0]!;
    await waitFor(() => expect(card.textContent).toContain("Edited 2 files"));
    expect(rows(card)).toEqual([".github/ci.yml", "src/a.ts"]);
    const toggle = card.querySelector<HTMLElement>("[data-turn-edits-outside-toggle]")!;
    expect(toggle.textContent).toContain("2 other files");
    fireEvent.click(toggle);
    expect(card.querySelector('[data-turn-edits-file="/repo/dist/bundle.js"] [data-turn-edits-ignored]')).not.toBeNull();
    expect(card.querySelector('[data-turn-edits-file="/repo/debug.log"] [data-turn-edits-ignored]')).not.toBeNull();
    expect(vcsStatus).toHaveBeenCalledWith("m-1", "/repo", true);
  });

  it("still opens the Review at the file's whole path", () => {
    mount(turn(edit("e1", "/repo/.claude/worktrees/fix-a/a.ts", "a", "b")), false, WORKTREES);
    fireEvent.click(cards()[0]!.querySelector("[data-turn-edits-file]")!);
    expect(openReview).toHaveBeenLastCalledWith(SESSION, { kind: "turn", key: "e1" }, "/repo/.claude/worktrees/fix-a/a.ts");
  });
});

describe("turnOfRound", () => {
  it("finds a round's turn by its prompt even when none of its tool calls is mounted", () => {
    let seq = 0;
    const ev = (kind: string, data: unknown) => ({ type: "session.event", sessionId: "s", seq: seq++, ts: "2026-09-28T00:00:00.000Z", event: { kind, data } }) as never;
    const edits = sessionEdits([
      ev("user_message", { text: "one" }),
      ev("tool_call", { toolCallId: "e1", name: "Edit", input: { file_path: "/a", old_string: "a", new_string: "b" } }),
      ev("tool_result", { toolCallId: "e1", output: "ok" }),
      ev("user_message", { text: "two" }),
      ev("tool_call", { toolCallId: "e2", name: "Edit", input: { file_path: "/b", old_string: "a", new_string: "b" } }),
      ev("tool_result", { toolCallId: "e2", output: "ok" }),
    ]);
    expect(turnOfRound(edits, { promptEventIndex: 3, toolCallIds: [] })?.key).toBe("e2");
    // A prompt that edited nothing has no turn, even if a stray id would match another one.
    expect(turnOfRound(edits, { promptEventIndex: 2, toolCallIds: ["e1"] })).toBeUndefined();
    // No prompt: the calls it has on screen decide.
    expect(turnOfRound(edits, { promptEventIndex: undefined, toolCallIds: ["zz", "e1"] })?.key).toBe("e1");
  });
});
