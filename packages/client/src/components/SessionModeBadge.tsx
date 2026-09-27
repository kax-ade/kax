import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { TFunction } from "i18next";
import type { SessionSummary } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "./ui/focus.js";
import { ROW_BADGE_CLASS } from "./ThisMachineBadge.js";
import { terminalAvailability, type TerminalAvailability } from "./SpawnModeChoice.js";

/**
 * Proper nouns, and therefore **not** catalog entries: "Claude" and "Codex" are the products' names
 * in every language. (`SessionPanel` and `SpawnModeChoice` each hold an identical copy and each say
 * so; deduplicating the three is a separate change, and this one deliberately leaves them alone.)
 */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * **Why this conversation has no terminal**, in the one sentence that fits the reason it actually
 * hit - three reasons, because each sends the reader somewhere different.
 *
 * Moved here from `SessionPanel`, where it was composed inline for a standing banner; the banner is
 * gone and this is its only caller, so the derivation lives next to the surface that renders it.
 * The split itself is unchanged and is the point:
 *
 * - **`cli-missing`** needs an install, and carries the daemon's own resolution failure verbatim
 *   because that message names the executable it looked for and the two fixes. The sentence in
 *   front of it states the *consequence* rather than the cause: the resolver refuses a `.cmd` shim
 *   it cannot spawn and a path variable that is set but not absolute as well as an absence, so only
 *   the daemon knows which one this machine hit.
 * - **`no-pty-adapter`** is a native module that failed to load on a machine that can otherwise run
 *   the vendor, and another machine may well still offer a terminal.
 * - **`vendor`** is the product-wide Preview gate (D9), which no retry and no other machine
 *   changes.
 *
 * One sentence covering all three would be false to two of the readers, and the wrong one of the
 * three - `node-pty` told to somebody who never installed the CLI - is worse than saying nothing.
 */
export function terminalUnavailableSentence(
  t: TFunction,
  terminal: TerminalAvailability,
  vendorName: string,
): string {
  if (terminal.reason === "cli-missing") {
    return `${t("session.sessionPanel.cliMissing", { vendor: vendorName })} `
      + (terminal.detail ?? t("session.sessionPanel.cliMissingDetail", { vendor: vendorName }));
  }
  if (terminal.reason === "no-pty-adapter") return t("session.sessionPanel.noPtyAdapter", { vendor: vendorName });
  return t("spawn.spawnModeChoice.terminalGated");
}

/**
 * **The element the disclosure is measured against**, stamped on {@link SessionHeader}'s row.
 *
 * The panel used to be `absolute` and inherit that row as its containing block, which is what made
 * `max-w-[calc(100%-1.5rem)]` mean "inside the pane". It is now `fixed` and portaled out (see
 * {@link placePanel} for why), so `100%` no longer refers to anything useful and the same constraint
 * has to be computed from this row's measured rect instead.
 *
 * An explicit marker rather than `offsetParent` or "the nearest positioned ancestor": the old
 * arrangement inferred the anchor from `position: relative` on a row whose only reason for having it
 * was this panel, and an inference like that fails *silently* into whatever box happens to be
 * positioned next - which in a workbench is something the size of the window. Naming it means the
 * relationship is greppable from both ends and a fallback can be honest about not finding one.
 */
export const MODE_BADGE_ANCHOR_ATTR = "data-session-mode-anchor";

/** The panel's gap below the row - `mt-1`, in the class this replaced. */
const PANEL_GAP_PX = 4;
/**
 * The gutter the header row keeps on each side (`px-3`).
 *
 * One constant doing the two jobs the Tailwind classes did: `right-3` put the panel's right edge a
 * gutter in from the row's, and `calc(100% - 1.5rem)` left a gutter at *both* ends. Written twice
 * they could drift apart, and the pair is the whole of the narrow-pane fix.
 */
const PANEL_GUTTER_PX = 12;

/** Viewport coordinates, because the panel is `position: fixed`. */
export interface PanelPlacement {
  readonly top: number;
  readonly right: number;
  readonly maxWidth: number;
}

