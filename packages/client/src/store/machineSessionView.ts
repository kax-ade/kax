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

export type MachineSessionView = {
  sort: MachineSessionSort;
  window: MachineSessionWindow;
};

/**
 * What a machine nobody has configured shows: the recent past, most recently answered first.
 *
 * A horizon by default rather than everything by default, because the unreadable wall is the state
 * the feature exists to fix and an opt-in fix leaves it unfixed for everyone who never finds the
 * control.
 */
export const DEFAULT_MACHINE_SESSION_VIEW: MachineSessionView = { sort: "activity", window: "7d" };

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
    const { sort, window } = entry as { sort?: unknown; window?: unknown };
    const view: MachineSessionView = {
      sort: isSort(sort) ? sort : DEFAULT_MACHINE_SESSION_VIEW.sort,
      window: isWindow(window) ? window : DEFAULT_MACHINE_SESSION_VIEW.window,
    };
    // The default is what an absent entry already means, so storing one would only grow the
    // document. Same rule the setter applies on write; applied here too because a stored document
    // written by an older build -- or by hand -- can hold one.
    if (isDefaultMachineSessionView(view)) continue;
    views[machineId] = view;
  }
  return views;
}

/** Whether this view is the one an unset machine already has. */
export function isDefaultMachineSessionView(view: MachineSessionView): boolean {
  return view.sort === DEFAULT_MACHINE_SESSION_VIEW.sort
    && view.window === DEFAULT_MACHINE_SESSION_VIEW.window;
}
