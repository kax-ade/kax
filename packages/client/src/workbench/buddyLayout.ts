/**
 * Buddy mode's layout, as rules first and plumbing second.
 *
 * See `docs/superpowers/specs/2026-08-12-buddy-mode-layout-design.md`. The
 * invariants it states are:
 *
 * - **I1** the left group exists iff a session is active, and holds exactly one
 *   editor: that session;
 * - **I2** the right group exists iff at least one non-session editor is open, and
 *   holds all of them;
 * - **I3** when one group does not exist the other takes the full width;
 * - **I4** the right group's contents are remembered per session.
 *
 * ## Why the rules are a separate function from the loop that applies them
 *
 * {@link planBuddyLayout} is a pure function of "what is open, and which session is
 * active" onto "what should be where". It needs no workbench, no services and no
 * DOM, so every invariant above is a table-driven unit test. Everything that is
 * genuinely hard to test - a live `IEditorGroupsService`, events that fire while
 * you are reacting to events - is confined to {@link createBuddyLayout}, which
 * talks to a {@link BuddyWorkbench} it is handed rather than to VS Code. The real
 * one is built in `buddyLayout.workbench.ts`; the tests hand it a fake.
 *
 * ## This module is deliberately free of VS Code imports
 *
 * Same rule as `problems.ts`: it has to be reachable from a jsdom unit test, and
 * from the store (which holds the per-session memory) without dragging the service
 * graph into either.
 */

/**
 * The cap from §5, in editors per session.
 *
 * Reopening a session's references costs a read through the `cadre://` provider
 * each, on every switch, so the list cannot be allowed to grow without bound. When
 * it bites it **says so** ({@link capBuddyReferences} hands back what it dropped):
 * a silent truncation reads as "we remembered everything" when it did not.
 */
export const BUDDY_REFERENCE_CAP = 12;

/** One editor, as much of it as the rules need. */
export interface BuddyEditor {
  /**
   * Identifies this editor **within one snapshot**, and nowhere else.
   *
   * Not a resource: the same file can be open in two groups, and two editors that
   * shared a key would be one editor to the planner - which is how a move ends up
   * addressing the wrong tab. The adapter mints keys per snapshot and resolves them
   * back to inputs itself.
   */
  readonly key: string;
  /** Set iff this editor *is* a session. Everything else is a reference (I2). */
  readonly sessionId?: string;
  /** For the per-session memory (I4). Absent for an editor that has no resource. */
  readonly resource?: string;
  /** Unsaved work. Only the memory swap reads it - see {@link BuddySwapReport}. */
  readonly dirty?: boolean;
}

export interface BuddyGroupState {
  readonly key: string;
  readonly editors: readonly BuddyEditor[];
  /** The editor on screen in this group, if any. Remembered as I4's "which was active". */
  readonly activeKey?: string;
}

/** The editor part, left to right. */
export interface BuddySnapshot {
  readonly groups: readonly BuddyGroupState[];
}

/** The two things a group can be. There is never a third destination (§2). */
export type BuddyRole = "session" | "reference";

export interface BuddyMove {
  readonly editor: BuddyEditor;
  readonly to: BuddyRole;
}

export interface BuddyPlan {
  /**
   * The groups that must exist, left to right - so `[]`, `["session"]`,
   * `["reference"]` or `["session", "reference"]`, and nothing else. I3 is the
   * statement that this list is what the editor part should hold: one role means
   * one full-width group.
   */
  readonly roles: readonly BuddyRole[];
  /** The one editor I1 allows in the left group. */
  readonly session: BuddyEditor | undefined;
  /** Everything that is not a session, in the order it is open in (I2). */
  readonly reference: readonly BuddyEditor[];
  /**
   * Session editors that are not the one I1 keeps.
   *
   * **The one place the rules close anything, and only ever a session.** A second
   * session tab cannot be honoured - the left group holds exactly one editor and a
   * session in the right group is moved left (§2.1) - so something has to give, and
   * a session tab is the safe thing to give up: closing one does not end the
   * session, the agent keeps running and the conversation is one click away in the
   * chat list (see `panes.tsx`'s header). A *file* is never closed by the planner,
   * which is what keeps §4's "neither direction closes an editor" true of the only
   * editors whose contents this app could lose.
   */
  readonly close: readonly BuddyEditor[];
  /** Editors that are not in the group their role requires. */
  readonly moves: readonly BuddyMove[];
  /** True when the workbench already satisfies I1-I3 and there is nothing to do. */
  readonly settled: boolean;
}

