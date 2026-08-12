/**
 * Buddy mode's invariants, as a state machine, plus the loop that applies them.
 *
 * The rules ({@link planBuddyLayout}) are tested as a table: given what is open and
 * which session is active, which group should each editor be in and which groups
 * should exist. No workbench, no services, no DOM - which is the point of keeping
 * them out of `buddyLayout.workbench.ts`.
 *
 * The loop is tested against {@link FakeWorkbench}, a small model of the editor part
 * that **fires its change event on every mutation** - because that is the property
 * the loop has to survive (§2.1): correcting a mis-drag is itself a move, and a move
 * is what triggered the correction. A fake that stayed silent would make the
 * re-entrancy guard untestable and every test here vacuous.
 */

import { describe, expect, it, vi } from "vitest";
import {
  BUDDY_DEGRADED,
  BUDDY_REFERENCE_CAP,
  capBuddyReferences,
  createBuddyLayout,
  planBuddyLayout,
  type BuddyEditor,
  type BuddyMemoryStore,
  type BuddyReferenceMemory,
  type BuddySnapshot,
  type BuddySwapReport,
  type BuddyWorkbench,
} from "./buddyLayout.js";

function session(id: string): BuddyEditor {
  return { key: `session:${id}`, sessionId: id };
}

function file(path: string, extra: Partial<BuddyEditor> = {}): BuddyEditor {
  return { key: `file:${path}`, resource: `cadre://machine${path}`, ...extra };
}

function snapshot(...groups: BuddyEditor[][]): BuddySnapshot {
  return {
    groups: groups.map((editors, index) => ({ key: `g${index}`, editors, activeKey: editors[0]?.key })),
  };
}

