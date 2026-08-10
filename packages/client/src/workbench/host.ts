/**
 * The `.monaco-workbench` host element and the part slots React hands to VS Code.
 *
 * ## Why this file exists at all
 *
 * `initialize(overrides, container, configuration)` needs a real element, and
 * VS Code appends its overlays - context menus, dialogs, hovers, quick-pick - as
 * children of that element. React must therefore not own it: a React-rendered
 * container would reconcile those overlays away on the next render. So the host
 * is built **imperatively, before React mounts**, and React is given exactly one
 * node inside it (`#root`) to own:
 *
 * ```
 * <div id="workbench" class="monaco-workbench">   <- initialize() container
 *   <div id="root">...</div>                      <- React owns ONLY this
 * </div>
 * ```
 *
 * ## The two contracts that fail silently
 *
 * 1. **`.monaco-workbench` is mandatory and undocumented.** `createPart` tags
 *    parts `part monaco-workbench-part <role>`, but nothing in the library ever
 *    adds `.monaco-workbench`, and every part stylesheet is scoped under it
 *    (`parts/media/compositepart.css`, `paneCompositePart.css`). Get it wrong and
 *    the parts render unstyled, with no error anywhere.
 * 2. **Every part slot needs a definite box.** `layoutPart` reads
 *    `parent.offsetWidth/offsetHeight`, so a flex child with no resolved size
 *    lays out at zero and stays there. Slots are given explicit sizing here
 *    rather than inheriting whatever the surrounding Tailwind produces.
 *
 * Neither throws. Both are asserted in `e2e/workbench.spec.ts` (non-zero boxes,
 * resolved scoping) because a screenshot is the only other thing that catches
 * them.
 */

export const WORKBENCH_ID = "workbench";
export const REACT_ROOT_ID = "root";

export interface WorkbenchHost {
  /** The `.monaco-workbench` element handed to `initialize()`. */
  readonly container: HTMLElement;
  /** The one element React is allowed to own. */
  readonly root: HTMLElement;
}

let host: WorkbenchHost | undefined;

/**
 * Build (or return) the workbench host.
 *
 * Idempotent because both entry points (`main.tsx`, `scenarios/main.tsx`) call it
 * and Vite HMR re-runs modules. If `index.html` already ships a `#root`, it is
 * adopted and moved inside the host rather than duplicated - otherwise React
 * would mount into a node outside `.monaco-workbench` and every workbench style
 * would miss it.
 */
export function createWorkbenchHost(): WorkbenchHost {
  if (host) return host;

  const container = document.getElementById(WORKBENCH_ID) ?? document.createElement("div");
  container.id = WORKBENCH_ID;
  // Mandatory. See the header comment.
  container.classList.add("monaco-workbench");
  // A definite box for everything inside: the parts measure their parents, and a
  // percentage height chain that starts at an auto-height <body> resolves to 0.
  container.style.position = "fixed";
  container.style.inset = "0";
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.overflow = "hidden";
  if (!container.isConnected) document.body.append(container);

  const root = document.getElementById(REACT_ROOT_ID) ?? document.createElement("div");
  root.id = REACT_ROOT_ID;
  root.style.flex = "1 1 auto";
  root.style.minHeight = "0";
  root.style.display = "flex";
  root.style.flexDirection = "column";
  if (root.parentElement !== container) container.append(root);

  host = { container, root };
  return host;
}

/** The host, if it has been created. Tests and the pane registry use this. */
export function workbenchHost(): WorkbenchHost | undefined {
  return host;
}

// ---------------------------------------------------------------------------
// "Has initialize() been called?"
// ---------------------------------------------------------------------------

let startedFlag = false;

/**
 * Set by `services.ts` when `initialize()` begins.
 *
 * It lives *here*, in the one workbench module with no VS Code imports, so that
 * UI which merely needs to know "is there a workbench to talk to?" - the rail's
 * view toggles, above all - can ask without dragging the service graph into a
 * jsdom unit test. Reading it from `services.ts` would defeat the purpose.
 */
export function markWorkbenchStarted(): void {
  startedFlag = true;
}

/**
 * Retract {@link markWorkbenchStarted}, because `initialize()` was reached and did not finish.
 *
 * The flag is set optimistically - before the first await, so a React effect landing mid-start is
 * allowed to talk to VS Code - and a start that failed *before* `initialize()` completed leaves that
 * claim false: there is no service graph, and `getService` on a graph that was never initialized
 * waits rather than throwing. So the surfaces that ask this question fall back to their inert
 * behaviour (an empty part, an inert pane API) instead of hanging on a promise nothing will settle.
 */
export function unmarkWorkbenchStarted(): void {
  startedFlag = false;
}

export function isWorkbenchStarted(): boolean {
  return startedFlag;
}

let starting: Promise<void> | undefined;