/**
 * The part of a `DOMRect` this needs - and the reason {@link placePanel} takes rects rather than
 * elements.
 *
 * The arithmetic below is the whole of both rules the panel has to keep, and its interesting cases
 * are geometries no browser in a test will produce on demand: a row hanging past the right of the
 * window, a pane laid out before it has a size. Reading the DOM inside the function would put those
 * behind a fixture that has to fake `getBoundingClientRect` anyway. So the caller does the looking
 * up and this does the sums.
 */
export interface AnchorBox {
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
}

/**
 * **Where to put the panel, given where the badge ended up.**
 *
 * # Why it is measured at all, rather than positioned in CSS
 *
 * In buddy mode `SessionHeader` is portaled into the editor group's title strip
 * (`workbench/panes.tsx`, `titleBarSlot`), and that strip is **40px tall with `overflow: hidden`** -
 * twice over. `.cadre-session-titlebar` clips because a header measuring taller than the height
 * `chrome.ts` reported to the group's layout would paint outside its own box, and VS Code's `.title`
 * clips because `styles.css` leans on exactly that to round the group's top corners. A 195px
 * `absolute` panel below the row therefore kept 5px and lost the paragraph: measured, with
 * `elementFromPoint` finding the transcript everywhere past the fifth pixel.
 *
 * Neither clip is one to raise or remove. So the panel leaves the subtree - `createPortal` to
 * `document.body`, `position: fixed` - which also puts it out of reach of any ancestor stacking
 * context, the *other* way a workbench can bury a popup. (It was not this one: every ancestor
 * measured `z-index: auto`, `transform: none`, `isolation: auto`, so `z-50` was competing with
 * nothing and winning. The portal closes both hazards for the price of one.) This is the same
 * escape VS Code itself needs and documents for its overflow widgets, and the same one this app's
 * dialogs already take.
 *
 * # The geometry is #444's, reproduced from a rect
 *
 * Right edge a gutter in from the anchor row's, top a gap below it, width 20rem *as an aspiration*
 * capped to the row minus a gutter at each end. That cap is the defect an independent review caught
 * on #444 - a 20rem panel hung off the left of a 17rem pane and lost the first four characters of
 * every line - and it is why the row is what gets measured rather than the badge.
 *
 * # When nothing has been laid out
 *
 * A zero-width anchor is not a narrow pane, it is the absence of layout: jsdom has none, and a
 * standalone render of this component has no row to find. Resolving the cap against zero would
 * collapse the panel to nothing, which is the clipping bug again by another route - so the viewport
 * stands in, and the panel is merely unanchored rather than invisible.
 */
export function placePanel(badge: AnchorBox, row: AnchorBox | undefined, view: number): PanelPlacement {
  const anchor = row !== undefined && row.width > 0 ? row : badge.width > 0 ? badge : undefined;
  if (anchor === undefined) {
    return {
      top: badge.bottom + PANEL_GAP_PX,
      right: PANEL_GUTTER_PX,
      maxWidth: Math.max(0, view - PANEL_GUTTER_PX * 2),
    };
  }
  /*
    **One band, intersected, rather than a right edge and a width computed apart.**

    The two are a single claim - "between the row's gutters, and on the screen" - and stating them
    separately let them disagree. The first version floored `right` at a gutter so a row hanging past
    the window could not push the panel off it, and capped the width at the row's; an independent
    review then found the case where both fire at once (row [900, 1200] in a 1000px window): the
    right edge is pulled in to 988 while the width is still the row's 276, which puts the left edge at
    712 - two hundred pixels left of the row. That is the narrow-pane defect again, reached from the
    other side. Intersecting first cannot produce it, because there is only one interval.
  */
  const left = Math.max(anchor.left, 0) + PANEL_GUTTER_PX;
  const right = Math.min(anchor.right, view) - PANEL_GUTTER_PX;
  // An empty band is a row that is not on the screen at all - dragged off, or laid out before the
  // pane had a size. The viewport stands in, for the reason the no-anchor branch above does.
  if (right - left <= 0) {
    return {
      top: anchor.bottom + PANEL_GAP_PX,
      right: PANEL_GUTTER_PX,
      maxWidth: Math.max(0, view - PANEL_GUTTER_PX * 2),
    };
  }
  return { top: anchor.bottom + PANEL_GAP_PX, right: view - right, maxWidth: right - left };
}