describe("planBuddyLayout", () => {
  it("puts a lone session in the left group and calls it settled (I1, I3)", () => {
    const plan = planBuddyLayout(snapshot([session("s-1")]), "s-1");
    expect(plan.roles).toEqual(["session"]);
    expect(plan.session?.sessionId).toBe("s-1");
    expect(plan.reference).toEqual([]);
    expect(plan.moves).toEqual([]);
    expect(plan.settled).toBe(true);
  });

  it("splits a file out of the session's group (I2)", () => {
    const plan = planBuddyLayout(snapshot([session("s-1"), file("/a.ts")]), "s-1");
    expect(plan.roles).toEqual(["session", "reference"]);
    expect(plan.moves).toEqual([{ editor: expect.objectContaining({ key: "file:/a.ts" }), to: "reference" }]);
    expect(plan.settled).toBe(false);
  });

  it("is settled once the session is left and the references are right", () => {
    const plan = planBuddyLayout(snapshot([session("s-1")], [file("/a.ts"), file("/b.ts")]), "s-1");
    expect(plan.settled).toBe(true);
    expect(plan.reference.map((editor) => editor.key)).toEqual(["file:/a.ts", "file:/b.ts"]);
  });

  /** §2.1's two drift cases, which are the only two there are. */
  it("moves a mis-dragged file out of the left group", () => {
    const plan = planBuddyLayout(snapshot([session("s-1"), file("/a.ts")], [file("/b.ts")]), "s-1");
    expect(plan.moves).toEqual([{ editor: expect.objectContaining({ key: "file:/a.ts" }), to: "reference" }]);
  });

  it("moves a mis-dragged session out of the right group", () => {
    const plan = planBuddyLayout(snapshot([file("/a.ts")], [session("s-1")]), "s-1");
    expect(plan.moves).toEqual([
      { editor: expect.objectContaining({ key: "session:s-1" }), to: "session" },
      { editor: expect.objectContaining({ key: "file:/a.ts" }), to: "reference" },
    ]);
  });

  /**
   * I1 says *exactly one*, so a second session tab cannot be honoured - and the
   * planner closes it rather than parking it, because a session tab is the one
   * editor whose contents cannot be lost (closing it does not end the session).
   */
  it("keeps the active session and closes the others", () => {
    const plan = planBuddyLayout(snapshot([session("s-1"), session("s-2")]), "s-2");
    expect(plan.session?.sessionId).toBe("s-2");
    expect(plan.close.map((editor) => editor.sessionId)).toEqual(["s-1"]);
  });

  it("never closes a file, whatever else is going on", () => {
    const plan = planBuddyLayout(
      snapshot([session("s-1"), file("/a.ts"), session("s-2")], [file("/b.ts")]),
      "s-1",
    );
    expect(plan.close.every((editor) => editor.sessionId !== undefined)).toBe(true);
    expect(plan.close).toHaveLength(1);
  });

  /**
   * A restored layout arrives before the app has an active session, and answering
   * "then close all of them" would empty the window on every cold start.
   */
  it("falls back to the leftmost session when none is active", () => {
    const plan = planBuddyLayout(snapshot([session("s-1")], [session("s-2")]), undefined);
    expect(plan.session?.sessionId).toBe("s-1");
    expect(plan.close.map((editor) => editor.sessionId)).toEqual(["s-2"]);
  });

  it("gives the references the full width when no session is open (I3)", () => {
    const plan = planBuddyLayout(snapshot([file("/a.ts")]), "s-1");
    expect(plan.roles).toEqual(["reference"]);
    expect(plan.settled).toBe(true);
  });

  it("wants one group back when the last reference closes", () => {
    const plan = planBuddyLayout(snapshot([session("s-1")], []), "s-1");
    expect(plan.roles).toEqual(["session"]);
    expect(plan.settled).toBe(false);
  });

  it("leaves an empty editor part alone", () => {
    expect(planBuddyLayout(snapshot([]), undefined).settled).toBe(true);
    expect(planBuddyLayout(snapshot([], []), undefined).settled).toBe(false);
  });

  it("reads references left to right, and a scrambled layout converges in one plan", () => {
    const arranged = snapshot([session("s-1")], [file("/a.ts"), file("/b.ts"), file("/c.ts")]);
    expect(planBuddyLayout(arranged, "s-1").reference.map((editor) => editor.resource)).toEqual([
      "cadre://machine/a.ts",
      "cadre://machine/b.ts",
      "cadre://machine/c.ts",
    ]);

    /**
     * Idempotence measured by **applying** the plan, not by calling the planner twice
     * on the same input - which any deterministic function passes, including one whose
     * moves need further moves. Everything scrambled: a session on the right, files on
     * the left, a surplus session and a surplus group.
     */
    const scrambled = snapshot(
      [file("/a.ts"), session("s-2")],
      [session("s-1"), file("/b.ts")],
      [file("/c.ts")],
    );
    const plan = planBuddyLayout(scrambled, "s-1");
    const applied: BuddySnapshot = {
      groups: plan.roles.map((role, index) => ({
        key: `g${index}`,
        editors: role === "session" ? [plan.session!] : [...plan.reference],
      })),
    };
    expect(applied.groups.map((group) => group.editors.map((editor) => editor.key))).toEqual([
      ["session:s-1"],
      ["file:/a.ts", "file:/b.ts", "file:/c.ts"],
    ]);
    expect(planBuddyLayout(applied, "s-1").settled).toBe(true);
  });
});

describe("capBuddyReferences", () => {
  it("keeps everything under the cap", () => {
    expect(capBuddyReferences(["a", "b"], 12)).toEqual({ kept: ["a", "b"], dropped: [] });
  });

  it("drops the oldest and says which", () => {
    const resources = Array.from({ length: 15 }, (_, index) => `f${index}`);
    const { kept, dropped } = capBuddyReferences(resources, BUDDY_REFERENCE_CAP);
    expect(kept).toHaveLength(BUDDY_REFERENCE_CAP);
    expect(dropped).toEqual(["f0", "f1", "f2"]);
    expect(kept[0]).toBe("f3");
  });
});

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

interface FakeGroup {
  key: string;
  editors: BuddyEditor[];
  activeKey?: string;
}

/**
 * A model of the editor part: groups, editors, and an event on every change.
 *
 * `refuseMoves` is what an unavailable or uncooperative groups service looks like
 * from here - the move is accepted and does nothing - which is the §5 case.
 */
class FakeWorkbench implements BuddyWorkbench {
  groups: FakeGroup[] = [{ key: "g0", editors: [] }];
  existing = new Set<string>();
  opened: { resource: string; active: boolean }[] = [];
  moves = 0;
  refuseMoves = false;
  private readonly listeners = new Set<() => void>();
  private nextGroup = 1;