/**
 * Which group everything belongs in, and which groups should exist.
 *
 * The active session is preferred for the left group; when it is not open (or the
 * app has no active session) the leftmost open session takes the slot, so a
 * restored layout settles on something rather than closing every session tab it
 * finds. Ordering of the reference list is the order the editors are open in, read
 * left to right and top to bottom, which is what makes a move idempotent: applying
 * the plan and re-planning gives the same list back.
 */
export function planBuddyLayout(snapshot: BuddySnapshot, activeSessionId: string | undefined): BuddyPlan {
  const placed: { editor: BuddyEditor; groupIndex: number }[] = [];
  snapshot.groups.forEach((group, groupIndex) => {
    for (const editor of group.editors) placed.push({ editor, groupIndex });
  });

  const sessions = placed.filter((entry) => entry.editor.sessionId !== undefined);
  const reference = placed.filter((entry) => entry.editor.sessionId === undefined);
  const chosen =
    sessions.find((entry) => entry.editor.sessionId === activeSessionId) ?? sessions[0];

  const roles: BuddyRole[] = [];
  if (chosen) roles.push("session");
  if (reference.length > 0) roles.push("reference");

  const moves: BuddyMove[] = [];
  if (chosen && chosen.groupIndex !== roles.indexOf("session")) {
    moves.push({ editor: chosen.editor, to: "session" });
  }
  const referenceIndex = roles.indexOf("reference");
  for (const entry of reference) {
    if (entry.groupIndex !== referenceIndex) moves.push({ editor: entry.editor, to: "reference" });
  }

  const close = sessions.filter((entry) => entry !== chosen).map((entry) => entry.editor);
  // At least one group always exists in VS Code, empty or not, so "no roles" means
  // one empty group rather than none - the editor part as it looks today (I3).
  const wantedGroups = Math.max(roles.length, 1);

  return {
    roles,
    session: chosen?.editor,
    reference: reference.map((entry) => entry.editor),
    close,
    moves,
    settled: close.length === 0 && moves.length === 0 && snapshot.groups.length === wantedGroups,
  };
}

/** What is remembered for one session (I4): identity and order, plus which was active. */
export interface BuddyReferenceMemory {
  readonly resources: readonly string[];
  readonly active?: string;
}

/**
 * Apply the §5 cap, oldest first, and hand back what went.
 *
 * "Oldest" is read as **tab order**, because that is the only order this layer has:
 * the reference group's editors are listed left to right, and a tab opened later
 * lands to the right of one opened earlier unless the user has dragged them about.
 * That approximation is stated rather than hidden - a user who reorders their tabs
 * changes which one the cap drops.
 */
export function capBuddyReferences(
  resources: readonly string[],
  cap: number = BUDDY_REFERENCE_CAP,
): { kept: string[]; dropped: string[] } {
  if (resources.length <= cap) return { kept: [...resources], dropped: [] };
  return { kept: resources.slice(resources.length - cap), dropped: resources.slice(0, resources.length - cap) };
}

// ---------------------------------------------------------------------------
// Enforcement
// ---------------------------------------------------------------------------

/** The workbench, as narrowly as the loop needs it. See `buddyLayout.workbench.ts`. */
export interface BuddyWorkbench {
  /** The editor part right now, groups left to right. */
  snapshot(): BuddySnapshot;
  /** Split the leftmost group to the right. Only ever called when a second group is needed. */
  addReferenceGroup(): Promise<void> | void;
  removeGroup(groupKey: string): Promise<void> | void;
  moveEditor(editorKey: string, groupKey: string): Promise<void> | void;
  closeEditors(editorKeys: readonly string[]): Promise<void> | void;
  /** Whether a remembered resource can still be read. Errors count as "no". */
  exists(resource: string): Promise<boolean>;
  /** Reopen a remembered reference. `active` makes it the visible one in its group. */
  openReference(resource: string, options: { active: boolean }): Promise<void>;
  /** Anything that changes which editors are in which group. */
  onDidChange(listener: () => void): () => void;
}

