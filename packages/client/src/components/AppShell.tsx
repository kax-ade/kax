import { useEffect } from "react";
import { ConnectionBar } from "./ConnectionBar.js";
import { WorkspaceRail } from "./WorkspaceRail.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";
import { SettingsModal } from "./SettingsModal.js";
import { WorkbenchPart } from "./WorkbenchPart.js";
import { LoginPanel } from "./LoginPanel.js";
import { DaemonUnavailable } from "./DaemonUnavailable.js";
import { DirtySwitchDialog } from "./DirtySwitchDialog.js";
import { LayoutRestoreNotice } from "./LayoutRestoreNotice.js";
import { SpawnFailureNotice } from "./SpawnFailureNotice.js";
import { ShellPanelStrip } from "./shell/ShellPanelStrip.js";
import { DaemonActions } from "./DaemonControls.js";
import { useLocalDaemonControls } from "../daemon/context.js";
import { useKeybindings } from "../hooks/useKeybindings.js";
import { usePlatform } from "../platform/context.js";
import { useController, useSessionState, useStoreApi } from "../react/context.js";
import { createRelayRegistry } from "../relay/registry.js";
import { selectActiveRelayAccount, selectRequiresRelayAuth } from "../store/context.js";
import { PortalOutlet } from "../workbench/portals.js";
import {
  activeSessionEditorId,
  initSessionPanes,
  openSessionEditor,
  setSessionLabelSource,
} from "../workbench/panes.js";
import { onViewVisibilityChange, TOGGLEABLE_VIEWS } from "../workbench/sidebarViews.js";
import { useWorkbenchStarted } from "../workbench/useWorkbenchStarted.js";
import { WorkbenchProblems } from "../workbench/WorkbenchProblems.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { watchWorkbenchTheme } from "../workbench/theme.js";
import { sessionTitle } from "./session-list.js";
import { useState } from "react";

function isScenarioPage(): boolean {
  return typeof window !== "undefined" && window.location.pathname.endsWith("/scenarios.html");
}

/**
 * The shell around the workbench.
 *
 * What changed at the cutover: the centre is VS Code's **editor part** instead of
 * dockview, and the left column is VS Code's **sidebar part** instead of
 * `WorkspaceSidebar`. What stayed ours: the connection bar, the rail, and the
 * project switcher - all of them CADRE concerns (relay identity, daemon state,
 * presence) that no VS Code contribution models. VS Code's activity bar is
 * deliberately not mounted.
 *
 * React owns the boxes; VS Code owns everything inside them. `PortalOutlet` is
 * rendered here, inside the providers, which is what gives a session pane living
 * in the editor part the same context as a component rendered normally.
 */
