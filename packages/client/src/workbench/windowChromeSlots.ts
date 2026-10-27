/**
 * The DOM half of the frameless window's top edge inside the editor part (frameless design,
 * 2026-10-27, §3-§4).
 *
 * The window controls and the chat-list toggle are drawn in two **layers** pinned to the editor
 * column's top corners (`components/chrome/EditorChromeLayers.tsx`), above everything the column
 * holds - VS Code's groups, and the workspace pages and engine notices that cover them. A layer
 * cannot be covered, but it can cover: so the strips under it make room, and that is this file's
 * job. Every editor group in the **top row** gets nodes in its `.tabs-and-actions-container`:
 *
 * - `lead` (the leftmost top group, only while the chat list is hidden): an empty box as wide as the
 *   left layer, so the first tab or the session title starts after the toggle.
 * - `spacer` (every top group, only in a frameless window): the drag-the-window stretch between
 *   the tabs and the group's own actions. Never under 56px - see `styles.css`.
 * - `controls` (the top-right group, only when the right layer has buttons): an empty box as wide
 *   as the right layer, after everything else.
 *
 * The two reserving boxes read their width from `--cadre-chrome-left` / `--cadre-chrome-right`,
 * which the layers measure and set on the editor column, so nothing here knows a pixel size.
 *
 * Inserted, never replacing: VS Code owns every node in that bar and repaints its own children, so
 * these are siblings it does not know about - the same rule `panes.tsx` follows for the buddy-mode
 * session header. And idempotent: a node already where it belongs is not touched, so the mutation
 * observer that calls this cannot feed itself.
 */
import { getWindowChrome } from "../platform/windowChrome.js";
import { onSpacerMouseDown } from "../components/chrome/DragSpacer.js";

export const LEAD_CLASS = "cadre-strip-lead";
export const SPACER_CLASS = "cadre-strip-spacer";
export const CONTROLS_CLASS = "cadre-strip-controls";
const OURS = `.${LEAD_CLASS}, .${SPACER_CLASS}, .${CONTROLS_CLASS}`;

export interface GroupBox {
  el: HTMLElement;
  rect: { left: number; top: number; right: number; width: number; height: number };
}

export interface Hosts {
  /** Groups whose top edge is the editor part's: the only ones with a strip at the window's top. */
  top: HTMLElement[];
  /** The top-left group: where the left layer sits. */
  leftmost?: HTMLElement;
  /** The top-right group: where the right layer sits. */
  topRight?: HTMLElement;
}

/** Within a pixel, which absorbs subpixel layout and the grid's 1px sashes. */
const near = (a: number, b: number) => Math.abs(a - b) <= 1;

export function pickHosts(groups: readonly GroupBox[]): Hosts {
  const shown = groups.filter((g) => g.rect.width > 0 && g.rect.height > 0);
  if (shown.length === 0) return { top: [] };
  const top = Math.min(...shown.map((g) => g.rect.top));
  const row = shown.filter((g) => near(g.rect.top, top));
  const leftmost = row.reduce((best, g) => (g.rect.left < best.rect.left ? g : best));
  const topRight = row.reduce((best, g) => (g.rect.right > best.rect.right ? g : best));
  return { top: row.map((g) => g.el), leftmost: leftmost.el, topRight: topRight.el };
}

export interface SlotWants {
  lead: boolean;
  spacer: boolean;
  controls: boolean;
}

/** The strip a group lends, or undefined for a group with no tabs bar (an empty group). */
function stripOf(group: HTMLElement): HTMLElement | undefined {
  return group.querySelector<HTMLElement>(":scope > .title > .tabs-and-actions-container") ?? undefined;
}

function spacerNode(): HTMLElement {
  const node = document.createElement("div");
  node.className = SPACER_CLASS;
  node.setAttribute("aria-hidden", "true");
  node.setAttribute("data-drag-spacer", "");
  // Native rather than React: the node lives in VS Code's DOM and there is nothing to render in it.
  node.addEventListener("mousedown", (event) => onSpacerMouseDown(event, getWindowChrome().doubleClick));
  return node;
}

function boxNode(className: string): HTMLElement {
  const node = document.createElement("div");
  node.className = className;
  node.setAttribute("aria-hidden", "true");
  return node;
}

/**
 * Put the wanted nodes in `group`'s strip and take the unwanted ones out. Touches nothing that is
 * already right, which is what lets a mutation observer call it.
 */
export function ensureSlots(group: HTMLElement, wants: SlotWants): void {
  const strip = stripOf(group);
  if (!strip) return;
  const place = (className: string, want: boolean, make: () => HTMLElement, at: (node: HTMLElement) => void) => {
    const node = strip.querySelector<HTMLElement>(`:scope > .${className}`);
    if (!want) {
      node?.remove();
      return;
    }
    at(node ?? make());
  };
  // First child, so the reserved box is ahead of the tabs whatever VS Code inserts later.
  place(LEAD_CLASS, wants.lead, () => boxNode(LEAD_CLASS), (node) => {
    if (strip.firstElementChild !== node) strip.insertBefore(node, strip.firstElementChild);
  });
  /*
    Before the group's own actions. A buddy-mode session header carries a spacer of its own (it
    sits between the title and the header's buttons), so a group showing one takes none here: two
    spacers would split the free width and push the title off its left edge.
  */
  const hasHeader = strip.querySelector(":scope > .cadre-session-titlebar") !== null;
  place(SPACER_CLASS, wants.spacer && !hasHeader, spacerNode, (node) => {
    const anchor = strip.querySelector<HTMLElement>(":scope > .editor-actions");
    if (node.parentElement !== strip || node.nextElementSibling !== anchor) strip.insertBefore(node, anchor);
  });
  // Last child: after the group's actions and the layout toolbar, under the right layer.
  place(CONTROLS_CLASS, wants.controls, () => boxNode(CONTROLS_CLASS), (node) => {
    if (strip.lastElementChild !== node) strip.appendChild(node);
  });
}

/** Remove every node this file put anywhere under `root`. */
export function clearSlots(root: ParentNode): void {
  for (const node of root.querySelectorAll(OURS)) node.remove();
}

/**
 * Call `onChange` once per frame while anything under `root` changes shape - a group split or
 * closed, a tab opened, the column resized - ignoring mutations inside our own nodes.
 */
export function watchStrips(root: HTMLElement, onChange: () => void): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      onChange();
    });
  };
  const mutations = new MutationObserver((records) => {
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      if (target?.closest(OURS)) continue;
      schedule();
      return;
    }
  });
  mutations.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
  const sizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
  sizes?.observe(root);
  schedule();
  return () => {
    cancelAnimationFrame(frame);
    mutations.disconnect();
    sizes?.disconnect();
  };
}