  snapshot(): BuddySnapshot {
    return {
      groups: this.groups.map((group) => ({
        key: group.key,
        editors: group.editors.map((editor) => ({ ...editor })),
        ...(group.activeKey === undefined ? {} : { activeKey: group.activeKey }),
      })),
    };
  }

  addReferenceGroup(): void {
    this.groups.push({ key: `g${this.nextGroup++}`, editors: [] });
    this.emit();
  }

  removeGroup(groupKey: string): void {
    this.groups = this.groups.filter((group) => group.key !== groupKey);
    this.emit();
  }

  moveEditor(editorKey: string, groupKey: string): void {
    this.moves += 1;
    if (this.refuseMoves) {
      this.emit();
      return;
    }
    const source = this.groups.find((group) => group.editors.some((editor) => editor.key === editorKey));
    const target = this.groups.find((group) => group.key === groupKey);
    if (!source || !target || source === target) return;
    const [editor] = source.editors.splice(
      source.editors.findIndex((candidate) => candidate.key === editorKey),
      1,
    );
    if (source.activeKey === editorKey) source.activeKey = source.editors[0]?.key;
    if (editor) {
      target.editors.push(editor);
      target.activeKey = editor.key;
    }
    this.emit();
  }

  closeEditors(editorKeys: readonly string[]): void {
    for (const group of this.groups) {
      group.editors = group.editors.filter((editor) => !editorKeys.includes(editor.key));
      if (group.activeKey !== undefined && editorKeys.includes(group.activeKey)) {
        group.activeKey = group.editors[0]?.key;
      }
    }
    this.emit();
  }

  async exists(resource: string): Promise<boolean> {
    return this.existing.has(resource);
  }

  async openReference(resource: string, options: { active: boolean }): Promise<void> {
    this.opened.push({ resource, active: options.active });
    const group = this.groups[this.groups.length - 1]!;
    const editor: BuddyEditor = { key: `file:${resource}`, resource };
    group.editors.push(editor);
    if (options.active) group.activeKey = editor.key;
    this.emit();
  }

  onDidChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Test driver: what a user opening a file in the focused group does. */
  open(editor: BuddyEditor, groupIndex = 0): void {
    const group = this.groups[groupIndex]!;
    group.editors.push(editor);
    group.activeKey = editor.key;
    this.emit();
  }

  /** Test driver: what dragging a tab into another group does. */
  drag(editorKey: string, groupIndex: number): void {
    const target = this.groups[groupIndex]!;
    const source = this.groups.find((group) => group.editors.some((candidate) => candidate.key === editorKey))!;
    const [editor] = source.editors.splice(
      source.editors.findIndex((candidate) => candidate.key === editorKey),
      1,
    );
    target.editors.push(editor!);
    target.activeKey = editor!.key;
    this.emit();
  }

