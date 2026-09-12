/**
 * How one machine's session list is ordered and how far back it reaches.
 *
 * A machine that has been driven for months lists every session it ever held, which is unreadable
 * long before it is complete. Two choices fix that -- an order and a horizon -- and both are per
 * machine, because "the box I live in" and "the box I touched once in June" want different answers.
 *
 * Its own module rather than a pair of fields in `store.ts` for the same reason `selectionMemory`
 * is: the validator, the default and the type are one thing, and three files need the type without
 * needing the store.
 */

/** Order the rows are drawn in. Both are descending; neither reverses. */
export type MachineSessionSort =
  /** Newest response first -- what the list has always done. */
  | "activity"
  /** Newest session first, by when it was started. */
  | "created";

/** How far back the list reaches, always measured on **last response**. See {@link machineSessionWindowSpan}. */
export type MachineSessionWindow = "7d" | "1m" | "all";

/**
 * What a heading in this machine's list names.
 *
 * A daemon project is per-machine *and per-path*, so on its own it is indistinguishable from a
 * folder -- which is why this switch needs the worktree and org-checkout records to mean anything.
 * With them, one project can own several folders (its own checkout plus every worktree cut from it),
 * and the two settings answer genuinely different questions:
 *
 * - `project` asks "what am I working on", and folds a repo's worktrees together under its name;
 * - `folder` asks "where am I working", and gives every checkout its own heading.
 *
 * Per machine like the two above it, because the answer differs per box for the same reason: a
 * development machine is full of worktrees of one repo, and a build box is full of unrelated
 * checkouts that share nothing.
 */
export type MachineSessionGroupBy = "project" | "folder";

/**
 * How many conversations a heading draws before it offers to draw more.
 *
 * A horizon answers "how far back does this reach"; this answers "how much of it arrives at once",
 * which is a different question and needs its own control. A machine with three hundred
 * conversations inside the window is still three hundred rows of scrollbar, and the reader who
 * wanted the last ten paid for all of them.
 *
 * The choices are small on purpose. This is not a page *number* -- there is no going back, and
 * nothing is hidden that a click does not reveal -- so the only thing being chosen is how big a
 * first bite to take.
 */
export type MachineSessionPageSize = number;

export type MachineSessionView = {
  sort: MachineSessionSort;
  window: MachineSessionWindow;
  groupBy: MachineSessionGroupBy;
  pageSize: MachineSessionPageSize;
};

/**
 * What a machine nobody has configured shows: the recent past, most recently answered first.
 *
 * A horizon by default rather than everything by default, because the unreadable wall is the state
 * the feature exists to fix and an opt-in fix leaves it unfixed for everyone who never finds the
 * control.
 */
export const DEFAULT_MACHINE_SESSION_VIEW: MachineSessionView = {
  sort: "activity",
  window: "7d",
  /*
    Project, not folder, because folding is the behaviour that has something to say. A machine whose
    worktrees are listed separately is the flat list again with extra headings on it; one that folds
    them shows the repo once and is the same list for anybody who cuts no worktrees at all.
  */
  groupBy: "project",
  /*
    Ten, which is about a screen of rows in a 287px sidebar and comfortably more than most projects
    hold. The default matters more than the choices: a reader who never finds this control should
    never notice it is there, which means the first batch has to cover the ordinary case outright.
  */
  pageSize: 10,
};

const DAY = 24 * 60 * 60 * 1000;

/**
 * The window's length in milliseconds, or `undefined` for "all time" -- which is an *absence* of a
 * horizon rather than a very long one, so no arithmetic can accidentally exclude a row from it.
 *
 * "1m" is thirty days, not a calendar month. The label says "last month" because that is what a
 * reader means by it; nothing here depends on the boundary landing on a date.
 */
export function machineSessionWindowSpan(window: MachineSessionWindow): number | undefined {
  switch (window) {
    case "7d": return 7 * DAY;
    case "1m": return 30 * DAY;
    case "all": return undefined;
  }
}

function isSort(value: unknown): value is MachineSessionSort {
  return value === "activity" || value === "created";
}

