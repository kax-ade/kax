import { useEffect, useRef, useState, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { AlertTriangle, FolderOpen, MoreHorizontal, Split, X } from "lucide-react";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { REMOTE_FILES_EDITOR, REMOTE_FILES_ID, remoteFilesEnabled } from "../plugins/remoteFileManager.js";
import { useT } from "../i18n/index.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { buttonVariants } from "./ui/button.js";
import { MODE_BADGE_ANCHOR_ATTR, SessionModeBadge } from "./SessionModeBadge.js";
import { PresenceAvatars } from "./PresenceAvatars.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";
import { useBranchAction } from "./branch/BranchContext.js";
import { hasCodexControlName } from "./codex-title.js";
import { sessionTitle } from "./session-list.js";
import { DragSpacer } from "./chrome/DragSpacer.js";
import { Tooltip } from "./ui/tooltip.js";
import { useTitleBarMenu } from "../workbench/sessionTitleMenu.js";

/**
 * The header's worktree actions. They used to be outlined, and this row is otherwise nothing but
 * 10px muted metadata - the ref, the vendor - so dropping the outline and leaving them bare would
 * have made three controls look like two more labels. They take a resting fill instead, the same
 * one `ui/button.tsx`'s outline variant now takes, and the foreground colour that separates a thing
 * you can press from a thing that merely says something.
 *
 * Now literally that variant, at the compact `xs` size every notice and card action uses: the
 * hand-written copy had drifted to `text-2xs` (smaller than any other action in the app) and three
 * of the five call sites had no focus ring.
 */
const HEADER_ACTION = `${buttonVariants({ variant: "outline", size: "xs" })} text-foreground`;

/**
 * A stored chord as a reader would write it: `Meta+w` becomes `Cmd+W` on a Mac and `Meta+W` elsewhere.
 * Only for the tooltip; the stored form is what `useKeybindings` compares against.
 */
export function describeCombo(combo: string): string {
  const mac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
  return combo
    .split("+")
    .map((part) => (part === "Meta" && mac ? "Cmd" : part.length === 1 ? part.toUpperCase() : part))
    .join("+");
}

/**
 * The header's Close button (#975): the same ghost icon recipe as the page and dialog closes, at the
 * 24px the design system asks of an icon-only control, sized down from `icon`'s 36px so it fits the
 * 40px strip buddy mode hoists this row into. `Button`'s recipe carries the focus ring.
 */
const CLOSE_BUTTON = cn(
  buttonVariants({ variant: "ghost", size: "icon" }),
  "h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
);

/**
 * Below this row width the worktree actions fold into the "…" menu (#998).
 *
 * The row cannot wrap: in buddy mode it is portaled into a 40px title strip that clips anything
 * taller, so at a narrow pane Merge / Discard / Open review were pushing the title down to nothing
 * and Close off the end. 760px is measured, not guessed: the three of them take about 250px, and at
 * 640 they left the title "session-"; at 760 a title still has some 170px to be read in.
 */
const FOLD_BELOW_PX = 760;

/**
 * The row's own width, kept current by a `ResizeObserver`. `0` until measured, and in jsdom, which
 * lays nothing out - so an unmeasured row keeps every action inline rather than hiding them.
 *
 * Not `usePanelWidth`: that one also registers the element as a visible chat panel, and this row is
 * not one. Always read off `getBoundingClientRect` so the first reading and the observed ones agree
 * about the padding.
 */
function useRowWidth(element: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (element === null) return undefined;
    const measure = (): void => setWidth(element.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return width;
}

export function SessionHeader({ session, onClose, summaryToggle, hoisted = false }: {
  session: SessionSummary;
  /**
   * The row is in an editor group's title strip (buddy mode), at the top of the window, so the
   * stretch after the title drags the window there. Elsewhere it is only a spacer.
   */
  hoisted?: boolean;
  /** Close this chat's tab. Absent where there is no tab to close, and then there is no button. */
  onClose?: (() => void) | undefined;
  /**
   * The Summary card's list-icon toggle (#1031), built by `SessionPanel`, which owns the card's
   * state. A slot rather than state passed down: the header only decides where it sits. Absent
   * outside the chat view, where there is no card to show.
   */
  summaryToggle?: ReactNode;
}) {
  const t = useT();
  const closeCombo = useSessionState((s) => s.keybindings.closeSession);
  /*
    In buddy mode this row is the window's top strip, and in the chat-only layout its right end is
    the window's own minimize / maximize / close. A second `x` there, one button away from the one
    that closes the app, reads as the same control (owner, 2026-10-27). So the chat's close moves into
    the "…" menu, as its last item, with its chord beside it. Elsewhere the row is inside a pane and
    the button stays where a tab's close sits.
  */
  const closeInMenu = hoisted && onClose !== undefined;
  const controller = useController();
  const project = useSessionState((s) => (session.projectId ? s.projects.get(session.projectId) : undefined));
  const worktree = useSessionState(useShallow((s) => {
    if (!session.worktreeId || !session.projectId) return undefined;
    return s.worktrees.get(session.projectId)?.find((w) => w.worktreeId === session.worktreeId);
  }));
  const displayedName = useSessionState((s) =>
    hasCodexControlName(session)
      ? sessionTitle(session, s.transcripts)
      : session.name,
  );
  const [name, setName] = useState(displayedName);
  /**
   * The field's value and the store's name when the field took focus, and the session they belong
   * to; undefined while it is not being edited.
   *
   * The store's name only replaces the field's while nobody is typing in it. Syncing on every
   * `session.name` change would let a rename arriving from elsewhere (another client, the daemon's
   * echo) overwrite a half-typed draft and throw the caret to the end. The base is also what stops a
   * blur on an *untouched* field from committing the stale name over that rename. "Nobody is typing"
   * is read from the DOM's focus rather than trusted to the ref, so a pane that swaps sessions under
   * a focused field re-arms the guard for the new one instead of leaving it off.
   */
  const inputRef = useRef<HTMLInputElement>(null);
  const editing = useRef<{ sessionId: string; base: string; stored: string; displayed: string } | undefined>(undefined);
  useEffect(() => {
    const focused = inputRef.current !== null && inputRef.current === document.activeElement;
    if (focused && editing.current?.sessionId === session.sessionId) return;
    editing.current = focused
      ? { sessionId: session.sessionId, base: displayedName, stored: session.name, displayed: displayedName }
      : undefined;
    setName(displayedName);
  }, [session.sessionId, session.name, displayedName]);

  function commitRename() {
    const edit = editing.current;
    editing.current = undefined;
    const next = name.trim();
    if (edit !== undefined && edit.sessionId !== session.sessionId) {
      // A draft typed for another conversation is never sent to this one.
      setName(displayedName);
      return;
    }
    if (edit !== undefined && next === edit.base.trim()) {
      // Untouched (bar whitespace): pick up a rename that arrived meanwhile, and otherwise leave the
      // field alone, so a refocus before this client's own rename has echoed does not flash the old name.
      if (session.name !== edit.stored || displayedName !== edit.displayed) setName(displayedName);
      return;
    }
    if (next.length === 0 || next === displayedName) {
      setName(displayedName);
      return;
    }
    controller.renameSession(session.sessionId, next);
  }

  const store = useStoreApi();
  const canBrowseFiles = useSessionState(state => remoteFilesEnabled(state, session.machineId));
  const isVcs = !!project && project.vcs.capabilities.isolation !== "none" && !!worktree;
  const branch = useBranchAction();
  const [row, setRow] = useState<HTMLDivElement | null>(null);
  const rowWidth = useRowWidth(row);
  const folded = rowWidth > 0 && rowWidth < FOLD_BELOW_PX;

  /** Merge / Discard / Open review: inline buttons on a wide row, "…" menu items on a narrow one. */
  const worktreeActions: Array<{ id: string; label: string; run: () => void }> = [];
  if (isVcs && worktree) {
    if (project.vcs.capabilities.merge) {
      worktreeActions.push({
        id: "merge",
        label: t("session.sessionHeader.merge"),
        run: () => controller.mergeWorktree(worktree.worktreeId),
      });
    }
    if (!worktree.isPrimary) {
      worktreeActions.push({
        id: "discard",
        label: t("session.sessionHeader.discard"),
        /*
          **Handled, because `removeWorktree` now answers.** It used to be fire-and-forget and to
          report a non-delivery through `sendProjectCommand`'s global notice — so this call site could
          ignore it. Since #1138 it returns a promise that rejects with the daemon's own reason (a
          live session in the worktree, a dirty checkout, a connection that is down), and a rejection
          nobody handles is an unhandled rejection: audible in a browser console and *silent* in the
          packaged app, which is the one failure mode this codebase has a whole file about
          (`ErrorBoundary.installGlobalErrorReporting`). Raised by an independent review.

          The read-only gate means this is only reachable for a principal that may write, so there is
          no permission refusal to render here; what can fail is the checkout's own state, and the way
          back to it is to say so where the reader is looking — the same notice the refused
          `worktree.merge` beside it already produces.
        */
        run: () => {
          // `Promise.resolve` wraps the call rather than chaining on it directly: a controller double
          // whose `removeWorktree` returns nothing is a legitimate shape for a test, and
          // `undefined.catch` is a TypeError rather than a handled failure. See the note above for why
          // the rejection has to be handled at all.
          void Promise.resolve(controller.removeWorktree(worktree.worktreeId)).catch((err: unknown) => {
            reportWorkbenchProblem(
              t("session.sessionHeader.discardFailed"),
              err instanceof Error ? err.message : String(err),
            );
          });
        },
      });
    }
    worktreeActions.push({
      id: "open-review",
      label: t("session.sessionHeader.openReview"),
      run: () => controller.openReview(worktree.worktreeId),
    });
  }
  const menuActions = folded ? worktreeActions : [];
  /*
    Hoisted, the "…" is the editor group's own, right of Split Editor, and this header's items are in
    it (`sessionTitleMenu.ts`): two menus a button apart, both called "More actions", read as one
    control drawn twice. Until that menu is there to take them -- no workbench, or a buddy layout that
    gave up -- the header keeps its own.
  */
  const inGroupMenu = useTitleBarMenu(session.sessionId, hoisted ? {
    ...Object.fromEntries(menuActions.map((action) => [action.id, action.run])),
    ...(branch === undefined ? {} : { branch: () => branch({}) }),
    ...(closeInMenu ? { close: () => onClose?.() } : {}),
  } : undefined);

  return (
    /*
      **The row {@link SessionModeBadge}'s disclosure is measured against**, and no longer the
      containing block it is positioned in.

      `relative` was here for exactly one reason - it made this row the containing block of an
      `absolute` panel, so that a percentage `max-width` meant "the width of the pane" and a 20rem
      panel could no longer hang off the left of a narrow one. That constraint is still the rule, and
      this row is still what states it; what changed is that the panel now has to leave the DOM
      subtree altogether (in buddy mode this row is portaled into a 40px `overflow: hidden` title
      strip, which was cutting the whole panel off), so it is `fixed` and reads this rect instead.

      Hence an attribute rather than a position: the relationship is the same one, said out loud. A
      bare `position: relative` with nothing positioned against it would only invite the next reader
      to delete it. See {@link MODE_BADGE_ANCHOR_ATTR} and `placePanel`.
    */
    <div ref={setRow} {...{ [MODE_BADGE_ANCHOR_ATTR]: "" }} className="flex items-center gap-2 px-3 py-1">
      {/*
        A text field that has to *look* like one, because of where it is now.

        In buddy mode this row is portaled into the strip the editor tabs used to fill (`titleBarSlot`),
        and a bare transparent input sitting where a tab label used to sit reads as a caption: nothing
        about it says the name can be changed, so nobody tries. The hover fill is the affordance - the
        same `bg-accent` the header's own buttons rest on - and the negative margin pays back the
        padding it needs, so the name stays where it was drawn before it grew a hover state.
      */}
      {/*
        **As wide as the name, not as wide as the row** (frameless design, 2026-10-27, §5). It used to
        be `flex-1`, so even "fix-login" claimed the whole strip and left nothing to drag the window
        by. A grid of one cell sizes it: an invisible copy of the name sets the cell's width and the
        input fills the cell, which needs no `field-sizing` support from any of the three webviews.
        `minmax(0, max-content)` and `min-w-0` let the cell give way on a narrow row, where the
        name truncates before anything after it moves - and the spacer below keeps its 56px.
      */}
      <span data-session-title className="relative -mx-1.5 grid min-w-0 flex-[0_1_auto] grid-cols-[minmax(0,max-content)]">
        <span aria-hidden className="invisible col-start-1 row-start-1 overflow-hidden whitespace-pre px-1.5 text-base font-semibold tracking-tight">
          {name || " "}
        </span>
      <input
        aria-label={t("session.sessionHeader.nameAria")}
        spellCheck={false}
        // Laid over the copy rather than beside it, so the cell is sized by the name alone: an input
        // has a width of its own (twenty characters by default, one at `size={1}`), and either was
        // more than a short name.
        className={`absolute inset-0 w-full min-w-0 text-ellipsis rounded-md bg-transparent px-1.5 text-base font-semibold tracking-tight hover:bg-accent focus:underline ${FOCUS_RING}`}
        value={name}
        ref={inputRef}
        onFocus={(e) => {
          editing.current = { sessionId: session.sessionId, base: e.currentTarget.value, stored: session.name, displayed: displayedName };
        }}
        onChange={(e) => setName(e.target.value)}
        onBlur={commitRename}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
      </span>
      {/* Between the name and everything after it: the window's drag area when hoisted (§3). */}
      <DragSpacer drag={hoisted} />
      {/*
        **Immediately to the right of the title**, which is where the instruction put it and where
        the pane's own standing banner used to be answered from.

        Before the worktree ref and the verbs rather than after them: the ref and `Merge` /
        `Discard` / `Open review` are all about the *branch* this conversation is cutting, and the
        interface it runs as belongs to the conversation. The title input is `flex-1 min-w-0`, so a
        long name gives way and this stays put instead of being pushed off the row.
      */}
      <SessionModeBadge session={session} />
      {session.suspension !== undefined ? (
        <Tooltip label={t(session.suspension.reason === "rewound" ? "session.rewind.suspended" : "session.providerFork.suspended")} anchorClassName="shrink-0">
          <span role="status" className="shrink-0 text-xs text-muted-foreground">
            {t("session.providerFork.suspendedLabel")}
          </span>
        </Tooltip>
      ) : null}
      <BranchedFrom session={session} />
      {isVcs && worktree ? (
        <Tooltip label={`${project.vcs.refKind} ${worktree.ref}`} anchorClassName="min-w-0 max-w-[16rem]">
          <span className="min-w-0 max-w-[16rem] truncate font-mono text-xs text-muted-foreground">
            {project.vcs.refKind} {worktree.ref}
          </span>
        </Tooltip>
      ) : null}
      {folded
        ? null
        : worktreeActions.map((action) => (
            <button key={action.id} type="button" className={HEADER_ACTION} onClick={action.run}>
              {action.label}
            </button>
          ))}
      {/*
        Who else is here, **last** and therefore rightmost.

        Which is the whole point of the placement: in buddy mode `titleBarSlot` portals this row into
        the editor group's `.tabs-and-actions-container`, so the last child of the header lands
        immediately left of that group's own Split Editor and overflow actions. It self-hides at zero
        viewers, so there is nothing to guard here -- a solo session gets no gap.
      */}
      {/*
        The Summary card's toggle, at the right end with the other window-level controls, as in
        Codex. Before the presence faces so those stay last, for the title-bar reason just given.
      */}
      {summaryToggle}
      {canBrowseFiles && session.cwd.trim() && <Tooltip label={t("session.sessionHeader.files")}>
        <button type="button" className={HEADER_ACTION} aria-label={t("session.sessionHeader.files")} onClick={() => {
          const contextId = store.getState().active.contextId;
          void import("./openPlugin.js").then(({ openPlugin }) => openPlugin({ store }, {
            pluginId: REMOTE_FILES_ID, contributionId: REMOTE_FILES_EDITOR, title: t("session.sessionHeader.files"),
          }, { machineId: session.machineId, sessionId: session.sessionId, workspacePath: session.cwd }, {
            contextId,
            stillWanted: state => remoteFilesEnabled(state, session.machineId)
              && state.sessions.get(session.sessionId)?.cwd === session.cwd,
          })).then(outcome => {
            if (typeof outcome === "object") reportWorkbenchProblem(t("session.sessionHeader.filesUnavailable"), outcome.refused);
          }).catch(error => reportWorkbenchProblem(t("session.sessionHeader.filesUnavailable"), error));
        }}><FolderOpen aria-hidden className="size-4" /></button>
      </Tooltip>}
      {/*
        More actions (#1027). One item today, "Branch from here" — the latest message, which is the
        header's own reading of "here" — and a menu rather than a button so the next verb that belongs
        to the whole conversation has a place to go that is not another label in this row.

        On a narrow row (#998) it also takes the worktree actions, which is the other reason it is
        a menu: it is the one control here that costs the same 24px however many verbs it holds.
      */}
      {inGroupMenu || (branch === undefined && menuActions.length === 0 && !closeInMenu) ? null : (
        <DropdownMenu>
          <Tooltip label={t("session.branch.headerMenuAria")}><DropdownMenuTrigger
            aria-label={t("session.branch.headerMenuAria")}
            data-testid="session-header-more"
            className={CLOSE_BUTTON}
          >
            <MoreHorizontal aria-hidden />
          </DropdownMenuTrigger></Tooltip>
          <DropdownMenuContent align="end">
            {menuActions.map((action) => (
              <DropdownMenuItem key={action.id} data-testid={`session-header-${action.id}`} onSelect={action.run}>
                {action.label}
              </DropdownMenuItem>
            ))}
            {menuActions.length > 0 && branch !== undefined ? <DropdownMenuSeparator /> : null}
            {branch === undefined ? null : (
              <DropdownMenuItem data-testid="session-header-branch" onSelect={() => branch({})}>
                <Split className="h-3.5 w-3.5" aria-hidden />
                {t("session.branch.headerFromHere")}
              </DropdownMenuItem>
            )}
            {closeInMenu ? (
              <>
                {menuActions.length > 0 || branch !== undefined ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem data-testid="session-close" onSelect={onClose}>
                  <X className="h-3.5 w-3.5" aria-hidden />
                  {t("session.sessionHeader.closeInMenu")}
                  <span className="ml-auto pl-4 text-xs text-muted-foreground">{describeCombo(closeCombo)}</span>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <PresenceAvatars sessionId={session.sessionId} />
      {/*
        Close, after everything else, where a tab's own close button sits (#975). It closes the view
        and nothing more - the agent keeps running and the chat stays in the sidebar - which is why the
        label says "Close" and the tooltip says the rest: beside a running agent, an unexplained `x`
        could read as "stop".
      */}
      {onClose === undefined || closeInMenu ? null : (
        <button
          type="button"
          data-testid="session-close"
          aria-label={t("session.sessionHeader.close")}
          className={CLOSE_BUTTON}
          onClick={onClose}
        >
          <X aria-hidden />
        </button>
      )}
    </div>
  );
}

/**
 * "Branched from <title>" (#1027): where this chat came from, as a link back to it.
 *
 * Inline in the row rather than on a line of its own, because in buddy mode this row is portaled
 * into a 40px strip that clips anything taller. The provider change rides along when there is one,
 * and a seed that had to be shortened says so — the reader is about to rely on context that is not
 * all there.
 */
function BranchedFrom({ session }: { session: SessionSummary }) {
  const t = useT();
  const controller = useController();
  const origin = session.branchedFrom;
  const known = useSessionState((s) => (origin === undefined ? false : s.sessions.has(origin.sessionId)));
  if (origin === undefined) return null;
  const title = origin.title ?? t("session.branch.branchedFromUnknown");
  const label = origin.vendor === session.vendor
    ? t("session.branch.branchedFrom", { title })
    : t("session.branch.branchedFromWith", { title, from: origin.vendor, to: session.vendor });
  return (
    <span className="flex min-w-0 max-w-[24rem] shrink items-center gap-1 text-xs text-muted-foreground" data-testid="session-branched-from">
      <Split className="h-3 w-3 shrink-0" aria-hidden />
      {known ? (
        <Tooltip label={label} anchorClassName="min-w-0">
          <button
            type="button"
            className={`min-w-0 truncate rounded px-0.5 hover:text-foreground hover:underline ${FOCUS_RING}`}
            aria-label={t("session.branch.branchedFromAria", { title })}
            onClick={() => controller.openSession(origin.sessionId)}
          >
            {label}
          </button>
        </Tooltip>
      ) : (
        <Tooltip label={label} anchorClassName="min-w-0">
          <span className="min-w-0 truncate">
            {label}
          </span>
        </Tooltip>
      )}
      {origin.truncated === true ? (
        <Tooltip label={t("session.branch.truncated")} anchorClassName="shrink-0">
          <span className="flex shrink-0 items-center text-warn">
            <AlertTriangle className="h-3 w-3" aria-hidden />
            <span className="sr-only">{t("session.branch.truncated")}</span>
          </span>
        </Tooltip>
      ) : null}
    </span>
  );
}
