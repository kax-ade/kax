import { useEffect, useId, useState } from "react";
import { Puzzle } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { FOCUS_RING } from "./ui/focus.js";
import { MODE_BADGE_ANCHOR_ATTR, SessionModeBadge } from "./SessionModeBadge.js";
import { PresenceAvatars } from "./PresenceAvatars.js";
import { setDoneReason, useIsSessionObserver } from "./session-done.js";
import { pluginHeaderActions, pluginWidgetActions } from "./pluginHeaderActions.js";
import { usePluginWidgetPrefs } from "./PluginWidgetLayer.js";
import { setPluginWidgetHidden } from "../workbench/pluginWidgets.js";
import { openPlugin } from "./openPlugin.js";
import { openPluginStore } from "./workspacePages/route.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuCheckboxItem,
} from "./ui/dropdown-menu.js";

/**
 * The header's worktree actions. They used to be outlined, and this row is otherwise nothing but
 * 10px muted metadata - the ref, the vendor - so dropping the outline and leaving them bare would
 * have made three controls look like two more labels. They take a resting fill instead, the same
 * one `ui/button.tsx`'s outline variant now takes, and the foreground colour that separates a thing
 * you can press from a thing that merely says something.
 */
const HEADER_ACTION =
  "rounded bg-accent px-2 py-0.5 text-[10px] text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]";

/**
 * How long the undo stays on offer after a Done that left this client.
 *
 * Bounded rather than sticky, because it is an *offer* and not a problem: the gesture is reversible
 * from the same button forever, so this strip only has to cover the seconds in which somebody
 * realises they hit the wrong session. Twelve seconds is the number the design's own argument
 * implies - long enough to read a word, notice it is the wrong one and act, short enough that it is
 * gone by the time the reader has moved on - and expiring matters more than the exact figure: a
 * permanent "Undo" beside a permanent toggle would be two controls for one verb.
 */
const UNDO_WINDOW_MS = 12_000;