/** Where I4's map lives. The store owns it; this only reads and writes. */
export interface BuddyMemoryStore {
  read(sessionId: string): BuddyReferenceMemory | undefined;
  write(sessionId: string, memory: BuddyReferenceMemory): void;
}

/** What a session switch did, for the caller that has to say so. */
export interface BuddySwapReport {
  readonly sessionId: string;
  /** Resources the cap refused to remember (§5). */
  readonly dropped: readonly string[];
  /** Remembered resources that no longer exist. Dropped **quietly** on restore (§2.2). */
  readonly missing: readonly string[];
}

export interface BuddyLayoutOptions {
  readonly workbench: BuddyWorkbench;
  readonly memory: BuddyMemoryStore;
  activeSessionId(): string | undefined;
  /** Subscribe to the app's active session. Returns an unsubscribe. */
  watchActiveSession(listener: (sessionId: string | undefined) => void): () => void;
  /** A failure the user has to be told about (§5). Wired to `reportWorkbenchProblem`. */
  report(what: string, error: unknown): void;
  /** A swap that could not keep its whole promise. See {@link BuddySwapReport}. */
  onSwap?(report: BuddySwapReport): void;
  /**
   * How a reaction is deferred off the event that provoked it. `setTimeout(0)` by
   * default, and the default is load-bearing - see {@link createBuddyLayout}.
   */
  schedule?(run: () => void): void;
  /** Injected so the fuse below can be tested without waiting two seconds. */
  now?(): number;
  cap?: number;
}

export interface BuddyLayoutHandle {
  /** Resolves when nothing is queued - the seam the scenarios and tests settle on. */
  settled(): Promise<void>;
  /** False once the layout has degraded (§5) or been disposed. */
  enforcing(): boolean;
  dispose(): void;
}

/** What a degraded buddy mode is reported as. Keyed by `what`, so it cannot stack. */
export const BUDDY_DEGRADED = "Buddy mode could not arrange the editors";

/**
 * Steps one `settle()` may take before it is called a failure.
 *
 * A settle needs at most: add a group, close surplus sessions, move everything,
 * remove a surplus group. Four, so eight is slack rather than hope - and a loop
 * that has not converged in eight passes is not going to.
 */
const MAX_PASSES = 8;

/**
 * The fuse, and the reason this file exists in the shape it does.
 *
 * §2.1 is a feedback loop by construction: correcting a mis-dragged tab is itself a
 * move, and a move fires the events that triggered the correction. The re-entrancy
 * guard below (`busy`) stops the *immediate* recursion, but not the case where the
 * workbench and the planner disagree persistently - each event producing a move
 * that produces an event. A visible jump is acceptable; a core pegged forever is
 * not, so more than this many applied steps inside this window stops enforcement
 * and says why.
 */
const FUSE_STEPS = 40;
const FUSE_WINDOW_MS = 2_000;

/**
 * Hold the workbench to {@link planBuddyLayout}, and swap the reference group on a
 * session change.
 *
 * Everything is serialized through one pump: events that arrive while a plan is
 * being applied set a flag rather than starting a second application. That is the
 * re-entrancy guard §2.1 asks for, and it is why a correction cannot re-trigger
 * itself - the moves the correction makes are absorbed by the pass that made them,
 * and the pass that follows finds the layout settled and does nothing.
 */