  layout(): string[][] {
    return this.groups.map((group) => group.editors.map((editor) => editor.key));
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function memoryStore(seed: Record<string, BuddyReferenceMemory> = {}): BuddyMemoryStore & {
  entries: Map<string, BuddyReferenceMemory>;
} {
  const entries = new Map<string, BuddyReferenceMemory>(Object.entries(seed));
  return {
    entries,
    read: (sessionId) => entries.get(sessionId),
    write: (sessionId, memory) => void entries.set(sessionId, memory),
  };
}

function start(
  workbench: FakeWorkbench,
  options: {
    activeSessionId?: string;
    memory?: BuddyMemoryStore;
    report?: (what: string, error: unknown) => void;
    onSwap?: (report: BuddySwapReport) => void;
    now?: () => number;
    cap?: number;
  } = {},
) {
  let active = options.activeSessionId;
  const listeners = new Set<(sessionId: string | undefined) => void>();
  const handle = createBuddyLayout({
    workbench,
    memory: options.memory ?? memoryStore(),
    activeSessionId: () => active,
    watchActiveSession: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    report: options.report ?? (() => {}),
    ...(options.onSwap ? { onSwap: options.onSwap } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.cap === undefined ? {} : { cap: options.cap }),
  });
  return {
    handle,
    setActiveSession(sessionId: string | undefined) {
      active = sessionId;
      for (const listener of [...listeners]) listener(sessionId);
    },
  };
}

describe("createBuddyLayout", () => {
  it("splits when a non-session editor is opened, and collapses when it closes", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    const { handle } = start(workbench, { activeSessionId: "s-1" });
    await handle.settled();
    expect(workbench.layout()).toEqual([["session:s-1"]]);

    workbench.open(file("/a.ts"));
    await handle.settled();
    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/a.ts"]]);

    workbench.closeEditors(["file:/a.ts"]);
    await handle.settled();
    expect(workbench.layout()).toEqual([["session:s-1"]]);
    handle.dispose();
  });

  /**
   * The feedback loop, measured rather than assumed.
   *
   * The fake fires a change on **every** mutation, so the correcting move re-enters
   * the same path that produced it. One move is the whole correction; anything more
   * is the loop re-triggering itself, and the count is what says so - a settled
   * layout alone would be satisfied by a hundred moves that happened to end well.
   */
  it("moves a mis-dragged tab back exactly once", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    workbench.open(file("/a.ts"));
    const { handle } = start(workbench, { activeSessionId: "s-1" });
    await handle.settled();
    const before = workbench.moves;

    workbench.drag("file:/a.ts", 0);
    await handle.settled();

    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/a.ts"]]);
    expect(workbench.moves - before).toBe(1);
    expect(handle.enforcing()).toBe(true);
    handle.dispose();
  });

  /**
   * The re-entrancy guard itself, isolated - and it needed isolating.
   *
   * The single mis-drag above passes with the guard deleted (measured), because one
   * correction settles the layout and a nested pass finds nothing to do. The guard
   * only shows up when a *pass makes several moves*: without it, the event from the
   * first move starts a second pass that finishes the work, and the first pass then
   * replays its now-stale move list. Three misplaced editors, three moves, exactly -
   * five when the guard is gone.
   */
  it("applies a multi-move correction in one pass, not once per event", async () => {
    const workbench = new FakeWorkbench();
    workbench.addReferenceGroup();
    workbench.open(file("/a.ts"), 0);
    workbench.open(file("/b.ts"), 0);
    workbench.open(session("s-1"), 1);
    const { handle } = start(workbench, { activeSessionId: "s-1" });
    await handle.settled();

    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/a.ts", "file:/b.ts"]]);
    expect(workbench.moves).toBe(3);
    handle.dispose();
  });

  /**
   * The fuse (§5), which `MAX_PASSES` does **not** cover.
   *
   * A settle that cannot converge is caught by the pass limit; this is the other
   * shape - every settle converges, and something outside keeps un-settling it. That
   * is a pegged core rather than a stuck layout, and the only thing that stops it is
   * the rate limit. The hostile side is bounded at 200 so a missing fuse fails this
   * test rather than hanging the suite.
   */
  it("stops enforcing when the layout is being un-settled faster than it can settle", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    const report = vi.fn();
    // A frozen clock, so the window is the subject rather than the wall time: every
    // step below counts as having happened in the same two seconds.
    const { handle } = start(workbench, { activeSessionId: "s-1", report, now: () => 5_000 });
    await handle.settled();

    // Each round provokes **after** the pump has gone idle, which is what makes this
    // the fuse's case and not the pass limit's: every settle converges in one step,
    // so `MAX_PASSES` is never approached and only the rate limit can stop it.
    let rounds = 0;
    for (; rounds < 300 && handle.enforcing(); rounds += 1) {
      workbench.open(file(`/pest-${rounds}.ts`), 0);
      await handle.settled();
    }

    expect(handle.enforcing()).toBe(false);
    expect(report).toHaveBeenCalledWith(BUDDY_DEGRADED, expect.any(Error));
    expect(rounds).toBeLessThan(300);
  });