export function SessionHeader({ session }: { session: SessionSummary }) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const project = useSessionState((s) => (session.projectId ? s.projects.get(session.projectId) : undefined));
  const worktree = useSessionState(useShallow((s) => {
    if (!session.worktreeId || !session.projectId) return undefined;
    return s.worktrees.get(session.projectId)?.find((w) => w.worktreeId === session.worktreeId);
  }));
  const [name, setName] = useState(session.name);
  useEffect(() => setName(session.name), [session.name]);

  // The reader's role on *this* session; see `useIsSessionObserver` for why it defaults to
  // `collaborator` rather than to the safer-sounding `observer`.
  const isObserver = useIsSessionObserver(session.sessionId);
  const done = session.done === true;
  const doneReason = setDoneReason(session.state, isObserver, done);
  const doneReasonId = useId();
  /**
   * The `session.setDone` **this reader asked for**, while its undo is still live: the value, and the
   * session it was asked of.
   *
   * The `sessionId` is carried rather than assumed. This component is handed a `session` prop, so a
   * pane switching to another conversation re-renders it with a new one *before* any effect could
   * clear this - and an undo pressed in that window would have addressed whatever was now on screen.
   * Comparing beats resetting: there is no render in which the two can disagree.
   *
   * Recorded only when the command actually left the client. One that never reached the daemon
   * changed nothing, so an undo beside it would invite a click that reverses something that never
   * happened; non-delivery has its own surface (`SendFailureNotice`, written by the controller).
   */
  const [asked, setAsked] = useState<{ sessionId: string; value: boolean } | undefined>(undefined);
  useEffect(() => {
    if (asked === undefined) return undefined;
    const timer = setTimeout(() => setAsked(undefined), UNDO_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [asked]);

  /**
   * Whether to offer the undo, and for which value - which is three questions rather than one.
   *
   * 1. **Is this the session that was asked?** See above.
   * 2. **Did the daemon agree?** The strip says "Filed as done", which is a statement about the
   *    shared state and not about a frame leaving a socket. `session.setDone` can still be refused
   *    after the client has predicted it would not be - the role or the status can move in between -
   *    and the refusal arrives in the transcript, so a strip posted on delivery would be claiming an
   *    outcome while the transcript reports the opposite. Waiting for the summary makes the sentence
   *    true. It costs a round trip, which is the correct price for not lying.
   * 3. **Would the inverse be refused?** An undo the daemon would reject is worse than no undo: the
   *    session may have been awakened inside the window, and the *same* prediction the button makes
   *    applies to reversing it. Read with `asked.value` as the current state, because that is what it
   *    now is - so this asks exactly "may this reader press the opposite of what they pressed".
   */
  const undoable =
    asked !== undefined
    && asked.sessionId === session.sessionId
    && session.done === asked.value
    && setDoneReason(session.state, isObserver, asked.value) === undefined
      ? asked.value
      : undefined;

  function setDone(next: boolean) {
    if (controller.setSessionDone(session.sessionId, next)) {
      setAsked({ sessionId: session.sessionId, value: next });
    }
  }

  function commitRename() {
    const next = name.trim();
    if (next.length === 0 || next === session.name) {
      setName(session.name);
      return;
    }
    controller.renameSession(session.sessionId, next);
  }

  const isVcs = !!project && project.vcs.capabilities.isolation !== "none" && !!worktree;
  /**
   * One menu item per enabled plugin editor contribution -- Asset Studio's is the real entry, and
   * the only one this build ships, but nothing here names it: a second bundled plugin's editor
   * contribution gets an item the same way, and a disabled one gets none (see
   * `pluginHeaderActions`'s own header for why filtering happens there rather than here).
   */
  const machinePlugins = useSessionState((s) => s.machines.get(session.machineId)?.plugins);
  const installedPlugins = useSessionState((s) => s.installedPlugins);
  const pluginActions = pluginHeaderActions(machinePlugins, "session", installedPlugins);
  const widgetActions = pluginWidgetActions(installedPlugins);
  /*
    The checkmark column, reserved on every item once anything in the menu can carry one.

    A widget is a `DropdownMenuCheckboxItem`, which indents its label by `pl-8` to leave room for the
    tick at `left-2`; the editor items beside it are plain and sit at `px-2`. Mixed, that reads as
    one item being mysteriously indented -- and an *unticked* widget leaves the column empty, so the
    indent looks like a stray blank rather than like a control. Reserving it on the plain items too
    is what every native menu does. Conditional, because a menu with nothing checkable has no column
    to reserve and would only be indenting itself for no reason.
  */
  const checkColumn = widgetActions.length > 0 ? "pl-8" : undefined;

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
    <div {...{ [MODE_BADGE_ANCHOR_ATTR]: "" }} className="flex items-center gap-2 px-3 py-1">
      {/*
        A text field that has to *look* like one, because of where it is now.

        In buddy mode this row is portaled into the strip the editor tabs used to fill (`titleBarSlot`),
        and a bare transparent input sitting where a tab label used to sit reads as a caption: nothing
        about it says the name can be changed, so nobody tries. The hover fill is the affordance - the
        same `bg-accent` the header's own buttons rest on - and the negative margin pays back the
        padding it needs, so the name stays where it was drawn before it grew a hover state.
      */}
      <input
        aria-label={t("session.sessionHeader.nameAria")}
        spellCheck={false}
        className={`-mx-1 min-w-0 flex-1 rounded bg-transparent px-1 text-sm font-medium hover:bg-accent focus:underline ${FOCUS_RING}`}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onBlur={commitRename}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
      {/*
        **Immediately to the right of the title**, which is where the instruction put it and where
        the pane's own standing banner used to be answered from.

        Before the worktree ref and the verbs rather than after them: the ref and `Merge` /
        `Discard` / `Open review` are all about the *branch* this conversation is cutting, and the
        interface it runs as belongs to the conversation. The title input is `flex-1 min-w-0`, so a
        long name gives way and this stays put instead of being pushed off the row.
      */}
      <SessionModeBadge session={session} />
      {isVcs && worktree ? (
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {project.vcs.refKind} {worktree.ref}
        </span>
      ) : null}
      {isVcs && worktree && project.vcs.capabilities.merge ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.mergeWorktree(worktree.worktreeId)}
        >
          {t("session.sessionHeader.merge")}
        </button>
      ) : null}
      {isVcs && worktree && !worktree.isPrimary ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.removeWorktree(worktree.worktreeId)}
        >
          {t("session.sessionHeader.discard")}
        </button>
      ) : null}
      {isVcs && worktree ? (
        <button
          className={HEADER_ACTION}
          onClick={() => controller.openReview(worktree.worktreeId)}
        >
          {t("session.sessionHeader.openReview")}
        </button>
      ) : null}
      {/*
        The Done gesture, on the header rather than on the row.

        A per-row control would have to share a 3px hover gap with the rename pencil, and the header
        is where this session's other verbs already are. Unconditional, unlike the three above it:
        every conversation can be filed, where merging needs a worktree to merge.

        **Blocked with `aria-disabled`, not `disabled`**, which is `DraftAttachments`' idiom and the
        reason is the sentence: a real `disabled` leaves the tab order, so the explanation for why
        the button is dead would be reachable by hovering a pointer and by nothing else. This one
        still takes focus, still announces its reason through `aria-describedby`, and still does
        nothing when pressed.
      */}
      <button
        type="button"
        {...(doneReason === undefined ? {} : { title: doneReason, "aria-describedby": doneReasonId })}
        aria-disabled={doneReason !== undefined || undefined}
        className={cn(
          HEADER_ACTION,
          FOCUS_RING,
          "shrink-0",
          doneReason !== undefined && "cursor-default opacity-40 hover:bg-accent",
        )}
        onClick={() => {
          if (doneReason !== undefined) return;
          setDone(!done);
        }}
      >
        {done ? t("session.sessionHeader.notDone") : t("session.sessionHeader.done")}
      </button>
      {doneReason === undefined ? null : (
        <span id={doneReasonId} className="sr-only">
          {doneReason}
        </span>
      )}
      {/*
        Undo, not confirm (design D8). The action is reversible and a confirmation shown on every
        click stops being read, so the reversal is offered *after* rather than the decision demanded
        before.

        There is no toast system in this app - `SendFailureNotice` is the nearest thing and it is a
        per-session card the transcript renders - so this is the smallest honest version of one: an
        inline `role="status"` beside the control that caused it, which expires. Building a
        notification framework for one verb would have been the larger change by far.
      */}
      {undoable === undefined ? null : (
        <span role="status" className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
          {undoable ? t("session.sessionHeader.doneMarked") : t("session.sessionHeader.doneCleared")}
          <button
            type="button"
            className={cn(HEADER_ACTION, FOCUS_RING)}
            onClick={() => {
              // The inverse of what was asked for. `session.sessionId` is safe to use here *because*
              // `undoable` is only ever defined when it equals `asked.sessionId` - the render guard
              // is what makes the prop and the remembered id the same id.
              controller.setSessionDone(session.sessionId, !undoable);
              // And the strip is spent. Re-arming it would put a second, oppositely worded offer
              // where the reader expects the row to go quiet, and the button itself already reverses
              // the gesture for as long as anybody wants.
              setAsked(undefined);
            }}
          >
            {t("session.sessionHeader.undo")}
          </button>
        </span>
      )}
      {/*
        Who else is here, **last** and therefore rightmost.

        Which is the whole point of the placement: in buddy mode `titleBarSlot` portals this row into
        the editor group's `.tabs-and-actions-container`, so the last child of the header lands
        immediately left of that group's own Split Editor and overflow actions. It self-hides at zero
        viewers, so there is nothing to guard here -- a solo session gets no gap.
      */}
      {/*
        The plugins menu: one icon at the right end of the row (in buddy mode, the right end of the
        title bar), listing every enabled plugin's editor contribution, and a route into this
        machine's plugin settings for the plugins that are bundled but off -- so a reader who sees
        an empty list is one click from the switch that fills it.

        Selecting an item hands `openPlugin` what this header stands on -- the machine, the chat's
        directory and the chat -- and the contribution's declared scope decides how much of that it
        is bound to (a project-only editor gets the directory, not the chat). It opens or focuses the
        unique tab for that identity -- never a second one -- because the pane looks for a live input
        with the same identity before constructing one. Buddy mode routes it into the right reference
        group the same way a file or the previewer already does (see `pluginPane.ts`).

        **No permission is passed.** This click knows the reader's role, and passing it would freeze
        it into the tab: the same tab is restored after a reload with nothing recorded, and a role
        change during its life must take effect without a reopen. The bridge asks the runtime seam
        per call instead -- see `pluginPane.ts`'s header.
      */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={t("session.sessionHeader.plugins")}
            title={t("session.sessionHeader.plugins")}
            className={cn(HEADER_ACTION, FOCUS_RING, "shrink-0 px-1.5")}
          >
            <Puzzle className="h-3 w-3" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {pluginActions.length === 0 && widgetActions.length === 0 ? (
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              {t("session.sessionHeader.pluginsNone")}
            </DropdownMenuLabel>
          ) : (
            pluginActions.map((action) => (
              <DropdownMenuItem
                key={`${action.pluginId}:${action.contributionId}`}
                className={checkColumn}
                data-cadre-plugin-action={`${action.pluginId}:${action.contributionId}`}
                onSelect={() => {
                  // Not opened for a chat that ended or moved while the pane was still registering. (Not
                  // "still the active chat": in buddy mode this header belongs to its own pane, active or not.)
                  void openPlugin({ store }, action, { machineId: session.machineId, workspacePath: session.cwd || undefined, sessionId: session.sessionId },
                    { stillWanted: (state) => state.sessions.get(session.sessionId)?.machineId === session.machineId });
                }}
              >
                <span className="text-sm">{action.title}</span>
              </DropdownMenuItem>
            ))
          )}
          {/*
            Widgets are checkboxes rather than items: a widget is either floating over the
            workbench or it is not, and the reader is toggling that, not opening something. The
            preference is this viewer's (`workbench/pluginWidgets.ts`); the plugin stays enabled.
          */}
          {widgetActions.map((action) => (
            <PluginWidgetToggle key={`${action.pluginId}:${action.contributionId}`} {...action} />
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className={checkColumn}
            onSelect={() => openPluginStore(session.machineId)}
          >
            <span className="text-sm">{t("session.sessionHeader.managePlugins")}</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <PresenceAvatars sessionId={session.sessionId} />
    </div>
  );
}

function PluginWidgetToggle({ pluginId, contributionId, title }: { pluginId: string; contributionId: string; title: string }) {
  const prefs = usePluginWidgetPrefs(pluginId, contributionId);
  return (
    <DropdownMenuCheckboxItem
      data-cadre-plugin-widget-toggle={`${pluginId}:${contributionId}`}
      checked={!prefs.hidden}
      onCheckedChange={(checked) => setPluginWidgetHidden(pluginId, contributionId, checked !== true)}
    >
      <span className="text-sm">{title}</span>
    </DropdownMenuCheckboxItem>
  );
}