/**
 * What each interface *is*, in the words the spawn dialog already uses to describe it.
 *
 * Reused rather than rewritten so a reader who chose the interface at spawn time and a reader who
 * asks about it a week later inside the conversation are told the same thing - and so there is one
 * place to edit when one of these claims stops being true. `costApprovalSettings` is deliberately
 * left out: it is a fact about where the CLI reads its own configuration, which is the answer to a
 * question nobody is asking from a badge on a title bar.
 */
const MODE_NOTES = {
  pty: [
    "spawn.spawnModeChoice.costBothViews",
    "spawn.spawnModeChoice.costChatLag",
    "spawn.spawnModeChoice.costApprovalDeadline",
  ],
  chat: ["spawn.spawnModeChoice.chatOnly"],
} as const satisfies Record<"pty" | "chat", readonly MessageKey[]>;

/**
 * **A small badge beside the session title, naming the interface this conversation runs as.**
 *
 * # What it replaced, and why it is a badge
 *
 * The Preview gate's paragraph - "Terminal (pty) bindings are not available in this release…" -
 * used to be a standing banner across the top of every chat session. Every clause of it is
 * load-bearing (see `spawn.spawnModeChoice.terminalGated`), and none of it ever changes: it was
 * four lines of unchanging product policy occupying the first thing a reader sees inside a
 * conversation they opened to read a transcript. The instruction was to stop showing it there and
 * to put it behind a badge on the title instead, which is what this is.
 *
 * **Nothing was dropped in the move.** The mode's name is on the badge; the mode's description and
 * the whole gate paragraph are one click inside it. That "one interaction" bound is the constraint
 * the component is built to, and it is why the panel is a real disclosure rather than a `title`
 * attribute: a paragraph on a tooltip is reachable by a mouse and by nothing else, so a keyboard or
 * touch reader would have had the information deleted rather than tidied.
 *
 * # The gate note is not shown for a machine that is missing a terminal for another reason
 *
 * `terminalAvailability` tells three refusals apart - `cli-missing`, `no-pty-adapter` and the
 * product-wide gate - and that distinction is older than this badge and survives it: see
 * {@link terminalUnavailableSentence}. A reader whose machine has no usable CLI is told about the
 * CLI, not about a Preview decision that is not their problem.
 *
 * And **no reason at all** is given when the mode is not a refusal: a session already running in a
 * terminal is not being kept out of one, and a chat session on a machine that offers a terminal
 * chose chat. Answering "why this one" in either case would invent a constraint.
 *
 * # Size
 *
 * {@link ROW_BADGE_CLASS}, the same chrome `ThisMachineBadge` and `NoAccessBadge` wear, because the
 * instruction that badges stay small has been given repeatedly and a third badge style is how that
 * stops being true. `shrink-0` is what keeps it beside a long session title rather than under one:
 * the title input is `flex-1 min-w-0` and gives way first.
 */