  it("closes the session tab it is replacing rather than stacking a second (I1)", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    const { handle, setActiveSession } = start(workbench, { activeSessionId: "s-1" });
    await handle.settled();

    setActiveSession("s-2");
    workbench.open(session("s-2"));
    await handle.settled();

    expect(workbench.layout()).toEqual([["session:s-2"]]);
    handle.dispose();
  });

  it("remembers a session's references and puts them back, in order, with the same one active", async () => {
    const workbench = new FakeWorkbench();
    const memory = memoryStore();
    workbench.open(session("s-1"));
    const { handle, setActiveSession } = start(workbench, { activeSessionId: "s-1", memory });
    await handle.settled();
    workbench.open(file("/a.ts"));
    workbench.open(file("/b.ts"));
    await handle.settled();
    // The second file is the one on screen in the reference group.
    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/a.ts", "file:/b.ts"]]);
    workbench.existing.add("cadre://machine/a.ts");
    workbench.existing.add("cadre://machine/b.ts");

    setActiveSession("s-2");
    workbench.open(session("s-2"));
    await handle.settled();

    expect(memory.entries.get("s-1")).toEqual({
      resources: ["cadre://machine/a.ts", "cadre://machine/b.ts"],
      active: "cadre://machine/b.ts",
    });
    // s-2 has nothing remembered, so it gets the full width.
    expect(workbench.layout()).toEqual([["session:s-2"]]);

    setActiveSession("s-1");
    workbench.open(session("s-1"));
    await handle.settled();

    expect(workbench.opened).toEqual([
      { resource: "cadre://machine/a.ts", active: false },
      { resource: "cadre://machine/b.ts", active: true },
    ]);
    // Reopened, so the keys are the ones `openReference` minted rather than the
    // originals - the identity that survives a switch is the *resource*, which is
    // exactly what §2.2 promises and all it promises.
    expect(workbench.layout()).toEqual([
      ["session:s-1"],
      ["file:cadre://machine/a.ts", "file:cadre://machine/b.ts"],
    ]);
    handle.dispose();
  });

  /** §2.2: a file deleted between two switches is not an error the user caused. */
  it("drops a remembered resource that no longer exists, quietly", async () => {
    const workbench = new FakeWorkbench();
    const memory = memoryStore({
      "s-1": { resources: ["cadre://machine/gone.ts", "cadre://machine/a.ts"], active: "cadre://machine/gone.ts" },
    });
    workbench.existing.add("cadre://machine/a.ts");
    const report = vi.fn();
    const swaps: BuddySwapReport[] = [];
    workbench.open(session("s-0"));
    const { handle, setActiveSession } = start(workbench, {
      activeSessionId: "s-0",
      memory,
      report,
      onSwap: (entry) => swaps.push(entry),
    });
    await handle.settled();

    setActiveSession("s-1");
    workbench.open(session("s-1"));
    await handle.settled();

    expect(workbench.opened).toEqual([{ resource: "cadre://machine/a.ts", active: false }]);
    expect(report).not.toHaveBeenCalled();
    expect(swaps.at(-1)?.missing).toEqual(["cadre://machine/gone.ts"]);
    // Forgotten, so the next switch does not stat it again.
    expect(memory.entries.get("s-1")?.resources).toEqual(["cadre://machine/a.ts"]);
    handle.dispose();
  });

  it("caps what it remembers and says what it dropped (§5)", async () => {
    const workbench = new FakeWorkbench();
    const memory = memoryStore();
    const swaps: BuddySwapReport[] = [];
    workbench.open(session("s-1"));
    const { handle, setActiveSession } = start(workbench, {
      activeSessionId: "s-1",
      memory,
      cap: 3,
      onSwap: (entry) => swaps.push(entry),
    });
    await handle.settled();
    for (const name of ["/a.ts", "/b.ts", "/c.ts", "/d.ts"]) workbench.open(file(name));
    await handle.settled();

    setActiveSession("s-2");
    await handle.settled();

    expect(memory.entries.get("s-1")?.resources).toEqual([
      "cadre://machine/b.ts",
      "cadre://machine/c.ts",
      "cadre://machine/d.ts",
    ]);
    expect(swaps[0]?.dropped).toEqual(["cadre://machine/a.ts"]);
    handle.dispose();
  });

  /**
   * An editor with no resource cannot be remembered (I4 stores resources), so closing
   * it would be a one-way door. Kept open for the same reason a dirty file is.
   */
  it("does not close a reference it has no way to reopen", async () => {
    const workbench = new FakeWorkbench();
    const memory = memoryStore();
    workbench.open(session("s-1"));
    const { handle, setActiveSession } = start(workbench, { activeSessionId: "s-1", memory });
    await handle.settled();
    workbench.open({ key: "anonymous-editor" });
    await handle.settled();

    setActiveSession("s-2");
    await handle.settled();

    expect(workbench.layout()).toEqual([["session:s-1"], ["anonymous-editor"]]);
    expect(memory.entries.get("s-1")?.resources).toEqual([]);
  });

  /**
   * §4's mode switch, from a window a user actually arranged: several groups in
   * workbench mode, then buddy. Every surplus group has to go in **one** step - one
   * removal per pass would exhaust the pass limit and report a failure for a layout
   * that was in fact being arranged correctly.
   */
  it("collapses a many-group workbench layout on entering buddy mode", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    // Ten, deliberately: one removal per pass would need eleven passes and the limit
    // is eight, so a smaller number would leave this test green either way. Measured -
    // at six extra groups it passes with the per-pass removal restored.
    for (let extra = 0; extra < 10; extra += 1) workbench.addReferenceGroup();
    workbench.open(file("/a.ts"), 3);
    const report = vi.fn();
    const { handle } = start(workbench, { activeSessionId: "s-1", report });
    await handle.settled();

    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/a.ts"]]);
    expect(report).not.toHaveBeenCalled();
    expect(handle.enforcing()).toBe(true);
    handle.dispose();
  });

  /** A file with unsaved edits is worth more than a tidy layout. */
  it("leaves a dirty reference open across a session switch", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    const { handle, setActiveSession } = start(workbench, { activeSessionId: "s-1" });
    await handle.settled();
    workbench.open(file("/draft.ts", { dirty: true }));
    workbench.open(file("/a.ts"));
    await handle.settled();

    setActiveSession("s-2");
    await handle.settled();

    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/draft.ts"]]);
    handle.dispose();
  });

  /**
   * §5: a workbench that will not move anything must stop the loop and say so, not
   * spin. The fuse is charged with an injected clock so the test does not have to
   * wait out its window.
   */
  it("degrades to one group and reports when moves do not take effect", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    workbench.open(file("/a.ts"));
    workbench.refuseMoves = true;
    const report = vi.fn();
    const { handle } = start(workbench, { activeSessionId: "s-1", report, now: () => 1_000 });
    await handle.settled();

    expect(report).toHaveBeenCalledWith(BUDDY_DEGRADED, expect.any(Error));
    expect(handle.enforcing()).toBe(false);
    // **One group**, per §5 - a degraded buddy mode is a single group and an
    // explanation, not the split it happened to be in when it gave up. Asserted
    // because the report and the stopped flag alone are satisfied by a collapse that
    // never runs.
    expect(workbench.groups).toHaveLength(1);
    const movesAfterDegrading = workbench.moves;
    workbench.open(file("/b.ts"));
    await handle.settled();
    expect(workbench.moves).toBe(movesAfterDegrading);
  });

  /**
   * §4 from the other side: leaving buddy mode mid-flight must not carry on
   * rearranging a workbench-mode window. The swap is suspended inside `exists()`,
   * which is where a real one waits on the file system, and the mode is left there.
   */
  it("stops mid-swap when disposed, and touches nothing afterwards", async () => {
    const workbench = new FakeWorkbench();
    const memory = memoryStore({ "s-2": { resources: ["cadre://machine/a.ts"] } });
    workbench.existing.add("cadre://machine/a.ts");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = workbench.exists.bind(workbench);
    workbench.exists = async (resource: string) => {
      await held;
      return original(resource);
    };
    workbench.open(session("s-1"));
    const { handle, setActiveSession } = start(workbench, { activeSessionId: "s-1", memory });
    await handle.settled();

    setActiveSession("s-2");
    // Let the swap reach the suspended `exists()`, then leave buddy mode.
    await new Promise((resolve) => setTimeout(resolve, 5));
    handle.dispose();
    release();
    await handle.settled();

    expect(workbench.opened).toEqual([]);
    expect(handle.enforcing()).toBe(false);
  });

  it("stops reacting once disposed, leaving the groups as they are", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    const { handle } = start(workbench, { activeSessionId: "s-1" });
    await handle.settled();
    handle.dispose();

    workbench.open(file("/a.ts"));
    await handle.settled();

    expect(workbench.layout()).toEqual([["session:s-1", "file:/a.ts"]]);
    expect(handle.enforcing()).toBe(false);
  });
});