export function AppShell() {
  const controller = useController();
  const platform = usePlatform();
  const store = useStoreApi();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const activeId = useSessionState((s) => s.activeSessionId);
  const keybindings = useSessionState((s) => s.keybindings);
  // `account` stays for the (correctly relay-scoped) registry effect below.
  const account = useSessionState(selectActiveRelayAccount);
  const setMachines = useSessionState((s) => s.setMachines);
  const applyRegistryEvent = useSessionState((s) => s.applyRegistryEvent);
  const connection = useSessionState((s) => s.connection);
  const connectionError = useSessionState((s) => s.connectionError);
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const activeContextId = useSessionState((s) => s.active.contextId);
  const activeContextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const sidebarSections = useSessionState((s) => s.sidebarSections);
  // Where a new terminal starts. `activeProjectKey` is the *registered daemon* project's id for the
  // ordinary case; anything else (an org project, a checkout, a cwd group) has no daemon project to
  // name, and the daemon then starts the shell in the user's home rather than guessing.
  const shellProjectId = useSessionState((s) => (s.activeProjectKey !== undefined && s.projects.has(s.activeProjectKey)
    ? s.activeProjectKey
    : undefined));
  const setSidebarSection = useSessionState((s) => s.setSidebarSection);
  // D1: gate on "does this context need a login", never on "is there an active relay account" -
  // the latter is undefined by construction in a local context and pinned the overlay open.
  const requiresRelayAuth = useSessionState((s) => selectRequiresRelayAuth(s, { hasLocalDaemon: platform.hasLocalDaemon }));
  const showLoginPanel = requiresRelayAuth && !isScenarioPage();
  // §4.6.2: only on a hard error, and only for the local context.
  const showDaemonUnavailable = !showLoginPanel && activeContextKind === "local" && connection === "error";
  const localDaemon = useLocalDaemonControls();
  /**
   * Every effect below that reaches into VS Code lists this, and none of them may gate on
   * `isWorkbenchStarted()` instead.
   *
   * The entry starts the workbench off the first-paint path, so at first mount the answer is no for
   * all of them - and an effect that returned early then never ran again. Four surfaces went quietly
   * missing that way: the workbench palette, the rail's view-visibility mirror, the editor-to-session
   * mirror, and (in `WorkbenchPart`) the sidebar and editor parts themselves. See
   * `useWorkbenchStarted`.
   */
  const workbenchStarted = useWorkbenchStarted();
  useKeybindings(keybindings);

  // Tab titles. The pane module must not import the store, so the store is
  // pushed to it instead - and re-pushed whenever a rename or a first user
  // message would change what `sessionTitle` returns.
  useEffect(() => {
    const publish = () => {
      const state = store.getState();
      setSessionLabelSource((sessionId) => {
        const session = state.sessions.get(sessionId);
        return session ? sessionTitle(session, state.transcripts) : undefined;
      });
    };
    publish();
    return store.subscribe(publish);
  }, [store]);

  /**
   * Opening a session **reveals** its directory in the Explorer; it does not add
   * a root for it.
   *
   * That is the whole point of taking roots from projects instead of sessions: a
   * session lives inside a checkout the tree already shows, so the tree should
   * move to it rather than grow for it. A session in a directory no project
   * claims does have a root of its own (see `workbench/roots.ts`), and this
   * reveals it there just the same.
   *
   * Fire-and-forget, and silent on failure: `IExplorerService.select` returns
   * quietly when no root contains the resource, and a reveal that did not happen
   * must not stop the session from opening. The import is dynamic and gated on
   * `workbenchStarted`, so a shell rendered in jsdom never reaches the service
   * graph.
   */
  useEffect(() => {
    if (!activeId || !workbenchStarted) return;
    const session = store.getState().sessions.get(activeId);
    if (!session?.cwd) return;
    void import("../workbench/services.js")
      .then(({ revealInExplorer }) => revealInExplorer(session.machineId, session.cwd))
      // `revealInExplorer` swallows its own failures (a reveal is an affordance, not an operation),
      // so what is left here is the *import* failing - a chunk that did not load, which is not a
      // missing affordance but a missing half of the window. Logged rather than shown: this
      // particular effect's own consequence is only that the tree did not move, and the surfaces
      // that fail visibly from the same chunk report it themselves.
      .catch((error: unknown) => {
        console.error("[cadre] could not load the workbench to reveal the session directory", error);
      });
  }, [activeId, store, workbenchStarted]);

  // Open or focus the active session's editor tab whenever the active session
  // changes, and mirror the other direction: clicking a session tab makes that
  // session active, so the composer and the turn lock follow the visible tab.
  //
  // The guard is what stops the two directions fighting. Since tabs are keyed by
  // (session, kind), activating another session's *diff* tab would come back
  // through here and open that session's *chat* tab, stealing the focus the user
  // just gave the diff. Any kind of tab for the session counts as already open.
  useEffect(() => {
    if (!activeId) return;
    let cancelled = false;
    void (async () => {
      if ((await activeSessionEditorId()) === activeId) return;
      if (!cancelled) await openSessionEditor(activeId);
    })().catch((error: unknown) => {
      // The user clicked a chat and no tab appeared. Nothing else on screen says why, and the
      // failure is not the pane's own - it is the workbench underneath it - so it is reported here
      // rather than left as a rejection nobody sees.
      if (!cancelled) reportWorkbenchProblem("Could not open the session", error);
    });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  useEffect(() => {
    // Guarded here as well as inside `initSessionPanes`, and the duplication is the point: the
    // callee samples the *global* flag while this effect closes over the *rendered* value, and the
    // two can disagree for one render if the start lands between React's commit and its passive
    // effects. One gate, so a surface can never proceed on a workbench this component does not yet
    // believe in - and so a failed start cannot leave it half-subscribed to a service graph that
    // was never installed.
    if (!workbenchStarted) return;
    let disposable: { dispose(): void } | undefined;
    let cancelled = false;
    void initSessionPanes()
      .then((api) => {
        if (cancelled) return;
        disposable = api.onDidChangeActiveSession((sessionId) => {
          if (sessionId) controller.openSession(sessionId);
        });
      })
      // Without this the failure is silent *and* costly: the mirror from the active editor back to
      // the active session is what makes clicking a tab move the composer and the turn lock, so
      // losing it leaves a window whose tabs and whose chat disagree about which session is live.
      .catch((error: unknown) => {
        if (!cancelled) reportWorkbenchProblem("Session tabs are not following the editor", error);
      });
    return () => {
      cancelled = true;
      disposable?.dispose();
    };
    // `workbenchStarted`: before the start finishes `initSessionPanes` resolves to its inert API,
    // which subscribes to nothing - so without re-running here the tabs would never move the
    // composer for the whole life of the page.
  }, [controller, workbenchStarted]);

  // The workbench chrome - sidebar, tabs, trees, menus - follows the CADRE
  // palette. Without this the parts render in the stock `vs` palette and a dark
  // app has a white sidebar, which is the loudest possible "views mode is not
  // themed" signal and the one a screenshot catches immediately.
  // Guarded rather than left to `applyWorkbenchTheme`'s own check, for the reason given above the
  // pane bridge.
  useEffect(() => {
    if (!workbenchStarted) return;
    return watchWorkbenchTheme();
  }, [workbenchStarted]);

  // A pane collapsed or reopened from VS Code's own view menu writes back into
  // the persisted section preference, so the rail's pressed state cannot drift
  // from what is on screen.
  useEffect(() => {
    if (!workbenchStarted) return;
    return onViewVisibilityChange(({ id, visible }) => {
      const section = TOGGLEABLE_VIEWS.find((view) => view.viewId === id);
      if (section) setSidebarSection(section.id, visible);
    });
  }, [setSidebarSection, workbenchStarted]);

  useEffect(() => {
    if (!account) return;
    const registry = createRelayRegistry({
      relayUrl: account.relayUrl,
      identity: { userId: account.userId, publicKey: account.publicKey, secretKey: account.secretKey },
      onMachines: (machines) => setMachines(machines, account.relayUrl),
      onRegistryEvent: (event) => applyRegistryEvent(event, account.relayUrl),
    });
    registry.start().catch(() => undefined);
    return () => registry.stop();
  }, [account, setMachines, applyRegistryEvent]);

  const everySectionHidden = TOGGLEABLE_VIEWS.every((view) => !sidebarSections[view.id]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <ConnectionBar />
      <div className="flex min-h-0 flex-1">
        <WorkspaceRail onOpenSettings={() => setSettingsOpen(true)} />
        {/* Fixed width, so the sidebar part has a definite box to lay out into. */}
        <div className="flex w-72 shrink-0 flex-col border-r border-border bg-card text-sm">
          <ProjectSwitcher />
          <SpawnFailureNotice />
          {/* Under the switcher for the reason SpawnFailureNotice is: the report appears where
              the switch that produced it was asked for. */}
          <LayoutRestoreNotice />
          <div className="relative min-h-0 flex-1">
            <WorkbenchPart name="sidebar" ariaLabel="sidebar" className="h-full w-full" />
            {everySectionHidden ? (
              <p className="pointer-events-none absolute inset-x-0 top-0 p-3 text-xs text-muted-foreground">
                Every section is hidden. Use the icons at the top of the rail to bring one back.
              </p>
            ) : null}
          </div>
        </div>
        <div className="relative min-w-0 flex-1">
          <WorkbenchPart name="editor" ariaLabel="editor" className="h-full w-full" />
          {showLoginPanel ? (
            <div className="absolute inset-0 z-10 bg-background/95">
              <LoginPanel defaultRelayUrl={activeContextKind === "relay" ? activeContextId : undefined} />
            </div>
          ) : null}
          {showDaemonUnavailable ? (
            <div className="absolute inset-0 z-10 bg-background/95">
              <DaemonUnavailable
                variant={connectionError === undefined ? "no-daemon" : "failed"}
                url={daemonUrl}
                reason={connectionError}
                onRetry={() => {
                  localDaemon.refresh();
                  void controller.connect();
                }}
                // The daemon layer knows things the connection state cannot: a port held by another
                // process reads as "nothing answered", and inviting `cadre up` there is advice that
                // fails the same way.
                diagnosed={localDaemon.status?.error !== undefined}
                actions={<DaemonActions onOpenSettings={() => setSettingsOpen(true)} />}
              />
            </div>
          ) : null}
        </div>
      </div>
      {/*
        The terminal panel, under both parts and across the full width - the shape a terminal panel
        has in every editor, and the answer to "where is the terminal?". React-owned rather than a
        VS Code panel part: a shell is a CADRE object with its own authorization, not an editor of
        anything, and the panel part would make it one.
      */}
      <ShellPanelStrip {...(shellProjectId === undefined ? {} : { defaultProjectId: shellProjectId })} />
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      {/* The dirty gate of a project switch (spec §6.1): renders whenever a switch is suspended
          on `dirtyConfirm`, wherever the switch was started from. */}
      <DirtySwitchDialog />
      {/*
        Workbench failures, over the parts rather than inside them - the failure this exists for is
        the one that leaves both parts empty, so a message rendered into either of them would be
        inside the thing that did not start. See `workbench/problems.ts`.
      */}
      <WorkbenchProblems />
      {/*
        Every React subtree that lives inside a VS Code-owned node - the sidebar
        views and every session pane - renders from here. Placement inside the
        providers is the whole point: context crosses a portal, so those subtrees
        get the same store, platform and daemon context as anything else.
      */}
      <PortalOutlet />
    </div>
  );
}