export function SessionModeBadge({ session }: { session: SessionSummary }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wrapRef = useRef<HTMLSpanElement>(null);
  /**
   * The panel's own node, needed because it is no longer inside {@link wrapRef}.
   *
   * Click-away used to be "is the press inside the badge's wrapper", and the portal makes that
   * question answer *no* for a press on the panel itself - so the disclosure would have dismissed
   * itself the moment anybody clicked the paragraph they had just opened.
   */
  const panelRef = useRef<HTMLDivElement>(null);
  /*
    Focus goes into the panel when it opens. It is portaled to the end of the document, so as a tab
    stop in its own place it would come after every other control in the app; taken here, a long
    explanation scrolls from the keyboard straight away, and Escape (handled on the wrapper, which a
    portal's events still bubble to) hands focus back to the badge.
  */
  const [placement, setPlacement] = useState<PanelPlacement | undefined>(undefined);

  /**
   * The roster row, read whole rather than by field - "advertised no PTY adapter" and "cannot
   * launch the CLI at all" produce the same empty `adapters`, and only `capabilities`/`unavailable`
   * say which of them happened. Reading one field is how the sentence in `SessionPanel` once came to
   * name `node-pty` at people whose real problem was an uninstalled CLI.
   */
  const machine = useSessionState(useShallow((s) => s.machines.get(session.machineId)));
  const isPty = session.mode === "pty";
  const terminal = terminalAvailability(machine, session.vendor);
  const modeName = t(isPty ? "spawn.spawnModeChoice.optionTerminal" : "spawn.spawnModeChoice.optionChat");
  // `VENDOR_LABELS` stays untranslated; only the anonymous fallback, which is a description rather
  // than a name, goes through a key.
  const vendorName = VENDOR_LABELS[session.vendor] ?? session.vendor ?? t("session.sessionPanel.vendorFallback");
  const why = isPty || terminal.supported ? undefined : terminalUnavailableSentence(t, terminal, vendorName);

  /**
   * Click-away, so the panel behaves like every other transient surface in the app rather than
   * needing the badge pressed a second time. `pointerdown` and not `click`: a press that starts
   * outside and ends inside should still dismiss, and `click` fires too late to beat a control the
   * reader was actually aiming at underneath.
   */
  useEffect(() => {
    if (!open) return undefined;
    const away = (e: PointerEvent): void => {
      const target = e.target as Node;
      // Both nodes, and the second one is the portal's doing - see `panelRef`.
      if (wrapRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const reposition = useCallback(() => {
    const trigger = triggerRef.current;
    if (trigger === null) return;
    /*
      The row is looked up on **every** measurement rather than captured once. The header is portaled
      between the pane and the editor group's title strip as the layout mode changes, so the element
      answering to {@link MODE_BADGE_ANCHOR_ATTR} is not guaranteed to be the one that was there when
      the panel opened - and a `closest` call is cheaper than the mistake.
    */
    setPlacement(placePanel(
      trigger.getBoundingClientRect(),
      trigger.closest(`[${MODE_BADGE_ANCHOR_ATTR}]`)?.getBoundingClientRect(),
      document.documentElement.clientWidth || window.innerWidth,
    ));
  }, []);

  /**
   * **A `fixed` panel anchored to a rect that has moved is worse than no panel**, so the rect is
   * re-read on everything that can move it - and closing instead was rejected: a disclosure that
   * vanishes when the reader nudges the window is the information going away again.
   *
   * Three sources, because they are genuinely three:
   *
   * - **scroll, in the capture phase.** A scroll event does not bubble, and the boxes that scroll
   *   this header are ancestors (the workbench's own `monaco-scrollable-element`s, and the pane in
   *   workbench mode). Listening on `window` without `capture` would hear the document's own scroll
   *   and nothing else, which is the one scroll that cannot move it.
   * - **resize** of the window.
   * - **a `ResizeObserver` on the anchor row**, which is what catches the resizes there is no
   *   `resize` event for: dragging the editor sash, toggling the sidebar, opening the previewer.
   *   Those change the row's width without touching the window's, and the width is exactly what the
   *   narrow-pane cap is computed from.
   *
   * `useLayoutEffect`, so the first placement is committed before the browser paints: measured in an
   * effect the panel would appear for one frame at the top-left of the viewport.
   */
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(undefined);
      return undefined;
    }
    reposition();
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    const row = triggerRef.current?.closest(`[${MODE_BADGE_ANCHOR_ATTR}]`);
    // Guarded rather than assumed: jsdom has no `ResizeObserver`, and a standalone render has no row.
    const observer = row !== null && row !== undefined && typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(reposition)
      : undefined;
    observer?.observe(row!);
    return () => {
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
      observer?.disconnect();
    };
  }, [open, reposition]);

  /**
   * `open` **and placed**, which is one state rather than two.
   *
   * The layout effect above runs after the commit that set `open`, so there is exactly one commit in
   * which the panel is wanted and unmeasured. Rendering it then would put it at `top: 0` for that
   * commit - invisible, since the effect flushes before paint, but `aria-controls` would have pointed
   * at an id that was not in the document, which is the dangling reference the trigger's own comment
   * is careful to avoid.
   */
  const placed = open && placement !== undefined;
  // Once, when the panel first appears (it renders only once placed): not on every re-placement.
  useEffect(() => {
    if (placed) panelRef.current?.focus({ preventScroll: true });
  }, [placed]);

  return (
    <span
      ref={wrapRef}
      /* Scenario fixtures and the e2e suite find the badge by this rather than by its accessible
         name, which is translated - see `ScenarioOpenModeBadge`, and the memory of a fixture that
         clicked an English label and hung forever under `zh-CN`. */
      data-testid="session-mode-badge"
      /*
        **Still not `relative`, and now nothing else is either.** The panel is no longer positioned
        against an ancestor at all: it is portaled out and `fixed` against the viewport, measured
        from {@link MODE_BADGE_ANCHOR_ATTR}. Both defects that shaped this are closed by that -
        the 20rem panel hanging off the left of a 17rem pane (#444, an independent review, and
        `session-mode-badge-narrow`), and the whole panel being cut off by the 40px title strip in
        the shipping window (`session-mode-badge-layer`). See {@link placePanel}.
      */
      className="shrink-0"
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        // Stopped here rather than left to bubble: this row is portaled into the title bar in buddy
        // mode, and an Escape that carried on would close the surface the badge is sitting on.
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={open}
        /* Only while there is a panel to control. `aria-controls` pointing at an id that is not in
           the document is a dangling reference, and some assistive tech reports it as one. */
        {...(placed ? { "aria-controls": panelId } : {})}
        aria-label={t("session.sessionPanel.modeBadgeAria", { mode: modeName })}
        className={cn(
          ROW_BADGE_CLASS,
          FOCUS_RING,
          "bg-accent text-muted-foreground hover:text-foreground",
          open && "text-foreground",
        )}
        onClick={() => setOpen((was) => !was)}
      >
        {modeName}
      </button>
      {placed
        /*
          **Out of the subtree entirely**, to `document.body`, which is the whole fix: see
          {@link placePanel} for the two 40px `overflow: hidden` boxes it is escaping and the
          measurement that replaces the percentage `max-width` it loses on the way out.

          The portal costs nothing this component was relying on. React propagates events through the
          *React* tree rather than the DOM one, so the wrapper's Escape handler still hears a keydown
          raised inside the panel; `aria-controls` is an id reference and does not care where the node
          lives; and nothing here used `onBlur` or `:focus-within`. Click-away is the one thing that
          did rely on containment, and `panelRef` is that repair.

          `role="group"` with a name, not a bare `<div>`: this holds several paragraphs and a list, so
          it is a region a reader arrives *in* and has to be told the subject of.

          A border as well as `shadow-md`, unlike `ui/popover.tsx`: `theme/resolve.ts` gives
          `--popover` and `--background` the same surface value in all three built-in themes, so a
          borderless panel is a paragraph floating on the transcript with no edge at all.

          `z-50` is kept even though no ancestor stacking context can reach it any more: at the end of
          `document.body` the panel is a sibling of `#workbench`, and the workbench is entitled to
          give its own overlays a z-index.
        */
        ? createPortal(
          <div
            ref={panelRef}
            id={panelId}
            role="group"
            /* Named in its own right, not found through the badge's wrapper: `session-mode-badge-layer`
               hit-tests this node in the shipping app, and a selector that walked down from the badge
               would have stopped matching the moment the panel left that subtree. */
            data-testid="session-mode-badge-panel"
            aria-label={t("session.sessionPanel.modeBadgePanelAria", { mode: modeName })}
            // Focusable (and focused on open), so a long explanation scrolls from the keyboard.
            tabIndex={-1}
            className={`surface-pop fixed z-50 max-h-[60dvh] w-80 space-y-1.5 overflow-y-auto rounded-md bg-popover [overflow-wrap:anywhere] scrollbar-monaco p-2.5 text-left text-xs text-popover-foreground shadow-md ${FOCUS_RING_ROW}`}
            style={{ top: placement.top, right: placement.right, maxWidth: placement.maxWidth }}
          >
            <p className="text-xs font-medium text-foreground">{modeName}</p>
            <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
              {MODE_NOTES[isPty ? "pty" : "chat"].map((key) => (
                <li key={key}>{t(key)}</li>
              ))}
            </ul>
            {why === undefined ? null : (
              <div className="space-y-0.5 border-t border-border pt-1.5">
                <p className="font-medium text-foreground">{t("session.sessionPanel.modeWhyHeading")}</p>
                <p className="text-muted-foreground">{why}</p>
              </div>
            )}
          </div>,
          document.body,
        )
        : null}
    </span>
  );
}
