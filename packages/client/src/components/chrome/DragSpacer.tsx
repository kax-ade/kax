import { cn } from "../../lib/utils.js";
import { useWindowChrome, windowActions, type DoubleClickAction } from "../../platform/windowChrome.js";

/**
 * The empty stretch of a row that moves the window (frameless design, 2026-10-27, §3).
 *
 * **Only these nodes drag.** A drag never starts on an arbitrary element inside a VS Code strip, so
 * there is no list of "interactive things to exclude" to get wrong: buttons, tabs, inputs and
 * scrollbars are simply not spacers. And a spacer never shrinks below 56px (`flex: 1 0 56px`), which
 * is what keeps somewhere to grab the window by when a title is long or a strip is full of tabs.
 *
 * Outside a frameless window (`active` false, i.e. every browser) it is still a spacer, so the row
 * keeps the same shape, but it drags nothing. `drag={false}` asks for that shape on purpose, for a
 * row that is not at the top of the window.
 */
export function DragSpacer({ className, drag = true }: { className?: string; drag?: boolean }) {
  const chrome = useWindowChrome();
  const live = drag && chrome.active;
  return (
    <div
      aria-hidden
      data-drag-spacer={live ? "" : undefined}
      className={cn("min-w-14 flex-[1_0_56px] self-stretch", className)}
      onMouseDown={live ? (event) => onSpacerMouseDown(event, chrome.doubleClick) : undefined}
    />
  );
}

/**
 * Primary button, no modifier, on the spacer itself; then the second press of a double-click
 * (`detail === 2`) runs the double-click action and any other press starts the OS's move loop.
 *
 * The double-click is read from `mousedown` rather than waiting for `dblclick` because the first
 * press has already handed the pointer to the OS drag loop, which swallows the events after it;
 * Tauri's own drag-region script does the same. Propagation stops here so VS Code neither focuses
 * the group (which would move the caret into the composer) nor opens an untitled editor on the
 * empty strip.
 */
/**
 * Whether a spacer is in the window's top row. A chat header is hoisted into whichever group holds
 * the chat, and a stacked buddy layout puts that group under the preview - where its spacer is just
 * a gap, and dragging the window from the middle of it would be a surprise. Inside the editor column
 * that means "level with the column's top"; outside it (the sidebar's head row, a page header over
 * the column) every spacer is already at the top.
 */
function atWindowTop(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const column = target.closest("[data-editor-column]");
  if (!column) return true;
  return target.getBoundingClientRect().top <= column.getBoundingClientRect().top + 1;
}

/** What a press needs to carry: a React mouse event and a DOM one both qualify. */
export interface SpacerPress {
  button: number;
  detail: number;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target: EventTarget | null;
  currentTarget: EventTarget | null;
  stopPropagation(): void;
  preventDefault(): void;
}

export function onSpacerMouseDown(event: SpacerPress, doubleClick: DoubleClickAction): void {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.target !== event.currentTarget) return;
  if (!atWindowTop(event.currentTarget)) return;
  event.stopPropagation();
  event.preventDefault();
  const window = windowActions();
  if (event.detail === 2) {
    if (doubleClick === "maximize") void window.toggleMaximize();
    else if (doubleClick === "minimize") void window.minimize();
    return;
  }
  void window.startDragging();
}
