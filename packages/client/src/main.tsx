import { choosePluginTarget } from "./components/pluginTarget.js";
import { chooseGodotPlayDirectory } from "./plugins/godotPlayDirectory.js";
import React from "react";
import { addFolder } from "./components/addFolder.js";
import { focusSyncEnvironment, focusSyncProject, clearSyncFocus, syncFolderProject } from "./plugins/gearZeroSyncTasks.js";
import { openPanelViewForFrame, openPlugin } from "./components/openPlugin.js";
import { setReviewTarget } from "./diff/reviewTarget.js";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { ErrorBoundary, installGlobalErrorReporting } from "./components/ErrorBoundary.js";
import { AppProvider } from "./react/context.js";
import { platform } from "./platform/index.js";
import { loopbackTokenSource } from "./daemon/loopbackToken.js";
import { PlatformProvider } from "./platform/context.js";
import { LocalDaemonProvider } from "./daemon/context.js";
import { createEngine } from "./engine/engine.js";
import { adoptConfig, adoptCredentials, bootWritesSettings, configWritesSettled, createSessionStore, forgetLocalSettings, persistSettingsNow, resolveSettings, type SessionState, isPlaceholderName } from "./store/store.js";
import { resolveCredentials } from "./store/credentials.js";
import { selectLocalMachineId, selectRemoteFeatures, type MachineRow } from "./store/context.js";
import { createController, type Controller } from "./store/controller.js";
import { createRelaySnapshotStore } from "./store/relaySnapshot.js";
import { bootConnect } from "./store/boot.js";
import { bootstrapPlatformThemes } from "./theme/platformBootstrap.js";
import { startI18nBootstrap } from "./i18n/bootstrap.js";
import { createWorkbenchHost, markWorkbenchStarting } from "./workbench/host.js";
import { clearWorkbenchProblem, reportWorkbenchProblem } from "./workbench/problems.js";
import { openSessionEditor } from "./workbench/panes.js";
import { closeWorkspacePage } from "./components/workspacePages/route.js";
import { createNotifier } from "./notifications/notifier.js";
import { noteTransportLine } from "./diagnostics/clientLog.js";
import { setFileDecorations, worktreeFileDecorations } from "./workbench/fileDecorations.js";
import { explorerRoots, explorerScope, type ExplorerScope } from "./workbench/roots.js";
import { buildChatListModel } from "./components/session-list.js";
import { inferredFoldersFor } from "./components/localFolders.js";
import { shownKeptFolders } from "./components/keptFolders.js";
import { automatedFilterOf } from "./store/automated.js";
// From `hostPlatform`, not from `fsProvider` which re-exports it: this is the boot path, and
// `fsProvider` statically imports VS Code's `uri`, `event` and `files` modules.
import { pathStylesOf, type MachinePathStyles } from "./workbench/hostPlatform.js";
import { createDaemonFileSystem, createDaemonFsClient } from "./fs/index.js";
import { installPluginHost } from "./plugins/hostInstall.js";
import { resolvePluginFrameLoader } from "./workbench/pluginFrameLoader.js";
import "./fonts.js";
import "./styles.css";

// First thing in the entry, so a rejection thrown by anything below is still reported. There was
// no listener for these at all: in a packaged Tauri build that is silence, not a console line.
installGlobalErrorReporting();

/**
 * The whole boot, in one async function, because a module-level `await` is not buildable here.
 *
 * It used to be a top-level `await`, which reads better and is why it was written that way. But
 * `vite.config.ts` names no `build.target`, so Vite's `'modules'` default applies and resolves to
 * `["es2020", "edge88", "firefox78", "chrome87", "safari14"]` - and top-level await landed in
 * Safari 15. `vite build` refuses the entry outright (`[vite:esbuild-transpile] Top-level await is
 * not available in the configured target environment`) rather than emit a chunk that would fail to
 * parse on an older engine, which is the failure it is protecting against.
 *
 * Raising the target was the other way out, and was rejected because it is a promise about
 * supported platforms rather than a build setting. On macOS the Tauri webview *is* the system
 * WebKit; `src-tauri/tauri.conf.json` declares no `bundle.macOS.minimumSystemVersion`, so Tauri's
 * own default (10.13) stands, and `build:web` is served by the relay to whatever browser asks. A
 * raised target turns this loud build error into a blank window on somebody's laptop.
 *
 * The **boot ordering** is untouched, which is the part the comments below specify: every statement
 * in here already ran in the continuation of that `await`, in exactly this sequence, so credentials
 * still resolve before `createSessionStore` and `bootConnect` still reads a filled `servers`.
 *
 * What does change is the *module's* completion: it now finishes evaluating as soon as `main`
 * reaches its first `await`, where a top-level `await` kept the module itself pending until the
 * boot finished. Nothing observes that here - the module exports nothing, only `index.html`'s
 * `<script type="module">` loads it, and no `load` handler or importer waits on it - but it is a
 * real difference, and an importer added later would see a module that resolves before the app has
 * booted. `entry-target.test.ts` keeps the entry and the declared baseline in step.
 */
