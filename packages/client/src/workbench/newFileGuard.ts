/**
 * Why a double-click on editor chrome no longer conjures a blank file.
 *
 * Stock VS Code answers a double-click on the empty part of a tab bar by opening an untitled
 * buffer, and answers one anywhere inside an *empty* editor group the same way. Both listeners are
 * vendored, both call `editorService.openEditor({ resource: undefined, ... })`, and neither is
 * behind a setting:
 *
 * - `MultiEditorTabsControl.registerTabsContainerListeners` - `DBLCLICK` and the touch `Tap`
 *   equivalent on `.tabs-container`, guarded by `e.target === tabsContainer` so that only the
 *   background of the bar counts and a double-click on a *tab* still pins it.
 * - `EditorGroupView.registerContainerListeners` - `DBLCLICK` on `.editor-group-container`,
 *   guarded by `this.isEmpty`.
 *
 * In an IDE whose sidebar is a file tree that affordance has a story. Here it has none: the right
 * column is a **file previewer** (`previewColumn.ts`), everything in it arrives by being opened
 * from somewhere else, and CADRE has nowhere to save an untitled buffer to. What a user got for
 * mis-aiming a double-click at the header was an `Untitled-1` tab they did not ask for - which
 * buddy mode then files as a reference editor, so it takes a column and comes back after a
 * restart. Reported as a bug, and it is one.
 *
 * # Why a listener rather than a patch
 *
 * There is no configuration key, and the two handlers are installed by constructors this app does
 * not call. The seam that is left is the DOM: a **capture-phase** listener on the workbench host
 * runs before anything registered on a descendant, and `stopPropagation()` there means the event
 * never reaches the target's bubble listeners at all.
 *
 * That is a blunt instrument, so it is aimed narrowly - the same two conditions the vendored
 * handlers test, and nothing else. A guard that stopped every `dblclick` in the editor part would
 * take the per-tab double-click (pin, or maximize the group) with it, and that one is wanted.
 *
 * `stopPropagation()` and **not** `preventDefault()`: the gesture's default action is text
 * selection, which is the browser's business and not a feature anybody asked to delete.
 *
 * # What holds this together
 *
 * Two vendored class names, and no error if either moves - the feature would simply come back.
 * `e2e/no-blank-file.spec.ts` is the thing that notices, and it drives **both** routes against a
 * real workbench rather than only the reachable-looking one: a suite that pressed tab bars alone
 * would keep passing while `.editor-group-container.empty` rotted underneath it. The unit test
 * beside this file only covers the aiming - which gestures survive - and would not see a rename.
 */

/** The background of a tab bar. Vendored: `multiEditorTabsControl.ts`, `$(".tabs-container")`. */
export const TABS_CONTAINER_CLASS = "tabs-container";

/** An editor group's own element. Vendored: `editorGroupView.ts`. */
export const GROUP_CONTAINER_CLASS = "editor-group-container";

/** Added to the group container while it holds no editors. Vendored: `editorGroupView.ts`. */
export const EMPTY_GROUP_CLASS = "empty";

/**
 * VS Code's synthetic double-tap, from `vs/base/browser/touch.ts` (`EventType.Tap`).
 *
 * Covered because the tabs control listens for it *as well as* `dblclick`, so a touchscreen -
 * which this app has on any Windows tablet it is installed on - would otherwise keep the feature.
 */
export const GESTURE_TAP_EVENT = "-monaco-gesturetap";

/** The shape of the synthetic tap this guard reads. Both fields are set by `Gesture`. */
interface GestureTap extends Event {
  readonly tapCount?: number;
  readonly initialTarget?: EventTarget | null;
}

/**
 * Duck-typed rather than `instanceof Element`.
 *
 * Every event this sees comes from the host's own document, so the constructor check would work -
 * but it is false across documents and the failure is invisible, and `closest` is the whole of
 * what is needed here.
 */
function asElement(target: EventTarget | null | undefined): Element | undefined {
  const element = target as Element | null | undefined;
  return element && typeof element.closest === "function" ? element : undefined;
}

/** The background of a tab bar - `e.target === tabsContainer` in the vendored handler. */
function isTabBarBackground(target: EventTarget | null | undefined): boolean {
  return asElement(target)?.classList.contains(TABS_CONTAINER_CLASS) === true;
}

/** Anywhere inside a group holding no editors - `this.isEmpty` in the vendored handler. */
function isInEmptyGroup(target: EventTarget | null | undefined): boolean {
  const group = asElement(target)?.closest(`.${GROUP_CONTAINER_CLASS}`);
  return group?.classList.contains(EMPTY_GROUP_CLASS) === true;
}

/**
 * True when this gesture is one of the two the vendored code answers with an untitled buffer.
 *
 * Exported for the unit test: the conditions are the whole of the correctness here, and driving
 * them through a listener would test `addEventListener` instead.
 */
export function opensBlankFile(event: Event): boolean {
  if (event.type === GESTURE_TAP_EVENT) {
    const tap = event as GestureTap;
    // A single tap selects a tab and must be left alone; only the double is the vendored open.
    return tap.tapCount === 2 && isTabBarBackground(tap.initialTarget);
  }
  return isTabBarBackground(event.target) || isInEmptyGroup(event.target);
}

/**
 * Stop the gestures that would open a blank file. The returned function undoes it.
 *
 * `container` is the `.monaco-workbench` host, which is an ancestor of every editor group and
 * exists before `initialize()` - so this can be installed at any point in the start and still see
 * the first double-click on a tab bar that does not exist yet.
 */
export function installNewFileGuard(container: HTMLElement): () => void {
  const guard = (event: Event): void => {
    if (opensBlankFile(event)) event.stopPropagation();
  };
  const types = ["dblclick", GESTURE_TAP_EVENT];
  for (const type of types) container.addEventListener(type, guard, true);
  return () => {
    for (const type of types) container.removeEventListener(type, guard, true);
  };
}
