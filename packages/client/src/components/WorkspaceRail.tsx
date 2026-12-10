import { useState, type ReactNode } from "react";
import { Monitor, Pin, PinOff, Plus, Settings } from "lucide-react";
import { usePlatform } from "../platform/context.js";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { initials } from "../lib/initials.js";
import { useT } from "../i18n/index.js";
import { selectRailServer, type ContextId, type PinnedWorkspace, type RelayContext } from "../store/context.js";
import { NotificationInbox } from "./NotificationInbox.js";
import { ServerMenu } from "./ServerMenu.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "./ui/focus.js";
import { useRemoteFeatures } from "./use-remote-features.js";
import { Tooltip } from "./ui/tooltip.js";
import { describeCombo } from "./SessionHeader.js";
import { useRailHold } from "./chrome/RailHost.js";
import { toggleRailAutoHide } from "./sessionSidebarToggle.js";
import { onRailMouseDown } from "./chrome/DragSpacer.js";
import { useWindowChrome } from "../platform/windowChrome.js";

/**
 * Required, not optional: the settings button is rendered unconditionally, so a rail mounted
 * without a handler would be an enabled control that silently does nothing.
 */
export function WorkspaceRail({ onOpenSettings, openNotificationEditor }: { onOpenSettings: () => void; openNotificationEditor?: (sessionId: string) => Promise<unknown> }) {
  const t = useT();
  const platform = usePlatform();
  const controller = useController();
  const pinnedWorkspaces = useSessionState((s) => s.pinnedWorkspaces);
  const contexts = useSessionState((s) => s.contexts);
  const active = useSessionState((s) => s.active);
  const railAutoHide = useSessionState((s) => s.workspaceRailAutoHide);
  const railChord = useSessionState((s) => s.keybindings.toggleRailAutoHide);
  const chrome = useWindowChrome();
  const store = useStoreApi();
  const [addOpen, setAddOpen] = useState(false);
  // An auto-hidden rail stays out while the workspace dialog it opened is up (`RailHost`).
  useRailHold(addOpen);
  /*
    Off (Settings › Experiments, the desktop default) keeps the rail local: no
    server corner, no `+`, no workspaces. Everything below the Local icon is a way to a server, and
    the first public release is local-only.
  */
  const remote = useRemoteFeatures();
  const localActive = active.contextId === "local";
  /*
    The server the rail is *showing*, which on Local is the one you were last on rather than none.
    See `selectRailServer`.

    This overturns "Local shows no workspaces", which was here on the reasoning that Local has no
    workspaces of its own - true, and beside the point. The stack is not a list of the active
    context's children; it is the map of where you can go, and emptying it made stepping onto this
    machine cost you sight of your server and turn the trip back into a two-step hunt through the
    corner's menu. What Local owns is the *active marker* (`localActive` below), which is what says
    where you are; the entries above it say where else there is.
  */
  const railServerId = useSessionState((s) => selectRailServer(s)?.serverId);
  const workspaces = !remote || railServerId === undefined ? [] : workspacesOn(contexts, pinnedWorkspaces, railServerId);

  /*
    Every icon in the stack is a workspace, and the stack reads top to bottom: Local, then the
    workspaces of the server the corner is showing, then `+`. The Discord model, which is what a
    rail of round avatars sets a person up to expect - so the one thing that must never appear in
    it is a control that is not a place to go.

    That is why the Chats section toggle is gone rather than moved. It sat *above* Local, so the
    first icon in a column of workspaces was not one; and there is nothing left for it to do that
    VS Code does not already offer, since the view is registered `canToggleVisibility: true` and
    therefore appears in the sidebar's own view context menu.

    **This diverges from `docs/superpowers/specs/2026-06-26-multi-relay-workspaces-design.md` §4.1**,
    which stacks every relay's pinned workspaces at once under a per-relay label. Two reasons it
    could not stay. A rail listing another server's workspaces while you are connected to this one
    offers places you cannot go from here - clicking one is a context switch dressed as a workspace
    tab, and the rest of the shell (the connection bar, the machine roster, sharing) belongs to the
    server you are actually on. And pins made the rail answer "everything I ever pinned" rather
    than "what is on this server", so a workspace the server offers you was invisible until you had
    pinned it - which is precisely the thing a new joiner has not done.

    So: one server on screen at a time, named by the corner below, listing what that server says
    you have (`org.workspaces`). Pins survive as the offline fallback only - see `workspacesOn`.
  */
  return (
    <nav
      aria-label={t("project.workspaceRail.navAria")}
      className="flex w-[60px] shrink-0 flex-col items-center bg-transparent py-2 text-xs"
      // Its empty space moves the window (owner, 2026-10-28); a press on any control is left alone.
      data-rail-drag={chrome.active ? "" : undefined}
      onMouseDown={chrome.active ? (event) => onRailMouseDown(event, chrome.doubleClick) : undefined}
    >
      {/* D6: desktop only - there is no direct-daemon mode to switch to in the web build. */}
      {platform.hasLocalDaemon ? (
        <>
          <RailButton
            ariaLabel={t("project.workspaceRail.localAria")}
            title={t("project.workspaceRail.localTitle")}
            active={localActive}
            onClick={() => void controller.switchContext({ contextId: "local" })}
          >
            <Monitor className="h-4 w-4" aria-hidden />
          </RailButton>
          {remote ? <div className="my-1.5 h-px w-8 bg-accent" /> : null}
        </>
      ) : null}

      {/*
        Shrinks but never grows, which is what keeps `+` against the last workspace rather than
        stranded at the foot of the rail: with `flex-1` this column ate the free space and
        pushed the button down beside Settings, reading as another piece of app chrome
        instead of the end of the workspace list. Only when the list overflows does it take
        the height back and scroll, and `min-h-0` is what allows that inside a flex column.
      */}
      <div className="flex min-h-0 w-full flex-col items-center gap-1 overflow-y-auto">
        {workspaces.map((workspace) => (
          <RailButton
            key={workspace.workspaceId}
            ariaLabel={workspace.name}
            // Both halves. On Local the workspace ids are a *different* context's, so matching on
            // `workspaceId` alone would mark one of them current while Local is the active place -
            // two active markers in one stack, disagreeing about where the window is.
            active={active.contextId === railServerId && active.workspaceId === workspace.workspaceId}
            // `railServerId`, never `active.contextId`: on Local the latter is `"local"`, so the
            // click would dispatch a local context carrying a relay workspace id - a scope nothing
            // can connect to, and the reason these entries could not simply be rendered.
            onClick={() => void controller.switchContext({
              contextId: railServerId ?? active.contextId,
              workspaceId: workspace.workspaceId,
            })}
          >
            <span className="text-2xs font-semibold">{initials(workspace.name)}</span>
          </RailButton>
        ))}
      </div>

      {/*
        Outside the scrolling column above, so "last" survives a rail with more workspaces than
        fit: inside it, `+` scrolled away with them and the one control that is supposed to be
        permanently reachable was the first to leave.

        `+` acts on the server the rail is showing: join a workspace with an invite code, or
        create one there. Joining a *server* is the corner's job, below.
      */}
      {remote ? <div className="flex w-full shrink-0 flex-col items-center pt-3">
        <Tooltip label={t("project.workspaceRail.addWorkspaceTitle")} side="right"><button
          type="button"
          aria-label={t("project.workspaceRail.addWorkspaceAria")}
          // The dashed circle became a filled one, so the hover has to go *past* the resting fill:
          // `hover:bg-accent` on top of `bg-accent` is the same colour twice and the button would
          // stop acknowledging the pointer. Same 14% step the outline button variant takes.
          className={`relative flex h-9 w-9 items-center justify-center rounded-full bg-accent text-muted-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)] hover:text-foreground ${FOCUS_RING}`}
          onClick={() => setAddOpen((open) => !open)}
        >
          <Plus className="h-4 w-4" aria-hidden />
        </button></Tooltip>
      </div> : null}
      {remote && addOpen ? <WorkspaceDialog onClose={() => setAddOpen(false)} /> : null}

      {/* Pinned to the foot of the rail, separated from the workspaces above it: settings is a
          global app action, not a workspace or a server. It replaced a full-width labeled
          button in the sidebar footer, which spent a row of the sidebar on something opened once.

          The server corner is **ungated**. It used to render only once you had joined something,
          which hid the one way in from every user who had not - a local-only user had no way to
          reach a server and no hint that servers existed. */}
      <div className="mt-auto flex w-full flex-col items-center pt-2">
        <NotificationInbox openEditor={openNotificationEditor} />
        {remote ? (
          <>
            <ServerMenu />
            <div className="my-1.5 h-px w-8 bg-accent" />
          </>
        ) : null}
        {/*
          The rail's own pin (frameless design, 2026-10-27, §6.1): auto-hide this column, or keep it
          open once it has slid in over the chat list. A pin rather than a panel icon on purpose -
          it is about how the rail *behaves*, and the panel icon now belongs to the chat-list toggle
          beside the machine selector, so the two never look like the same control. The chat-list
          toggle used to live here; it moved because a toggle parked on a column that can itself
          auto-hide is a toggle nobody finds. `aria-pressed` is not used: the label already changes
          with the state, and both together would announce it twice.
        */}
        <Tooltip
          label={`${t(railAutoHide ? "project.workspaceRail.keepRailOpenTitle" : "project.workspaceRail.autoHideRailTitle")} (${describeCombo(railChord)})`}
          side="right"
        >
          <button
            type="button"
            aria-label={t(railAutoHide ? "project.workspaceRail.keepRailOpenAria" : "project.workspaceRail.autoHideRailAria")}
            data-rail-pin
            className={`mb-1 flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS_RING}`}
            // Through the chord's path, which moves focus out before this button is replaced.
            onClick={() => toggleRailAutoHide(store)}
          >
            {railAutoHide ? <Pin className="h-4 w-4" aria-hidden /> : <PinOff className="h-4 w-4" aria-hidden />}
          </button>
        </Tooltip>
        <Tooltip label={t("project.workspaceRail.settingsTitle")} side="right">
          <button
            type="button"
            aria-label={t("project.workspaceRail.settingsAria")}
            className={`flex h-9 w-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground ${FOCUS_RING}`}
            onClick={onOpenSettings}
          >
            <Settings className="h-4 w-4" aria-hidden />
          </button>
        </Tooltip>
      </div>
    </nav>
  );
}