/**
 * The `plugin.data.*` family's machine-side half, as a named function so it can be tested.
 *
 * Every reader here is the controller's own, so a plugin's git read travels the same path the git
 * panel's does — and that path resolves the machine from the *session's own store row* (`askVcs`),
 * which is what keeps a relay workspace from serving one machine's data over another's connection.
 * A plugin that names a session it cannot read never reaches these: the family refuses it first,
 * out of the caller's own scope.
 *
 * **Exported, and that is the point rather than tidiness.** An arrow that drops an argument still
 * satisfies its type — a function may declare fewer parameters than it is given — so a reader wired
 * as `(sessionId, target) => controller.readVcsDiff(sessionId, target)` compiles perfectly and
 * silently discards the byte budget the handler above computed, leaving every plugin diff read on
 * the daemon's 512 KiB default that the frame bridge refuses. Written inline in `main()` that class
 * of defect was untestable, which is how it got in; as a function, `main.test.ts` calls it.
 */
export function pluginDataReaders(controller: Pick<Controller,
  "readVcsSummary" | "readVcsDiff" | "readVcsRemote" | "readSessionHistory">) {
  return {
    readVcsSummary: (sessionId: string) => controller.readVcsSummary(sessionId),
    // Every argument forwarded, the budget included: see this function's doc comment.
    readVcsDiff: (sessionId: string, target: string, maxBytes: number) =>
      controller.readVcsDiff(sessionId, target, maxBytes),
    readVcsRemote: (sessionId: string) => controller.readVcsRemote(sessionId),
    readSessionHistory: (sessionId: string, before: string | undefined, maxBytes: number) =>
      controller.readSessionHistory(sessionId, before, maxBytes),
  };
}

/**
 * The `cadre-plugin-bridge.open` family's workbench half, as a named function so it can be tested.
 *
 * **Two calls, in this order**: set the target first, then open the tab — the tab is one per
 * session, so opening it first would show the previous diff for a frame. (The built-in git sections
 * that made the same pair of calls are gone; the `cadre.git-panel` plugin's section replaced them.)
 *
 * Deliberately **not** `components/openReview.ts`'s `openReview`, which does the same two things but
 * catches the failure and reports it into the workbench's own problem store. A plugin's click needs
 * the opposite: a failure has to reach the frame as a refusal, because a call that resolved while
 * nothing opened is a plugin reporting a click it did not honour. Same calls, propagated error.
 *
 * **The limit of that claim, stated rather than implied.** Propagating the error covers the failures
 * `openReviewEditor` actually throws. It does not cover the one it cannot report:
 * `registerReviewPane`'s `open` calls `editorService.openEditor` without the
 * `whenEditorPartVisible()` wait that `panes.tsx`'s `openSession` uses, and Monaco's service resolves
 * `undefined` without opening anything when the editor part is not yet visible
 * (`panes.tsx:1263-1268`). That is a property of the shared path, identical for the built-in git
 * rows, and it is pre-existing rather than introduced here. Recorded instead of fixed, because
 * changing when a Review tab opens would touch every caller of this path.
 *
 * Exported for `pluginDataReaders`' reason: an arrow that drops an argument still satisfies its
 * type, and this is the seam where a wordless mismatch between the bridge's handler and the
 * workbench's opener would be invisible.
 *
 * The two workbench calls arrive as arguments rather than being imported here, so a test can assert
 * **their order** — which is the property, and the one a copy silently loses. The default is the
 * real pair, lazily imported exactly as the built-in git section imports it.
 */
export function pluginOpeners(workbench?: {
  setReviewTarget: typeof setReviewTarget;
  openReviewEditor: (sessionId: string) => Promise<void>;
}) {
  const deps = workbench ?? {
    setReviewTarget,
    openReviewEditor: async (sessionId: string) => {
      const { openReviewEditor } = await import("./workbench/reviewPane.js");
      await openReviewEditor(sessionId);
    },
  };
  return {
    openReviewDiff: async (sessionId: string, target: string): Promise<void> => {
      deps.setReviewTarget(sessionId, { scope: { kind: "diff", target } });
      await deps.openReviewEditor(sessionId);
    },
  };
}

