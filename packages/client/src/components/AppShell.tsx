import { BundledPluginNotices } from "#bundled-plugins/host";
import { RelayOfflineBar } from "./RelayOfflineBar.js";
import { PluginAgentTargetDialog } from "./PluginAgentTargetDialog.js";
import { EvidenceReviewDialog } from "./EvidenceReviewDialog.js";
import { PluginConfirmDialog } from "./PluginConfirmDialog.js";
import { PluginTargetDialog } from "./PluginTargetDialog.js";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { WorkspaceRail } from "./WorkspaceRail.js";
import { SessionSidebarFrame } from "./SessionSidebarFrame.js";
import { toggleRailAutoHide as toggleRailAutoHideIn, toggleSessionSidebar as toggleSessionSidebarIn } from "./sessionSidebarToggle.js";
import { MachineSwitcher } from "./MachineSwitcher.js";
import { WorkspaceNav } from "./WorkspaceNav.js";
import { pageUnderneathOf, WorkspacePageHost } from "./workspacePages/WorkspacePageHost.js";
import { SettingsModal, type SettingsSection } from "./SettingsModal.js";
import { WorkbenchPart } from "./WorkbenchPart.js";
import { RelayAuthRequired } from "./RelayAuthRequired.js";
import { SignInDialog } from "./SignInDialog.js";
import { DaemonUnavailable } from "./DaemonUnavailable.js";
import { SpawnFailureNotice } from "./SpawnFailureNotice.js";
import { AppUpdateNotice } from "./AppUpdateNotice.js";
import { WhatsNewOnLaunch } from "../changelog/WhatsNewOnLaunch.js";
import { DaemonStoppedNotice } from "./DaemonStoppedNotice.js";
import { DaemonUpdateNotice } from "./DaemonUpdateNotice.js";
import { StaleEngineNotice } from "./StaleEngineNotice.js";
import { DaemonActions } from "./DaemonControls.js";
import { EngineStarting } from "./EngineStarting.js";
import { useLocalDaemonControls } from "../daemon/context.js";
import { canOfferStart } from "../daemon/status.js";
import { closeWorkspacePageIf, openLocalHome, openMachineSettings, useWorkspaceRoute } from "./workspacePages/route.js";
import { WorkspaceDialogHost } from "./workspacePages/WorkspaceDialogHost.js";
import { useKeybindings } from "../hooks/useKeybindings.js";
import { useRememberedSession } from "../hooks/useRememberedSession.js";
import { usePlatform } from "../platform/context.js";
import { AppProvider, useController, useSessionState, useStoreApi } from "../react/context.js";
import { createRelayRegistry, onMachineRosterStale } from "../relay/registry.js";
import { clearRegistryProblems, reportRegistryFailure } from "../relay/credentialRefusal.js";
import { selectActiveServer, selectActiveRelayUrl, selectRequiresRelayAuth } from "../store/context.js";
import { PortalOutlet } from "../workbench/portals.js";
import { activeSessionEditor, draftPaneMachineId } from "../workbench/draftPane.js";
import {
  activeSessionEditorId,
  initSessionPanes,
  openSessionEditor,
  refreshSessionLabels,
  sessionEditorOpen,
  refreshSessionTitleBars,
  setSessionLabelSource,
} from "../workbench/panes.js";
import { keepsHomeAway } from "../workbench/homeEditors.js";
import { openSubagentEditor } from "../workbench/subagentPane.js";
import { setShellLabelSource } from "../workbench/shellPane.js";
import { attachBuddyLayout } from "../workbench/buddyLayout.workbench.js";
import { BUDDY_DEGRADED, BUDDY_REFERENCE_CAP, type BuddyLayoutHandle } from "../workbench/buddyLayout.js";
import { useWorkbenchStarted } from "../workbench/useWorkbenchStarted.js";
import { WorkbenchProblems } from "../workbench/WorkbenchProblems.js";
import { PluginWidgetLayer } from "./PluginWidgetLayer.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { watchWorkbenchTheme } from "../workbench/theme.js";
import { watchSessionLabels } from "./sessionLabels.js";
import { useState } from "react";
import { QuickSetupHost } from "./setup/QuickSetupHost.js";
import { useAutoRegisterFolders } from "./useAutoRegisterFolders.js";
import { onQuickSetup, type QuickSetupIntent } from "./setup/intent.js";
import { useOpenNewChat } from "./newChat.js";
import type { ActiveScope } from "../store/context.js";
import { scopedSetupController } from "./setup/scopedController.js";
import { useT } from "../i18n/index.js";
import { useRemoteFeatures } from "./use-remote-features.js";
import { MachineSettingsDialog } from "./machine/MachineSettingsDialog.js";
import { closeMachineSettingsDialog, useMachineSettingsDialog } from "./machine/machineSettingsDialogStore.js";
import { useLocalMachineId } from "../store/localMachine.js";
import { LOCAL_CONTEXT_ID } from "../store/store.js";
import { RailHost } from "./chrome/RailHost.js";
import { cn } from "../lib/utils.js";
import { EditorChromeLayers } from "./chrome/EditorChromeLayers.js";
import { SidebarHead } from "./chrome/SidebarHead.js";
import { MacTitleBar } from "./chrome/MacTitleBar.js";
import { TAB_HEIGHT } from "../workbench/chrome.js";
import { startWindowChrome, useWindowChrome } from "../platform/windowChrome.js";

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
  // Suspended while the quick setup is pending or open; see the hook.
  useAutoRegisterFolders();
  const t = useT();
  const translation = useRef(t);
  translation.current = t;
  const backgroundGate = useMemo(() => scopedSetupController(controller, store, () => translation.current("settings.quickSetup.workspaceChanged"), true), [controller, store]);
  const backgroundController = useSyncExternalStore(backgroundGate.subscribe, backgroundGate.getController);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reauthRelayUrl, setReauthRelayUrl] = useState<string | undefined>(undefined);
  const [setup, setSetup] = useState<QuickSetupIntent>();
  const [setupReady, setSetupReady] = useState(false);
  const [setupDecisionMade, setSetupDecisionMade] = useState(false);
  // Open: What's new waits for it. Not `pending` as well: closing setup moves it to `deferred`, and a
  // pending user the auto-setup decision skipped (a chat open at boot, a remote workspace) would
  // otherwise never see the notes until they ran setup by hand.
  const quickSetupHolds = useSessionState((s) => s.quickSetupActive);
  const setupReturn = useRef<ActiveScope | undefined>(undefined);
  const setupEntry = useRef<Promise<void>>(Promise.resolve());
  const setupOwned = useRef(false);
  const setupLifetime = useRef(0);
  const openChat = useOpenNewChat();
  const beginSetup = useCallback((intent: QuickSetupIntent) => {
    if (setupOwned.current || !platform.hasLocalDaemon) return;
    const lifetime = setupLifetime.current;
    setupOwned.current = true;
    setupReturn.current = { ...store.getState().active };
    store.getState().setQuickSetupActive(true);
    setSettingsOpen(false);
    closeMachineSettingsDialog();
    setSetupReady(false);
    setSetup(intent);
    // Let outgoing page/portal effects clean up before changing their transport.
    setupEntry.current = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(async () => {
      if (lifetime !== setupLifetime.current) return;
      if (store.getState().active.contextId !== "local") await controller.switchContext({ contextId: "local" });
    }).catch((error: unknown) => { reportWorkbenchProblem("Could not open local setup", error); })
      .finally(() => { if (lifetime === setupLifetime.current) setSetupReady(true); });
  }, [controller, platform.hasLocalDaemon, store]);
  useEffect(() => onQuickSetup(beginSetup), [beginSetup]);
  useEffect(() => () => { setupLifetime.current += 1; store.getState().setQuickSetupActive(false); }, [store]);
  // App settings owns app-wide preferences. Daemon controls belong to the local machine's dialog.
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("appearance");
  const localMachineId = useLocalMachineId();
  const localMachineName = useSessionState((s) =>
    localMachineId === undefined ? undefined : s.contexts.get(LOCAL_CONTEXT_ID)?.machines.get(localMachineId)?.name,
  );
  const openSettings = useCallback((section: SettingsSection = "appearance") => {
    const machineSection = section === "connection" || section === "engine"
      ? "daemon"
      : section === "machine" ? "general" : section === "node" || section === "providers" ? section : undefined;
    if (machineSection !== undefined) {
      const targetMachineId = localMachineId ?? (machineSection === "daemon" && platform.hasLocalDaemon ? "local" : undefined);
      if (targetMachineId !== undefined) {
        setSettingsOpen(false);
        openMachineSettings({ machineId: targetMachineId, machineName: localMachineName ?? targetMachineId, section: machineSection });
        return;
      }
    }
    closeMachineSettingsDialog();
    setSettingsSection(section);
    setSettingsOpen(true);
  }, [localMachineId, localMachineName, platform.hasLocalDaemon]);
  /*
    And the other way round: whatever opened Machine settings -- the sidebar row, the home page,
    App settings' own entry, a project or the Plugin Store -- App settings closes. Watched here rather
    than at each caller so the rule lives in the one component that owns both dialogs.
  */
  const machineDialog = useMachineSettingsDialog();
  useEffect(() => {
    if (machineDialog !== undefined) setSettingsOpen(false);
  }, [machineDialog]);
  /*
    A machine's settings belong to the workspace they were opened in: another workspace's roster
    may not even name that machine. The page this replaced closed on any such change for free.
  */
  const dialogContextId = useSessionState((s) => s.active.contextId);
  useEffect(() => { closeMachineSettingsDialog(); }, [dialogContextId]);
  const activeId = useSessionState((s) => s.activeSessionId);
  const keybindings = useSessionState((s) => s.keybindings);
  // The frameless window's layout (`platform/windowChrome.ts`); inactive in a browser.
  const windowChrome = useWindowChrome();
  const editorColumn = useRef<HTMLDivElement>(null);
  const drawnNoticeRef = useRef<HTMLDivElement>(null);
  const [drawnNoticeHeight, setDrawnNoticeHeight] = useState(0);
  const flushTopRight = windowChrome.active && !windowChrome.native && windowChrome.right.length > 0 && windowChrome.maximized;
  useEffect(() => startWindowChrome(), []);
  useLayoutEffect(() => {
    if (!windowChrome.active || windowChrome.native || setup !== undefined) {
      setDrawnNoticeHeight(0);
      return;
    }
    const element = drawnNoticeRef.current;
    if (!element) return;
    const measure = () => setDrawnNoticeHeight(element.getBoundingClientRect().height);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [windowChrome.active, windowChrome.native, setup]);
  // `server` stays for the (correctly relay-scoped) registry effect below.
  const server = useSessionState(selectActiveServer);
  const setMachines = useSessionState((s) => s.setMachines);
  const applyRegistryEvent = useSessionState((s) => s.applyRegistryEvent);
  const setRelayReachability = useSessionState((s) => s.setRelayReachability);
  const setDaemonBindings = useSessionState((s) => s.setDaemonBindings);
  const connection = useSessionState((s) => s.connection);
  const loadingRelayRoster = useSessionState((s) => s.relayScoped && s.machines.size === 0
    && s.relayReachability === "unknown" && (s.connection === "connecting" || s.connection === "connected"));
  const connectionError = useSessionState((s) => s.connectionError);
  const daemonUrl = useSessionState((s) => s.daemonUrl);
  const activeContextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  // The relay behind the active context, and deliberately not `active.contextId`: since #194 that is
  // a *server* id, and the overlay below feeds this straight into the sign-in dialog - which would
  // then store `https://relay.test#u-1` as a relay of its own and split one server in two.
  const activeRelayUrl = useSessionState(selectActiveRelayUrl);
  const layoutMode = useSessionState((s) => s.layoutMode);
  // D1: gate on "does this context need a login", never on "is there an active server" -
  // the latter is undefined by construction in a local context and pinned the overlay open.
  const requiresRelayAuth = useSessionState((s) => selectRequiresRelayAuth(s, { hasLocalDaemon: platform.hasLocalDaemon }));
  const remoteFeatures = useRemoteFeatures();
  const showRelayAuthRequired = requiresRelayAuth && remoteFeatures && !isScenarioPage();
  // §4.6.2: only on a hard error, and only for the local context.
  const daemonUnreachable = !showRelayAuthRequired && activeContextKind === "local" && connection === "error";
  const localDaemon = useLocalDaemonControls();
  /*
    Remote features off (Settings › Experiments, the desktop default) and yet on a server: the
    switch was just turned off, or something navigated there - a notification, say. The window goes
    home to this machine rather than staying on a place the rail no longer shows a way back from.
  */
  const returningHome = useRef(false);
  useEffect(() => {
    // One at a time: the context stays `relay` until the switch has torn it down, so flicking the
    // experiment off, on and off again inside that window would otherwise dispatch a second one.
    if (remoteFeatures || activeContextKind !== "relay" || returningHome.current) return;
    returningHome.current = true;
    controller.switchContext({ contextId: "local" })
      .catch((error: unknown) => { reportWorkbenchProblem("Could not return to this machine", error); })
      .finally(() => { returningHome.current = false; });
  }, [remoteFeatures, activeContextKind, controller]);
  /**
   * A start is in flight, so the window says so rather than reporting a failure (design 2026-09-06
   * §5.1).
   *
   * It covers the automatic start and the manual one alike, and that is right rather than lazy:
   * "the engine is coming up" is the same sentence either way, and the reader who pressed Start does
   * not need a different one from the reader who did not press anything.
   *
   * `status.state === "starting"` as well as `busy`, because the two are different halves of one
   * moment: `busy` is this app's own action in flight, and `starting` is what a probe reports for a
   * daemon that is coming up but not yet listening -- including one another window started.
   */
  const engineStarting =
    localDaemon.available
    && (localDaemon.busy === "start" || localDaemon.busy === "restart" || localDaemon.status?.state === "starting");
  /*
    The failure panel yields to the starting one. Both describe the same broken connection, and while
    a start is in flight the honest heading is "starting", not "no daemon reachable" -- the automatic
    start (D1) means the app has already done the thing the failure panel would have invited.
  */
  const showDaemonUnavailable = daemonUnreachable && !engineStarting;
  const showEngineStarting = daemonUnreachable && engineStarting;
  /**
   * Open on a machine with no daemon and the answer is Settings, not a terminal - so the app goes
   * there itself rather than describing the trip.
   *
   * Three conditions, each load-bearing. The panel has to be up (so this never fires over a healthy
   * window or over the login gate, which `showDaemonUnavailable` already excludes). The app has to
   * be able to *do* something about it - with no Tauri host Settings has no daemon block to show,
   * and the panel's `cadre up` hint is the only true advice. And the probe has to have **settled
   * without a diagnosis**: `status` is null while the first probe is in flight, so without that
   * check the dialog would open a beat before a `node-missing` or `port-in-use` diagnosis lands -
   * and that diagnosis, with its log tail and its Change-port button, is on the panel this dialog
   * would then be covering.
   *
   * The diagnosis test is `error`, the same field `diagnosed` below is read from, so the two cannot
   * disagree about whether the panel is explaining itself: `state` and `error` are independent in
   * the status contract, and a `stopped` that carries an error would otherwise slip through.
   */
  const daemonNeedsSettings = showDaemonUnavailable
    && localDaemon.available
    && localDaemon.status !== null
    && localDaemon.status.error === undefined
    /*
      **Stopped, and the app cannot start one** (design 2026-09-06 D1) — the narrow remainder where
      Settings genuinely is the only move.

      This dialog exists to route a daemonless launch to the Start button rather than to a terminal.
      The app now presses that button by itself, so on the ordinary cold boot the two are competing
      helpers: Settings would open over a daemon that is already coming up, and the reader would
      close a dialog about a problem that had solved itself while they read it. `canOfferStart` is
      the same predicate the automatic start is gated on, so the two cannot disagree about which
      states are self-healing.

      **`state === "stopped"` is not redundant beside it**, and leaving it out was a real defect an
      e2e caught. Without it the condition merely *defers*: the stopped probe no longer fires it, the
      once-per-session ref is therefore still unspent, and the moment a start succeeds the daemon is
      `running` — where `canOfferStart` is false — so the dialog opened over a healthy engine whose
      socket had simply not reconnected yet. The old code was accidentally safe here because the
      stopped probe spent the ref first.
    */
    && localDaemon.status.state === "stopped"
    && !canOfferStart(localDaemon.status);
  /**
   * Every effect below that reaches into VS Code lists this, and none of them may gate on
   * `isWorkbenchStarted()` instead.
   *
   * The entry starts the workbench off the first-paint path, so at first mount the answer is no for
   * all of them - and an effect that returned early then never ran again. Several surfaces went
   * quietly missing that way: the workbench palette, the editor-to-session mirror, and (in
   * `WorkbenchPart`) the sidebar and editor parts themselves. See `useWorkbenchStarted`.
   */
  const workbenchStarted = useWorkbenchStarted();
  /*
    Whether the close chord has a chat to close (#975), read synchronously at the keystroke. Not a
    draft: CADRE's handler leaves an unsent chat alone, since closing one discards what was typed.
    VS Code's own Ctrl/Cmd+W still closes a draft's tab from outside a text field, exactly as it did
    before #975 - that is the stock close-tab gesture, not something this chord adds.
  */
  const chatEditorActive = useCallback(() => {
    const s = store.getState();
    return s.sessionEditorActive === true && s.activeDraftMachineId === undefined && s.activeSessionId !== undefined;
  }, [store]);
  // The same path as the chat-list toggle, so the chord and the click keep focus alike.
  const toggleSessionSidebar = useCallback(() => toggleSessionSidebarIn(store), [store]);
  const toggleRailAutoHide = useCallback(() => toggleRailAutoHideIn(store), [store]);
  useKeybindings(keybindings, chatEditorActive, toggleSessionSidebar, toggleRailAutoHide);
  /*
    Puts the reader back in the chat the newly-entered workspace's project was last left on, once
    that workspace's roster has landed. Mounted here rather than beside the chat list because it is
    a property of the *window's* scope, and the sidebar is not the only thing that unmounts.
  */
  useRememberedSession();

  /**
   * Once per app session, and the ref is what makes that true rather than aspirational: the
   * condition above is re-derived on every probe (10 s) and on every Retry, so a plain effect would
   * re-open the dialog the user just closed, forever. Closed once means closed - the panel keeps
   * its own "Open settings" button for the way back.
   */
  const autoOpenedSettings = useRef(false);
  useEffect(() => {
    if (setupOwned.current || (store.getState().quickSetup.state === "pending" && !setupDecisionMade) || autoOpenedSettings.current || !daemonNeedsSettings) return;
    autoOpenedSettings.current = true;
    // Already there, and left alone. A user who opened Settings from the rail while the first probe
    // was still in flight would otherwise be thrown from the section they chose to Connection, by
    // an app "helping" them to the dialog they are looking at. The route counts as taken.
    if (settingsOpen || machineDialog !== undefined) return;
    openSettings("connection");
  }, [daemonNeedsSettings, machineDialog, openSettings, settingsOpen, setup, setupDecisionMade, store]);

  /**
   * The workspace's home page, opened by a **condition** rather than by a control (design
   * 2026-09-06 §4.1).
   *
   * Two clauses, each load-bearing. **Both kinds of workspace** since #944: the empty editor became
   * a start page in a shared workspace too. Which page is drawn is `WorkspacePageHost`'s decision,
   * by the context's kind. The local one is about the box the reader is sitting at (D9), and a
   * shared one gets only workspace-wide actions, so neither offers a button that is not the
   * reader's to press.
   *
   * - **no session open, and no draft either.** This *is* the empty editor for a local workspace, so
   *   it belongs exactly where the watermark was — but a **new chat is not a session**: `+` opens a
   *   draft tab under a synthetic id and leaves `activeSessionId` alone, so a condition that read
   *   only the session would leave this overlay sitting on top of the composer the reader had just
   *   opened. Caught by `spawn-mode.spec.ts`, which does exactly that and then types into it.
   *   `WorkspacePageHost`'s own rule handles the session half of leaving; the draft half is here,
   *   because a draft closing has to put home *back*.
   * - **no other page open.** Opening Search with no session must show Search rather than bouncing
   *   back to home. When that page is dismissed `route` goes `undefined` and this puts home back,
   *   which is the intended behaviour rather than a leak: dismissing a page returns you to whatever
   *   the editor area shows, and for this workspace that is home.
   *
   * `openLocalHome` is idempotent by construction, so this effect re-running settles rather than
   * looping. See its own note on why it does not bump the nonce.
   */
  const workspaceRoute = useWorkspaceRoute();
  const activeDraftMachineId = useSessionState((s) => s.activeDraftMachineId);
  const activeContextId = useSessionState((s) => s.active.contextId);
  const [pluginEditors, setPluginEditors] = useState<{ contextId: string; open: boolean }>();
  const autoSetupDecided = useRef(false);
  useEffect(() => {
    if (autoSetupDecided.current || !workbenchStarted || pluginEditors?.contextId !== activeContextId) return;
    autoSetupDecided.current = true;
    setSetupDecisionMade(true);
    const s = store.getState();
    if (s.quickSetup.state !== "pending" || s.active.contextId !== "local" || s.activeSessionId || s.activeDraftMachineId || pluginEditors.open || settingsOpen || document.querySelector('[role="dialog"], [role="alertdialog"]') || (workspaceRoute && workspaceRoute.page !== "home")) return;
    beginSetup({ target: "full", fromSettings: false });
  }, [activeContextId, beginSetup, pluginEditors, settingsOpen, store, workbenchStarted, workspaceRoute]);
  const exitSetup = async (chat?: { machineId: string; vendor: import("@cadre/protocol").Vendor; path?: string }) => {
    await setupEntry.current;
    const original = setupReturn.current;
    if (!chat && original && original.contextId !== "local" && store.getState().contexts.has(original.contextId)) {
      try { await controller.switchContext(original); }
      catch (error) { reportWorkbenchProblem("Could not restore workspace", error); }
    }
    const fromSettings = setup?.fromSettings;
    setSetup(undefined);
    setupOwned.current = false;
    store.getState().setQuickSetupActive(false);
    if (chat) {
      const s = store.getState();
      if (!s.drafts[chat.machineId]) s.setDraft(chat.machineId, { vendor: chat.vendor, ...(chat.path ? { path: chat.path } : {}) });
      openChat(chat.machineId, chat.path);
    } else if (fromSettings) {
      openSettings("engine");
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('[data-quick-setup-target="full"]')?.focus());
    } else openLocalHome();
  };
  useEffect(() => {
    if (!workbenchStarted) return;
    let cancelled = false;
    let subscription: { dispose(): void } | undefined;
    void import("@codingame/monaco-vscode-api").then(async ({ getService, IEditorService }) => {
      const editors = await getService(IEditorService);
      if (cancelled) return;
      // Any editor that is content keeps home away, not only a plugin tab (#944): see `keepsHomeAway`.
      const refresh = () => setPluginEditors({
        contextId: activeContextId,
        open: editors.editors.some((editor) => keepsHomeAway(
          { typeId: editor.typeId, ...("contextId" in editor ? { contextId: editor.contextId } : {}) },
          activeContextId,
        )),
      });
      subscription = editors.onDidEditorsChange(refresh);
      refresh();
    }).catch((error: unknown) => { if (!cancelled) reportWorkbenchProblem("Could not inspect plugin tabs", error); });
    return () => { cancelled = true; subscription?.dispose(); };
  }, [activeContextId, workbenchStarted]);
  useEffect(() => {
    // Inspect this connection before deciding it is empty; a previous connection's snapshot is stale.
    if (workbenchStarted && pluginEditors?.contextId !== activeContextId) return;
    if (activeContextKind === undefined || activeId !== undefined || activeDraftMachineId !== undefined || pluginEditors?.open) {
      // A draft that has just been opened has to take the page away, not merely fail to open it:
      // the reader pressed `+` while home was on screen, which is the ordinary route in.
      // The page alone: a dialog over home (Search, the Plugin Store) is not home, and stays.
      if (workspaceRoute?.page === "home") closeWorkspacePageIf(workspaceRoute.nonce);
      return;
    }
    if (workspaceRoute !== undefined && workspaceRoute.page !== "home") return;
    openLocalHome();
  }, [activeContextId, activeContextKind, activeDraftMachineId, activeId, pluginEditors, workbenchStarted, workspaceRoute]);
  // What dismissing a page reveals, so the page's `<` names where it really goes. See
  // `pageUnderneathOf` for the order the facts are read in.
  const sessionEditorActive = useSessionState((s) => s.sessionEditorActive);
  const pageUnderneath = pageUnderneathOf({
    sessionOpen: activeId !== undefined,
    draftOpen: activeDraftMachineId !== undefined,
    editorOpen: pluginEditors?.contextId === activeContextId && pluginEditors.open,
    sessionEditorActive,
  });

  /*
    Switching between a local and a shared workspace keeps home open: the page it draws follows the
    context (#944), so the local machine's page is never left over a shared workspace.
  */

  // Tab titles. The pane module must not import the store, so the store is pushed
  // to it instead - once, and refreshed only when a rename or a first user message
  // could change what `sessionTitle` returns. The policy is in `watchSessionLabels`;
  // see there for why this used to re-push on every notification and what it cost.
  useEffect(
    () => watchSessionLabels(store, setSessionLabelSource, refreshSessionLabels, setShellLabelSource),
    [store],
  );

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

  /**
   * Subagents that have just landed open **beside** the active session, then leave the queue.
   *
   * The same shape as the effect above, and separate from it on purpose: that one keys on
   * `activeSessionId` and a subagent never becomes the active session (`subagentPane.tsx`). The
   * controller queues them because it cannot import the workbench; this is where the workbench is
   * reachable.
   */
  const subagentsToOpen = useSessionState((s) => s.subagentsToOpen);
  useEffect(() => {
    if (subagentsToOpen.length === 0) return;
    // Taken **by id, before the opens resolve**: a child landing while these are still opening is
    // not swept out with them, and none of these is opened twice by the re-run its removal causes.
    const batch = [...subagentsToOpen];
    store.getState().takeSubagentsToOpen(batch);
    for (const sessionId of batch) {
      void openSubagentEditor(sessionId).catch((error: unknown) => {
        reportWorkbenchProblem("Could not open the subagent", error);
      });
    }
  }, [store, subagentsToOpen]);

  useEffect(() => {
    // Guarded here as well as inside `initSessionPanes`, and the duplication is the point: the
    // callee samples the *global* flag while this effect closes over the *rendered* value, and the
    // two can disagree for one render if the start lands between React's commit and its passive
    // effects. One gate, so a surface can never proceed on a workbench this component does not yet
    // believe in - and so a failed start cannot leave it half-subscribed to a service graph that
    // was never installed.
    if (!workbenchStarted) return;
    let disposable: { dispose(): void } | undefined;
    let closed: { dispose(): void } | undefined;
    let cancelled = false;
    void initSessionPanes()
      .then((api) => {
        if (cancelled) return;
        disposable = api.onDidChangeActiveSession((sessionId) => {
          /*
            No session editor is active: the reader is on a plugin tab, Settings, the Plugin Store or
            Members. The active project is *derived* from the focused tab, so there is now no active
            project, and the sidebar clears it.

            `activeSessionId` is deliberately left where it was. It is what reopens the chat when the
            plugin tab closes, and the early return this branch replaced is why the two facts had to
            become separate fields -- see `SessionState.sessionEditorActive`.
          */
          if (!sessionId) {
            store.getState().setSessionEditorActive(false);
            return;
          }
          store.getState().setSessionEditorActive(true);
          /*
            A draft tab is not a session and `Controller.openSession` refuses it, so before this
            branch existed activating one moved nothing: the sidebar went on highlighting whichever
            session had been open before, under a pane that had nothing to do with it, and the new
            chat's own row highlighted never. The marker is a second field rather than a widened
            `activeSessionId` for the reason `draftPane.ts` gives - a draft id must not reach the
            wire or the selection memory.
          */
          const draftMachineId = draftPaneMachineId(sessionId);
          if (draftMachineId !== undefined) {
            store.getState().setActiveDraft(draftMachineId);
            return;
          }
          store.getState().setActiveDraft(undefined);
          const state = store.getState();
          if (state.sessions.has(sessionId)) controller.openSession(sessionId);
          else state.setActiveSession(sessionId); // Restored tab; the panel attaches once listed.
        });
        closed = api.onDidCloseSession((sessionId) => {
          // A closed session tab leaves the session alone by design - that is what makes a tab a
          // view of it rather than the thing itself. It is never stopped, ended or deleted here.
          const draftMachineId = draftPaneMachineId(sessionId);
          if (draftMachineId === undefined) {
            /*
              **But the chat on screen is deselected with it (#975).** Before this, closing the
              session's tab left `activeSessionId` behind: the sidebar went on highlighting the row,
              the start page could not come back (its condition is "no session open"), and the
              editor area sat blank with nothing to take the reader anywhere.

              Only the *selected* session, and only when no draft is taking its place. Buddy mode
              closes the outgoing session's tab when another conversation or a new chat arrives: by
              then `activeSessionId` already names the newcomer, or `activeDraftMachineId` is set and
              the draft-close branch below relies on the old id to put the chat back. An input is
              disposed only once no group still shows it, so a session open in a split that loses one
              of its two tabs is still selected.

              `deselectSession` forgets it in every remembered slot too, so neither the remembered-
              session hook nor a reload reopens what the reader just closed. If another session tab takes focus next, the
              active-editor mirror above selects it again.
            */
            const s = store.getState();
            if (
              s.activeSessionId === sessionId
              && s.activeDraftMachineId === undefined
              // A copy in another group (a restored split) still shows it: still selected.
              && !sessionEditorOpen(sessionId)
            ) {
              s.deselectSession(sessionId);
            }
            return;
          }
          store.getState().closeDraft(draftMachineId);
          /*
            Closing the new chat puts you back on the chat you were on. Not politeness: buddy mode's
            left group holds exactly *one* session editor, and a draft tab is one - so opening the
            draft closed the session's tab rather than sitting beside it. `activeSessionId` never
            moved, so nothing else would reopen it (the effect above is keyed on that value
            changing), and the window would be left blank under a sidebar still naming the session.
            In `workbench` mode the tab is still open and this is a focus, which is what should
            happen there too.
          */
          const { activeSessionId: active, activeDraftMachineId: nextDraft } = store.getState();
          if (active !== undefined && nextDraft === undefined) {
            void openSessionEditor(active).catch((error: unknown) => {
              reportWorkbenchProblem("Could not reopen the chat", error);
            });
          }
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
      closed?.dispose();
    };
    // `workbenchStarted`: before the start finishes `initSessionPanes` resolves to its inert API,
    // which subscribes to nothing - so without re-running here the tabs would never move the
    // composer for the whole life of the page.
  }, [controller, store, workbenchStarted]);

  /**
   * Buddy mode: the session is the window, everything else is beside it.
   *
   * The whole feature is behind this one condition, which is the constraint §1 of the
   * spec puts above the feature itself - `workbench` mode is *not modified* by any of
   * it. Nothing below runs, nothing subscribes, and the editor part behaves exactly as
   * it shipped. `e2e/workbench.spec.ts` runs against scenarios pinned to `workbench`,
   * which is what proves that rather than asserting it.
   *
   * Leaving buddy mode disposes the enforcer and stops there: the groups are left as
   * they are (§4), because a mode switch that closed a file to tidy up would be the
   * one thing a layout preference must never do.
   */
  useEffect(() => {
    if (!workbenchStarted || layoutMode !== "buddy") return;
    let cancelled = false;
    let handle: BuddyLayoutHandle | undefined;
    void attachBuddyLayout({
      // `activeSessionEditor`, not `activeSessionId`: a draft tab is a session editor and I1 closes
      // every session editor that is not the active one. See there.
      activeSessionId: () => activeSessionEditor(store.getState()),
      watchActiveSession: (listener) => {
        let last = activeSessionEditor(store.getState());
        return store.subscribe(() => {
          const next = activeSessionEditor(store.getState());
          if (next === last) return;
          last = next;
          listener(next);
        });
      },
      memory: {
        read: (sessionId) => store.getState().buddyReferences.get(sessionId),
        write: (sessionId, memory) => store.getState().rememberBuddyReferences(sessionId, memory),
      },
      // For a remembered *subagent* tab, which no file service can stat. See `subagentExists`.
      sessionExists: (sessionId) => store.getState().sessions.has(sessionId),
      report: reportWorkbenchProblem,
      onSwap: ({ dropped, missing }) => {
        // §5: a truncation that says nothing reads as "we remembered everything". A
        // *missing* file is the opposite case and stays quiet - it is not a failure
        // the user caused, and there is nothing for them to do about it.
        //
        // **This branch is not independently falsifiable, and that is said rather than
        // hidden.** The cap itself is covered (`capBuddyReferences` and the enforcer's
        // cap test), but the wiring from `onSwap` to `reportWorkbenchProblem` needs a
        // live workbench with thirteen files open in one session and a switch out of
        // it - which no jsdom test can build and no scenario should. Delete these four
        // lines and every suite stays green while a truncation goes silent; the same
        // note `panes.tsx` carries about its terminal focus arm, for the same reason.
        if (dropped.length > 0) {
          reportWorkbenchProblem(
            `Only the ${BUDDY_REFERENCE_CAP} most recently opened files are remembered for a chat`,
            new Error(`not remembered: ${dropped.join(", ")}`),
          );
        }
        if (missing.length > 0) console.info("[cadre] buddy mode dropped files that no longer exist", missing);
      },
    })
      .then((started) => {
        if (cancelled) started.dispose();
        else handle = started;
      })
      .catch((error: unknown) => {
        if (!cancelled) reportWorkbenchProblem(BUDDY_DEGRADED, error);
      });
    return () => {
      cancelled = true;
      handle?.dispose();
    };
  }, [layoutMode, store, workbenchStarted]);

  /**
   * Tell the session panes the mode moved, because nothing else will.
   *
   * Only buddy mode hoists a session's name into the strip its tabs used to fill (see
   * `titleBarSlot`), and a pane re-reads that on relayout - but a mode switch causes no relayout,
   * since the effect above leaves the groups exactly as it found them. So the name stayed up there
   * beside the tabs it had just stopped replacing, each squeezed into half a strip.
   *
   * Runs after the commit that writes `data-layout-mode` on the root below, which is what the panes
   * read; ordering is React's, not luck.
   */
  useEffect(() => {
    if (!workbenchStarted) return;
    refreshSessionTitleBars();
  }, [layoutMode, workbenchStarted]);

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

  useEffect(() => {
    if (!server) return;
    const registry = createRelayRegistry({
      relayUrl: server.relayUrl,
      identity: { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
      credentials: controller.relayCredentialsFor?.(server),
      // The relay is what the registry *connects* to; the server is what its answers belong to.
      // Both of these take a context id, and a context is keyed by the server since #194 - passing
      // the relay url leaves `patchContext` with nothing to patch, so the machine roster is dropped
      // on the floor and every picker looks like a relay with no machines.
      onMachines: (machines) => setMachines(machines, server.serverId),
      onRegistryEvent: (event) => applyRegistryEvent(event, server.serverId),
      // Under the server id like the two above, and for the same reason: this registry's answers
      // belong to the membership it was built for, not to whichever context happens to be active
      // when a socket event lands.
      onReachability: (state) => setRelayReachability(state, server.serverId),
      // Revoked or suspended while the live socket was down: told the same way as at start, and
      // nothing is left armed to ask again.
      onRefused: (error) => {
        if (cancelledStart) return;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = undefined;
        reportRegistryFailure(error, server, attempt, () => setReauthRelayUrl(server.relayUrl));
      },
    });
    /*
     * Reported, not swallowed. `.catch(() => undefined)` meant a relay that refused the handshake or
     * could not answer `/machines` produced an app with an empty machine list - your own machine
     * included - and no indication anywhere that anything had failed. The registry retries the
     * snapshot itself now, so reaching this handler means it tried and could not; a Retry runs the
     * same start again, and success clears the notice.
     */
    let cancelledStart = false;
    /**
     * Come back to a `start` that failed, on a widening schedule.
     *
     * **Without this a boot with an unreachable relay never recovers.** `start` only opens the event
     * socket on its success path, so four failed attempts leave no socket — and the socket's own
     * redial is what the rest of the design leans on for "it comes back by itself". The end state
     * was a client that stayed offline until somebody found a button, which is precisely the
     * experience the offline mode exists to improve. Raised by an independent review.
     *
     * Doubling from four seconds to a minute, and a ceiling rather than an attempt limit for
     * `MultiMachineTransport`'s reason: a relay that is down because somebody is restarting it
     * should be picked up without anyone pressing anything, and one attempt a minute is not a loop.
     */
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 4_000;
    const attempt = (): void => {
      // Guarded at the top, not only in the handlers. The Retry button lives on inside the problem
      // entry, so it can be pressed after this effect was cleaned up - a switch to another relay, or
      // the window closing - and starting *this* registry then would authenticate and open a socket
      // for a context nobody is looking at, writing its roster under the old server id.
      if (cancelledStart) return;
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      registry
        .start()
        .then((outcome) => {
          /*
            **Only the start that actually did it may report success.** A superseded loop resolves
            too - it abandons at its next checkpoint rather than throwing - and treating that as
            success cleared the outage notice and reset the backoff on behalf of a loop that gave
            up, while the surviving start was still failing. Two of these race routinely now that a
            timer sits beside the Retry button. Raised by a second review.
          */
          if (cancelledStart || outcome === "superseded") return;
          clearRegistryProblems();
          retryDelay = 4_000;
        })
        .catch((error: unknown) => {
          if (cancelledStart) return;
          // A revoked device or a suspended account is said as such, and not retried: the relay
          // answered, and asking it again every minute cannot change its answer (#203 §F).
          if (reportRegistryFailure(error, server, attempt, () => setReauthRelayUrl(server.relayUrl)) === "final") return;
          retryTimer = setTimeout(attempt, retryDelay);
          retryDelay = Math.min(60_000, retryDelay * 2);
        });
    };
    attempt();
    /*
     * And again whenever something has changed which machines this user may see — joining a
     * workspace, or enrolling this box. See `onMachineRosterStale`: the snapshot is the only thing
     * that carries the roster, so without this the first-join roster was whatever `/machines`
     * answered before the user was a member of anything.
     *
     * `refresh` rather than `attempt`, so the live event socket is left alone: re-running `start`
     * would tear it down and re-authenticate, and a dropped socket is a worse failure than a roster
     * that is one fetch behind. A failed refresh keeps the roster it has and says so on the same
     * notice as a failed start, with the same Retry.
     */
    const offStale = onMachineRosterStale(() => {
      if (cancelledStart) return;
      void registry.refresh().then(
        () => {
          if (cancelledStart) return;
          clearRegistryProblems();
          /*
            And the armed retry goes with it. A refresh that got through has a live socket behind it
            (`refreshRoster` opens one when there is none), and letting the timer fire afterwards
            would run `start` — which tears that socket down and re-authenticates, for nothing. The
            reachable path is: boot offline (timer armed), press the offline bar's Retry, succeed,
            then lose the socket seconds later. Raised by a second review.
          */
          if (retryTimer !== undefined) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
          }
          retryDelay = 4_000;
        },
        (error: unknown) => {
          // A device revoked mid-session is refused here first, and is told the same way - and a
          // retry an earlier failed start armed goes with it, or it would ask again anyway.
          if (cancelledStart) return;
          if (reportRegistryFailure(error, server, attempt, () => setReauthRelayUrl(server.relayUrl)) === "final" && retryTimer !== undefined) {
            clearTimeout(retryTimer);
            retryTimer = undefined;
          }
        },
      );
    });
    return () => {
      offStale();
      cancelledStart = true;
      // The pending retry goes with the effect. `cancelledStart` already makes it a no-op, but an
      // armed timer over a relay the user has left is a minute of an event loop nobody wants.
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      // The notice goes with the registry it belonged to: its Retry is now inert, and a dead button
      // over a relay the user has already left is worse than no notice at all.
      clearRegistryProblems();
      registry.stop();
    };
  }, [server, controller, setMachines, applyRegistryEvent, setRelayReachability]);

  /*
    The daemon's own `(relayUrl, machineId)` bindings, mirrored into the store.

    The probe is a hook and the fan-out reconciler is not a component, so the value has to cross into
    store state for the offline bypass to read it (`selectBoundLocalMachineId`). Value-compared inside
    `setDaemonBindings`, because the probe repolls every 10s and the reconciler runs on every store
    update - an identical roster of bindings would otherwise schedule a reconcile pass on a timer.

    There is no probe in a browser tab, so `bindings` is `undefined` there and the bypass is
    desktop-only by construction rather than by a target check.
  */
  const daemonBindings = localDaemon.status?.info?.bindings;
  useEffect(() => {
    setDaemonBindings(daemonBindings);
  }, [daemonBindings, setDaemonBindings]);

  return (
    // `data-layout-mode` is what the buddy column colours in `styles.css` hang off. An attribute
    // rather than a class because it is a mode, not a modifier: exactly one value is true at a
    // time, and a stylesheet that reads it cannot get into the state where two modes' rules both
    // apply. Written on the shell root so the workbench, which mounts below it, is in scope.
    <AppProvider value={{ store, controller: backgroundController }}><div className="flex h-full min-h-0 flex-col bg-background text-foreground" data-layout-mode={layoutMode}>
      {windowChrome.native && !setup ? <>
        <MacTitleBar editorColumn={editorColumn} pageOpen={workspaceRoute !== undefined} />
        <RelayOfflineBar />
        <BundledPluginNotices />
      </> : null}
      {!windowChrome.active && !setup ? <>
        <RelayOfflineBar />
        <BundledPluginNotices />
      </> : null}
      {/*
        §3's panel gaps: 6px between the three columns and 6px around them, with the app
        background showing through. The radius is on `.cadre-part-host` (styles.css) and
        was all but invisible while the panels met edge to edge - a rounded corner only
        reads as a card when something else is behind it.

        The spacing is `gap` and `padding` **on this row**, never a margin on a part host,
        and that is load-bearing rather than stylistic: `layoutPart` measures
        `offsetWidth`/`offsetHeight` of the slot's parent, and a part laid out at zero
        never recovers and reports nothing. Gap and padding shrink the space the flex
        children are laid out *into*; each column still resolves to a definite box, which
        `e2e/workbench.spec.ts`'s "every mounted part has a non-zero box" measures on
        first paint.
      */}
      {/*
        Maximized with drawn controls on the right, the top and right gutters go: the window's
        top-right pixel is then the close button, as it is on every other maximized window, instead
        of 6px of background a flung pointer lands on (frameless design, 2026-10-27).
      */}
      <div className={cn("relative flex min-h-0 flex-1 gap-1.5 bg-background p-1.5", flushTopRight && "pr-0 pt-0")}>
        {/*
          Drawn chrome has no separate DOM title bar: the sidebar head and editor strip share this
          row. Keep the relay notice at the row's bottom instead of putting it in either column -
          otherwise it was only sidebar-wide, or fell to the bottom when the sidebar was hidden.
          The notice is deliberately an overlay: the workbench already owns the row below the
          title. Its measured height is reserved in both columns, so it never covers content or
          rebuilds the active editor.
        */}
        {windowChrome.active && !windowChrome.native && !setup ? (
          <div
            ref={drawnNoticeRef}
            className="pointer-events-none absolute inset-x-0 z-20"
            style={{ top: (flushTopRight ? 0 : 6) + TAB_HEIGHT }}
          >
            <div className="pointer-events-auto">
              <RelayOfflineBar />
              <BundledPluginNotices />
            </div>
          </div>
        ) : null}
        {/*
          The rail sits on the window background or, auto-hidden, slides in as an overlay from
          the window's left edge (`RailHost`). Its hot zone and
          overlay start below the top row - the sidebar's head row, or the editor strip while the
          list is hidden - so the rail never covers the window controls or the chat-list toggle.
        */}
        <RailHost
          top={(flushTopRight ? 0 : 6) + TAB_HEIGHT + drawnNoticeHeight}
          pinnedTopOffset={drawnNoticeHeight > 0 ? TAB_HEIGHT + drawnNoticeHeight : 0}
        >
          <WorkspaceRail onOpenSettings={() => openSettings()} openNotificationEditor={openSessionEditor} />
        </RailHost>
        {/* A definite width - the stored one, or the drag's - so the sidebar part has a box to lay
            out into. Dragged by its right edge and hidden from the rail; see `SessionSidebarFrame`. */}
        <SessionSidebarFrame>
          {/*
            The column's head row: left-hand drawn window controls where present, the sidebar
            toggle and the Gear Cadre lockup. macOS hosts the controls and toggle in the title bar.
            The machine switcher is the second row.
          */}
          <SidebarHead hideWindowControls={!!setup || windowChrome.native} />
          {drawnNoticeHeight > 0 ? <div aria-hidden style={{ height: drawnNoticeHeight }} className="shrink-0" /> : null}
          <MachineSwitcher />
          {/*
            Under the workspace title, above everything that lists conversations.

            These three open pages in the editor area rather than panels in this column: the
            column is 308px by default and each of them - a query box with a syntax card, a settings form, a
            roster with a machine-access line per person - wants a page. Putting them here and the
            page there is also what keeps the chat list visible beside an open page, so Search and
            Members are somewhere you go rather than a mode that covers the app.
          */}
          <WorkspaceNav />
          <PluginAgentTargetDialog />
          {/* The delegation rule's gesture (D4). Host-rendered, mounted once, beside the target picker. */}
          <PluginConfirmDialog />
          <EvidenceReviewDialog />
          <PluginTargetDialog />
          {/* Beside `SpawnFailureNotice` because it is there for the same reason: the failures
              with no surface are the ones nobody diagnoses. This one (#451) is an engine older
              than the app, which otherwise presents as a feature that does not exist. */}
          <StaleEngineNotice />
          {/* The two halves of an update, in the order they occur: the app half is offered first
              and costs nothing, and clearing it is what produces the daemon half. Both sit here
              rather than in Settings for `StaleEngineNotice`'s reason — the reader who needs them
              is not the reader who opens Settings. */}
          <AppUpdateNotice />
          <WhatsNewOnLaunch held={!setupDecisionMade || setup !== undefined || quickSetupHolds} />
          <DaemonUpdateNotice />
          {/* The third thing the engine can need: to exist. In a relay workspace a stopped local
              engine used to show nothing anywhere — every machine row drew, and the first sign was
              a spawn that never started. Yields to `DaemonUnavailable` when that overlay is up, so
              the two never say it twice. */}
          {/* Hidden behind **either** overlay, not just the failure one. Splitting the daemonless
              state into "failed" and "starting" (D1) un-hid this for the second of them, so a
              starting engine was announced twice - a panel headed "Starting the engine" and a
              notice beside it saying the engine is not running, each with its own button. */}
          <DaemonStoppedNotice
            hidden={showDaemonUnavailable || showEngineStarting}
            onOpenSettings={() => openSettings("connection")}
          />
          <SpawnFailureNotice />
          {loadingRelayRoster ? (
            <p role="status" className="px-3 py-2 text-sm text-muted-foreground">{t("workspace.start.createPending")}</p>
          ) : null}
          {/* One view, permanently visible (`workbench/views.tsx`), so there is no
              hidden-section state left for this column to explain. */}
          <div className="min-h-0 flex-1">
            <WorkbenchPart name="sidebar" ariaLabel="sidebar" className="h-full w-full" />
          </div>
        </SessionSidebarFrame>
        {/* Same, and for the same reason - see the sidebar above. */}
        <div ref={editorColumn} data-editor-column className={cn("relative min-w-0 flex-1 overflow-hidden rounded-lg", flushTopRight && "rounded-tr-none")}>
          <div
            className="h-full w-full"
            style={{ paddingTop: drawnNoticeHeight > 0 ? TAB_HEIGHT + drawnNoticeHeight : 0 }}
          >
            <WorkbenchPart name="editor" ariaLabel="editor" className="h-full w-full" />
          </div>
          {/* Before the two notices below, deliberately: a settings page you cannot use because
              the relay is unreachable must not cover the notice that says so. */}
          <WorkspacePageHost underneath={pageUnderneath} />
          {showRelayAuthRequired ? (
            <div className="absolute inset-0 z-10 bg-background/95">
              <RelayAuthRequired relayUrl={activeRelayUrl} />
            </div>
          ) : null}
          {/* Above the page host for the same reason the two below it are: a home page you cannot
              use because the engine is coming up must not hide the notice saying so. */}
          {showEngineStarting ? (
            <div className="absolute inset-0 z-10 bg-background/95">
              <EngineStarting url={daemonUrl} />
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
                // Same fact `DaemonActions` gates itself on, told to the panel so its copy and the
                // buttons in its seam agree: no `cadre up` next to a Start button this app owns.
                canManageDaemon={localDaemon.available}
                onOpenSettings={() => openSettings("connection")}
                actions={<DaemonActions onOpenSettings={() => openSettings("connection")} />}
              />
            </div>
          ) : null}
          {/* Last, so the window controls and the chat-list toggle sit above every page and notice
              in this column. See `EditorChromeLayers`. */}
          {setup ? null : <EditorChromeLayers column={editorColumn} />}
        </div>
      </div>
      <SettingsModal open={settingsOpen && !setup && machineDialog === undefined} initialSection={settingsSection} onClose={() => setSettingsOpen(false)} />
      {reauthRelayUrl !== undefined ? (
        <SignInDialog
          initialRelayUrl={reauthRelayUrl}
          onClose={() => setReauthRelayUrl(undefined)}
          onSignedIn={(joined) => {
            store.getState().addServer(joined);
            store.getState().ensureContextForServer(joined);
            setReauthRelayUrl(undefined);
            clearRegistryProblems();
            void controller.switchContext({ contextId: joined.serverId });
          }}
        />
      ) : null}
      {setup ? null : <MachineSettingsDialog />}
      {setup ? null : <WorkspaceDialogHost />}
      {setup ? <AppProvider value={{ store, controller }}><QuickSetupHost target={setup.target} ready={setupReady} onExit={exitSetup} /></AppProvider> : null}
      {/*
        Workbench failures, over the parts rather than inside them - the failure this exists for is
        the one that leaves both parts empty, so a message rendered into either of them would be
        inside the thing that did not start. See `workbench/problems.ts`.
      */}
      <WorkbenchProblems />
      {/* Plugin widgets float over everything above: fixed boxes the workbench never lays out. */}
      {!setup ? <PluginWidgetLayer /> : null}
      {/*
        Every React subtree that lives inside a VS Code-owned node - the sidebar
        views and every session pane - renders from here. Placement inside the
        providers is the whole point: context crosses a portal, so those subtrees
        get the same store, platform and daemon context as anything else.
      */}
      {!setup ? <PortalOutlet /> : null}
    </div></AppProvider>
  );
}