/**
 * What the server the rail is showing says you have, or the last thing this machine knew.
 *
 * `org.workspaces` is the answer whenever the context is connected. Until then there is no roster
 * to read, and a rail that showed nothing would be indistinguishable from a server with no
 * workspaces - so a disconnected server falls back to its pins. Same fallback, and the same
 * reasoning, as `WorkspaceDialog` used for its relay list.
 *
 * The pin carries the name the roster last reported (`PinnedWorkspace.name`), which it did not
 * always: naming a pin by its id put a cuid through `initials()`, and since every relay id begins
 * `cm` a disconnected rail drew one identical "CM" bubble per workspace - three of them on the
 * install that prompted this. The id survives only for a pin no roster has ever covered, where
 * there is genuinely no name to show.
 */
function workspacesOn(
  contexts: Map<string, RelayContext>,
  pinnedWorkspaces: PinnedWorkspace[],
  contextId: ContextId,
): { workspaceId: string; name: string }[] {
  const org = contexts.get(contextId)?.org;
  if (org) return org.workspaces.map((w) => ({ workspaceId: w.workspaceId, name: w.name }));
  return pinnedWorkspaces
    .filter((pin) => pin.serverId === contextId)
    .map((pin) => ({ workspaceId: pin.workspaceId, name: pin.name ?? pin.workspaceId }));
}