/**
 * The start the entry has **committed to**, published synchronously before React mounts.
 *
 * This exists because {@link isWorkbenchStarted} is a *sample*, and the entry no longer starts the
 * workbench before rendering. `main.tsx` used to call `initWorkbench` at module scope, which sets
 * the flag before its first await - so every React effect that asked "is there a workbench to talk
 * to?" was guaranteed a yes. Deferring the `services.ts` import to keep it off the first-paint path
 * moved that call behind a network fetch, and the effects then ran while the answer was still no.
 * They do not re-run: `WorkbenchPart`'s is keyed on the part name, so **both parts stayed empty for
 * the life of the page** - the window drew its own chrome over two blank rectangles, with no chat
 * list and no editor, and nothing threw.
 *
 * So the ordering is expressed rather than assumed. The entry says "a workbench is coming" before
 * anything can ask, and a consumer that samples false can await this instead of concluding there
 * will never be one. Deliberately *not* the same thing as setting the flag early: the flag means
 * `initialize()` has been reached, and a surface that talks to `getService` before that waits on a
 * service graph that does not exist yet.
 *
 * Rejection is folded into resolution on purpose. "The start finished" is the event consumers wait
 * for; whether it *succeeded* is what {@link isWorkbenchStarted} still answers afterwards, and a
 * failed start leaves it false so those consumers stay inert instead of hanging.
 */
export function markWorkbenchStarting(start: Promise<unknown>): void {
  starting = start.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * The pending start, or undefined when nobody promised one - a jsdom unit test, or the scenarios
 * entry, which starts the workbench before it renders and so has nothing to wait for.
 */
export function workbenchStarting(): Promise<void> | undefined {
  return starting;
}

// ---------------------------------------------------------------------------
// Part slots
// ---------------------------------------------------------------------------

/**
 * A part container that VS Code owns and React only *positions*.
 *
 * React renders an empty wrapper and this appends the slot into it. React never
 * renders children for that wrapper, so reconciliation cannot touch the VS Code
 * subtree - the same property that makes `createPortal` hosts safe.
 */
export interface PartSlot {
  readonly element: HTMLElement;
  /** Re-run the part's layout against the slot's current box. */
  relayout(): void;
  dispose(): void;
}

/**
 * The subset of a `Part` this module drives. Typed structurally rather than
 * imported: pulling `Part` in would make this module load VS Code eagerly, and
 * `services.ts` deliberately stays unreachable from jsdom.
 */
interface LayoutablePart {
  minimumWidth: number;
  maximumWidth: number;
  minimumHeight: number;
  maximumHeight: number;
  layout(width: number, height: number, top: number, left: number): void;
  getContainer(): HTMLElement | undefined;
}

const slots = new Set<{ part: LayoutablePart; element: HTMLElement }>();
let hostObserver: ResizeObserver | undefined;

/**
 * `attachPart` installs its own `ResizeObserver` per slot, which covers window
 * resize and the zero -> non-zero transition of that one slot. It does **not**
 * cover a change that resizes a *sibling* without resizing the slot's own box in
 * a way the observer reports in time - a rail toggle collapsing the sidebar, an
 * editor group split, or a slot that is mounted while its ancestor is
 * `display:none`. One observer on the host re-lays-out everything, which is
 * cheap (a handful of parts) and removes a whole class of "mounted at zero and
 * never laid out again" failures.
 */
function ensureHostObserver(): void {
  if (hostObserver || typeof ResizeObserver === "undefined") return;
  const container = host?.container;
  if (!container) return;
  hostObserver = new ResizeObserver(() => relayoutAll());
  hostObserver.observe(container);
}

function layoutPart(part: LayoutablePart, parent: HTMLElement): void {
  // Exactly what the library's private `layoutPart` does, reimplemented because
  // it is not exported and we need it on our own schedule.
  part.layout(
    Math.max(part.minimumWidth, Math.min(part.maximumWidth, parent.offsetWidth)),
    Math.max(part.minimumHeight, Math.min(part.maximumHeight, parent.offsetHeight)),
    parent.offsetTop,
    parent.offsetLeft,
  );
}

/** Re-layout every attached part. Safe to call at any time. */
export function relayoutAll(): void {
  for (const slot of slots) {
    if (!slot.element.isConnected) continue;
    layoutPart(slot.part, slot.element);
  }
}

/**
 * Register a slot so the host observer keeps laying it out.
 *
 * `attach` is the library's `attachPart` (passed in so this module keeps no VS
 * Code import); `part` is what `ILayoutService.getPart()` returned.
 */
export function trackPartSlot(
  element: HTMLElement,
  part: LayoutablePart,
  attached: { dispose(): void },
): PartSlot {
  const entry = { part, element };
  slots.add(entry);
  ensureHostObserver();
  // Immediate, because the slot may already have its final size: a ResizeObserver
  // reports the first observation asynchronously and a part that renders one
  // frame at 0x0 is visible as a flash.
  layoutPart(part, element);
  return {
    element,
    relayout: () => layoutPart(part, element),
    dispose: () => {
      slots.delete(entry);
      attached.dispose();
      element.remove();
    },
  };
}

/** Test seam: forget the host so a fresh one can be built. */
export function resetWorkbenchHostForTests(): void {
  hostObserver?.disconnect();
  hostObserver = undefined;
  slots.clear();
  host = undefined;
  startedFlag = false;
  starting = undefined;
}
