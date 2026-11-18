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
  BUDDY_STACK_BELOW_PX,
  BUDDY_UNDIRECTED,
  buddyStacked,
  capBuddyReferences,
  logicalGroupOrder,
  createBuddyLayout,
  directBuddyOpens,
  isVsCodePreferredGroup,
  planBuddyLayout,
  planBuddyOpen,
  type BuddyEditor,
  type BuddyMemoryStore,
  type BuddyOpenDirection,
  type BuddyReferenceMemory,
  type BuddyRole,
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

/** The previewer's empty state: a reference, marked, and with no resource (`previewColumn.ts`). */
function placeholder(): BuddyEditor {
  return { key: "preview:empty", placeholder: true };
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

  /*
   * The previewer with nothing in it. It is a reference like any other here, which is the whole
   * point of making the empty state an input: I2 needs no exception, because the group is not
   * empty.
   */
  it("gives the placeholder the reference group, so the previewer can open with no file", () => {
    const plan = planBuddyLayout(snapshot([session("s-1")], [placeholder()]), "s-1");
    expect(plan.roles).toEqual(["session", "reference"]);
    expect(plan.reference.map((editor) => editor.key)).toEqual(["preview:empty"]);
    expect(plan.close).toEqual([]);
    expect(plan.settled).toBe(true);
  });

  it("closes the placeholder once a real file has taken its place", () => {
    const plan = planBuddyLayout(snapshot([session("s-1")], [placeholder(), file("/a.ts")]), "s-1");
    expect(plan.close.map((editor) => editor.key)).toEqual(["preview:empty"]);
    expect(plan.reference.map((editor) => editor.key)).toEqual(["file:/a.ts"]);
    expect(plan.settled).toBe(false);
  });

  // The file is in the left group *and* the placeholder is on the right: the placeholder still
  // goes, and the move that follows is planned for where the file will be, not where it is.
  it("closes the placeholder even before the file has reached the right group", () => {
    const plan = planBuddyLayout(snapshot([session("s-1"), file("/a.ts")], [placeholder()]), "s-1");
    expect(plan.close.map((editor) => editor.key)).toEqual(["preview:empty"]);
    expect(plan.moves).toEqual([{ editor: expect.objectContaining({ key: "file:/a.ts" }), to: "reference" }]);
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

/**
 * Directing an open, which is the half that keeps a new tab from *flashing* in the
 * left group before the loop below moves it right.
 *
 * The rule is tested here; that VS Code's own opens go through the decorated method
 * is `e2e/workbench.spec.ts`'s job, because it is a claim about VS Code rather than
 * about us.
 */
describe("planBuddyOpen", () => {
  it("sends a session to the leftmost group (I1)", () => {
    expect(planBuddyOpen(snapshot([session("s-1")], [file("/a.ts")]), "session")).toEqual({
      kind: "group",
      groupKey: "g0",
    });
  });

  /**
   * The left group is the session's *destination*, not a description of what is in
   * it: a window still holding references on the left is one the loop is about to
   * rearrange, and sending the session anywhere else would add a second correction.
   */
  it("sends a session left even when the left group is holding references", () => {
    expect(planBuddyOpen(snapshot([file("/a.ts")], [file("/b.ts")]), "session")).toEqual({
      kind: "group",
      groupKey: "g0",
    });
  });

  it("sends a file to the right group when there is one (I2)", () => {
    expect(planBuddyOpen(snapshot([session("s-1")], [file("/a.ts")]), "reference")).toEqual({
      kind: "group",
      groupKey: "g1",
    });
  });

  it("splits when the only group is the session's", () => {
    expect(planBuddyOpen(snapshot([session("s-1")]), "reference")).toEqual({ kind: "split" });
  });

  /** I3: the references already have the whole part, so there is nothing to direct. */
  it("says nothing when the only group is already the reference group", () => {
    expect(planBuddyOpen(snapshot([file("/a.ts")]), "reference")).toEqual({ kind: "default" });
    expect(planBuddyOpen(snapshot([]), "reference")).toEqual({ kind: "default" });
  });

  it("says nothing about an editor part with no groups at all", () => {
    expect(planBuddyOpen({ groups: [] }, "session")).toEqual({ kind: "default" });
    expect(planBuddyOpen({ groups: [] }, "reference")).toEqual({ kind: "default" });
  });
});

/**
 * The predicate that decides whether the caller already named a group.
 *
 * A copy of VS Code's `isPreferredGroup`, and the reason it is tested at all is that
 * it is a copy: too lenient and an options object is read as a group, so nothing is
 * ever directed; too strict and an `IEditorGroup` passed by a caller who meant it is
 * overruled. The object case is the one no other test in this repo reaches - every
 * call site here passes `SIDE_GROUP`, a number.
 */
describe("isVsCodePreferredGroup", () => {
  it("accepts the numbers VS Code uses for groups", () => {
    expect(isVsCodePreferredGroup(0)).toBe(true);
    expect(isVsCodePreferredGroup(3)).toBe(true);
    // ACTIVE_GROUP, SIDE_GROUP, AUX_WINDOW_GROUP.
    expect(isVsCodePreferredGroup(-1)).toBe(true);
    expect(isVsCodePreferredGroup(-2)).toBe(true);
    expect(isVsCodePreferredGroup(-3)).toBe(true);
  });

  it("accepts a group object, which is what an `IEditorGroup` argument looks like", () => {
    expect(isVsCodePreferredGroup({ id: 2, openEditor: () => {}, editors: [] })).toBe(true);
  });

  it("rejects the editor options that share the argument position", () => {
    expect(isVsCodePreferredGroup({ pinned: true, preserveFocus: true })).toBe(false);
    expect(isVsCodePreferredGroup({ index: 0 })).toBe(false);
    // An object with an id but no group behaviour is not a group - an editor input, say.
    expect(isVsCodePreferredGroup({ id: 1 })).toBe(false);
    expect(isVsCodePreferredGroup(undefined)).toBe(false);
    expect(isVsCodePreferredGroup(null)).toBe(false);
    expect(isVsCodePreferredGroup("SIDE_GROUP")).toBe(false);
  });
});

/**
 * The decoration itself: it has to direct, it has to keep out of the way of a caller
 * that named its own group, and above all it has to come off cleanly.
 */
describe("directBuddyOpens", () => {
  /** `openEditor` on the prototype, as VS Code's `EditorService` has it - see the restore test. */
  class FakeEditorService {
    calls: unknown[][] = [];
    openEditor(...args: unknown[]): unknown {
      this.calls.push(args);
      return "opened";
    }
  }

  function direction(
    groups: BuddySnapshot,
    overrides: Partial<BuddyOpenDirection> = {},
  ): BuddyOpenDirection & { splits: number } {
    const base = {
      splits: 0,
      snapshot: () => groups,
      roleOf: (editor: unknown) =>
        ((editor as { sessionId?: string } | undefined)?.sessionId === undefined
          ? "reference"
          : "session") as BuddyRole,
      enforcing: () => true,
      splitReferenceGroup(): string | undefined {
        base.splits += 1;
        return "g-split";
      },
      preferredGroup: (groupKey: string) => `id-of-${groupKey}`,
      report: () => {},
    };
    return Object.assign(base, overrides);
  }

  const split = snapshot([session("s-1")], [file("/a.ts")]);

  it("opens a file into the reference group instead of wherever VS Code would", () => {
    const service = new FakeEditorService();
    directBuddyOpens(service, direction(split));

    service.openEditor({ resource: "cadre://machine/b.ts" });

    expect(service.calls).toEqual([[{ resource: "cadre://machine/b.ts" }, undefined, "id-of-g1"]]);
  });

  it("opens a session into the left group", () => {
    const service = new FakeEditorService();
    directBuddyOpens(service, direction(split));

    service.openEditor({ sessionId: "s-2" }, { pinned: true });

    expect(service.calls).toEqual([[{ sessionId: "s-2" }, { pinned: true }, "id-of-g0"]]);
  });

  it("splits first when the reference group does not exist yet", () => {
    const service = new FakeEditorService();
    const deps = direction(snapshot([session("s-1")]));
    directBuddyOpens(service, deps);

    service.openEditor({ resource: "cadre://machine/a.ts" });

    expect(deps.splits).toBe(1);
    expect(service.calls[0]?.[2]).toBe("id-of-g-split");
  });

  /**
   * A caller that named a group meant it - the markdown pane's "open to the side"
   * passes `SIDE_GROUP` - so both argument positions VS Code reads a group from are
   * left alone. The loop is still there if that turns out to break an invariant.
   */
  it("leaves a call that named its own group untouched", () => {
    const service = new FakeEditorService();
    directBuddyOpens(service, direction(split));

    service.openEditor({ resource: "cadre://machine/b.ts" }, -2);
    service.openEditor({ typeId: "text" }, { pinned: true }, -2);
    // An `IEditorGroup` in the same position, which is the other half of VS Code's
    // own `isPreferredGroup` and the half no call site in this app exercises.
    const group = { id: 7, openEditor: () => {} };
    service.openEditor({ resource: "cadre://machine/c.ts" }, group);

    expect(service.calls).toEqual([
      [{ resource: "cadre://machine/b.ts" }, -2],
      [{ typeId: "text" }, { pinned: true }, -2],
      [{ resource: "cadre://machine/c.ts" }, group],
    ]);
  });

  it("passes every open through once buddy mode has stopped enforcing", () => {
    const service = new FakeEditorService();
    directBuddyOpens(service, direction(split, { enforcing: () => false }));

    service.openEditor({ resource: "cadre://machine/b.ts" });

    expect(service.calls).toEqual([[{ resource: "cadre://machine/b.ts" }]]);
  });

  /** §5's rule applied to the fast path: a flash is a far better failure than no editor. */
  it("still opens - and reports once - when deciding throws", () => {
    const service = new FakeEditorService();
    const report = vi.fn();
    directBuddyOpens(
      service,
      direction(split, {
        snapshot: () => {
          throw new Error("no groups service");
        },
        report,
      }),
    );

    expect(service.openEditor({ resource: "cadre://machine/b.ts" })).toBe("opened");
    expect(service.calls).toEqual([[{ resource: "cadre://machine/b.ts" }]]);
    expect(report).toHaveBeenCalledWith(BUDDY_UNDIRECTED, expect.any(Error));
  });

  /**
   * Reversibility, and the reason it is not `service.openEditor = original`:
   * `EditorService` carries the method on its **prototype**, so restoring by
   * assignment would leave an own property behind that shadows every future
   * prototype - a wrapper by another name.
   */
  it("restores the method exactly, leaving no own property behind", () => {
    const service = new FakeEditorService();
    expect(Object.hasOwn(service, "openEditor")).toBe(false);

    const undirect = directBuddyOpens(service, direction(split));
    expect(Object.hasOwn(service, "openEditor")).toBe(true);
    undirect();

    expect(Object.hasOwn(service, "openEditor")).toBe(false);
    service.openEditor({ resource: "cadre://machine/b.ts" });
    expect(service.calls).toEqual([[{ resource: "cadre://machine/b.ts" }]]);
  });

  it("restores an own property that was there before it", () => {
    const service = new FakeEditorService();
    const own = function own(this: unknown, ...args: unknown[]): unknown {
      service.calls.push(["own", ...args]);
      return "own";
    };
    service.openEditor = own;

    const undirect = directBuddyOpens(service, direction(split));
    undirect();

    expect(service.openEditor).toBe(own);
  });

  it("refuses to stack a second decoration rather than nesting one it cannot remove", () => {
    const service = new FakeEditorService();
    const undirect = directBuddyOpens(service, direction(split));

    expect(() => directBuddyOpens(service, direction(split))).toThrow(/already directed/);

    undirect();
    expect(Object.hasOwn(service, "openEditor")).toBe(false);
  });

  /** Someone else got there after us; our captured original is stale, so leave theirs. */
  it("does not stamp over a replacement installed after it", () => {
    const service = new FakeEditorService();
    const undirect = directBuddyOpens(service, direction(split));
    const later = function later(): unknown {
      return "later";
    };
    service.openEditor = later;

    undirect();

    expect(service.openEditor).toBe(later);
  });

  /**
   * A decoration that did not take must not be *believed*, and the two ways it can
   * fail need different guards: a read-only property throws on assignment under ESM's
   * strict mode, while an accessor that swallows the write does not - so the install
   * reads the property back rather than trusting the assignment. Either way the
   * caller sees a throw, reports it, and buddy mode falls back to correcting opens.
   */
  it("throws rather than pretending when the assignment is refused", () => {
    const service = new FakeEditorService();
    Object.defineProperty(service, "openEditor", {
      configurable: true,
      writable: false,
      value: service.openEditor.bind(service),
    });

    expect(() => directBuddyOpens(service, direction(split))).toThrow(TypeError);
  });

  it("throws rather than pretending when the assignment is silently swallowed", () => {
    const service = new FakeEditorService();
    const kept = service.openEditor.bind(service);
    Object.defineProperty(service, "openEditor", {
      configurable: true,
      get: () => kept,
      set: () => {},
    });

    expect(() => directBuddyOpens(service, direction(split))).toThrow(/could not be decorated/);
    expect(service.openEditor).toBe(kept);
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
    onStopped?: () => void;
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
    ...(options.onStopped ? { onStopped: options.onStopped } : {}),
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
   * The previewer's placeholder across a switch, which is the resource-less rule above applied to
   * the one editor that really is resource-less: the column the user opened stays, it is never
   * written into I4's memory, and the moment the incoming session's own files come back it goes.
   */
  it("carries an empty previewer into the next session and closes it when files return", async () => {
    const workbench = new FakeWorkbench();
    const memory = memoryStore({ "s-2": { resources: ["cadre://machine/a.ts"] } });
    workbench.existing.add("cadre://machine/a.ts");
    workbench.open(session("s-1"));
    const { handle, setActiveSession } = start(workbench, { activeSessionId: "s-1", memory });
    await handle.settled();
    workbench.open(placeholder());
    await handle.settled();
    expect(workbench.layout()).toEqual([["session:s-1"], ["preview:empty"]]);

    setActiveSession("s-2");
    workbench.open(session("s-2"));
    await handle.settled();

    expect(memory.entries.get("s-1")).toEqual({ resources: [] });
    expect(workbench.layout()).toEqual([["session:s-2"], ["file:cadre://machine/a.ts"]]);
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

  /**
   * `onStopped` is what takes {@link directBuddyOpens}'s decoration off, so both ways
   * enforcement can end have to fire it - **once**. A degrade that kept directing
   * opens at a reference group it has just collapsed would be a half-arranged window
   * wearing a fix's clothes, and a dispose that left the wrapper installed would have
   * buddy mode still steering a workbench-mode window.
   */
  it("says when it has stopped, on dispose and on degrading, and only once", async () => {
    const disposed = new FakeWorkbench();
    disposed.open(session("s-1"));
    const onDispose = vi.fn();
    const { handle } = start(disposed, { activeSessionId: "s-1", onStopped: onDispose });
    await handle.settled();
    handle.dispose();
    handle.dispose();
    expect(onDispose).toHaveBeenCalledTimes(1);

    const degrading = new FakeWorkbench();
    degrading.refuseMoves = true;
    degrading.open(session("s-1"));
    degrading.open(file("/a.ts"));
    const onDegrade = vi.fn();
    const degraded = start(degrading, { activeSessionId: "s-1", onStopped: onDegrade });
    await degraded.handle.settled();
    expect(degraded.handle.enforcing()).toBe(false);
    expect(onDegrade).toHaveBeenCalledTimes(1);
    degraded.handle.dispose();
    expect(onDegrade).toHaveBeenCalledTimes(1);
  });

  /**
   * The reason the markdown pane does not offer Side by side while buddy mode enforces.
   *
   * A preview opened into `SIDE_GROUP` is a third column holding a non-session editor, and I2 puts
   * *every* non-session editor in the reference group - so the plan moves the preview back and the
   * loop then removes the group it was left in. Nothing here is a bug: it is I2 and "at most two
   * editor groups" (§2) doing exactly what they say. What the reader saw was a column flash into
   * existence and vanish, which is why the control that asks for one is withheld instead
   * (`canOpenMarkdownToTheSide`, gated on `layoutPolicy`) rather than the invariant being loosened.
   */
  it("collapses a third column back into the reference group (I2, §2)", async () => {
    const workbench = new FakeWorkbench();
    workbench.open(session("s-1"));
    workbench.open(file("/notes.md"));
    const { handle } = start(workbench, { activeSessionId: "s-1" });
    await handle.settled();
    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/notes.md"]]);

    // What `SIDE_GROUP` does: a column of its own, with the rendered view of the same resource in
    // it. `directBuddyOpens` deliberately lets a caller-named group through, so the split really
    // does happen - it just cannot survive the next pass.
    workbench.addReferenceGroup();
    workbench.open({ key: "preview:/notes.md", resource: "cadre://machine/notes.md" }, 2);
    await handle.settled();

    // Two groups, and the pair stacked as tabs in the right-hand one: not a split.
    expect(workbench.layout()).toEqual([["session:s-1"], ["file:/notes.md", "preview:/notes.md"]]);
    expect(handle.enforcing()).toBe(true);
    handle.dispose();
  });

  it("stops reacting once disposed, leaving the groups as they are", async () => {    const workbench = new FakeWorkbench();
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

// A narrow editor area stacks the right group above the chat (owner, 2026-10-23).
describe("stacking on a narrow editor area", () => {
  it("stacks below the breakpoint, splits at and above it, and has no opinion before layout", () => {
    expect(buddyStacked(1199)).toBe(true);
    expect(buddyStacked(1200)).toBe(false);
    expect(buddyStacked(BUDDY_STACK_BELOW_PX - 1)).toBe(true);
    expect(buddyStacked(BUDDY_STACK_BELOW_PX)).toBe(false);
    expect(buddyStacked(0)).toBe(false);
  });

  const isSession = (group: string) => group === "session";

  it("reads a stacked pair bottom-up, so the session is still first for the planner", () => {
    expect(logicalGroupOrder(["reference", "session"], true, isSession)).toEqual(["session", "reference"]);
    expect(logicalGroupOrder(["session", "reference"], false, isSession)).toEqual(["session", "reference"]);
    // Only a pair is ever stacked by buddy mode.
    expect(logicalGroupOrder(["only"], true, isSession)).toEqual(["only"]);
  });

  // Codex review, P1: orientation alone reversed a vertical pair with the chat already on top, and
  // the planner then moved the chat into the reference group.
  it("leaves a vertical pair with the chat on top, or with no chat at all, in grid order", () => {
    expect(logicalGroupOrder(["session", "reference"], true, isSession)).toEqual(["session", "reference"]);
    expect(logicalGroupOrder(["a", "b"], true, isSession)).toEqual(["a", "b"]);
  });
});