function isWindow(value: unknown): value is MachineSessionWindow {
  return value === "7d" || value === "1m" || value === "all";
}

function isGroupBy(value: unknown): value is MachineSessionGroupBy {
  return value === "project" || value === "folder";
}

/** What the switcher's menu offers. The *vocabulary* of the control, not the range of the field. */
export const MACHINE_SESSION_PAGE_SIZES: readonly number[] = [10, 25, 50];

/**
 * The bound a stored batch size is validated against.
 *
 * A **range**, not the three values the menu offers, and the difference is not pedantry: tying the
 * type to the control's vocabulary made the field unwritable by anything but the control, and the
 * first thing that needed to write one was a *test fixture* -- `chats-bulk-roster` paints hundreds
 * of rows to measure what one costs, and a ceiling of fifty silently destroyed the measurement by
 * making both of its sample sizes draw the same number of rows. A menu that offers three numbers
 * and a field that accepts a range is the ordinary arrangement, and it leaves room for the next
 * caller that has a reason.
 *
 * Still bounded, which is what the validation is for: the document is hand-editable, and a `0` or a
 * `-1` would draw an empty group with a "load more" under it that never finishes.
 */
export const MAX_MACHINE_SESSION_PAGE_SIZE = 1000;

function isPageSize(value: unknown): value is MachineSessionPageSize {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 1
    && value <= MAX_MACHINE_SESSION_PAGE_SIZE;
}

/**
 * Validate a stored per-machine view record.
 *
 * Entry by entry, like `loadCollapsedMachines` and `loadLastFolders`, and for the same reason: the
 * settings document is hand-editable and older launches knew nothing about this field. A half-valid
 * entry falls back **per field** rather than being dropped whole -- a build that adds a third sort
 * and writes it here should cost the sort, not the window beside it.
 *
 * Keys are taken as they come. A machine id the roster no longer has costs one dead entry, where
 * dropping it would forget the choice on a machine that is merely offline.
 */
export function loadMachineSessionViews(value: unknown): Record<string, MachineSessionView> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const views: Record<string, MachineSessionView> = {};
  for (const [machineId, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { sort, window, groupBy, pageSize } = entry as {
      sort?: unknown; window?: unknown; groupBy?: unknown; pageSize?: unknown;
    };
    const view: MachineSessionView = {
      sort: isSort(sort) ? sort : DEFAULT_MACHINE_SESSION_VIEW.sort,
      window: isWindow(window) ? window : DEFAULT_MACHINE_SESSION_VIEW.window,
      groupBy: isGroupBy(groupBy) ? groupBy : DEFAULT_MACHINE_SESSION_VIEW.groupBy,
      pageSize: isPageSize(pageSize) ? pageSize : DEFAULT_MACHINE_SESSION_VIEW.pageSize,
    };
    // The default is what an absent entry already means, so storing one would only grow the
    // document. Same rule the setter applies on write; applied here too because a stored document
    // written by an older build -- or by hand -- can hold one.
    if (isDefaultMachineSessionView(view)) continue;
    views[machineId] = view;
  }
  return views;
}

/**
 * Whether two views say the same thing, **compared field by field without naming any of them**.
 *
 * This has now been got wrong twice in the same way. The comparison used to be a hand-written
 * conjunction, and every field added to {@link MachineSessionView} since has been forgotten in it:
 * `groupBy` first, then `pageSize`. The symptom is the same each time and is silent -- a change to
 * only the new field compares equal to what is held, the write is skipped as idempotent, and the
 * control does nothing on a machine still at its defaults, which is every machine the first time
 * anybody reaches for it.
 *
 * Keyed off the default's own shape, so a field cannot be added without being compared.
 */
export function machineSessionViewsEqual(a: MachineSessionView, b: MachineSessionView): boolean {
  return (Object.keys(DEFAULT_MACHINE_SESSION_VIEW) as (keyof MachineSessionView)[])
    .every((key) => a[key] === b[key]);
}

/** Whether this view is the one an unset machine already has. */
export function isDefaultMachineSessionView(view: MachineSessionView): boolean {
  return machineSessionViewsEqual(view, DEFAULT_MACHINE_SESSION_VIEW);
}