async function main(): Promise<void> {
  /*
   * Kicked off first and never awaited here: a plugin tab cannot open until a session exists and
   * a machine's roster says its plugin is enabled, which is many steps of this boot away, while
   * this is one local IPC round trip. `PluginFrameController` (`workbench/pluginPane.tsx`) is what
   * actually waits on it, and only once someone opens a plugin editor. See `pluginFrameLoader.ts`
   * for why a plugin frame must never be created before this settles in a packaged build.
   */
  void resolvePluginFrameLoader();

  /*
   * Config and credentials before the store, both of them.
   *
   * The desktop target keeps its accounts in `~/.cadre/accounts` and its config in `~/.cadre/gui`,
   * each an `invoke` away, while `createSessionStore` is synchronous - 433 call sites depend on that.
   * Awaiting here rather than hydrating afterwards is deliberate: `bootConnect` below reads `servers`
   * to choose the context to restore, so a store that filled in later would race it and restore the
   * wrong one - or nothing, and show a signed-out shell first.
   *
   * Neither failure reaches here. Both resolvers fall back to the `localStorage` copy and report the
   * reason, which `adoptCredentials` and `adoptConfig` log. A launch on the older copy beats a launch
   * that refuses to start.
   *
   * Config **before** credentials, because the credential migration's source is *wherever the
   * settings blob currently lives* - and after the first launch on this machine that is the config
   * document, not `localStorage`.
   *
   * This was the other way round, on the reasoning that config resolution clears the `localStorage`
   * blob the credential migration reads. It does not: `resolveSettings` only reads, and the clearing
   * happens at the end of boot. Getting it backwards produced a real defect in the mixed case -
   * credentials on `localStorage` because the sidecar is missing, config on the machine because the
   * direct IPC works. The accounts moved into `gui/settings.json`, `localStorage` was cleared, and
   * the *next* launch asked `readPersistedServers()` - an empty `localStorage` - for them. Empty
   * `servers` then overrode the document's own copy (`if (options.servers)` is true for `[]`), so
   * the user came up signed out with the keys stranded in a file nobody read. Raised by an
   * independent review.
   *
   * Reading settings first makes the migration source correct in every case, because it is by
   * construction the settings this launch is actually using.
   */
  const resolvedSettings = await resolveSettings(platform.config);
  const resolvedCredentials = await resolveCredentials(platform.credentials, resolvedSettings.settings.servers);
  const store = createSessionStore({
    /*
     * `adoptCredentials` **first**, and the order of these two properties is load-bearing rather
     * than stylistic - object literal properties evaluate top to bottom.
     *
     * `adoptCredentials` sets the flag `currentSettings` reads to redact `servers`;
     * `adoptConfig` sets the one `saveSettings` reads to route writes at the config document. In the
     * other order there is a window in which writes go to the machine while redaction is still off,
     * so any `saveSettings` landing in it would copy the device secret key and the `usk` into
     * `~/.cadre/gui/settings.json`. Nothing runs between them today; sequencing them this way means
     * nothing added between them later can reopen it either.
     */
    servers: adoptCredentials(resolvedCredentials),
    settings: adoptConfig(resolvedSettings, platform.config),
    /*
     * Only when the machine store actually answered.
     *
     * `platform.credentials.external` is "is there an IPC bridge", which a packaged window has even when
     * the bundled `cadre` binary is missing. Handing the store over on that alone meant a sign-out
     * deleted the `localStorage` row - the only copy, since the migration had failed - and then failed to
     * reach the machine. Raised by an independent review.
     */
    credentials: resolvedCredentials.external ? platform.credentials : undefined,
  });
  /*
   * The migration is only finished once the old copy is gone, for credentials and for config alike.
   *
   * `persistSettingsNow` is what writes the first *external* settings document, and it goes through
   * `currentSettings` - so `servers` is already redacted by the time anything lands in
   * `~/.cadre/gui/settings.json`. That ordering is the reason `resolveSettings` reads but never
   * writes: a migration that wrote its own copy would have put the device secret key and the `usk`
   * into the config file, which is exactly what moving them to `~/.cadre/accounts` was for.
   *
   * Then, and only then, the `localStorage` blob goes. Clearing it before the write could lose the
   * config outright if the write failed.
   */
  /*
   * Only when there is actually a migration to finish. Writing on **every** launch turned two open
   * windows from ordinary last-writer-wins into "whichever started later silently reverts the
   * other", from a snapshot it had just read, with no user change involved.
   */
  if (bootWritesSettings(resolvedCredentials, resolvedSettings)) persistSettingsNow(store);
  /*
   * And the clearing waits for that write to *land*. `saveSettings` is synchronous and only queues
   * the write, so clearing on the next line meant a rejected `invoke` - or a process that exited
   * first - left no copy anywhere, which is the one failure a migration must not have.
   */
  if (resolvedSettings.migrated && (await configWritesSettled())) forgetLocalSettings();
  const engine = createEngine();
  /**
   * `onProblem` is the surface for the failures that have **no session to render on**: a project or
   * worktree command that never left, and the daemon's own VCS refusals, which arrive on the
   * pseudo-session `"vcs"` that no panel, roster row or transcript is watching. `WorkbenchProblems`
   * already draws a dismissable card over the parts for exactly this shape of failure, and it renders
   * from module state rather than from the store - so it is reachable from the store layer through a
   * plain callback and needs no provider.
   */
  /*
    The person's display name, from the OS login, while this install still has only the name it made
    up for itself. Never over a name somebody chose, and never blocking startup: the answer arrives
    when it arrives, and `setName` persists it and updates what the local daemon is told.
  */
  void platform.localDaemon?.paths().then((paths) => {
    const state = store.getState();
    if (typeof paths.osUser === "string" && isPlaceholderName(state.name, state.userId)) state.setName(paths.osUser);
  }).catch(() => undefined);
  const controller = createController(store, engine, {
    // The desktop host holds the loopback token in `daemon.lock`; a browser tab has no local daemon
    // and no way to read it (#746).
    loopbackToken: loopbackTokenSource(platform.localDaemon),
    onProblem: (what, detail) => { reportWorkbenchProblem(what, detail); },
    // A problem is keyed by its `what`, which is also how it is taken back down: nothing here
    // expires on its own, so the recovery has to say so.
    onProblemResolved: (what) => { clearWorkbenchProblem(what); },
    /**
     * The key-grant and machine-access fetch failures, in the console — **diagnosis, not a notice**.
     *
     * The seam existed and no production caller ever attached to it (#439), so every one of these
     * failures reached exactly nobody: a relay whose `GET /machines/access` was failing left no
     * badges, no line, and nothing anywhere to say it had happened. That silence is what made a
     * *failed* fetch indistinguishable from one that had not run yet.
     *
     * Deliberately not `onProblem`. These are not things the reader can act on one by one, and the
     * card they would fill is the surface for a command that never left. The states a user has to
     * meet are on the surfaces themselves — a locked settings page says so, and offers a retry.
     * This is for the person reading a log afterwards, asking why.
     */
    onKeyAccessLog: (line) => { console.warn(`[cadre] ${line}`); },
    // The relay transport's telemetry: kept for the diagnostics bundle, and the few kinds a user is
    // owed an explanation for become a workbench problem (`diagnostics/clientLog.ts`, #750).
    onRelayLog: (line) => { noteTransportLine(line); },
    /*
     * Where a relay context's roster and conversations are remembered, so an outage can still show
     * them (`store/relaySnapshot.ts`).
     *
     * Over `platform.config` - the same seam the settings and the themes go through, so the desktop
     * writes files under `~/.cadre/gui/` and a browser tab falls back to `localStorage`. The
     * transcript half is skipped where that store is not `external`, because a tab's whole quota is
     * about the size of one long conversation.
     */
    snapshots: createRelaySnapshotStore(platform.config),
  });

  /** One daemon-backed filesystem per machine, shared by the workbench and read-only plugins. */
  const fsClient = createDaemonFsClient(engine);
  const machineFileSystems = new Map<string, ReturnType<typeof createDaemonFileSystem>>();
  const machineFileSystem = (machineId: string) => {
    const key = machineId.toLowerCase();
    let fs = machineFileSystems.get(key);
    if (!fs) {
      fs = createDaemonFileSystem(fsClient, machineId);
      machineFileSystems.set(key, fs);
    }
    return fs;
  };

  /**
   * The one seam a sandboxed plugin frame reaches the app through, installed for the page.
   *
   * Here rather than anywhere under `workbench/` because that tree may not import the store, and
   * here rather than in a React provider because there is exactly one of it and it outlives every
   * mount: `retryWorkbench` below remounts the whole tree, and a runtime that went with it would
   * take every open plugin tab's authority with it. `plugins/hostInstall.ts` holds the whole of
   * what it does -- the role rule, the two clients, the download -- so this stays one call.
   *
   * The disposer is deliberately dropped. See that module's header: the engine, the store and the
   * controller beside it have no teardown either, and `pagehide` is not one.
   */
  installPluginHost({
    engine,
    store,
    sendInput: (sessionId, text, pluginOrigin) => controller.sendInput(sessionId, text, undefined, pluginOrigin),
    fileSystemFor: machineFileSystem,
    makeDir: (machineId, path) => controller.makeDir(machineId, path),
    writeFile: (machineId, path, bytes, opts) => controller.writeFile(machineId, path, bytes, opts),
    data: pluginDataReaders(controller),
    open: {
      ...pluginOpeners(),
      // `cadre-plugin-bridge.open` with a `contributionId`: the plugin's own panel view, through the
      // same resolver every other entry point opens a plugin with (`openPanelViewForFrame`).
      openPanelView: (identity, contributionId, input) => openPanelViewForFrame({ store }, identity, contributionId, input),
      // `cadre-plugin-bridge.openExternal`, after the host's own dialog showed the address: the
      // platform's browser hop, the one Markdown links and the About page use.
      openExternal: (url) => platform.openExternal(url),
    },
    chooseGodotDirectory: (identity, signal) => chooseGodotPlayDirectory({ store, controller }, identity, signal),
    async chooseSyncFolder(identity, flow, environment, signal) {
      if (!identity.machineId || identity.contextId !== "local" || store.getState().active.contextId !== "local") throw new Error("请切回本机工作区。");
      const current = () => !signal.aborted && store.getState().active.contextId === identity.contextId;
      const path = await choosePluginTarget({ link: "project", pluginTitle: "Gear Zero Sync", options: [],
        contextId: identity.contextId, directory: { machineId: identity.machineId, initialPath: identity.workspacePath } }, signal);
      if (!path || !current()) return;
      const state = store.getState();
      const outcome = await addFolder({ machineId: identity.machineId, path },
        { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId }, controller, async () => false);
      if (outcome.kind === "cancelled") throw new Error("此目录已属于其他项目。");
      if (!current()) return;
      const folder = outcome.kind === "added" ? outcome.path : path;
      const target = { ...identity, workspacePath: folder, sessionId: undefined };
      const project = syncFolderProject(folder, path);
      focusSyncEnvironment(target, environment);
      const request = focusSyncProject(target, project, flow);
      let opened;
      try { opened = await openPlugin({ store }, { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor", title: "Gear Zero Sync" },
        { machineId: identity.machineId, workspacePath: folder }, { contextId: identity.contextId, stillWanted: current }); }
      finally { if (opened !== "opened") clearSyncFocus(target, request); }
      if (opened !== "opened" && current()) throw new Error("请从项目列表打开 Gear Zero Sync。");
    },
    helpProjectRoots: (identity) => [...store.getState().projects.values()].filter(p => p.machineId === identity.machineId).map(p => p.path),
    async openHelpProject(identity, path, environment) {
      if (store.getState().active.contextId !== "local") throw new Error("请切回本机工作区。");
      const state = store.getState();
      const outcome = await addFolder({ machineId: identity.machineId, path },
        { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId }, controller, async () => false);
      if (outcome.kind === "cancelled") throw new Error("此目录已属于其他项目。");
      if (outcome.kind === "added" && outcome.path !== path) throw new Error("导入目录没有注册为独立项目。");
      if (store.getState().active.contextId !== "local") throw new Error("项目已导入，请切回本机工作区打开。");
      focusSyncEnvironment({ ...identity, pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.delivery", workspacePath: path, sessionId: undefined }, environment);
      const opened = await openPlugin({ store }, { pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.delivery", title: "接单交付" },
        { machineId: identity.machineId, workspacePath: path }, { contextId: identity.contextId });
      if (opened !== "opened") throw new Error("项目已导入，请从项目列表打开接单交付。");
    },
    async openHelpLobby(identity, environment) {
      const target = { ...identity, pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", workspacePath: undefined, sessionId: undefined };
      focusSyncEnvironment(target, environment);
      const opened = await openPlugin({ store }, { pluginId: target.pluginId, contributionId: target.contributionId, title: "接单助手" },
        { machineId: identity.machineId }, { contextId: identity.contextId });
      if (opened !== "opened") throw new Error("请从插件商店打开接单助手。");
    },
  });

  // Built-ins apply immediately; user themes merge in once disk read resolves.
  bootstrapPlatformThemes(store, platform);
  // Beside the theme bootstrap because it is the same kind of thing: a stored preference that has
  // to be resolved against the host and re-resolved when it changes.
  startI18nBootstrap(store);

  /*
    Desktop notifications for the moments a session needs the person (`notifications/notifier.ts`).
    Started once, beside the controller, for the same reason the plugin host is: it outlives every
    mount, and a remount must neither drop a click nor post everything twice.

    A click lands where a chat-list press does: the workspace page goes, the session opens, its tab
    is focused. A session in another workspace switches to it first.
  */
  if (platform.notifications !== undefined) {
    // Only the newest click is followed: a slow workspace switch must not land an earlier click's
    // session in whatever workspace the reader has moved to since.
    let navigation = 0;
    createNotifier({
      store,
      engine,
      sink: platform.notifications,
      navigate: ({ contextId, sessionId }) => {
        const mine = ++navigation;
        // Posted while remote workspaces were on, clicked after they went off: the server it names is
        // no longer a place this window goes, so the click does nothing rather than a round trip.
        if (contextId !== "local" && !selectRemoteFeatures(store.getState(), platform)) return;
        void (async () => {
          if (store.getState().active.contextId !== contextId) await controller.switchContext({ contextId });
          if (mine !== navigation || store.getState().active.contextId !== contextId) return;
          closeWorkspacePage();
          controller.openSession(sessionId);
          await openSessionEditor(sessionId);
        })().catch((error: unknown) => {
          reportWorkbenchProblem("Could not open the session", error);
        });
      },
    });
  }

  /**
   * The store narrowed to the project the window is on, memoized on the state
   * object it was derived from.
   *
   * Two callers read it per store notification (the folder list and the worktree
   * action set), and `store.subscribe` fires for every transcript line, so the
   * chat-list model is built once per state rather than once per reader. Zustand
   * publishes a fresh state object per update, which is what makes identity a
   * sound cache key.
   */
  let scopeFor: SessionState | undefined;
  let scopeCache: ExplorerScope = { projects: [], sessions: [] };

  function currentScope(s: SessionState): ExplorerScope {
    if (scopeFor === s) return scopeCache;
    scopeFor = s;
    scopeCache = explorerScope(
      buildChatListModel({
        machines: [...s.machines.values()],
        sessions: [...s.sessions.values()],
        projects: [...s.projects.values()],
        transcripts: s.transcripts,
        liveEventAt: s.liveEventAt,
        activeKey: s.activeProjectKey,
        org: s.org,
        workspaceId: s.active.workspaceId,
        // Same rule as `useChatListModel`, and it has to be: the whole point of scoping the
        // workbench through this model is that the tree and the chat list agree about which project
        // the window is on, and two different entry lists is exactly that disagreement.
        contextKind: s.contexts.get(s.active.contextId)?.kind === "relay" ? "relay" : "local",
        inferredFolders: inferredFoldersFor(shownKeptFolders(s)),
        // The sidebar's filter too (#977), for the reason `contextKind` gives above.
        automated: automatedFilterOf(s),
        // And the local project names, for the same reason: the entry a scope resolves to must be the
        // one the chat list drew, name and all.
        localProjectNames: s.localProjectNames,
      }),
    );
    return scopeCache;
  }

  /**
   * What the workbench reconciles against.
   *
   * The workspace roots come from **the selected project's worktrees**
   * (`workbench/roots.ts`), not from session cwds - a folder list that appears and
   * disappears with agent activity is not one anything can be resolved against, and
   * one holding every registered project is not the scope the rest of the window is
   * on. Sessions are handed over twice, for two different jobs: `scope.sessions`
   * (the selected entry's) can contribute a root when no project claims their
   * directory, while **every** session cwd is registered with the `cadre://`
   * provider so a file opened from a chat in an unselected project still reads
   * rather than failing as `NoPermissions`.
   */
  /**
   * How each machine in the active context spells its paths, from the roster (`MachineInfo.pathStyle`).
   *
   * Never captured by a caller: the local daemon's row is *upgraded in place* when
   * `daemon.info.result` lands (see `controller.ts`), and a lookup held across that would go on
   * answering "this machine has not said" for the whole life of the page - the state the client used
   * to guess its way out of (#33).
   *
   * Memoized on the roster's identity for the same reason `currentScope` is: one of its callers is
   * the file-decoration publisher, which runs on every store notification and therefore on every
   * streamed transcript line. Zustand hands out a fresh Map per update, so identity is a sound key.
   */
  let pathStylesFor: ReadonlyMap<string, MachineRow> | undefined;
  let pathStylesCache: MachinePathStyles = () => undefined;

  function machinePathStyles(): MachinePathStyles {
    const machines = store.getState().machines;
    if (pathStylesFor !== machines) {
      pathStylesFor = machines;
      pathStylesCache = pathStylesOf(machines);
    }
    return pathStylesCache;
  }

  function workspaceSnapshot() {
    const s = store.getState();
    const sessions = [...s.sessions.values()].map((x) => ({
      sessionId: x.sessionId,
      cwd: x.cwd,
      machineId: x.machineId,
    }));
    const scope = currentScope(s);
    return {
      roots: explorerRoots({
        projects: scope.projects,
        worktrees: s.worktrees,
        sessions: scope.sessions,
        machineNames: new Map([...s.machines].map(([id, machine]) => [id, machine.name])),
        pathStyles: machinePathStyles(),
      }),
      sessions,
      // `?? "local"` here and nowhere else: this is an *address* for the filesystem seam, where
      // cadred's own default is the right thing to fall back to. The authorship rule in
      // `SessionPanel` takes the bare `undefined` instead, because a default that matches a session
      // is a guess about who typed it.
      localMachineId: selectLocalMachineId(s) ?? "local",
    };
  }

  /**
   * The workbench, off the boot path.
   *
   * `services.ts` is the door to `@codingame/monaco-vscode-api`, and `initWorkbench` starts a
   * cascade of dynamic imports the moment it is called. Held statically and called before
   * `createRoot().render()`, that cascade was competing with React's first render for the CPU and
   * saturating the connection with module preloads before the window had drawn anything - and on a
   * slow machine that is the whole difference between an app that appears and one that hangs.
   *
   * `createWorkbenchHost()` deliberately stays synchronous above: it is plain DOM, VS Code appends
   * its overlays to the element it builds, and React must mount *inside* it - so the element has to
   * exist before either of them runs. Only the service graph is deferred, not the layout.
   */
  const workbench = import("./workbench/services.js");

  /**
   * Which open files are dirty, from the status the daemon already sends.
   *
   * Scoped through `currentScope` like the roots, so a badge cannot appear for a checkout this
   * window is not showing. The status itself is per worktree (`worktreeFiles`) and relative to that
   * worktree's root - `worktreeFileDecorations` is where the two are joined. There is no file tree
   * any more; these land on editor tabs.
   */
  function publishFileDecorations(): void {
    const s = store.getState();
    const pathStyles = machinePathStyles();
    setFileDecorations(
      worktreeFileDecorations({
        projects: currentScope(s).projects,
        worktrees: s.worktrees,
        worktreeFiles: s.worktreeFiles,
        pathStyles,
      }),
      pathStyles,
    );
  }

  /**
   * Every file the workbench shows comes down the daemon connection (D1) - including this machine's.
   *
   * One client for the page, subscribed to the engine once, so it survives a transport swap
   * (local -> relay) without re-registering; one seam per machine on top of it, cached by
   * `services.ts`. There is no Tauri filesystem left to fall back to, which is the point: the
   * capability in `src-tauri/capabilities/default.json` no longer grants the webview the disk.
   */
  /**
   * The `.monaco-workbench` host, built **imperatively before React**.
   *
   * This ordering is the whole point of the cutover's initialization design:
   * `initialize()` needs a real element, VS Code appends its overlays to it, and
   * React must not own it. Building it from an effect would be circular (the node
   * does not exist until React commits) and would make StrictMode's double-invoke
   * a correctness bug rather than a nuisance. `#root` from index.html is adopted
   * and moved inside, so React mounts *within* the workbench element.
   */
  const host = createWorkbenchHost();

  /**
   * Everything that has to be told to `services.ts`, in the order it used to run at module scope,
   * and **resolved only once the workbench is up**.
   *
   * Registering the seams inside the same continuation as `initWorkbench` is what keeps the
   * ordering: the workspace source and the filesystem factory were always set before
   * initialization, and initialization is the first thing that reads them. Awaiting the
   * initialization before resolving is what keeps the *next* ordering: everything else in this file
   * that needs the workbench chains off `workbenchReady`, not off the bare import, so nothing calls
   * a service while `initialize()` is still in flight.
   */
  let workbenchReady = startWorkbench();

  function startWorkbench(): Promise<Awaited<typeof workbench>> {
    const attempt = workbench.then(async (services) => {
      // Not an effect: StrictMode double-invokes effects and Vite HMR re-runs them, and VS Code can
      // only be initialized once per page.
      services.setWorkspaceSource(workspaceSnapshot);
      // Read through on every call, not captured: a roster row can arrive (or be upgraded) long
      // after the workbench started, and the provider must pick that up without re-registering.
      services.setWorkbenchPathStyles((machineId) => machinePathStyles()(machineId));
      services.setWorkbenchFileSystems(machineFileSystem);
      await services.initWorkbench(host);
      return services;
    });
    /**
     * Announced **before React mounts**, and this line is the whole reason the window has a chat list.
     *
     * `initWorkbench` sets the "there is a workbench" flag before its first await, so while it was
     * called at module scope every React effect that gates on it was guaranteed a yes. Deferring the
     * import above put a network fetch in front of that call, so the effects now run first and see no.
     * They do not run again - `WorkbenchPart`'s is keyed on the part name - so the sidebar and the
     * editor stayed empty for the life of the page: the app drew its own chrome over two blank
     * rectangles, with no conversations in it and nothing thrown anywhere.
     *
     * Publishing the attempt is what lets those surfaces wait for the start instead of concluding
     * there will never be one (`useWorkbenchStarted`). It happens here rather than at the call site so
     * a retry re-publishes too.
     */
    markWorkbenchStarting(attempt);
    /**
     * Said out loud, with a way out.
     *
     * This is the failure with no other surface at all. `initWorkbench` marks the workbench started
     * before its first await, so the rail and the pane bridge believe there is a workbench; every
     * consumer of `workbenchReady()` rejects; both parts stay empty and no session tab can open. What
     * a user saw was the connection bar and the rail over **two blank rectangles** and one console
     * line they could not reach. Now they get the reason, a retry (`initWorkbench` drops its cached
     * rejection and resumes from the steps that did succeed) and a reload for the case a retry cannot
     * fix - a failed dynamic import, which the module map remembers.
     *
     * The rejection is still observed by every other consumer of `workbenchReady`, which each handle
     * their own.
     */
    attempt.catch((error: unknown) => {
      reportWorkbenchProblem("The editor could not start", error, {
        sticky: true,
        offerReload: true,
        retry: retryWorkbench,
      });
    });
    return attempt;
  }

  /**
   * Try the whole start again, then **remount the React tree**.
   *
   * The remount is not belt and braces: `WorkbenchPart`'s attach effect is keyed on the part name and
   * has already run and swallowed its rejection, so a workbench that comes up on the second attempt
   * would still have nothing attached to it - the retry would fix the services and leave the same two
   * blank rectangles on screen, which is indistinguishable from doing nothing. Bumping the key
   * remounts `App`, so every part, portal and pane effect runs again against a live workbench. The
   * store, the engine and the workbench itself all live outside React and are untouched.
   *
   * Only ever reached from the retry button after a fatal start, so the cost of a remount is not a
   * consideration - there is nothing on screen to lose.
   */
  function retryWorkbench(): void {
    workbenchReady = startWorkbench();
    void workbenchReady.then((services) => {
      appGeneration += 1;
      renderApp();
      // The folder list is reconciled by the store subscription below, which only fires on a store
      // change - and a retry is not one. Recompute from what the workspace actually holds.
      syncedRoots = undefined;
      return services.syncWorkspaceRoots();
    }).catch(() => {
      // Already reported by `startWorkbench`, and the card is back with the new reason.
    });
  }

  /**
   * Keep the workspace's roots in step with the registered projects, their
   * worktrees, and any session running outside all of them.
   *
   * The workspace *identity* is a constant (see `WORKSPACE_CONFIG_URI`), so this
   * never touches the storage scope the editor layout restores from - only the
   * folder list inside it.
   *
   * The signature covers the **labels** as well as the paths: a worktree list
   * arriving after its project turns `cadre` into `cadre (main)` at the same URI,
   * and a signature made of paths alone would call that "no change" and leave the
   * stale name on the folder forever.
   */
  function rootSignature(): string {
    const { roots, sessions } = workspaceSnapshot();
    const readable = [...new Set(sessions.filter((s) => s.cwd).map((s) => `${s.machineId}|${s.cwd}`))].sort();
    const shown = roots.map((root) => `${root.machineId}|${root.path}|${root.label}`);
    return [...shown, "--", ...readable].join("\n");
  }

  /**
   * The state the workspace is known to reflect, and whether a reconciliation is in
   * flight.
   *
   * Two guards, for two different reasons. The **signature** keeps this off the hot
   * path: `store.subscribe` fires for every transcript line, and reconciling reads
   * the filesystem seam and rewrites the workspace configuration. The **in-flight**
   * flag stops a burst of notifications during one reconciliation from queueing a
   * sync each.
   *
   * The signature is recorded only when the sync reports success. A failed one
   * leaves the workspace half-reconciled - add, remove and relabel are separate
   * calls - and remembering it as applied would make that state permanent; leaving
   * it unrecorded means the next store change recomputes the diff against what the
   * workspace actually holds and finishes the job.
   */
  let syncedRoots: string | undefined;
  let syncingRoots = false;
  store.subscribe(() => {
    // Unconditionally, before the guard: it is a plain publish with no service call behind it, it
    // diffs itself and stays silent when nothing changed, and the roots signature would not notice a
    // file's status changing inside an unchanged root - which is exactly when a badge has to appear.
    publishFileDecorations();
    if (syncingRoots) return;
    const signature = rootSignature();
    if (signature === syncedRoots) return;
    syncingRoots = true;
    // The workbench may still be starting; awaiting it here rather than gating the subscription
    // keeps the very first root set from being dropped on the floor. `catch` is not optional: a
    // failed start that left `syncingRoots` true would stop the roots updating for good.
    void workbenchReady
      .then((services) => services.syncWorkspaceRoots())
      .catch(() => false)
      .then((ok) => {
        syncingRoots = false;
        if (ok) syncedRoots = signature;
      });
  });

  // D9: outside React on purpose. StrictMode double-invokes effects, and switchContext starts with
  // `await disconnectEngine()`, so an AppShell effect would race connect against disconnect. Runs
  // after the workbench session source is registered, so a session that opens immediately after the
  // boot connect already has somewhere to resolve its URIs from.
  void bootConnect(store, controller, platform);

  const root = createRoot(host.root);

  /** Bumped by {@link retryWorkbench}; the only thing that ever remounts `App`. */
  let appGeneration = 0;

  function renderApp(): void {
    root.render(
      <React.StrictMode>
        {/*
          Outermost, and outside the providers on purpose: a throw from a provider's own render is
          exactly the failure that would otherwise blank the window, and a boundary inside them could
          not catch it. `offerReload` because at this level there is nothing left to retry into.
        */}
        <ErrorBoundary label="the app" offerReload>
          <PlatformProvider value={platform}>
            <AppProvider value={{ store, controller }}>
              {/*
                One probe loop for the app, mounted at the entry rather than inside a component so no
                surface can start a second one (bundled-daemon 7.2). `platform.localDaemon` is `null` on
                the web build, which makes the whole thing inert.
              */}
              {/*
                `autoStart` is set here and nowhere else (2026-09-06 D1): this is the one mount that
                is a real app in front of a real person, so it is the only one entitled to spawn a
                process. Tests and the scenario page share the provider and must not.
              */}
              <LocalDaemonProvider
                daemon={platform.localDaemon}
                autoStart
                autoRestart
                onRunning={() => void controller.connect()}
              >
                <App key={appGeneration} />
              </LocalDaemonProvider>
            </AppProvider>
          </PlatformProvider>
        </ErrorBoundary>
      </React.StrictMode>,
    );
  }

  renderApp();
}

/*
 * Started, not awaited - and deliberately not caught here.
 *
 * A rejection lands on the `unhandledrejection` listener that `installGlobalErrorReporting` put in
 * place above, which is where a top-level `await`'s rejection would have been reported too. Catching
 * it here would only move the same line to a different handler, and would need its own way of saying
 * "the app did not start" that `ErrorBoundary`'s already says.
 */
void main();