function RailButton({
  ariaLabel,
  title,
  active,
  onClick,
  children,
}: {
  ariaLabel: string;
  /** Defaults to the accessible name, which for a workspace is already the thing to show. */
  title?: string;
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <div className="relative flex w-full justify-center">
      {active ? <span className="absolute left-0 top-1/2 h-7 w-0.5 -translate-y-1/2 rounded-r bg-primary-ink" aria-hidden /> : null}
      <Tooltip label={title ?? ariaLabel} side="right">
        <button
          type="button"
          aria-label={ariaLabel}
          aria-current={active}
          className={cn(
            "flex h-10 w-10 items-center justify-center rounded-full bg-background text-muted-foreground hover:bg-accent hover:text-foreground",
            // A keyboard ring, unlike the selection: that is marked by the bar and the fill, but the
            // rail had no focus indicator at all, so tabbing through it showed nothing. Inset, because
            // the workspace stack scrolls and clips a ring drawn outside its first and last buttons.
            FOCUS_RING_ROW,
            // No ring: the selected workspace is already marked twice over - the primary bar to its
            // left, drawn above, and the fill - and a third marker was the one outline left on a
            // shell that separates by fill everywhere else. The heavier hover is for the same reason
            // as the `+` above: the resting fill *is* `accent`, so `hover:bg-accent` would be dead.
            active && "bg-accent text-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)]",
          )}
          onClick={onClick}
        >
          {children}
        </button>
      </Tooltip>
    </div>
  );
}