export function createBuddyLayout(options: BuddyLayoutOptions): BuddyLayoutHandle {
  const { workbench, memory } = options;
  const now = options.now ?? (() => Date.now());
  const cap = options.cap ?? BUDDY_REFERENCE_CAP;

  let stopped = false;
  /**
   * The re-entrancy guard, and it is a **separate flag from the promise below on
   * purpose**.
   *
   * `running = (async () => …)()` does not assign until the body's first `await`,
   * and the body reaches `workbench.moveEditor` before that: the call is made, the
   * workbench fires its change event, the listener calls `pump()` - and `running` is
   * still `undefined`, so a second pass starts inside the first. Measured, not
   * feared: with the guard keyed on the promise, a three-move correction took six
   * moves, because the nested pass finished the work and the outer pass then
   * replayed its stale move list. Set synchronously, before anything can observe it.
   */
  let busy = false;
  let running: Promise<void> | undefined;
  let pending: Promise<void> | undefined;
  /** The one-shot collapse a degrade starts. See {@link degrade}. */
  let collapsing: Promise<void> | undefined;
  let wantsReconcile = true;
  let current = options.activeSessionId();
  const swaps: { outgoing: string | undefined; incoming: string | undefined }[] = [];
  const steps: number[] = [];
  const scheduleRun = options.schedule ?? ((run: () => void) => void setTimeout(run, 0));

  const unwatchWorkbench = workbench.onDidChange(() => {
    wantsReconcile = true;
    schedule();
  });
  const unwatchSession = options.watchActiveSession((sessionId) => {
    if (sessionId === current) return;
    swaps.push({ outgoing: current, incoming: sessionId });
    current = sessionId;
    schedule();
  });

  /**
   * Never react *inside* the event that provoked the reaction.
   *
   * Not tidiness - measured. A change event arrives in the middle of VS Code's own
   * `moveEditor`, which closes the editor in one group and opens it in the other;
   * moving something else from inside that notification re-enters an operation that
   * has not finished, and the editor being moved is **lost** - it disappears from
   * both groups, with no error. So a reaction is deferred to a fresh task, which also
   * coalesces the burst of events one open or one drag actually fires.
   *
   * `settled()` knows about the pending schedule, or every test and every scenario
   * would settle on the moment before the work started.
   */
  function schedule(): void {
    if (stopped || pending) return;
    // Assigned **before** the run is scheduled, not from inside the executor: a
    // synchronous scheduler would otherwise invoke the callback (which clears
    // `pending`) before the assignment lands, leaving a stale promise in place that
    // nothing ever clears - and every later `schedule()` returning early. That is
    // enforcement silently switching itself off after one pass.
    let release!: () => void;
    pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    scheduleRun(() => {
      pending = undefined;
      // `pump` before the release, so a caller waiting on this sees `running` set
      // rather than a gap between the two.
      pump();
      release();
    });
  }

  function pump(): void {
    if (stopped || busy) return;
    if (swaps.length === 0 && !wantsReconcile) return;
    busy = true;
    running = (async () => {
      try {
        while (!stopped && (swaps.length > 0 || wantsReconcile)) {
          const swap = swaps.shift();
          if (swap) {
            await applySwap(swap);
            wantsReconcile = true;
            continue;
          }
          wantsReconcile = false;
          if (!(await settle())) {
            degrade(new Error("the editor groups did not settle into the buddy layout"));
            return;
          }
        }
      } catch (error) {
        degrade(error);
      } finally {
        busy = false;
        running = undefined;
      }
    })();
  }

  /** One pass of "look, plan, do one thing", until the plan says there is nothing left. */
  async function settle(): Promise<boolean> {
    for (let pass = 0; pass < MAX_PASSES; pass += 1) {
      // Re-checked every pass, not only between pump iterations. A step is `await`ed,
      // so a user can leave buddy mode (or the effect can unmount) in the middle of
      // one - and enforcement that carried on afterwards would be rearranging a
      // workbench-mode window, which is the constraint in §1 broken by a race.
      if (stopped) return true;
      const snapshot = workbench.snapshot();
      const plan = planBuddyLayout(snapshot, options.activeSessionId());
      if (plan.settled) return true;
      if (!chargeFuse()) return false;
      if (!(await step(snapshot, plan))) return false;
    }
    return false;
  }

  /**
   * Do the *one* thing that most advances the plan, then let the caller re-look.
   *
   * Deliberately not "apply the whole plan": creating a group, closing an editor and
   * moving a tab each change what the next decision should be, and a batch computed
   * against a stale snapshot is how a move ends up addressing a group that no longer
   * exists. Re-snapshotting per step costs nothing and removes the whole class.
   */
  async function step(snapshot: BuddySnapshot, plan: BuddyPlan): Promise<boolean> {
    const wanted = Math.max(plan.roles.length, 1);
    if (snapshot.groups.length < wanted) {
      await workbench.addReferenceGroup();
      return true;
    }
    if (plan.close.length > 0) {
      await workbench.closeEditors(plan.close.map((editor) => editor.key));
      return true;
    }
    if (plan.moves.length > 0) {
      for (const move of plan.moves) {
        if (stopped) return true;
        const target = snapshot.groups[plan.roles.indexOf(move.to)];
        if (target) await workbench.moveEditor(move.editor.key, target.key);
      }
      return true;
    }
    if (snapshot.groups.length > wanted) {
      // **Every** surplus group, not one per pass. A user who had six groups in
      // workbench mode and switches to buddy would otherwise need six passes plus a
      // confirming one, exceed `MAX_PASSES`, and be told buddy mode had failed after
      // it had in fact arranged their window correctly.
      for (const group of snapshot.groups.slice(wanted)) {
        if (stopped) return true;
        await workbench.removeGroup(group.key);
      }
      return true;
    }
    // Unreachable while `settled` is the negation of the four cases above; a plan
    // that is neither settled nor actionable would otherwise spin silently.
    return false;
  }

  /** §2.2: save the outgoing session's references, close them, restore the incoming ones. */
  async function applySwap(swap: { outgoing: string | undefined; incoming: string | undefined }): Promise<void> {
    const snapshot = workbench.snapshot();
    const references: { editor: BuddyEditor; active: boolean }[] = [];
    for (const group of snapshot.groups) {
      for (const editor of group.editors) {
        if (editor.sessionId === undefined) references.push({ editor, active: group.activeKey === editor.key });
      }
    }

    if (swap.outgoing !== undefined) {
      const resources = references
        .map((entry) => entry.editor.resource)
        .filter((resource): resource is string => resource !== undefined);
      const { kept, dropped } = capBuddyReferences(resources, cap);
      const active = references.find((entry) => entry.active)?.editor.resource;
      memory.write(swap.outgoing, {
        resources: kept,
        ...(active !== undefined && kept.includes(active) ? { active } : {}),
      });
      if (dropped.length > 0) options.onSwap?.({ sessionId: swap.outgoing, dropped, missing: [] });
    }

    /**
     * Two kinds of reference are **kept open** rather than closed, and both are the
     * same judgement: do not close what cannot be brought back.
     *
     * - **Dirty.** Closing it would either throw a save prompt in front of a session
     *   switch or lose the edit.
     * - **Resource-less.** An editor with no resource cannot be remembered (I4 stores
     *   resources) and therefore cannot be reopened, so closing it would be a
     *   one-way door - the only editor in this app that is both is a hypothetical
     *   contribution, and "we lost it" is not an acceptable answer for one.
     *
     * Either way it stays on screen into the incoming session, and is remembered for
     * *that* session on the next swap. That misattribution is the accepted cost; the
     * alternative is tracking per-editor ownership across swaps to preserve a
     * property nobody can see.
     */
    const closeable = references
      .filter((entry) => entry.editor.dirty !== true && entry.editor.resource !== undefined)
      .map((entry) => entry.editor.key);
    // A refused close (VS Code answers `false` when something vetoes it) leaves the
    // editor where it is, which the next reconcile reads as a reference of the
    // incoming session. Wrong owner, nothing lost - and not a failure worth degrading
    // the whole layout over.
    if (stopped) return;
    if (closeable.length > 0) await workbench.closeEditors(closeable);

    if (swap.incoming === undefined) return;
    const held = memory.read(swap.incoming);
    if (!held) return;
    const missing: string[] = [];
    for (const resource of held.resources) {
      if (stopped) return;
      const present = await exists(resource);
      // Checked **again** after the await, not only before it: the stat is where a
      // restore genuinely waits, and it is therefore where leaving buddy mode lands.
      // Without this, disposing mid-swap still opens the rest of the list into a
      // window that is no longer buddy mode's to arrange.
      if (stopped) return;
      if (!present) {
        missing.push(resource);
        continue;
      }
      try {
        await workbench.openReference(resource, { active: resource === held.active });
      } catch (error) {
        // One file that will not reopen must not cost the rest of the list, and must
        // not stop enforcement: the outgoing session's editors are already closed, so
        // a throw that escaped here would degrade buddy mode at precisely the moment
        // the user has nothing on screen and no way back.
        console.warn("[cadre] buddy mode could not reopen a remembered file", resource, error);
        missing.push(resource);
      }
    }
    if (missing.length === 0) return;
    // Quietly (§2.2): a file deleted between two session switches is not a failure
    // the user caused, so it is forgotten rather than reported. `onSwap` carries it
    // for anything that wants to log it.
    memory.write(swap.incoming, {
      resources: held.resources.filter((resource) => !missing.includes(resource)),
      ...(held.active !== undefined && !missing.includes(held.active) ? { active: held.active } : {}),
    });
    options.onSwap?.({ sessionId: swap.incoming, dropped: [], missing });
  }

  async function exists(resource: string): Promise<boolean> {
    try {
      return await workbench.exists(resource);
    } catch {
      // A provider that refuses the stat is the same answer as a file that is gone,
      // and for the same reason: reopening it would put an error editor on screen.
      return false;
    }
  }

  function chargeFuse(): boolean {
    const at = now();
    steps.push(at);
    while (steps.length > 0 && at - steps[0]! > FUSE_WINDOW_MS) steps.shift();
    return steps.length <= FUSE_STEPS;
  }

  /**
   * §5: stop enforcing, collapse to a single group, and say so.
   *
   * The collapse is best effort and attempted **once**, but it does not give up on
   * the first refusal: each move and each group removal is tried on its own, because
   * the failure that got us here is usually about one editor, and abandoning the rest
   * would leave exactly the half-arranged layout §5 exists to avoid. `collapsing` is
   * awaited by {@link BuddyLayoutHandle.settled}, so a caller cannot observe the
   * layout mid-collapse and conclude it stayed split.
   */
  function degrade(error: unknown): void {
    if (stopped) return;
    stopped = true;
    unwatchWorkbench();
    unwatchSession();
    options.report(BUDDY_DEGRADED, error);
    // Swallowed here rather than in `collapse`, so `settled()` cannot be handed a
    // rejection for a failure that has already been reported once.
    collapsing = collapse().catch(() => {});
  }

  async function collapse(): Promise<void> {
    const snapshot = workbench.snapshot();
    const first = snapshot.groups[0];
    if (!first) return;
    for (const group of snapshot.groups.slice(1)) {
      for (const editor of group.editors) {
        try {
          await workbench.moveEditor(editor.key, first.key);
        } catch {
          /* already reported; the next editor may still move */
        }
      }
    }
    const after = workbench.snapshot();
    for (const group of after.groups.slice(1)) {
      // Only groups that actually emptied: removing one that still holds an editor
      // would close it, and a degraded layout must not be a destructive one.
      if (group.editors.length > 0) continue;
      try {
        await workbench.removeGroup(group.key);
      } catch {
        /* as above */
      }
    }
  }

  schedule();

  return {
    async settled() {
      // A loop rather than one await, and both halves of it: work can be *scheduled*
      // and not yet started, and a pass can finish and be immediately followed by
      // another (an event that landed while it ran). A caller asking whether things
      // have settled means all of it.
      for (let guard = 0; guard < 200 && (pending ?? running ?? collapsing); guard += 1) {
        await pending;
        await running;
        await collapsing;
        collapsing = undefined;
      }
    },
    enforcing: () => !stopped,
    dispose() {
      if (stopped) return;
      stopped = true;
      unwatchWorkbench();
      unwatchSession();
    },
  };
}
