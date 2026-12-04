import { installBlenderSaveCardsFixture } from "./blenderSaveCardsFixture.js";
import { installGameAssetsFixture } from "./gameAssetsFixture.js";
import { installToolboxFixture } from "./toolboxFixture.js";
import { installTripoFixture } from "./tripoFixture.js";
import { installGamePreviewFixture } from "./gamePreviewFixture.js";
import { installPhoneCheckFixture } from "./phoneCheckFixture.js";
import { installGameDesignFixture } from "./gameDesignFixture.js";
import { requirePluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";
import { pluginAnchorState } from "../plugins/hostInstall.js";
import { pluginBridgeOpenRegistration } from "../plugins/pluginBridgeOpen.js";
import { openPanelViewForFrame } from "../components/openPlugin.js";
import { pluginExtensionRegistration } from "../plugins/pluginExtensions.js";
import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { Suspense, lazy, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  b64,
  b64decode,
  boxSeal,
  convertPublicKey,
  convertSecretKey,
  generateSigningKeyPair,
  generateSymmetricKey,
  secretboxSeal,
} from "@cadre/crypto";
import type { ArchiveContentsResponse, EnvironmentIssueMsg, MachineModel, MachineModelDefault, MachineModelHarvest, MachineModelVersion, MachinePluginStateMsg, MachineProvider, MachineProviderVersion, OrgTree, PluginCatalogEntryMsg, PluginScopeLevelMsg, OrgWorkspaceNode, ProjectInfo, SessionSummary, SessionSearchHitMsg, SlashCommand, VcsIsolation, Vendor, WorkspaceRole, WorktreeInfo, WorktreeState } from "@cadre/protocol";
import type { StoreApi } from "zustand/vanilla";
import type { ClientCommandMsg } from "@cadre/protocol";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import type { SessionEventMsg, SessionRoundSummaryMsg } from "@cadre/protocol";
import type { ConnectionState, LayoutMode, SessionState } from "../store/store.js";
import type { JoinedServer } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { PlatformProvider } from "../platform/context.js";
import {
  resetWorkbenchFileSystems, setWorkbenchFileSystems, setWorkbenchPathStyles, syncWorkspaceRoots,
} from "../workbench/services.js";
import { isWorkbenchStarted } from "../workbench/host.js";
import { applyWorkbenchTheme, watchWorkbenchTheme } from "../workbench/theme.js";
import type { Platform } from "../platform/types.js";
import { BUILD_VERSION } from "../platform/buildVersion.js";
import type { RoutableSession } from "../workbench/services.js";
import { explorerRoots, explorerScope, type WorkspaceRootSpec } from "../workbench/roots.js";
import { ORG_PROJECT_PREFIX, buildChatListModel, type ProjectEntry } from "../components/session-list.js";
import { inferredFoldersFor } from "../components/localFolders.js";
import { shownKeptFolders } from "../components/keptFolders.js";
import { setFileDecorations, worktreeFileDecorations } from "../workbench/fileDecorations.js";
import { pathStylesOf } from "../workbench/hostPlatform.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { machinePlugins, setMachinePlugins as mirrorMachinePlugins } from "../workbench/pluginRegistry.js";
import { setPluginFrameLoaderForTest, type PluginFrameLoaderState } from "../workbench/pluginFrameLoader.js";
import { installAssetStudioFixture } from "./assetStudioFixture.js";
import { installSpotEvidenceFixture } from "./spotEvidenceFixture.js";
import { installPluginDataFixture } from "./pluginDataFixture.js";
import { installUiStudioFixture } from "./uiStudioFixture.js";
import { installGodotPlayFixture } from "./godotPlayFixture.js";
import { installPerforceFixture } from "./perforceFixture.js";
import { installGameExportFixture } from "./gameExportFixture.js";
import { installGearZeroSyncFixture } from "./gearZeroSyncFixture.js";
import { BUILTIN_PROVIDER_ROSTER, BUNDLED_PLUGIN_ROSTER } from "./pluginRoster.js";
import { PANEL_FIXTURE_PLUGIN_ID, panelFixture } from "./pluginPanelFixture.js";
import { createRegistryClient } from "../plugins/registryClient.js";
import { pluginDataRegistration, type PluginDataDeps } from "../plugins/pluginDataBridge.js";
import type { PluginBridgeCallRequest } from "../workbench/pluginBridge.js";
import { installGameLibraryFixture } from "./gameLibraryFixture.js";
import { installGameIdeasFixture } from "./gameIdeasFixture.js";
import { installGearZeroAssetsFixture } from "./gearZeroAssetsFixture.js";
import { installThreeDPreviewerFixture, threeDPreviewerFixtureFiles } from "./threeDPreviewerFixture.js";
import { ArchivedSessionView } from "../components/ArchivedSessionView.js";
import { ForkSessionDialog } from "../components/ForkSessionDialog.js";
import { ForkDraftPanel } from "../components/branch/ForkDraftPanel.js";
import { LocalHomePage } from "../components/workspacePages/LocalHomePage.js";
import { QuickSetupHost } from "../components/setup/QuickSetupHost.js";
import type { QuickSetupTarget } from "../store/quickSetup.js";
import { MachineSettingsPage } from "../components/workspacePages/MachineSettingsPage.js";
import { PluginStorePage } from "../components/workspacePages/PluginStorePage.js";
import type { MachineSettingsRoute, MachineSettingsSection } from "../components/workspacePages/route.js";
import { ProvidersSection } from "../components/machine/ProvidersSection.js";
import { DetectedFoldersDialog } from "../components/machine/DetectedFoldersDialog.js";
import { MoveFolderConfirm } from "../components/MoveFolderConfirm.js";
import { ProjectEditPanel } from "../components/project/ProjectSettingsPage.js";
import { WorktreesSection } from "../components/project/WorktreesSection.js";
import { WorkspacePageHost } from "../components/workspacePages/WorkspacePageHost.js";
import { WorkspaceDialogHost } from "../components/workspacePages/WorkspaceDialogHost.js";
import { SidebarHead } from "../components/chrome/SidebarHead.js";
import { openImportProjects, openNewProject, openProjectSettings, type ProjectSettingsSection } from "../components/workspacePages/route.js";
import { WorktreeCreateDialog } from "../components/project/WorktreeCreateDialog.js";
import { WorktreeRemoveDialog } from "../components/project/WorktreeRemoveDialog.js";
import { IdleWorktreesDialog } from "../components/project/IdleWorktreesDialog.js";
import { AddFolderToProjectDialog } from "../components/project/AddFolderToProjectDialog.js";
import { useChatListModel } from "../components/use-chat-list.js";
import { MachinesSection } from "../components/workspace/MachinesSection.js";
import { WorkspaceSettingsPage } from "../components/workspacePages/WorkspaceSettingsPage.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { SignInDialog } from "../components/SignInDialog.js";
import {
  signInScenarioNodes,
  signInScenarioTitles,
  signInScenarioDescriptions,
  routedFetch,
  CADRE_VERSION,
  AutoClickText,
} from "./signin-scenarios.js";
import { installVirtualRelay, type VerifyRefusal } from "./virtual-relay.js";
import { PathPicker } from "../components/PathPicker.js";
import { BrowsePath } from "../components/BrowsePath.js";
import { REMOTE_FILES_ID } from "../plugins/remoteFileManager.js";
import { RecoveryCeremonyDialog } from "../components/RecoveryCeremonyDialog.js";
import { matchesPublicKey } from "../crypto/shamir.js";
import { RecoveryConfigPanel, type RecoveryDeviceOption } from "../components/RecoveryConfigPanel.js";
import { AccountSettings, type AccountSettingsProps } from "../components/settings/AccountSettings.js";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { CopyDiagnostics } from "../components/CopyDiagnostics.js";
import { buildDiagnostics } from "../diagnostics/bundle.js";
import { AppUpdateNotice } from "../components/AppUpdateNotice.js";
import type { InstallOutcome, UpdateProgress } from "../platform/appUpdate.js";
import { WorkbenchProblems } from "../workbench/WorkbenchProblems.js";
import { SETTINGS_WRITE_FAILED, credentialWriteFailed } from "../store/store.js";
import { McpPanel } from "../components/McpPanel.js";
import { SessionPanel } from "../components/SessionPanel.js";
import { MobileShell } from "../mobile/MobileShell.js";
import { SessionHeader } from "../components/SessionHeader.js";
import { BranchDialog } from "../components/branch/BranchDialog.js";
import { PresenceAvatars } from "../components/PresenceAvatars.js";
import { DraftPanel } from "../components/draft/DraftPanel.js";
import type { DraftChat } from "../store/drafts.js";
import {
  COMPOSER_CARD,
  COMPOSER_FIELD,
  COMPOSER_ICON_BUTTON,
  COMPOSER_SEND,
  COMPOSER_TOOLBAR,
} from "../components/composer-chrome.js";
import { PermissionsSection } from "../components/machine/PermissionsSection.js";
import { SettingsModal } from "../components/SettingsModal.js";
import { WhatsNewDialog } from "../changelog/WhatsNewDialog.js";
import { loadChangelog } from "../changelog/changelog.js";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";
import { MachineSettingsDialog } from "../components/machine/MachineSettingsDialog.js";
import { openMachineSettingsDialog } from "../components/machine/machineSettingsDialogStore.js";
import { WorkspaceRail } from "../components/WorkspaceRail.js";
import { ChatList } from "../components/ChatList.js";
import { ArchivedPage } from "../components/workspacePages/ArchivedPage.js";
import { DEFAULT_MACHINE_SESSION_VIEW, MAX_MACHINE_SESSION_PAGE_SIZE } from "../store/machineSessionView.js";
import { RelayOfflineBar } from "../components/RelayOfflineBar.js";
import { UserProfile } from "../components/UserProfile.js";
import { DiffSummary } from "../components/DiffSummary.js";
import { MarkdownContent } from "../components/markdown/Markdown.js";
import { MachineSwitcher } from "../components/MachineSwitcher.js";
import { WorkspaceNav } from "../components/WorkspaceNav.js";
import { DaemonStoppedNotice } from "../components/DaemonStoppedNotice.js";
import { StaleEngineNotice } from "../components/StaleEngineNotice.js";
import { AppProvider, useStoreApi } from "../react/context.js";
import { LocalDaemonContext, LocalDaemonProvider } from "../daemon/context.js";
import { INERT_LOCAL_DAEMON } from "../daemon/useLocalDaemon.js";
import type { DaemonBinding, DaemonStatus, LocalDaemon, MirrorSetting } from "../platform/localDaemon.js";
import { createEngine } from "../engine/engine.js";
import { LOCAL_MACHINE, createController } from "../store/controller.js";
import { DEFAULT_KEYBINDINGS, createSessionStore, settingsFromDocument } from "../store/store.js";
import { SESSION_SIDEBAR_DEFAULT_WIDTH } from "../store/sessionSidebar.js";
import { folderKey } from "../store/localProjects.js";
import { startThemeBootstrap } from "../theme/bootstrap.js";
import { DEFAULT_FONTS, type FontSelection } from "../theme/fonts.js";
import { startI18nBootstrap } from "../i18n/bootstrap.js";
import { t, type MessageKey } from "../i18n/index.js";
import { BUILTIN_THEMES } from "../theme/builtins/index.js";
import type { Theme } from "../theme/schema.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { Switch } from "../components/ui/switch.js";
import { MockSessionTransport, scenarioFolderVerdicts } from "./mock-transport.js";
import {
  EDITOR_CWD,
  EDITOR_FILE_PATH,
  EDITOR_FILE_SOURCE,
  EDITOR_MARKDOWN_IMAGE_PATH,
  EDITOR_MARKDOWN_PATH,
  EDITOR_MARKDOWN_SOURCE,
  MARKDOWN_DOCUMENT_IMAGES,
  MARKDOWN_DOCUMENT_PNG_B64,
  MARKDOWN_DOCUMENT_SOURCE,
  MARKDOWN_DOCUMENT_URI,
  MCP_ROSTER_SAMPLE,
  claudeSession,
  markdownTranscriptSample,
  inlineCodeTranscriptSample,
  chatImageFiles,
  chatImagesTranscript,
  CHAT_IMAGE_DENIED_PATH,
  machine,
  memoryFileSystem,
  dayAt,
  minutesAgo,
  longPromptTranscriptSample,
  deadSession,
  occupiedSession,
  mirrorTranscriptSample,
  multiHumanTranscriptSample,
  agentQuestionEvent,
  permissionRequestEvent,
  seedMachines,
  seedPresence,
  seedSession,
  seedTranscript,
  seedTurn,
  roundOutcomesTranscriptSample,
  roundsTranscriptSample,
  tallRoundsTranscriptSample,
  windowedRoundsTranscriptSample,
  machineryTranscript,
  transcriptSample,
  agentActivityTranscript,
  agentThinkingTranscript,
  agentStalledTranscript,
  backgroundTasksTranscript,
  toolRowsTranscript,
  toolThinkingTranscript,
  toolSummaryTranscript,
  summaryCardTranscript,
  subagentFanOutTranscript,
  type SeedTranscriptEvent,
  mentionTranscriptSample,
  foreignMentionTranscriptSample,
  filePathTranscriptSample,
  cjkLinkTranscriptSample,
  fileActionsTranscriptSample,
  FILE_ACTIONS_SCRIPT_PATH,
  CJK_LINK_DOC_PATH,
  CJK_LINK_GIF_PATH,
  CJK_LINK_IMAGE_PATH,
} from "./seed.js";
import { setNativeShellForScenarios } from "../components/transcript/fileActions.js";
import {
  CHAT_MEDIA_HUGE_PATH,
  CHAT_MEDIA_STALLED_PATH,
  chatMediaFiles,
  chatMediaTranscript,
} from "./chatMediaFixture.js";
import { chatImageRowFiles, chatImageRowTranscript } from "./chatImageRowFixture.js";
import { codexEditsTranscript, editsTranscript, scopedEditsTranscript } from "./editsFixture.js";
import { DEFAULT_SUMMARY_CARD_PREFS } from "../components/summary/summaryModel.js";

declare global {
  interface Window {
    /** Retry-button proof for the DaemonUnavailable scenarios; see `local-daemon-unreachable`. */
    __cadreConnectCalls?: number;
    /**
     * Append one transcript event to the open session, the way the wire would.
     *
     * For the specs that need the transcript to **grow while they watch it** — a live round, and the
     * question of whether the pane stays at the end of one. Appending a node to the scroll box cannot
     * pose that: the growth has to come through the store, through the converter and through the
     * window, or the test measures the scroll box rather than the product. Set by the
     * `session-rounds-windowed*` scenarios through `installStreamHook`.
     */
    __cadreStreamEvent?: (event: { kind: string; data: unknown }) => void;
    /** Release the deferred history index in the lazy-rounds loading scenario. */
    __cadreLoadRoundIndex?: () => void;
    __cadreLoadRoundDetails?: () => void;
    /** Proof that a start which reported `running` reconnected through the controller. */
    __cadreDaemonReconnects?: number;
    /** Every `cadre daemon <verb>` a daemon scenario's stub was asked to run. */
    __cadreDaemonCalls?: string[];
    /**
     * The nonce every `stop` carried, in order; `""` for one that named none.
     *
     * "`stop` was called" is *not* the claim D3 needs. `cadre daemon stop` is unrestricted when no
     * nonce is named (§7.5, right for a person in a terminal), so a stop the app sends without one
     * is a stop that has opted out of the gate - and it is indistinguishable, in the call list,
     * from the stop that is allowed. This records the argument so a test can tell them apart.
     *
     * **A list rather than the latest**, so an ungated stop cannot be hidden by a gated one issued
     * after it: the assertion is then "these are all the stops, and each named the boot" rather
     * than "the last one did". The type makes an omitted nonce inexpressible, so `""` covers only
     * the empty string it cannot exclude and a plain-JS caller that passes nothing.
     */
    /**
     * Every URL the scenario platform was asked to open externally, in order.
     *
     * The link gate needs this to be a *record* rather than a no-op: "the page did not navigate"
     * is satisfied by a handler that calls `preventDefault()` and then forwards nothing at all,
     * which is a link that silently does nothing - so the assertion that matters is which URL
     * reached the platform, and there is no other way to see it from outside the page.
     */
    __cadreOpenExternal?: string[];
    /** How many update downloads the #1477 scenarios have started. */
    __cadreUpdateInstalls?: number;
    /**
     * Every package install the Plugin Store put on the wire, as the JSON of its source, in order.
     *
     * A *record* rather than a working stub, for `__cadreOpenExternal`'s reason and one more: the
     * claim `plugin-store-install-dialog` needs is that a URL this page refuses **never reaches the
     * daemon**, and "nothing installed" is equally true of a send whose effect happened not to show.
     * The list is the only way to tell those apart from outside the page.
     */
    __cadrePluginInstalls?: string[];
    /** Workbench handle for e2e/workbench.spec.ts; see `WorkbenchBoot`. */
    __cadreWorkbench?: {
      panes: {
        /** `kind` defaults to the transcript, exactly as it does in the app. */
        openSession(sessionId: string, kind?: "chat" | "terminal" | "diff"): Promise<void>;
        closeSession(sessionId: string): Promise<void>;
        activeSessionId(): string | undefined;
        setSessionDirty(sessionId: string, dirty: boolean): void;
        isSessionDirty(sessionId: string): boolean;
      };
      mounted(): string[];
      /** The Explorer's roots, as `cadre://` URI strings. */
      roots(): Promise<string[]>;
      /** The Explorer's roots *with their labels* - the half a URI list cannot show. */
      folders(): Promise<{ uri: string; name: string }[]>;
      /**
       * Replace the snapshot the workbench reconciles roots against, then
       * reconcile. `setWorkspaceSource` is the production seam - `src/main.tsx`
       * feeds it from the store - so driving it here tests the real function
       * rather than a parallel one.
       *
       * Roots and sessions are separate arguments because they are separate
       * concerns: roots are what the Explorer *shows*, sessions are what the
       * `cadre://` provider may *read*, and a test has to be able to move one
       * without the other.
       */
      setWorkspace(next: {
        roots?: { machineId: string; path: string; label: string }[];
        sessions?: { sessionId: string; cwd: string; machineId: string }[];
      }): Promise<void>;
      openFile(path: string): Promise<void>;
      /**
       * Test hook: flip one plugin's enable bit on this scenario's machine, the way
       * `Controller.settlePlugins` would from a real `machine.plugins.result`. There is no daemon
       * here to answer a `machine.plugins.setEnabled`, and proving a live disable closes open tabs
       * needs a way to trigger one mid-session regardless.
       */
      setMachinePluginEnabled(pluginId: string, enabled: boolean): void;
      /**
       * Test hook: rewrite one contribution of one plugin on this scenario's machine, as a roster
       * from an updated package would report it -- merged over the old fields, written raw.
       */
      patchMachinePluginContribution(pluginId: string, contributionId: string, patch: Record<string, unknown>): void;
      /** Test hook: take this scenario's machine offline or bring it back, as a `machine.list` refresh would. */
      setMachineOnline(online: boolean): void;
      /** Test hook: the app-wide layer -- what the Plugin Store's Install/Uninstall records. */
      setPluginInstalled(pluginId: string, installed: boolean): void;
      /** Test hook: end one chat, as a `session.lifecycle` with `change: "ended"` would. */
      endSession(sessionId: string): void;
      /**
       * Test hook: force the answer `pluginFrameLoader.ts`'s `resolvePluginFrameLoader()` would
       * otherwise get by fetching the loader document -- so a spec can hand the pane a loader of
       * its own, or make the build look like one that ships no loader (`blocked`), without a dev
       * server that serves it. The loader is the one document the pane keys on; a package's own
       * frame document comes from the asset source (`scenarios/main.tsx`).
       */
      setPluginFrameLoader(state: PluginFrameLoaderState): void;
      /**
       * Test hook: switch the app's colour mode, exactly as the Appearance setting does.
       *
       * `theme/apply.ts` rewrites the resolved tokens on the document from this, which is the one
       * change a plugin frame cannot see for itself -- so this is how the theme-push contract is
       * exercised against a *running* frame rather than against a freshly-granted one.
       */
      setThemeMode(mode: "light" | "dark"): void;
      /**
       * Test hook: change the host UI language, as the Appearance setting does. It sets `lang` on
       * the document, which is both what a newly-granted frame reads and what pushes a change to a
       * running one.
       */
      setLocale(locale: "en" | "zh-CN"): void;
      /**
       * Switch the layout mode, which nothing in the GUI does any more.
       *
       * Settings → Appearance used to, and was the only place; withdrawing
       * workbench mode took that section with it. The mode itself is retained,
       * so a test that leaves buddy needs a route in, and this is it - see the
       * note on the handle above for why this one may be unreachable from the UI
       * when nothing else here is.
       */
      setLayoutMode(mode: "buddy" | "workbench"): void;
      /**
       * The store's `activeSessionId` - the conversation the window is about.
       *
       * Not `panes.activeSessionId()`, which reads the active *editor* and so answers nothing while
       * a subagent's tab is focused; the claim under test there is exactly that the store did not
       * move when the editor did (`subagentPane.tsx`).
       */
      activeSessionId(): string | undefined;
      /** The session as the store holds it, for a test that wants to emit a changed copy of it. */
      session(sessionId: string): SessionSummary | undefined;
      /**
       * Execute a registered command by id.
       *
       * The markdown toggle lives on the editor title bar, which is VS Code's own toolbar: its
       * button carries no stable test handle and is rendered by a menu contribution the DOM
       * exposes only as an anonymous `<a class="action-label codicon-*">`. Driving the command is
       * what the button does anyway, and it keeps the test about the toggle rather than about
       * which codicon VS Code picked.
       */
      runCommand(id: string, ...args: unknown[]): Promise<unknown>;
      back(): Promise<void>;
      forward(): Promise<void>;
      reopenClosed(): Promise<void>;
      closeActiveEditor(): Promise<void>;
      /** Await what `pagehide` fires and forgets; see `flushWorkbenchState`. */
      flush(): Promise<void>;
      /** The editor part's persisted memento, or undefined if it has not written one. */
      editorMemento(): Promise<string | undefined>;
      /**
       * Write the memento an **older build** could leave behind: Chats hidden.
       *
       * There is no route to this state on the current build - the view is
       * `canToggleVisibility: false`, so nothing in the UI or in
       * `IViewsService` can produce it - which is exactly why the repair in
       * `views.tsx` needs a way to be exercised. Writing the storage key
       * directly is writing what the old view menu wrote.
       */
      hideChatsInMemento(): Promise<void>;
      activeEditor(): Promise<{ typeId?: string; dirty: boolean; resource?: string } | undefined>;
      /**
       * Read or set the `.md` **text editor**'s scroll position.
       *
       * A handle rather than a DOM poke because Monaco's scroll lives on an internal scrollable
       * element with no stable selector, and because `setScrollTop` is what a real scroll produces
       * - assigning to a DOM node's `scrollTop` would move a container Monaco does not read.
       */
      markdownEditorScroll(top?: number): Promise<number | undefined>;
      /** Which editor types are open, per group, left to right. The mode is visible in this. */
      editorLayout(): Promise<{ typeIds: string[] }[]>;
      /**
       * Start recording **where every editor is, on every change**, until the page goes.
       *
       * The flash buddy mode used to have - a file opening in the left group and jumping
       * right a task later - is invisible to any assertion about the final layout, which
       * is settled and correct either way. It is only visible *across* the open, so this
       * records a placement per group-model event and {@link editorPlacements} hands back
       * the whole sequence: a tab that was ever in the wrong group left a frame behind.
       *
       * Calling it again resets the log, and it subscribes to groups added later - the
       * split that makes the reference group is itself part of the open being watched.
       */
      watchEditorPlacement(): Promise<void>;
      /** Every recorded placement since {@link watchEditorPlacement}, groups left to right. */
      editorPlacements(): Promise<string[][][]>;
      /**
       * Whether buddy mode's decoration is currently on `IEditorService.openEditor`.
       *
       * The only way to see a *leaked* wrapper from a test: one that is still installed
       * but inert reads exactly like no wrapper at all through behaviour, so leaving
       * buddy mode is checked against the live service rather than against what it does.
       */
      openEditorDirected(): Promise<boolean>;
      /**
       * Wait for buddy mode's arrangement to finish. Resolves immediately in workbench mode.
       *
       * Every buddy assertion needs it: the enforcement reacts to an open, so "the file is
       * open" is one turn earlier than "the file is in the group it belongs in", and a test
       * that asserted on the earlier moment would be a coin flip.
       */
      buddySettled(): Promise<void>;
      /**
       * Move an editor between groups, which is what a **drag** does.
       *
       * Playwright can drag a tab, but a real drag depends on VS Code's own DnD
       * pixel geometry and drop-zone hit testing - so a test written that way fails
       * for reasons that have nothing to do with the thing under test. `moveEditor`
       * is the operation the drop performs; driving it keeps the test about the
       * correction rather than about the mouse.
       */
      dragEditor(fromGroup: number, editorIndex: number, toGroup: number): Promise<void>;
      /**
       * Write a workbench setting, as the Settings editor would.
       *
       * `IConfigurationService.updateValue` rather than a private hook, so what a test turns off is
       * the same thing a user turns off - a setting only a test can reach is not a setting.
       */
      setSetting(key: string, value: unknown): Promise<void>;
    };
  }
}

export interface Scenario {
  id: string;
  title: string;
  description: string;
  render(): ReactElement;
  /**
   * Do **not** start the workbench for this scenario.
   *
   * One scenario needs it: the shell as it looks when `initWorkbench` failed - the connection bar
   * and the rail over two empty part boxes, with the failure card on top. Faking that by starting a
   * workbench and then reporting a problem would show a *working* window wearing an error message,
   * which is the one thing the screenshot must not do.
   */
  startsWorkbench?: false;
}

interface ScenarioContext {
  store: StoreApi<SessionState>;
  controller: Controller;
  mock: MockSessionTransport;
}

interface ScenarioOptions {
  freshQuickSetup?: boolean;
  /** `SessionState.autoRegisterFolders`. Off unless a scenario says so; see the reset in `createScenarioContext`. */
  autoRegisterFolders?: boolean;
  /**
   * Remote workspaces as the desktop ships them: **off**. Scenarios default to on, because they are
   * pictures of the whole product and most of them are about a server; `local-only` is the one that
   * shows what a fresh install actually looks like.
   */
  localOnly?: boolean;
  connection?: ConnectionState;
  themeId?: string;
  themeMode?: "light" | "dark" | "system";
  /** The three font roles; defaults to the app's own. Persisted like the theme, so reset on every scenario. */
  fonts?: FontSelection;
  /**
   * Which layout the scenario is a picture of. **Defaults to `workbench`**, not to
   * the app's own default.
   *
   * The point of the default is the constraint in the buddy spec's §1: workbench
   * mode is not modified by that work, and the way that is *proved* rather than
   * asserted is that every existing scenario - and therefore every existing tab
   * assertion in `e2e/workbench.spec.ts` - keeps running against the unenforced
   * layout and keeps passing unchanged. A scenario that wants buddy says so.
   */
  layoutMode?: LayoutMode;
  /**
   * Which kind of install the local workspace is (#944). **`upgraded` by default**: an install that
   * predates #944 keeps the folder of every conversation it already had, and with an upgrade moment
   * at the end of time that is every seeded one. That is the default because it is what every
   * scenario written before #944 seeds its sidebar with: mirrored sessions in folders nobody
   * registered. `fresh` infers no project, and the scenarios that picture one say so.
   */
  localInstall?: "upgraded" | "fresh";
}

/*
 * Servers, not relay users: each one carries the `serverId` that keys its context (#194). The ids
 * are spelled out rather than derived so a scenario reads as data - they are what `deriveServerId`
 * produces for the relay and user beside them.
 */
const RELAY_USER: JoinedServer = {
  serverId: "http://relay.test#gui-scenario",
  relayUrl: "http://relay.test",
  userId: "gui-scenario",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Scenario User",
  relayOnly: true,
};

const SIDE_RELAY_USER: JoinedServer = {
  serverId: "http://side-relay.test#gui-side-scenario",
  relayUrl: "http://side-relay.test",
  userId: "gui-side-scenario",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Side Scenario User",
  relayOnly: true,
};

/**
 * A *second* identity on `relay.test`, the case the old relay-keyed store could not represent at
 * all: same server, different person, its own context and its own pins. Its display name is long on
 * purpose - the switcher row that carries it is what tells two same-host rows apart, and truncation
 * is easier to break than to notice.
 */
const SAME_RELAY_SECOND_USER: JoinedServer = {
  serverId: "http://relay.test#gui-scenario-second",
  relayUrl: "http://relay.test",
  userId: "gui-scenario-second",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Wilhelmina Featherstonehaugh",
  relayOnly: true,
};

/**
 * A third membership, on a server of its own, whose host is long on purpose: the host is now the
 * *primary* line of a switcher row, so it has to truncate rather than push the menu off the screen
 * edge - and the corner's tooltip carries it too. Nothing in a unit test can see that go wrong.
 */
const REGIONAL_RELAY_USER: JoinedServer = {
  serverId: "https://relay.eu-west-1.internal.featherstonehaugh.example#gui-scenario-third",
  relayUrl: "https://relay.eu-west-1.internal.featherstonehaugh.example",
  userId: "gui-scenario-third",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Bartholomew Fitzwilliam-Harrington",
  relayOnly: true,
};

const App = lazy(async () => {
  const module = await import("../App.js");
  return { default: module.App };
});


/**
 * The relay-mode roster. All three are Windows machines, which is what their fixtures' `C:/work`
 * and `D:/work` paths have always meant - it is only now *said* rather than left for the client to
 * guess from the OS it is rendering on (#33). A scenario page opened from Linux therefore renders
 * these machines' trees exactly as one opened from Windows does.
 */
/**
 * The three fixture hosts, and **their owners**, which the mirror shots are labelled from: a
 * mirrored transcript carries no author, so the heading over those turns is the machine's owner.
 *
 * Deliberately one of each state. The studio is the reader's own, so its unattributed turns are
 * `You`. The laptop is a colleague's, which is what `mirror-remote-turns` photographs — the case
 * that used to read "Another person". The lab box names no owner at all, fixturing a relay older
 * than the field, and that is why the fallback label is still reachable in a screenshot.
 */
const MACHINES = [
  machine("machine-studio", "Studio Workstation", true, ["claude", "codex"], "windows", undefined,
    { userId: "gui-scenario", name: "Scenario User" }),
  machine("machine-laptop", "Travel Laptop", true, ["codex"], "windows", undefined,
    { userId: "u-priya", name: "Priya Raman" }),
  machine("machine-lab", "Offline Lab Box", false, ["claude"], "windows"),
];

/** A project on the one machine a local context has - `machineId` matches `LOCAL_MACHINE`. */
const LOCAL_PROJECT: ProjectInfo = {
  projectId: "project-local",
  machineId: "local",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: true,
      needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

const LOCAL_WORKTREE: WorktreeInfo = {
  worktreeId: "worktree-local",
  projectId: LOCAL_PROJECT.projectId,
  ref: "main",
  path: "C:/work/cadre",
  isPrimary: true,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-15T09:00:00.000Z",
};

/**
 * Local mode with no relay server: one daemon, one synthesized machine, one project.
 *
 * The machine row is {@link LOCAL_MACHINE} **unadorned**, and that is the interesting half: it is
 * the client-side literal `connectLocal` seeds, so it claims no path style until the daemon's
 * `daemon.info.result` upgrades it - and an older daemon never does. This scenario therefore holds
 * the workbench to the stated fallback: `C:/work/cadre` is opened by reading the path, not by
 * reading the OS the page is rendered on (#33). The relay-mode roster covers the other half, where
 * the machine did say.
 */
/** The since-mode dialog over the real bundled changelog: the two newest entries, as after skipping one update. */
function WhatsNewSinceFixture() {
  const [entries, setEntries] = useState<ChangelogEntry[] | null>(null);
  useEffect(() => { void loadChangelog().then((all) => setEntries(all.slice(0, 2))); }, []);
  if (entries === null) return null;
  return <WhatsNewDialog open onClose={() => {}} version={entries[0].version} entries={entries} />;
}

function seedLocalMode(store: StoreApi<SessionState>): void {
  seedMachines(store, [LOCAL_MACHINE]);
  store.getState().setTransportMode({ mode: "direct" });
  store.getState().applyEvent({ type: "project.list.result", projects: [LOCAL_PROJECT] });
  store.getState().applyEvent({
    type: "worktree.list.result",
    projectId: LOCAL_PROJECT.projectId,
    worktrees: [LOCAL_WORKTREE],
  });
  seedSession(store, claudeSession("session-local", "C:/work/cadre", {
    machineId: "local",
    projectId: LOCAL_PROJECT.projectId,
    worktreeId: LOCAL_WORKTREE.worktreeId,
    name: "Wire the local boot path",
    lastSeq: 4,
  }));
}

function activateServer(
  store: StoreApi<SessionState>,
  server: JoinedServer = RELAY_USER,
): void {
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  // Mirror production: connectRelayFanout marks the now-active relay context connected.
  store.getState().setConnection("connected");
}

// The store belonging to the scenario currently on screen. Exactly one scenario
// renders per page, so a single slot is enough; scenarios/main.tsx feeds it to
// the workbench so the openEditor bridge can route URIs the same way the real
// app does.
let activeScenarioStore: StoreApi<SessionState> | undefined;

/**
 * The scenario page's half of the production seam.
 *
 * It derives roots through the same `explorerRoots` the app does - and narrows
 * the store to the selected project through the same `explorerScope` and
 * `buildChatListModel` - rather than listing them by hand, so a scenario that
 * seeds a project and its worktrees gets exactly the tree the app would build
 * from the same store, which is what makes a workbench screenshot evidence about
 * the app rather than about the fixture.
 */
/**
 * Set once a test drives the folder list directly through `setWorkspace`, so the
 * store-driven resync below stops fighting it: pinning exists precisely to move
 * roots without moving the store.
 */
let workspacePinned = false;

/**
 * The dirty-file badges, scoped exactly like the workspace roots are, and computed by the same
 * function `src/main.tsx` calls, so a screenshot of a decorated tab is evidence about the app
 * rather than about the fixture.
 */
function publishScenarioFileDecorations(store: StoreApi<SessionState>): void {
  const state = store.getState();
  const pathStyles = pathStylesOf(state.machines);
  setFileDecorations(
    worktreeFileDecorations({
      projects: scenarioScope(state).projects,
      worktrees: state.worktrees,
      worktreeFiles: state.worktreeFiles,
      pathStyles,
    }),
    pathStyles,
  );
}

function scenarioScope(state: SessionState | undefined): ReturnType<typeof explorerScope> {
  return explorerScope(
    buildChatListModel({
      machines: [...(state?.machines.values() ?? [])],
      sessions: [...(state?.sessions.values() ?? [])],
      projects: [...(state?.projects.values() ?? [])],
      transcripts: state?.transcripts ?? new Map(),
      liveEventAt: state?.liveEventAt ?? new Map(),
      activeKey: state?.activeProjectKey,
      org: state?.org,
      workspaceId: state?.active.workspaceId,
      // Mirrors `main.tsx`: this is the scenario harness's copy of the same scope derivation, so a
      // divergence here would make every scenario render a workbench the real app would not.
      contextKind: state && state.contexts.get(state.active.contextId)?.kind === "relay" ? "relay" : "local",
      inferredFolders: state === undefined ? "all" : inferredFoldersFor(shownKeptFolders(state)),
    }),
  );
}

export function scenarioWorkspaceSource(): {
  roots: WorkspaceRootSpec[];
  sessions: RoutableSession[];
  localMachineId: string;
} {
  const state = activeScenarioStore?.getState();
  const sessions = [...(state?.sessions.values() ?? [])].map((session) => ({
    sessionId: session.sessionId, cwd: session.cwd, machineId: session.machineId,
  }));
  const scope = scenarioScope(state);
  const roots = explorerRoots({
    projects: scope.projects,
    worktrees: state?.worktrees ?? new Map(),
    sessions: scope.sessions,
    machineNames: new Map([...(state?.machines ?? [])].map(([id, machine]) => [id, machine.name])),
    pathStyles: pathStylesOf(state?.machines),
  });
  // Scenarios have no daemon to name the local machine, so the active session's
  // machine stands in for it - that is the machine whose files a scenario can
  // actually open.
  const active = state?.activeSessionId ? state.sessions.get(state.activeSessionId) : undefined;
  return { roots, sessions, localMachineId: active?.machineId ?? "local" };
}

/** A Platform with no daemon and no disk: the workbench filesystem is injected separately. */
function scenarioPlatform(): Platform {
  return {
    kind: "web",
    hasLocalDaemon: false,
    localDaemon: null,
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
    // The real build version, not a fixture string: the About panel's whole job is to print a
    // number a bug report can quote, and a screenshot of a placeholder proves nothing about that.
    async getAppVersion() { return BUILD_VERSION; },
    themeReader() { return null; },
    async exportTheme() {},
    // Recorded, not swallowed - see `__cadreOpenExternal`. Still opens nothing, so a link that
    // navigated would be the only thing that could change the page under test.
    async openExternal(url) {
      (window.__cadreOpenExternal ??= []).push(url);
    },
  };
}

/**
 * Point the workbench at an in-memory fixture instead of a daemon.
 *
 * This is the seam D1 leaves for the scenarios: the app injects the daemon seam here, the
 * scenarios inject a `Record<path, contents>`, and nothing in between knows the difference. The
 * registry is reset first because one page renders one scenario and a machine registered by a
 * previous render would otherwise keep serving the previous fixture.
 */
function installMemoryFileSystem(
  files: Record<string, string>,
  binary: Record<string, Uint8Array> = {},
): void {
  const fs = memoryFileSystem(files, binary);
  resetWorkbenchFileSystems();
  setWorkbenchFileSystems(() => fs);
  /**
   * The same lookup the app installs, over the scenario's own roster.
   *
   * Without it the scenario page would be the one client in the repo still deciding path rules
   * some other way, and the e2e suite - which runs on whatever OS CI is on - would be evidence
   * about the runner rather than about the machines the fixtures describe (#33).
   */
  setWorkbenchPathStyles((machineId) => pathStylesOf(activeScenarioStore?.getState().machines)(machineId));
}

/** The files `cjkLinkTranscriptSample` names, and nothing at the one it says was deleted. */
function cjkLinkFiles(): { text: Record<string, string>; binary: Record<string, Uint8Array> } {
  return {
    text: { [CJK_LINK_DOC_PATH]: "# 锈镇\n" },
    binary: { [CJK_LINK_IMAGE_PATH]: markdownFixturePng(), [CJK_LINK_GIF_PATH]: markdownFixturePng() },
  };
}

function installCjkLinkFileSystem(): void {
  const files = cjkLinkFiles();
  installMemoryFileSystem(files.text, files.binary);
}

/** The CJK fixtures plus the script `fileActionsTranscriptSample` names. */
function installFileActionsFileSystem(): void {
  const files = cjkLinkFiles();
  installMemoryFileSystem({ ...files.text, [FILE_ACTIONS_SCRIPT_PATH]: "@echo off\r\n" }, files.binary);
}

/**
 * The chat-image fixtures behind the workbench seam, with one path refused the way the daemon
 * refuses a read outside the viewer's roots — `EACCES`, carried on `.code` — so the "no permission"
 * tile is a state the scenarios can show rather than one only a unit test reaches.
 */
function installChatImageFileSystem(): void {
  installMemoryFileSystem(chatImageFiles(), { [EDITOR_MARKDOWN_IMAGE_PATH]: markdownFixturePng() });
  const base = memoryFileSystem(chatImageFiles(), { [EDITOR_MARKDOWN_IMAGE_PATH]: markdownFixturePng() });
  const refuse = (path: string) =>
    Object.assign(new Error(`EACCES: '${path}' is outside every root this viewer may read`), { code: "EACCES", path });
  const fs = {
    ...base,
    async stat(path: string) {
      if (path === CHAT_IMAGE_DENIED_PATH) throw refuse(path);
      return base.stat(path);
    },
    async readFileBytes(path: string) {
      if (path === CHAT_IMAGE_DENIED_PATH) throw refuse(path);
      return base.readFileBytes!(path);
    },
  };
  setWorkbenchFileSystems(() => fs);
}

/**
 * Starts the workbench-theme watcher `AppShell` runs in the app, for a scenario that renders a
 * transcript alone, and holds the scenario's loading marker until the theme has applied **and**
 * every language-tagged fence under it has tokenized.
 *
 * A fenced block's `.mtk*` token colours come from the workbench's active theme (see
 * `MarkdownDocumentBoot`), so without the watcher a dark chat shot paints the light theme's
 * dark-grey tokens on a dark fence - a harness artefact that reads exactly like an unreadable
 * product. And tokenizing waits on a grammar load, which on a loaded machine outlasts any fixed
 * wait a spec could pick; making it part of readiness is what `MarkdownDocumentBoot` does too.
 */
function WorkbenchThemed({ children }: { children: ReactNode }) {
  const host = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  // Starts `false`, so the marker exists from the first commit (see `scenarios/main.tsx`).
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    let alive = true;
    let themed = false;
    const stop = watchWorkbenchTheme();
    const mode = document.documentElement.dataset.mode === "dark" ? "dark" : "light";
    const outstanding = () => {
      const missing: string[] = [];
      if (!themed) missing.push("the workbench theme");
      const plain = host.current?.querySelectorAll('pre[data-markdown-fence-language]:not([data-markdown-fence="tokenized"])');
      if (plain?.length) missing.push(`${plain.length} fence(s) to tokenize`);
      return missing;
    };
    const tick = () => {
      if (!alive) return;
      const missing = outstanding();
      if (missing.length === 0) {
        setSettled(true);
        return;
      }
      marker.current?.setAttribute("data-scenario-loading", missing.join(", "));
      requestAnimationFrame(tick);
    };
    // Only a theme that applied settles the scenario. A failure keeps the marker, named, so the
    // wait fails with the reason instead of a screenshot of the default theme passing as ours.
    applyWorkbenchTheme(mode).then(
      () => {
        themed = true;
        tick();
      },
      (error: unknown) => marker.current?.setAttribute("data-scenario-loading", `the workbench theme failed: ${String(error)}`),
    );
    return () => {
      alive = false;
      stop();
    };
  }, []);
  return (
    <div ref={host} className="contents">
      {settled ? null : <span ref={marker} data-scenario-loading="the workbench theme" />}
      {children}
    </div>
  );
}

/** The fixture PNG as bytes. Shared with `markdown-document`, which paints the same swatch. */
function markdownFixturePng(): Uint8Array {
  return Uint8Array.from(atob(MARKDOWN_DOCUMENT_PNG_B64), (character) => character.charCodeAt(0));
}

/**
 * `?mode=light|dark`, which **overrides** the scenario's own choice.
 *
 * Every scenario fixes a mode, so a state that only exists under the pointer or the keyboard could
 * only ever be photographed in the one mode its scenario picked - and a palette-dependent defect is
 * exactly the kind that is visible in one mode and not the other. (The whole class of dead alpha
 * modifiers this repo just fixed reads as "a slightly different grey" on one surface and as
 * "nothing at all" on the other.) An override rather than a default because the scenarios that care
 * pass `themeMode` explicitly; without inverting the precedence the flag would do nothing for them.
 *
 * Absent - which is every existing test - it changes nothing.
 */
function modeOverride(): "light" | "dark" | undefined {
  if (typeof window === "undefined") return undefined;
  const mode = new URLSearchParams(window.location.search).get("mode");
  return mode === "light" || mode === "dark" ? mode : undefined;
}

/**
 * Answer `project.add` the way a daemon does, because since design 2026-08-21 D13 the GUI *waits*.
 *
 * Every add now goes through `addFolder`, so `addDaemonProject` is what dispatches the command and it
 * resolves on the `project.lifecycle`/`added` event carrying that command's `requestId`. A mock that
 * stayed silent left the add spinning for the full ten-second `fsTimeoutMs` and then reported a
 * timeout, so a scenario would show a failure the product does not have - and the dialog under test
 * would never close.
 *
 * Only the fields the client reads are invented: a git project with worktree isolation, which is what
 * every seeded project in this file is. A scenario that needs otherwise seeds the project itself and
 * never reaches this path.
 */
function answerProjectAdd(mock: MockSessionTransport, store: StoreApi<SessionState>): void {
  const send = mock.send.bind(mock);
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.type !== "project.add" || typeof command.path !== "string") return;
    const path = command.path;
    const machineId = typeof command.machineId === "string" ? command.machineId : "machine-studio";
    const name = path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || path;
    // As cadred does: a folder already registered answers with the project that holds it, and a
    // `parentProjectId` files it there (#914) -- so a scenario can show a folder moving.
    const held = [...store.getState().projects.values()].find((project) => project.machineId === machineId && project.path === path);
    const parentProjectId = typeof command.parentProjectId === "string" ? command.parentProjectId : held?.parentProjectId;
    queueMicrotask(() => {
      mock.emit({
        type: "project.lifecycle",
        change: "added",
        ...(typeof command.requestId === "string" ? { requestId: command.requestId } : {}),
        project: {
          ...(held ?? {
            projectId: `project-${name}-${machineId}`,
            machineId,
            name,
            path,
            vcs: {
              kind: "git",
              refKind: "branch",
              capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
            },
            defaultRef: "main",
            health: "ok",
          }),
          ...(parentProjectId === undefined ? {} : { parentProjectId }),
        },
      } as never);
    });
  };
}

/**
 * Answer a draft's `commands.list` with `commands`, the way `answerProjectAdd` answers a registration:
 * the same advertisement a session in that folder would get, so the draft's menu in a shot is the
 * session's menu. Wrapped over whatever `send` already is, so it stacks with the other answerers.
 */
/**
 * Answer `machine.providers.read` and `.probe` with `providers`, the way a daemon does, so a page
 * that asks what the machine can run (the local home) is photographed with its answer rather than
 * waiting for one. Wrapped over whatever `send` already is, like the answerers around it.
 */
function answerProvidersRead(mock: MockSessionTransport, providers: readonly MachineProvider[]): void {
  const send = mock.send.bind(mock);
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.type !== "machine.providers.read" && command.type !== "machine.providers.probe") return;
    const { requestId } = command;
    queueMicrotask(() => {
      mock.emit({ type: "machine.providers.result", requestId, providers: [...providers], models: [] } as never);
    });
  };
}

function answerCommandsList(mock: MockSessionTransport, commands: readonly SlashCommand[]): void {
  const send = mock.send.bind(mock);
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.type !== "commands.list" || typeof command.requestId !== "string") return;
    const { requestId, vendor, cwd } = command;
    queueMicrotask(() => {
      mock.emit({ type: "commands.list.result", requestId, vendor, cwd, commands: [...commands] } as never);
    });
  };
}

/** The upgrade moment of a scenario's `upgraded` install: after every conversation any scenario seeds. */
const SCENARIO_UPGRADED_BEFORE = "9999-12-31T00:00:00.000Z";

function createScenarioContext(options: ScenarioOptions = {}): ScenarioContext {
  // A plain browser has no desktop shell; only the file-toolbar scenarios pretend otherwise.
  setNativeShellForScenarios(undefined);
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: !options.localOnly });
  store.getState().setQuickSetup({ version: 1, state: options.freshQuickSetup ? "pending" : "legacy" });
  activeScenarioStore = store;
  // Reports whatever the scenario seeded, as a real transport reports what it runs over.
  const mock = new MockSessionTransport(() => store.getState().transportMode);
  scenarioFolderVerdicts.clear();
  const engine = createEngine();
  void engine.connectWith(mock);
  const controller = createController(store, engine);
  const state = store.getState();
  /*
    No registry, so no scenario reaches the network. The Store mounts in far more scenarios than the
    catalog ones -- the workbench opens plugins through it -- and each mount would otherwise fetch the
    official catalog from the page, which fails under CORS and fails every spec that asserts a clean
    console. An empty URL is the page's own "no registry" (`PluginStorePage`); the catalog scenarios
    set their own URL and hand the page a client over a stubbed fetch.
  */
  store.setState({ registryUrl: "" });

  state.setDaemonUrl("ws://127.0.0.1:7878");
  state.setUserId("gui-scenario");
  state.setName("Scenario User");
  state.setConnection(options.connection ?? "connected");
  state.setActiveSession(undefined);
  state.setActiveScope({ contextId: "local" });
  state.setDockLayout(undefined);
  // Set on every scenario: the store read whatever the previous scenario persisted to this origin.
  store.setState({
    localKeptFolders: [],
    localKeptBefore: options.localInstall === "fresh" ? undefined : SCENARIO_UPGRADED_BEFORE,
    // **Off in scenarios**, unlike the product. Most scenarios seed sessions in folders no project
    // holds, and with the switch on every one of them would register those folders the moment it
    // rendered. A scenario about auto register turns it on itself.
    autoRegisterFolders: options.autoRegisterFolders ?? false,
    // Persisted like the theme, so a scenario that pins one (#1383) must not leak it into the next.
    replyLanguage: "off",
    autoRegisteredFolders: [],
    // A scenario that drags or hides the session column would otherwise leave the next one without it.
    sessionSidebarWidth: SESSION_SIDEBAR_DEFAULT_WIDTH,
    sessionSidebarHidden: false,
  });
  // Persisted to the shared origin like the sections below, and narrower than most: a scenario that
  // pointed one machine at "all time" would otherwise leave the next scenario's default unproven.
  state.clearMachineSessionViews();
  state.setKeybindings(DEFAULT_KEYBINDINGS);
  // The Summary card's remembered defaults (#1031), persisted like the rest: back to pinned-when-wide.
  store.setState({ summaryCard: DEFAULT_SUMMARY_CARD_PREFS });
  // Project scope is persisted to the same origin every scenario shares, so a scenario that picks
  // one would otherwise leak into the next one navigated to in the same test. Reset to the
  // documented default; a scenario that wants otherwise says so after seeding.
  state.setActiveProjectKey(undefined);
  // The built-ins are always available (`selectAvailableThemes` starts from them); this clears any
  // user themes a previous scenario installed, so a theme id resolves the same way every time.
  state.setUserThemes([]);
  state.setThemeId(options.themeId ?? "technical-precision");
  state.setThemeMode(modeOverride() ?? options.themeMode ?? "dark");
  // Fonts persist to the shared origin like the theme, so a scenario that picked the Zero type would
  // otherwise leak it into every scenario shot after it.
  state.setFonts(options.fonts ?? DEFAULT_FONTS);
  // Persisted to the same origin every scenario shares, like the sidebar sections above:
  // written on every scenario so a buddy page cannot leak into the next one navigated to.
  state.setLayoutMode(options.layoutMode ?? "workbench");

  answerProjectAdd(mock, store);

  if (typeof window !== "undefined") {
    window.__cadreScenario = mock.handle();
    startThemeBootstrap(store);
    // Scenarios drive the screenshot and e2e runs, so without this a locale set by a scenario
    // would render English and the visual check would silently pass on the wrong thing.
    startI18nBootstrap(store);
  }

  return { store, controller, mock };
}

/**
 * Scenarios opt in to daemon management, and get `localDaemon: null` otherwise.
 *
 * Without this a scenario page would inherit the real Tauri `localDaemon` and probe a Tauri host
 * that does not exist in a browser, which would smear a `failed` status across every unrelated
 * screenshot. `null` is also the honest value for a page that has no local process to manage.
 */
function withDaemon(
  { store, controller }: { store: StoreApi<SessionState>; controller: Controller },
  daemon: LocalDaemon | null,
  children: ReactNode,
  /**
   * Opt in to the automatic start (design 2026-09-06 D1).
   *
   * **Off for every scenario but the one that is about it**, which is the same rule the app entry
   * follows from the other side: a page whose point is a stopped daemon must not have that daemon
   * start underneath the screenshot. One scenario turns it on deliberately.
   */
  autoStart = false,
): ReactElement {
  return (
    <AppProvider value={{ store, controller }}>
      <LocalDaemonProvider
        daemon={daemon}
        autoStart={autoStart}
        onRunning={() => { window.__cadreDaemonReconnects = (window.__cadreDaemonReconnects ?? 0) + 1; }}
      >
        {children}
      </LocalDaemonProvider>
    </AppProvider>
  );
}

export function renderApp(
  store: StoreApi<SessionState>,
  controller: Controller,
  daemon: LocalDaemon | null = null,
  options: { autoStart?: boolean } = {},
): ReactElement {
  return withDaemon(
    { store, controller },
    daemon,
    <Suspense fallback={<div data-scenario-loading className="h-screen bg-background text-foreground" />}>
      <App />
    </Suspense>,
    options.autoStart ?? false,
  );
}

export function renderComponent(
  store: StoreApi<SessionState>,
  controller: Controller,
  node: ReactNode,
  daemon: LocalDaemon | null = null,
): ReactElement {
  return withDaemon(
    { store, controller },
    daemon,
    <div className="h-screen overflow-hidden bg-background text-foreground">{node}</div>,
  );
}

/**
 * Like {@link renderComponent}, but a host a `flex-1` pane can actually **fill**.
 *
 * `renderComponent`'s wrapper is a plain block box, so a component whose root is `min-h-0 flex-1`
 * has no flex parent to take a share of and resolves to the height of its own content. For most
 * scenarios that is harmless and even desirable - a shot of a panel wants to be as tall as the panel.
 * For a scroll box it is fatal, and *silently* so: the pane renders, everything is visible, and
 * `scrollHeight === clientHeight`, so every scroll-position behaviour in it is unreachable and every
 * test of one passes without executing it. `archive-windowed` measured 170/170 for exactly this
 * reason, which is how `e2e/archive-window.spec.ts` came to exercise no restore at all.
 *
 * A column with a definite height is the whole of the difference. Kept as a separate host rather
 * than applied to `renderComponent`, because turning ~100 existing scenarios into flex items to fix
 * one is a change to every screenshot in the suite in exchange for a property only a scrolling
 * scenario needs. Ask for it where the component under test expects a parent that has a height -
 * which, in the app, it always has.
 */
function renderPane(
  store: StoreApi<SessionState>,
  controller: Controller,
  node: ReactNode,
  daemon: LocalDaemon | null = null,
): ReactElement {
  return withDaemon(
    { store, controller },
    daemon,
    <div className="flex h-screen flex-col overflow-hidden bg-background text-foreground">{node}</div>,
  );
}

function seedActiveTranscript(
  store: StoreApi<SessionState>,
  sessionId = "session-claude",
  // Seeded here rather than by a second `seedTranscript` at the call site: `seedTranscript`
  // numbers from zero every time, so two calls against one session collide on every seq and the
  // store keeps whichever arrived first.
  transcript: SeedTranscriptEvent[] = transcriptSample(),
  /** For the shots whose subject is a per-vendor difference — `vendor: "codex"` and the like. */
  overrides: Partial<SessionSummary> = {},
): string {
  seedMachines(store, [MACHINES[0]]);
  seedSession(
    store,
    claudeSession(sessionId, "C:/work/cadre", {
      machineId: "machine-studio",
      lastSeq: transcript.length - 1,
      ...overrides,
    }),
    { active: true },
  );
  seedTranscript(store, sessionId, transcript);
  return sessionId;
}

/**
 * The composer holding a pasted image and a dragged file.
 *
 * Staged by dispatching a real paste at the real field, because an attachment chip is composer
 * *state* - there is no prop to seed it with, and a hand-built row of chips would be a picture of
 * markup nobody ships. The event is assembled by hand for the same reason the unit tests assemble
 * one: `clipboardData` is not settable through `ClipboardEvent`'s constructor everywhere, and the
 * library reads exactly one field off it.
 *
 * The `data-scenario-loading` sentinel is what keeps the shot honest. `markReady` waits for it to
 * go, and the chips arrive a microtask after the paste, so without it the screenshot is of an empty
 * composer taken a frame too early - the same trap `ScenarioTerminal` documents above.
 */
/**
 * A session transcript with the first @-mention's card already open.
 *
 * The card is a popover, so it does not exist in the DOM until something opens it -- a screenshot of
 * this scenario without the click would be a picture of the transcript, which another scenario
 * already takes. Staged the way `ScenarioComposerAttachment` stages its chips, and gated on the same
 * `data-scenario-loading` sentinel so `markReady` cannot photograph the frame before the card
 * mounts.
 *
 * The trigger is found by `data-turn` + role rather than by its label, because the label is
 * translated and this file's fixtures are English-only.
 */
/**
 * What a claude session's daemon advertises, as the two `/` shots use it.
 *
 * CADRE's own six in the order `commands_registry.rs` emits them, then a vendor's — trimmed to
 * three of the eighty-odd a real `initialize` reply carries, which is enough for the heading to
 * have something to head.
 */
const SLASH_ADVERTISEMENT: readonly SlashCommand[] = [
  { name: "goal", source: "cadre" },
  { name: "loop", source: "cadre" },
  { name: "model", source: "cadre" },
  { name: "diff", source: "cadre" },
  { name: "review", source: "cadre" },
  { name: "mcp", source: "cadre" },
  { name: "compact", source: "vendor", description: "Clear history but keep a summary" },
  { name: "review-changes", source: "vendor", description: "Review the working tree" },
  { name: "rewind", source: "vendor", description: "Go back to a previous checkpoint" },
];

/**
 * The composer with one of its typeahead menus open, mid-word.
 *
 * A menu only exists while somebody is typing, so the shot has to type. Driven through the real
 * field with real events -- setting `.value` would leave assistant-ui holding the old string and the
 * menu reading a value nothing else agrees with, which is the trap both menus are built around.
 *
 * Shared by the `@` and `/` shots: the two differ only in what is typed, and a second copy of this
 * polling would be a second place for the `data-scenario-loading` handshake to go wrong.
 */
/**
 * Type `text` into whichever composer `children` renders — a session's by default — and hold the
 * loading marker until the typeahead has opened, so the shot is of the menu and not of the moment
 * before it. The draft composer carries the same `data-cadre-composer` attribute, which is what lets
 * one helper serve both.
 */
function ScenarioTypeaheadMenu({
  sessionId,
  text,
  children,
}: {
  sessionId?: string;
  text: string;
  children?: React.ReactNode;
}) {
  const [typed, setTyped] = useState(false);
  const done = useRef(false);

  useEffect(() => {
    if (typed) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const box = document.querySelector<HTMLTextAreaElement>("textarea[data-cadre-composer]");
      if (box && !done.current) {
        done.current = true;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
        box.focus();
        box.setSelectionRange(text.length, text.length);
      }
      if (document.querySelector("[role='listbox']")) {
        setTyped(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [typed, text]);

  return (
    <>
      {typed ? null : <span data-scenario-loading hidden />}
      {children ?? (sessionId === undefined ? null : <SessionPanel sessionId={sessionId} />)}
    </>
  );
}

/**
 * A prompt long enough to wrap down a narrow transcript, for the action-row shots (#1079).
 *
 * Real prose rather than a repeated word: the case the row has to survive is a prompt that *wraps*,
 * and a wall of one token would exercise a different layout (a single unbreakable line) than the
 * multi-line prompt the owner is actually typing.
 */
const LONG_PROMPT =
  "The transcript is the whole product and I keep losing my place in it. Scroll to the answer I "
  + "was reading when I switched to the editor, keep the agent's work rows folded while I read, and "
  + "put the file each tool touched on the row itself rather than behind a disclosure, because the "
  + "disclosure is what I am clicking and then scrolling away from.\n\n"
  + "While you are in there, the timestamps are doing two jobs at once and neither well. A turn "
  + "wants one time, at the start, and the tool rows under it want durations rather than clock "
  + "readings - I cannot tell a slow command from a fast one by comparing two absolute times I would "
  + "have to remember.\n\n"
  + "Do not change the fold rule for the closing message; that one is right.";

/**
 * A transcript holding exactly one long prompt, and nothing else (#1079).
 *
 * No assistant turn: the subject is the row under the prompt, and an agent answer below it would
 * push the prompt up the pane and make the two screenshots harder to compare than they need to be.
 * `content` is what the row's Copy copies, so the shot's prompt and its clipboard text are the one
 * string.
 */
function messageActionsTranscript(text: string): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text } },
  ];
}

/**
 * A transcript with the answer's **Branch in new chat** pressed, so the dialog it opens is the shot
 * (#1027). Pressed through the real button, like `ScenarioOpenUserCard`, so the wiring from a message
 * to the pane's dialog is what is photographed rather than a dialog rendered on its own.
 */
function ScenarioOpenBranch({ sessionId }: { sessionId: string }) {
  const [opened, setOpened] = useState(false);
  const clicked = useRef(false);

  useEffect(() => {
    if (opened) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      if (!clicked.current) {
        const buttons = document.querySelectorAll<HTMLButtonElement>("[data-message-actions='assistant'] [data-testid='message-branch']");
        const last = buttons[buttons.length - 1];
        if (last) {
          clicked.current = true;
          last.click();
        }
      }
      if (document.querySelector("[data-testid='branch-dialog']")) {
        setOpened(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [opened]);

  return (
    <>
      {opened ? null : <span data-scenario-loading hidden />}
      <SessionPanel sessionId={sessionId} />
    </>
  );
}

function ScenarioOpenUserCard({ sessionId }: { sessionId: string }) {
  const [opened, setOpened] = useState(false);
  const clicked = useRef(false);

  useEffect(() => {
    if (opened) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      if (!clicked.current) {
        const bubble = document.querySelector("[data-turn='user']");
        const trigger = bubble?.querySelector<HTMLButtonElement>("button");
        if (trigger) {
          clicked.current = true;
          trigger.click();
        }
      }
      if (document.querySelector("[data-cadre-profile]")) {
        setOpened(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [opened]);

  return (
    <>
      {opened ? null : <span data-scenario-loading hidden />}
      <SessionPanel sessionId={sessionId} />
    </>
  );
}

/*
  ---------------------------------------------------------------------------------------------
  The plugin registry, stubbed at the *fetch* rather than at the client (spec 2026-09-08 §3.5).

  A hand-written `RegistryClient` object would test this file's idea of a registry: the zod parse,
  the ten-second deadline, the body cap and the URL joining all live in `createRegistryClient`, and
  a fake that returned parsed objects would skip every one of them. So these scenarios hand the page
  a real client over a `fetch` that answers three routes and nothing else -- which is also what makes
  `plugin-store-catalog-offline` honest: the failure it draws is the one the real client produces
  from a real rejection.
  ---------------------------------------------------------------------------------------------
*/

/** The registry these scenarios pretend to be configured with. Nothing is ever sent to it. */
const SCENARIO_REGISTRY_URL = "https://registry.example";

const SCENARIO_CATALOG: PluginCatalogEntryMsg[] = [
  {
    id: "acme.sprite-tools",
    publisher: "acme",
    displayName: "Sprite Tools",
    description: "Slice, pack and re-index sprite sheets without leaving the editor.",
    latest: { version: "1.2.0", engines: { cadre: ">=0.2.0" }, publishedAt: "2026-09-08T09:00:00Z" },
  },
  {
    id: "acme.tilemap",
    publisher: "acme",
    displayName: "Tilemap Studio",
    description: "Paint tilemaps against a live preview of the running game.",
    latest: { version: "0.4.1", engines: { cadre: ">=0.2.0" }, publishedAt: "2026-09-06T09:00:00Z" },
  },
  {
    id: "northwind.shader-lab",
    publisher: "northwind",
    displayName: "Shader Lab",
    // The row a catalog has to be able to draw without offering: its latest release needs a CADRE
    // this daemon is not, so *Get* would only ever earn the daemon's refusal.
    description: "Author and hot-reload shaders.",
    latest: { version: "3.0.0", engines: { cadre: ">=9.0.0" }, publishedAt: "2026-09-07T09:00:00Z" },
  },
];

/** One version document per catalog row, which is what *Get* reads before it confirms anything. */
function scenarioVersionDocument(id: string, version: string): unknown {
  return {
    id,
    version,
    manifest: {
      id,
      name: SCENARIO_CATALOG.find((entry) => entry.id === id)?.displayName ?? id,
      version,
      engines: { cadre: ">=0.2.0" },
      // A spread worth reading in the registry confirmation (#1103): a plain, a network and a data
      // permission, drawn with the Store's own labels.
      permissions: id === "acme.sprite-tools" ? ["storage", "network", "data:sessions"] : ["storage"],
      contributions: [
        { kind: "editor", id: `${id}.editor`, title: "Sprite Tools", entry: "frame/index.html", scope: { min: "project", max: "session" } },
      ],
    },
    assets: [{
      platform: "any",
      sha256: "9f2c4e1b7a5d8036c1e4b9a27f0d3c68e5a1b4d79c0e2f8a36b5d1c7e9048af2",
      sizeBytes: 184_320,
      url: `/registry/v1/plugins/${id}/versions/${version}/download`,
    }],
    yanked: false,
    publishedAt: "2026-09-08T09:00:00Z",
  };
}

/** A `fetch` that answers the registry's read routes from the fixtures above, and nothing else. */
function scenarioRegistryFetch(entries: PluginCatalogEntryMsg[]): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const version = /\/plugins\/([^/]+)\/versions\/([^/?]+)$/.exec(url);
    if (version !== null) {
      return new Response(JSON.stringify(scenarioVersionDocument(decodeURIComponent(version[1]!), decodeURIComponent(version[2]!))), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/registry/v1/plugins")) {
      return new Response(JSON.stringify({ entries }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

/** A registry nothing answers for -- the `offline` kind, produced by the real client. */
const scenarioRegistryDown = (async () => {
  throw new TypeError("Failed to fetch");
}) as typeof fetch;

/**
 * A package this machine got from the registry, one version behind the catalog.
 *
 * Built out of the real UI Studio manifest rather than an invented one, so the row draws exactly
 * what a roster entry draws -- the update button is the only difference.
 */
function scenarioOutdatedPackage(): MachinePluginStateMsg {
  const base = BUNDLED_PLUGIN_ROSTER.find((plugin) => plugin.manifest.id === "cadre.ui-studio")!;
  return {
    ...base,
    manifest: { ...base.manifest, id: "acme.sprite-tools", name: "Sprite Tools", version: "1.0.0" },
    enabled: true,
    installed: { version: "1.0.0", source: "registry", installedAt: "2026-09-01T10:00:00Z", platform: "any" },
  };
}

function permissionChangeScenarios(): Scenario[] {
  const capture = (options: { themeMode: "light" | "dark"; locale?: "zh-CN" }): Scenario["render"] =>
    () => {
      const { store, controller } = createScenarioContext({ themeMode: options.themeMode });
      if (options.locale === "zh-CN") store.getState().setLocale("zh-CN");
      seedMachineSettings(store);
      // The plugin the update *replaces* is the bundled 2D Asset Studio, **enabled**: the state an
      // update starts from, and the state that makes "leaves it disabled" a change rather than a
      // no-op. Its two declared permissions are the baseline the delta is measured against.
      // Reassigned by the enable answer below, so the card a person sees after **Turn it on** is the
      // roster the daemon would have published -- the same shape `plugin-store-no-node` uses.
      let plugins: MachinePluginStateMsg[] = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: true }));
      seedPluginRoster(store, "machine-studio", plugins);
      window.__cadrePluginInstalls = [];
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken: [], unreadable: [], installing: [] }),
          // **The answer to the re-raised screen.** Without this the scenario would draw a plugin that
          // stays disabled after a person turned it on, which is the state the rule exists to leave
          // behind *until* they answer -- so a stub that ignored the answer would photograph the
          // screen's own failure rather than its success.
          setMachinePluginEnabled: async (machineId, pluginId, enabled) => {
            plugins = plugins.map((plugin) => (plugin.manifest.id === pluginId ? { ...plugin, enabled } : plugin));
            store.getState().setMachinePlugins(machineId, plugins);
            return { plugins, broken: [], unreadable: [], installing: [] };
          },
          // The daemon's answer to an install that changed the declaration. `installMachinePlugin`
          // resolves *after* the comparison has been made and the enable bit cleared -- which is why
          // the page can put the second screen up without a second round trip.
          installMachinePlugin: async (_machineId, source) => {
            (window.__cadrePluginInstalls ??= []).push(JSON.stringify(source));
            const widened = plugins.map((plugin) =>
              plugin.manifest.id === "cadre.asset-studio"
                ? {
                    ...plugin,
                    // **Off on the machine**, which is what the daemon did: this is the state between
                    // the install and the answer, and the whole point is that the plugin is not
                    // running while the screen is up.
                    enabled: false,
                    manifest: {
                      ...plugin.manifest,
                      version: "0.3.0",
                      permissions: [...plugin.manifest.permissions, "data:sessions", "data:git"] as typeof plugin.manifest.permissions,
                    },
                    installed: {
                      version: "0.3.0",
                      source: "url" as const,
                      url: "https://packages.example.com/asset-studio-0.3.0.tgz",
                      installedAt: "2026-10-01T09:00:00Z",
                      platform: "any" as const,
                    },
                  }
                : plugin,
            );
            store.getState().setMachinePlugins("machine-studio", widened);
            return {
              plugins: widened,
              broken: [],
              unreadable: [],
              installing: [],
              installed: {
                pluginId: "cadre.asset-studio",
                version: "0.3.0",
                replaced: "0.2.0",
                permissionsChanged: true,
                addedPermissions: ["data:sessions", "data:git"] as const,
                question: "scenario-question",
              },
            };
          },
        },
        <ScenarioPermissionChange locale={options.locale ?? "en"} />,
      );
    };

  return [
    {
      id: "plugin-store-permission-change",
      title: "Plugin Store — an update that changes what the plugin may do",
      description:
        "Spec 2026-09-30 §5.3's widening rule. The daemon compares the incoming declaration against the "
        + "installed one and answers `permissionsChanged`; the plugin is **left disabled on this machine "
        + "until the person answers**, and the screen that asks is a confirmation rather than a prompt — "
        + "the package is already on disk, so the two buttons turn the enable bit on or leave it off. The "
        + "list is the delta and nothing else.",
      render: capture({ themeMode: "light" }),
    },
    {
      id: "plugin-store-permission-change-dark",
      title: "Plugin Store — an update that changes what the plugin may do (dark)",
      description: "The same re-raised screen under the dark tokens.",
      render: capture({ themeMode: "dark" }),
    },
    {
      id: "plugin-store-permission-change-zh-CN",
      title: "Plugin Store — an update that changes what the plugin may do (zh-CN)",
      description:
        "The same re-raised screen in Chinese. The permission chips are the half worth looking at: they "
        + "are the delta, so a translation that dropped one would be a person consenting to a grant "
        + "the screen did not name.",
      render: capture({ themeMode: "light", locale: "zh-CN" }),
    },
    {
      id: "plugin-store-permission-change-zh-CN-dark",
      title: "Plugin Store — an update that changes what the plugin may do (zh-CN, dark)",
      description: "The same screen, both at once — the combination a layout is likeliest to break in.",
      render: capture({ themeMode: "dark", locale: "zh-CN" }),
    },
  ];
}

function registryCatalogScenarios(): Scenario[] {
  /**
   * One scenario's store, roster and stubbed registry.
   *
   * `seedPluginRoster` seeds the app-wide installed set from what is enabled, which every scenario
   * that lands a roster must do: without it nothing is offered anywhere and a spec reads the absence
   * as a product bug rather than as a fixture that stopped half way.
   */
  function build(options: {
    plugins: readonly MachinePluginStateMsg[];
    fetchImpl: typeof fetch;
    /** Press *Get* on this catalog row once it renders, so the confirmation is what is captured. */
    confirm?: string;
    themeMode?: "light" | "dark";
    locale?: "zh-CN";
  }) {
    const { store, controller } = createScenarioContext({ themeMode: options.themeMode ?? "light" });
    if (options.locale !== undefined) store.getState().setLocale(options.locale);
    seedMachineSettings(store);
    seedPluginRoster(store, "machine-studio", options.plugins);
    store.getState().setRegistryUrl(SCENARIO_REGISTRY_URL);
    // Reset on render, so a reload starts from nothing rather than from the previous page's sends.
    window.__cadrePluginInstalls = [];
    const client = createRegistryClient(SCENARIO_REGISTRY_URL, { fetch: options.fetchImpl });
    return renderComponent(
      store,
      {
        ...controller,
        readMachinePlugins: async () => ({ plugins: options.plugins, broken: [], unreadable: [], installing: [] }),
        /*
          Recorded, and answered with a roster that now contains the package -- which is what lets a
          spec assert the *outcome* of a Get rather than the call. The `installed` field is the
          daemon naming what it installed, and it is the only thing the Store's app-layer record is
          built from; a scenario that omitted it would make the app layer untestable here.
        */
        installMachinePlugin: async (_machineId, source) => {
          (window.__cadrePluginInstalls ??= []).push(JSON.stringify(source));
          if (source.kind !== "registry") return { plugins: options.plugins, broken: [], unreadable: [], installing: [] };
          const landed = BUNDLED_PLUGIN_ROSTER.find((plugin) => plugin.manifest.id === "cadre.ui-studio")!;
          const arrived: MachinePluginStateMsg = {
            ...landed,
            manifest: {
              ...landed.manifest,
              id: source.pluginId,
              name: SCENARIO_CATALOG.find((entry) => entry.id === source.pluginId)?.displayName ?? source.pluginId,
              version: source.version,
            },
            enabled: true,
            installed: { version: source.version, source: "registry", url: source.registry, installedAt: "2026-09-09T10:00:00Z", platform: "any" },
          };
          const plugins = [...options.plugins.filter((plugin) => plugin.manifest.id !== source.pluginId), arrived];
          store.getState().setMachinePlugins("machine-studio", plugins);
          return { plugins, broken: [], unreadable: [], installing: [], installed: { pluginId: source.pluginId, version: source.version } };
        },
      },
      <>
        <PluginStorePage registryClientForTests={client} />
        {options.confirm === undefined ? null : <ScenarioPressGet plugin={options.confirm} locale={options.locale ?? "en"} />}
      </>,
    );
  }

  const enabledBundled = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: true }));

  return [
    {
      id: "plugin-store-catalog",
      title: "Plugin Store — the registry's catalog",
      description:
        "Under the machine's own list: three published packages with their publisher, version and description, "
        + "each with *Get* — never \"Install\", which this page already spends on the app-wide layer. The third "
        + "needs a CADRE this daemon is not, so it says so instead of offering a button whose only outcome is a refusal.",
      render: () => build({ plugins: enabledBundled, fetchImpl: scenarioRegistryFetch(SCENARIO_CATALOG) }),
    },
    {
      id: "plugin-store-catalog-offline",
      title: "Plugin Store — the registry is unreachable",
      description:
        "The whole point of `RegistryError` being a value rather than a throw: a registry nothing answers for "
        + "costs one quiet line at the bottom of the page, and every list above it — installed, not loaded, the "
        + "machine's catalog and all their actions — keeps working.",
      render: () => build({ plugins: enabledBundled, fetchImpl: scenarioRegistryDown }),
    },
    {
      id: "plugin-store-update",
      title: "Plugin Store — an update from the registry",
      description:
        "A package this machine got from the registry at 1.0.0, with 1.2.0 published since. The installed row "
        + "grows an Update button that runs the same `registry` install a catalog row's *Get* does, confirmation "
        + "and all — and the workspace nav's Plugins entry carries the count. Nothing installs on its own.",
      render: () => build({
        plugins: [...enabledBundled, scenarioOutdatedPackage()],
        fetchImpl: scenarioRegistryFetch(SCENARIO_CATALOG),
      }),
    },
    {
      id: "plugin-store-catalog-confirm",
      title: "Plugin Store — confirming a registry install",
      description:
        "*Get* on Sprite Tools: the confirmation names the plugin, publisher, version and digest from the "
        + "registry's version document — and the permissions its manifest declares, with the Store's own "
        + "labels, attributed to the registry because the archive is not open yet (#1103).",
      render: () => build({ plugins: enabledBundled, fetchImpl: scenarioRegistryFetch(SCENARIO_CATALOG), confirm: "Sprite Tools" }),
    },
    {
      id: "plugin-store-catalog-confirm-dark",
      title: "Plugin Store — confirming a registry install (dark)",
      description: "The same confirmation in the dark theme; the permission chips are the part to check.",
      render: () => build({
        plugins: enabledBundled, fetchImpl: scenarioRegistryFetch(SCENARIO_CATALOG), confirm: "Sprite Tools", themeMode: "dark",
      }),
    },
    {
      id: "plugin-store-catalog-confirm-zh-CN",
      title: "Plugin Store — confirming a registry install (zh-CN)",
      description: "The same confirmation in Chinese: the permission labels and the note that says whose list it is.",
      render: () => build({
        plugins: enabledBundled, fetchImpl: scenarioRegistryFetch(SCENARIO_CATALOG), confirm: "Sprite Tools", locale: "zh-CN",
      }),
    },
  ];
}

/**
 * Press a catalog row's *Get* once the catalog (and, for a translated capture, the locale) has landed.
 *
 * The button is found by its `aria-label` as the catalog spells it in this locale, for the reason
 * {@link ScenarioPermissionChange} gives: an English selector waits forever on a Chinese page.
 */
function ScenarioPressGet({ plugin, locale }: { plugin: string; locale: "en" | "zh-CN" }) {
  const [shown, setShown] = useState(false);
  const pressed = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      if (locale !== "en" && document.documentElement.lang !== locale) {
        requestAnimationFrame(poll);
        return;
      }
      if (!pressed.current) {
        const version = SCENARIO_CATALOG.find((entry) => entry.displayName === plugin)?.latest.version ?? "";
        const label = t("workspace.pluginStore.catalogGetAria", { plugin, version });
        const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
        if (button) {
          pressed.current = true;
          button.click();
        }
      } else if (document.querySelector("[data-testid='plugin-install-permissions']") !== null) {
        // The confirmation is up with its permission list: release the capture.
        setShown(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    poll();
    return () => { cancelled = true; };
  }, [plugin, locale]);
  return shown ? null : <span data-scenario-loading="the registry install confirmation" hidden />;
}

function ScenarioPermissionChange({ locale = "en" }: { locale?: "en" | "zh-CN" }) {
  const [raised, setRaised] = useState(false);
  const step = useRef(0);

  useEffect(() => {
    if (raised) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled || raised) return;
      /*
        **Nothing is clicked until the catalog for this scenario's locale has landed.**

        `setLocale` writes the store synchronously; the strings arrive a turn later, when
        `loadLocale` has fetched the chunk and `applyLocale` has run (`i18n/bootstrap.ts`). A driver
        that pressed on regardless would photograph the **English** screen -- and not obviously: the
        dialog is up, the layout is right, and only the words are wrong, which is the failure mode the
        scenario's own comment in `createScenarioContext` warns about for the zk-CN captures. Waiting
        on `documentElement.lang` is waiting on the same fact `applyLocale` sets last, so this is the
        real signal rather than a sleep.
      */
      if (locale !== "en" && document.documentElement.lang !== locale) {
        requestAnimationFrame(poll);
        return;
      }
      /*
        Looked up by the **attribute's value from the catalog**, for `byText`'s reason one level up:
        an `aria-label` is a translated string, so `button[aria-label="Add a plugin package from a
        URL"]` is a selector that stops matching in any locale but English. That is exactly how this
        driver first failed -- the light and dark captures passed while both Chinese ones waited out
        their deadline on a button that was on the screen the whole time, spelled 从网址添加插件包.
      */
      const byLabel = (key: MessageKey) =>
        document.querySelector<HTMLButtonElement>(`button[aria-label="${t(key)}"]`);
      /*
        Matched on the **catalog key**, not on English text.

        This driver runs in both locales, and `button.textContent === "Add"` is a selector that
        silently stops matching the moment the page is Chinese -- which would leave the scenario
        waiting on a screen it never reaches, and the failure would read as a broken product rather
        than as a driver that only spoke English. Asking `t()` for the string is the same lookup the
        button itself did, so the two cannot disagree about the locale.
      */
      const byText = (key: MessageKey) =>
        [...document.querySelectorAll<HTMLButtonElement>("button")].find(
          (button) => button.textContent?.trim() === t(key),
        );
      if (step.current === 0) {
        const add = byLabel("workspace.pluginStore.packageAddFromUrlAria");
        if (add) {
          step.current = 1;
          add.click();
        }
      } else if (step.current === 1) {
        const box = document.querySelector<HTMLInputElement>("#plugin-store-package-url");
        if (box) {
          step.current = 2;
          // `setUrlDraft` is React state, so the value has to arrive the way a keystroke does rather
          // than by assigning `.value` -- which the controlled input would drop on the next render.
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
          setter?.call(box, "https://packages.example.com/asset-studio-0.3.0.tgz");
          box.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } else if (step.current === 2) {
        const submit = byText("workspace.pluginStore.packageUrlSubmit");
        if (submit) {
          step.current = 3;
          submit.click();
        }
      } else if (step.current === 3) {
        // The dialog's own Add, which is the one that sends. The prompt's Add is already gone.
        const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(
          (button) => button.textContent?.trim() === t("workspace.pluginStore.packageConfirmAdd"),
        ) as HTMLButtonElement | undefined;
        if (confirm) {
          step.current = 4;
          confirm.click();
        }
      } else if (document.querySelector('[data-testid="plugin-install-added"], [role="dialog"]')) {
        const dialog = document.querySelector('[role="dialog"]');
        // The re-raised screen, distinguished from the first confirmation by its title.
        if (dialog && !/^Add this plugin package\?$/.test(dialog.querySelector("h2")?.textContent ?? "")) {
          setRaised(true);
          return;
        }
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [raised, locale]);

  return (
    <>
      {raised ? null : <span data-scenario-loading="the re-raised permission screen" hidden />}
      <PluginStorePage />
    </>
  );
}

/** Opens the real Plugin Store details drawer for one plugin and holds the screenshot until its portal is ready. */
// The default is the manifest's `name` (`plugins/asset-studio/manifest.json`), which is what the
// card's aria-label carries; the scenario waited forever on the pre-#624 name.
function ScenarioPluginStoreDetails({ plugin = "2D Asset Studio" }: { plugin?: string }) {
  const [opened, setOpened] = useState(false);
  const clicked = useRef(false);

  useEffect(() => {
    if (opened) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      if (!clicked.current) {
        const trigger = document.querySelector<HTMLButtonElement>(
          `button[aria-label="View details for ${plugin}"]`,
        );
        if (trigger) {
          clicked.current = true;
          trigger.click();
        }
      }
      if (document.querySelector('[role="dialog"][aria-labelledby]')) {
        setOpened(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [opened, plugin]);

  return (
    <>
      {opened ? null : <span data-scenario-loading="the plugin details drawer to open" hidden />}
      <PluginStorePage />
    </>
  );
}

function ScenarioComposerAttachment({ sessionId }: { sessionId: string }) {
  const [staged, setStaged] = useState(false);
  const pasted = useRef(false);

  useEffect(() => {
    if (staged) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const box = document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message']");
      if (box && !pasted.current) {
        pasted.current = true;
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", {
          value: {
            files: [
              new File(["fake png bytes"], "Screenshot 2026-08-19 at 14.05.png", { type: "image/png" }),
              new File(["fake log bytes"], "cadred.log", { type: "text/plain" }),
            ],
          },
        });
        box.dispatchEvent(event);
      }
      if (document.body.textContent?.includes("cadred.log")) {
        setStaged(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [staged]);

  return (
    <>
      {staged ? null : <span data-scenario-loading hidden />}
      <SessionPanel sessionId={sessionId} />
    </>
  );
}

/**
 * Opens the composer's model menu and leaves it open for the shot.
 *
 * Scoped by the trigger's own testid rather than by "the first closed disclosure":
 * the pane holds several, and {@link ScenarioOpenSummary} scopes its query for exactly that
 * reason. Polling rather than a single click because the trigger mounts after the transcript.
 */
function ScenarioOpenModelPicker({ sessionId }: { sessionId: string }) {
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (opened) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const trigger = document.querySelector<HTMLButtonElement>("button[data-testid='composer-model']");
      if (trigger?.getAttribute("aria-expanded") === "true") {
        setOpened(true);
        return;
      }
      if (trigger && !trigger.disabled) trigger.click();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [opened]);

  return (
    <>
      {opened ? null : <span data-scenario-loading="the model menu to open" hidden />}
      <SessionPanel sessionId={sessionId} />
    </>
  );
}

/**
 * The same, for the new-chat card's model menu.
 *
 * Its own component rather than a parameter on the one above: the two triggers are found differently
 * (the composer's has a testid, the card's has only its `aria-label`) and the card has *four* menus
 * in one row, so "the first closed trigger" would open the folder picker instead.
 */
function ScenarioOpenDraftModelPicker({ machineId }: { machineId: string }) {
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (opened) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const triggers = [...document.querySelectorAll<HTMLButtonElement>("button[aria-label='model']")];
      const trigger = triggers[0];
      if (trigger?.getAttribute("aria-expanded") === "true") {
        setOpened(true);
        return;
      }
      if (trigger && !trigger.disabled) trigger.click();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [opened]);

  return (
    <>
      {opened ? null : <span data-scenario-loading="the model menu to open" hidden />}
      <DraftPanel machineId={machineId} />
    </>
  );
}

/**
 * Renders the pane idle, then announces a running turn one frame later.
 *
 * A `requestAnimationFrame` rather than a bare `useEffect`: the effect runs before the browser has
 * laid the transcript out or scrolled it, so applying the event there would still be "the turn was
 * already running when the viewport first settled". One frame in, the initial auto-scroll has
 * happened and the reader is genuinely at the bottom of a transcript that overflows.
 */
function ScenarioTurnBegins({
  store,
  sessionId,
  seq,
}: {
  store: StoreApi<SessionState>;
  sessionId: string;
  seq: number;
}) {
  const [started, setStarted] = useState(false);
  useEffect(() => {
    if (started) return;
    const frame = requestAnimationFrame(() => {
      store.getState().applyEvent({
        type: "session.event",
        sessionId,
        seq,
        ts: new Date().toISOString(),
        event: { kind: "state_update", data: { state: "running" } },
      });
      setStarted(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [started, store, sessionId, seq]);

  return (
    <>
      {started ? null : <span data-scenario-loading="the turn to start" hidden />}
      <SessionPanel sessionId={sessionId} />
    </>
  );
}

/**
 * The Summary card's popover, opened (#1031).
 *
 * Clicked rather than seeded, for the reason the model-menu scenario gives: whether the card is open
 * is pane state behind a real control, so the shot is of what a click produces. Clicks only a toggle
 * that is in narrow mode and closed, and waits for the popover to be on screen.
 */
function ScenarioOpenSummary({ children }: { children: ReactNode }) {
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (opened) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      if (document.querySelector("[data-testid='summary-card'][data-mode='narrow']")) {
        setOpened(true);
        return;
      }
      const toggle = document.querySelector<HTMLButtonElement>(
        "button[data-testid='summary-toggle'][data-mode='narrow'][aria-expanded='false']",
      );
      if (toggle) toggle.click();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [opened]);

  return (
    <>
      {opened ? null : <span data-scenario-loading="the summary card to open" hidden />}
      {children}
    </>
  );
}

/**
 * One or two chats seeded for the Summary card scenarios. The second chat, when asked for, is a
 * quieter one with only a plan: two panes that each have something to summarise, and neither pinned.
 */
function seedSummaryChats(store: StoreApi<SessionState>, second: boolean, mock?: MockSessionTransport): [string, string | undefined] {
  const sessionId = seedActiveTranscript(store, "session-claude", summaryCardTranscript());
  // The git sections read the daemon (#1063); without this they would sit on "Reading git…".
  if (mock !== undefined) answerVcs(mock, sessionId);
  seedSession(
    store,
    claudeSession("agent-summary-docs", "C:/work/cadre", {
      machineId: "machine-studio",
      parentSessionId: sessionId,
      name: "Write the zh-CN strings",
    }),
  );
  if (!second) return [sessionId, undefined];
  seedSession(store, claudeSession("session-claude-2", "C:/work/cadre", { machineId: "machine-studio", name: "Second chat" }));
  seedTranscript(store, "session-claude-2", agentActivityTranscript());
  return [sessionId, "session-claude-2"];
}


/**
 * The interface-mode badge on the title row, opened.
 *
 * Clicked at the real control rather than seeded, for the reason {@link ScenarioOpenSummary} gives:
 * the disclosure is component state with no prop behind it, and a hand-built open panel would be a
 * picture of markup nobody ships. The query is scoped by the badge's own accessible name because
 * this pane holds other `aria-expanded` controls (the agent board is one), and an unscoped
 * `button[aria-expanded='false']` would click whichever rendered first and then wait forever.
 *
 * Scoped by **`data-testid`, not by the accessible name.** The name is translated (`interface mode:
 * Chat` / `界面模式：对话`), so a selector on it is a fixture that hangs forever the moment the page
 * is opened under `zh-CN` - which is the trap the harness has already been caught by once. Raised by
 * an independent review of this change.
 */
function ScenarioOpenModeBadge({ sessionId, width }: { sessionId: string; width?: string }) {
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (opened) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const badge = document.querySelector<HTMLButtonElement>("[data-testid='session-mode-badge'] button");
      if (badge?.getAttribute("aria-expanded") === "true") {
        setOpened(true);
        return;
      }
      badge?.click();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [opened]);

  const pane = <SessionPanel sessionId={sessionId} />;
  return (
    <>
      {opened ? null : <span data-scenario-loading="the mode badge to open" hidden />}
      {width === undefined
        ? pane
        // A pane narrower than the panel is wide, which is what a split editor hands this surface.
        : <div className="h-full border-x border-border" style={{ width }}>{pane}</div>}
    </>
  );
}

/**
 * A live round whose tool rows are opened by clicking them, as a reader would (#1029).
 *
 * A row's open state is its own `useState`, so there is no prop to seed it with: the shot drives
 * the real toggles. `openTargets` picks which calls to open by their header text or file path,
 * so the shot can leave some rows as the quiet one-line state they are by default.
 */
function ScenarioToolRows({
  sessionId,
  openTargets,
  width,
}: {
  sessionId: string;
  openTargets: readonly string[];
  width?: number;
}) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const rows = [...document.querySelectorAll<HTMLButtonElement>("[data-tool-call] button[data-tool-toggle]")];
      const wanted = rows.filter((row) => openTargets.some((fragment) => `${row.textContent} ${row.querySelector("[data-tooltip-label]")?.getAttribute("data-tooltip-label") ?? ""}`.includes(fragment)));
      if (wanted.length >= openTargets.length) {
        for (const row of wanted) if (row.getAttribute("data-tool-toggle") === "false") row.click();
        requestAnimationFrame(() => { if (!cancelled) setReady(true); });
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [ready, openTargets]);
  const pane = <SessionPanel sessionId={sessionId} />;
  return (
    <>
      {ready ? null : <span data-scenario-loading="the tool rows to open" hidden />}
      {width === undefined ? pane : <div className="h-full border-x border-border" style={{ width }}>{pane}</div>}
    </>
  );
}

/**
 * A finished round with its work opened, and the transcript scrolled into the middle of it.
 *
 * Two things only this shot can show. **The grouping**: five tool calls become two rows —
 * `Used 3 tools` and `Ran 2 commands` — split where the agent said
 * something between the bursts. And **the sticky header**: the pane is scrolled past the round's
 * prompt, so the header saying how long the round took is still at the top of the pane rather than
 * gone with it.
 *
 * Driven by clicking the real controls and setting a real `scrollTop`, because both are states with
 * no prop to seed: a `position: sticky` element that is not actually stuck looks identical to one
 * that is, and a screenshot taken before the scroll would prove nothing.
 */
function ScenarioExpandedRound({ sessionId }: { sessionId: string }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      // The failed round's header - the one with work worth looking at. Found by its round mark
      // rather than by its label, because the label is translated and these fixtures are English.
      const round = document.querySelectorAll<HTMLElement>("[data-round]")[1];
      /*
        Scoped to `[data-round-header]`, which is the handle that exists for this.

        It used to take the round's first `button[aria-expanded]`, and `Round.tsx` has warned that
        this is wrong for as long as the attribute has been there: a speaker name is a `UserCard`
        trigger, which carries `aria-expanded` and comes first in the round. That was survivable only
        while the name was hidden on most turns. It is drawn on every human turn now, so the loop
        clicked the card, opened a hover panel, waited for an `aria-expanded` that would never be
        `true` on the element it was watching, and photographed a round that never opened.
      */
      const header = round?.querySelector<HTMLButtonElement>("[data-round-header] button[aria-expanded]");
      const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]");
      if (header?.getAttribute("aria-expanded") === "true" && viewport) {
        // Far enough to take the round's prompt off the top, which is what leaves the header stuck.
        viewport.scrollTop = round!.offsetTop + 40;
        // One more frame, so the scroll is painted before `markReady` photographs it.
        requestAnimationFrame(() => { if (!cancelled) setReady(true); });
        return;
      }
      header?.click();
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [ready]);

  return (
    <>
      {ready ? null : <span data-scenario-loading="the round to open and scroll" hidden />}
      <SessionPanel sessionId={sessionId} />
    </>
  );
}

/**
 * The **models** half of a Providers page, scrolled into view.
 *
 * Everything about a custom model lives below the fold: the rows, the add form, and the two fields
 * it now has. A shot of the page top photographs the auth block for the fourth time and proves
 * nothing about them, and there is no prop that scrolls a settings body — so this scrolls the real
 * container, exactly as `ScenarioExpandedRound` does and for its stated reason: a state with no prop
 * to seed has to be driven rather than described.
 *
 * Anchored on the "Added by you" heading rather than on a pixel offset, so the shot keeps framing
 * the same thing when a paragraph above it grows.
 */
function ScenarioProviderModels({ heading }: { heading: string }): ReactElement {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const target = [...document.querySelectorAll<HTMLElement>("p")].find(
        (node) => node.textContent === heading,
      );
      if (target) {
        // Its own scroll parent, found rather than assumed: the settings body is a different
        // element on the modal and the page, and hard-coding either would silently no-op on the
        // other.
        let parent = target.parentElement;
        while (parent && parent.scrollHeight <= parent.clientHeight) parent = parent.parentElement;
        if (parent) parent.scrollTop = target.offsetTop - parent.offsetTop - 120;
        // One more frame, so the scroll is painted before `markReady` photographs it.
        requestAnimationFrame(() => {
          if (!cancelled) setReady(true);
        });
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => {
      cancelled = true;
    };
  }, [ready, heading]);
  return (
    <>
      {ready ? null : <span data-scenario-loading="the models half to scroll into view" hidden />}
      <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />
    </>
  );
}

/**
 * A session running in a terminal, with real bytes coming down the real channel.
 *
 * The frames go out through `MockSessionTransport`, so they travel the production path -
 * `engine.onEvent` -> `controller.ptyAttach` -> `ptyAction` -> `xterm.write()` - rather than being
 * poured into the renderer from the side. That is what makes the screenshot evidence of anything: a
 * terminal painted from a fixture string would look identical and prove nothing.
 *
 * The `data-scenario-loading` sentinel is load-bearing. `markReady` waits for it to disappear, and
 * xterm is loaded on demand, so without it a shot is taken of an empty pane while the module is still
 * in flight - and the Playwright assertions on the same page pass anyway, because they auto-retry.
 * That disagreement between the shot and the gate is exactly what this framework exists to prevent.
 */
function ScenarioTerminal({
  mock,
  sessionId,
  chunks,
  settleOn,
  kind = "terminal",
}: {
  mock: MockSessionTransport;
  sessionId: string;
  /** The screen, in the order the daemon would have produced it. The first entry is the snapshot. */
  chunks: string[];
  /** Text that only appears once the bytes have been rendered. */
  settleOn: string;
  kind?: "chat" | "terminal" | "diff";
}) {
  const [painted, setPainted] = useState(false);

  useEffect(() => {
    const [screen, ...rest] = chunks;
    mock.emit({
      type: "pty.snapshot",
      sessionId,
      cols: 80,
      rows: 24,
      // -1 is what a bridge reports for a ring with nothing in it yet, so the first chunk is seq 0.
      seq: -1,
      dataB64: b64(new TextEncoder().encode(screen ?? "")),
      truncated: false,
    });
    rest.forEach((chunk, index) => {
      mock.emit({ type: "pty.output", sessionId, seq: index, dataB64: b64(new TextEncoder().encode(chunk)) });
    });
  }, [mock, sessionId, chunks]);

  useEffect(() => {
    if (painted) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      if (document.querySelector(".xterm-rows")?.textContent?.includes(settleOn)) {
        setPainted(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [painted, settleOn]);

  return (
    <>
      {painted ? null : <span data-scenario-loading hidden />}
      <SessionPanel sessionId={sessionId} kind={kind} onOpenView={() => {}} />
    </>
  );
}

/**
 * A plausible agent screen, as the bytes a PTY actually emits.
 *
 * Split into a snapshot plus deltas so the scenario exercises both halves of the channel: the first
 * entry is what a late joiner is handed, the rest arrive as `pty.output` and must land in order.
 */
const TERMINAL_SCREEN: string[] = [
  "\u001b[1m\u001b[38;5;208m*\u001b[39m Claude Code\u001b[0m \u001b[2mv2.1.0\u001b[0m\r\n"
  + "\u001b[2m  C:/work/cadre  -  claude-opus-4\u001b[0m\r\n\r\n"
  + "\u001b[32m>\u001b[0m run the transport tests\r\n\r\n",
  "\u001b[36m*\u001b[0m \u001b[1mBash\u001b[0m(pnpm --filter @cadre/transport test)\r\n",
  "\u001b[2m  |\u001b[0m \u001b[32mv\u001b[0m src/relay.test.ts \u001b[2m(18)\u001b[0m\r\n",
  "\u001b[2m  |\u001b[0m \u001b[32mv\u001b[0m src/webrtc.test.ts \u001b[2m(24)\u001b[0m\r\n",
  "\u001b[2m  +\u001b[0m \u001b[1m\u001b[32m42 passed\u001b[0m\r\n\r\n",
  "\u001b[36m*\u001b[0m All three suites are green.\r\n\r\n\u001b[32m>\u001b[0m \u001b[7m \u001b[0m",
];

/** The line that only exists once the deltas have been written, not just the snapshot. */
const TERMINAL_SETTLE = "42 passed";

/** A session whose live binding is a PTY, which is what gates the terminal view. */
function seedPtySession(store: StoreApi<SessionState>, sessionId = "session-pty"): string {
  seedMachines(store, [MACHINES[0]]);
  seedSession(
    store,
    claudeSession(sessionId, "C:/work/cadre", {
      machineId: "machine-studio",
      name: "run the transport tests",
      lastSeq: 5,
      mode: "pty",
      model: "claude-opus-4",
      projectId: "project-cadre",
      worktreeId: "wt-terminal",
    }),
    { active: true },
  );
  seedTranscript(store, sessionId, transcriptSample());
  return sessionId;
}

/**
 * The other half of what the `diff` entry is gated on: a worktree, a VCS that reports file status,
 * and some files to report. Without all three the switch is right to hide it, which would make a
 * screenshot of "all three states" impossible to take.
 */
function seedDiffableWorktree(store: StoreApi<SessionState>, sessionId: string): void {
  const session = store.getState().sessions.get(sessionId);
  store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
  store.getState().applyEvent({
    type: "worktree.list.result",
    projectId: "project-cadre",
    worktrees: [{
      worktreeId: session?.worktreeId ?? "wt-terminal",
      projectId: "project-cadre",
      ref: "feat/pty-mode",
      path: "C:/work/cadre-pty",
      isPrimary: false,
      status: { state: "dirty", changedFiles: 2 },
      lastActivityAt: "2026-06-15T09:20:00.000Z",
    }],
  });
  store.getState().applyEvent({
    type: "worktree.status",
    worktreeId: session?.worktreeId ?? "wt-terminal",
    status: { state: "dirty", changedFiles: 2 },
    files: [
      { path: "packages/client/src/components/terminal/TerminalView.tsx", status: "added" },
      { path: "packages/client/src/components/SessionPanel.tsx", status: "modified" },
    ],
  });
}

/**
 * A machine, a project on it and a draft chat, ready to be posed.
 *
 * The scenarios below render `DraftPanel` directly rather than through the pane machinery, for the
 * same reason `OpenSpawnFlow` -- the helper this replaced -- rendered its dialog directly: the
 * composer is what the shot is of, and the editor part around it is another scenario's subject.
 *
 * The draft is **seeded** rather than driven through clicks, and that is a real difference from the
 * dialog it replaced. `SpawnFlow`'s radios had to be clicked because the click was the claim; a
 * draft's selections are persisted state, so seeding them is precisely the shape somebody returning
 * to a draft sees, and there is no transient control a click would be evidence of.
 */
/**
 * Prompt enhancement's fixtures (#1001): the #114 draft, the kind of rewrite a model gives it, and a
 * machine that has the feature switched on with Claude Sonnet.
 */
const ENHANCE_DRAFT = "将TODO List修改成可以多agent并行的list，明确每个agent做哪些工作\n拍板 4 个问题：gameplay-combat.md:65 的 300ms是指领先视觉前摇起点";
const ENHANCED_PROMPT = [
  "将现有 TODO List 重构为支持多 Agent 并行执行的任务清单，要求：",
  "",
  "1. 按工作域拆分为可并行的独立任务组，为每个 Agent 标注：负责范围、需修改的文件、输入依赖、产出物、完成判定标准。",
  "2. 标识任务间的依赖关系与必须串行的环节，避免多个 Agent 同时改动同一文件。",
  "3. 落实已拍板的决策：gameplay-combat.md:65 的 300ms 定义为“领先视觉前摇起点”，同步修正文档表述。",
  "4. 输出为结构化清单（按 Agent 分节 + 依赖关系说明），保留原 TODO 中未受影响的条目。",
].join("\n");
const ENHANCEMENT_ON = {
  settings: { enabled: true, vendor: "claude" as const, model: "claude-sonnet-5", instruction: "Prefer numbered steps." },
  version: "v1",
  ready: true,
  planReview: true,
};

/** The machine this window's scenarios run on, with the model list its provider advertised. */
function seedEnhancementMachine(store: StoreApi<SessionState>): void {
  seedMachines(store, [{
    ...MACHINES[0],
    models: [
      { vendor: "claude", id: "default", label: "Default", source: "vendor" },
      { vendor: "claude", id: "claude-sonnet-5", label: "Sonnet 5", source: "vendor" },
      { vendor: "claude", id: "claude-opus-4-8", label: "Opus 4.8", source: "vendor" },
      { vendor: "codex", id: "gpt-5.6-luna", label: "GPT-5.6 Luna", source: "vendor" },
    ],
  }]);
  store.getState().setMachinePromptEnhancement(MACHINES[0].machineId, ENHANCEMENT_ON);
}

/**
 * Let a spec append a transcript event to this scenario's session, the way the wire would.
 *
 * The store's `applyEvent` is what the transport calls, so a spec driving this exercises the whole
 * product path — converter, window, runtime commit, scroll box — rather than a DOM mutation that
 * would only ever test the scroll box.
 */
function installStreamHook(store: StoreApi<SessionState>, sessionId: string): void {
  let seq = 100_000;
  window.__cadreStreamEvent = (event) => {
    seq += 1;
    store.getState().applyEvent({
      type: "session.event",
      sessionId,
      seq,
      ts: new Date().toISOString(),
      event: event as never,
    });
  };
}

/**
 * A stand-in `enhancePrompt` that answers after `delayMs`, and honours Cancel the way the controller
 * does: an aborted request answers `cancelled` at once.
 */
function scenarioEnhancePrompt(delayMs: number): Controller["enhancePrompt"] {
  return (machineId, _draft, options) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        resolve({ type: "prompt.enhance.result", machineId, requestId: "scenario", outcome: "ok", text: options?.purpose === "plan" ? (_draft.includes("Requested revision:") ? "## Revised plan\n\n1. Test the parser.\n2. Implement the fix.\n3. Roll back if validation fails." : "## Proposed plan\n\nAssumption: the written task identifies the parser failure. No files have been inspected.\n\n" + Array.from({ length: 12 }, (_, i) => `${i + 1}. Add a regression case, make the smallest parser change, and verify the affected behavior.`).join("\n") + "\n\n### Validation\nRun focused parser tests and lint.\n\n### Risks\nConfirm ambiguous input formats before implementation.") : ENHANCED_PROMPT, ...(options?.purpose === "plan" ? { purpose: "plan" as const } : {}), vendor: "claude", model: "claude-sonnet-5" });
      }, delayMs);
      options?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve({ type: "prompt.enhance.result", machineId, requestId: "scenario", outcome: "cancelled" });
      });
    });
}

/**
 * Presses Enhance once the composer offers it, and holds the shot until the rewrite is in the field --
 * so the screenshot suite can photograph the *after* state without a Playwright step.
 */
function ScenarioAutoEnhance({ children }: { children?: React.ReactNode }) {
  const [done, setDone] = useState(false);
  const clicked = useRef(false);
  useEffect(() => {
    if (done) return;
    let cancelled = false;
    const poll = (): void => {
      if (cancelled) return;
      const button = document.querySelector<HTMLButtonElement>("button[aria-label='enhance prompt']");
      if (button && !button.disabled && !clicked.current) {
        clicked.current = true;
        button.click();
      }
      if (document.querySelector("[data-testid='enhance-notice']")) {
        setDone(true);
        return;
      }
      requestAnimationFrame(poll);
    };
    requestAnimationFrame(poll);
    return () => { cancelled = true; };
  }, [done]);
  return (
    <>
      {done ? null : <span data-scenario-loading hidden />}
      {children}
    </>
  );
}

function seedDraft(store: StoreApi<SessionState>, draft: Partial<DraftChat>, machineId = SIDEBAR_PROJECT.machineId): void {
  store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "project-cadre", worktrees: SIDEBAR_WORKTREES });
  store.getState().setDraft(machineId, draft);
}

/**
 * A session **born** in a terminal: `mode: "pty"` and nothing else.
 *
 * No worktree, so the switch holds exactly `Chat | Terminal` - the two views the user asked to be able
 * to move between, and the whole render the spawn-time choice produces. Distinct from
 * {@link seedPtySession} on purpose: that one adds a diffable worktree to show all three entries, which
 * is a different claim.
 */
function seedBornInTerminal(store: StoreApi<SessionState>, sessionId = "session-born-pty"): string {
  seedMachines(store, [MACHINES[0]]);
  seedSession(
    store,
    claudeSession(sessionId, "C:/work/cadre", {
      machineId: "machine-studio",
      name: "port the tail to blocks",
      lastSeq: 5,
      mode: "pty",
      model: "claude-opus-4",
    }),
    { active: true },
  );
  seedTranscript(store, sessionId, transcriptSample());
  return sessionId;
}


/**
 * A PTY session's transcript with the live activity light in a given state (§7.2 R1).
 *
 * The edge goes out through `MockSessionTransport`, so it travels the path a real one will -
 * `engine.onEvent` -> the store -> this render - rather than being poked into the
 * store from the side. `idle: undefined` emits nothing at all, which is the third state: a terminal
 * that has never reported must show no light rather than a stale one.
 */
function ScenarioPtyActivity({
  mock,
  sessionId,
  idle,
}: {
  mock: MockSessionTransport;
  sessionId: string;
  idle?: boolean;
}) {
  useEffect(() => {
    if (idle === undefined) return;
    mock.emit({ type: "pty.activity", sessionId, idle });
  }, [mock, sessionId, idle]);

  return <SessionPanel sessionId={sessionId} kind="chat" onOpenView={() => {}} />;
}

/**
 * Clicks one control after mount, so a scenario can photograph a state that only exists *after* a
 * press - a generated invite code being the case that needs it.
 *
 * A layout effect rather than an event in the spec, because a scenario is a screenshot target: the
 * page has to arrive already in the state, not reach it once something drives it.
 *
 * Searched from `document` and not from a wrapper node, which is the whole reason this comment is
 * here: a `Modal` renders through a Radix portal onto `document.body`, so its button is nowhere
 * inside the children this component wraps, and a scoped `querySelector` finds nothing and reports
 * nothing - the scenario photographs the *un*pressed state and looks merely disappointing rather
 * than broken. The label is the control's accessible name and unique on the page.
 */
function AutoPress({ label, children }: { label: string; children: ReactNode }) {
  useLayoutEffect(() => {
    document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.click();
  }, [label]);

  return <div className="h-full">{children}</div>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => { requestAnimationFrame(() => resolve()); });
}

/**
 * Whether Monaco has painted **more than one** `mtkN` colour class.
 *
 * TextMate tokenization is asynchronous - it runs after the editor first renders - and until it
 * lands every token carries the editor foreground, which is a single class. `workbench/theme.ts`
 * says the same thing from the other side: a theme without `tokenColors` makes "every TextMate
 * scope collapse onto one `mtk1` class". So "more than one colour on screen" *is* "tokenization
 * happened", and it is the whole of what these boots are waiting for.
 *
 * ## Why not the `>= 4` this used to count
 *
 * Because four is not a property of tokenization, it is a property of **how much of the document
 * is visible**. Measured on this machine at 1280x800: `editor-file` paints 9 classes,
 * `editor-markdown-source` 6, and `editor-markdown-side-by-side` - the same markdown in a
 * half-width pane, where word wrap fits fewer source lines on screen - exactly 4. A wait that must
 * never expire cannot be keyed on a number that clears its own threshold by zero margin and would
 * drop below it if the viewport, the wrap column or the fixture's first lines ever changed.
 *
 * And the extra three buy nothing. Sampling every animation frame from the first script the page
 * runs, across 16 loads under 6x CPU throttling, the count goes `0 -> 1 -> terminal` in one step
 * every time; no run ever showed a partial plateau between 2 and terminal-1. So `> 1` and `>= 4`
 * name the same instant, and only one of them also names the viewport.
 *
 * `e2e/scenarios.spec.ts` still asserts `>= 4`, deliberately: an assertion may be stronger than
 * the settle condition. The wait's job is "the asynchronous thing happened"; the spec's job is
 * "and it produced enough colours to prove the grammars are real". Nothing observable from the
 * DOM *proves* tokenization is complete - if Monaco ever did plateau mid-viewport, this would
 * clear early and the spec would fail as "expected >= 4, received 2". That is still the better
 * failure: it names the real state, where the shape removed here published `ready=true` over an
 * editor painting one colour and left the spec to be wrong about something else.
 *
 * Document-wide rather than scoped to one editor, as the count it replaces was. Sound because no
 * scenario reaching these waits has a second Monaco instance to borrow colours from: measured,
 * `editor-markdown` has 0 editors, and `editor-markdown-source` and
 * `editor-markdown-side-by-side` have exactly 1 - the one under test. A scenario that opened two
 * would have to scope this.
 */
function editorTokenized(): boolean {
  const seen = new Set<string>();
  for (const element of document.querySelectorAll(".monaco-editor [class*='mtk']")) {
    const match = /(?:^|\s)(mtk\d+)(?:\s|$)/.exec(element.className);
    if (match) {
      seen.add(match[1]!);
      if (seen.size > 1) return true;
    }
  }
  return false;
}

/**
 * Hold a scenario's `data-scenario-loading` marker until the thing it is waiting for has
 * **happened** - never on the strength of a timer that ran out.
 *
 * ## Why there is no bound here
 *
 * Every wait in this file used to be `for (attempts < N && !condition)` and then carry on
 * regardless. That shape cannot distinguish *finished* from *not started*: past `N` polls the
 * marker came down whether or not the condition held, the page published
 * `data-scenario-ready=true` over a half-built screen, and the spec that asserted against it
 * failed somewhere else entirely - blaming the renderer, the grammars or whichever test drew the
 * short straw. It is the same defect as #56 in `markReady` and #67 in `MarkdownDocumentBoot`, and
 * it is not hypothetical here: stalling `onig.wasm` by 12 s past the 400x25 ms budget makes
 * `editor-file` report ready with **one** token class, which is precisely the uncoloured editor
 * `e2e/scenarios.spec.ts` then measures.
 *
 * So the escape hatch is gone. `scenarios/main.tsx`'s frame budget is the single bound - one
 * budget shared by the whole page rather than one per wait, so a stall cannot outlive Playwright's
 * own timeout unnoticed - and its expiry publishes `data-scenario-ready=failed` naming what was
 * outstanding, because `markersCleared` folds this marker's **value** into the published step.
 * Hence `outstanding()` returns reasons rather than a boolean: they are the failure message.
 *
 * Frames rather than a 25 ms timer, for the same reason that budget counts frames: a runner slow
 * enough to need the extra time is slow at painting too, the two then tick together, and polling
 * faster than the browser can paint only spends CPU on the very work being waited for.
 *
 * Resolves `false` only when the component unmounted mid-wait - the one exit that is not "the
 * condition happened" - so callers stop rather than proceed on a dead tree.
 *
 * Callers re-query the element they waited for and assert it non-null. That is sound, and worth
 * saying because it looks like a check-then-use race: `resolve` runs inside a
 * `requestAnimationFrame` callback (or, when the condition already holds, inside the effect), and
 * the awaiting continuation is a **microtask** of that same task. React commits from Scheduler
 * tasks and layout effects, none of which can interleave with a microtask checkpoint, so no
 * commit can remove the node between the test and the use. Put an `await` between them and that
 * stops being true.
 */
function settleWhen(
  marker: { readonly current: HTMLElement | null },
  outstanding: () => readonly string[],
  alive: () => boolean,
): Promise<boolean> {
  return new Promise((resolve) => {
    const tick = (): void => {
      if (!alive()) {
        resolve(false);
        return;
      }
      const missing = outstanding();
      if (missing.length === 0) {
        // Cleared, not left behind. A boot does more between its waits than wait - dynamic
        // imports, `buddyLayoutSettled()`, a scroll, an animation beat - and a reason left on the
        // marker would make a stall in any of those report the *previous* step as outstanding.
        // Empty puts the page back to the generic "a marker never cleared", which `markersCleared`
        // filters values out of; a wrong reason is worse than no reason.
        marker.current?.setAttribute("data-scenario-loading", "");
        resolve(true);
        return;
      }
      // Written straight onto the node rather than held in React state, exactly as
      // `MarkdownDocumentBoot` does: this changes on most frames early on, and re-rendering the
      // scenario to relabel its own loading marker would be work taken from what it waits for.
      marker.current?.setAttribute("data-scenario-loading", missing.join(", "));
      requestAnimationFrame(tick);
    };
    tick();
  });
}

/** `outstanding()` for a single condition: the reason, or nothing when it holds. */
function unless(held: boolean, reason: string): readonly string[] {
  return held ? [] : [reason];
}

/**
 * The rendered markdown pane, once its React body has actually mounted.
 *
 * `[data-cadre-markdown-pane]` is the host the pane creates in `createEditor`, and it exists the
 * moment the tab opens - before the text model has resolved. `[data-markdown-pane]` is the React
 * body inside it, so it is the one that answers "is the document on screen".
 */
function markdownPaneBody(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-cadre-markdown-pane] [data-markdown-pane]");
}

/** Whether the preview's local image has been read through the provider and drawn. */
function markdownImagePainted(): boolean {
  return document.querySelector('img[data-markdown-image="painted"]') !== null;
}

/**
 * The workbench, booted and settled.
 *
 * Everything below this point is the production path: `initWorkbench` builds the
 * real service graph, `AppShell` attaches the sidebar and editor parts, the file
 * explorer reads through the `cadre://` provider, and a session tab is a real
 * `SessionEditorInput` in a real editor group.
 *
 * The component's whole job is to hold `data-scenario-loading` until the thing
 * being screenshotted actually exists, so a shot is never taken mid-boot.
 *
 * ## `?restore` - the boot that opens nothing
 *
 * A restore test that re-opens the fixture on the way up cannot fail. Reload the
 * page and this component opens `BUDGETS.md` again, so a tab the editor part
 * *dropped* is silently recreated and the assertion passes against a layout that
 * was never restored - which is exactly how a broken serializer, or one
 * registered too late, would go unnoticed. With `?restore` in the URL the boot
 * opens nothing at all, so the only thing that can put a tab on screen is the
 * persisted layout.
 *
 * A URL parameter rather than a scenario variant because the two pages have to be
 * the *same* scenario: the editor part's memento is keyed on the workspace, and a
 * second scenario id would be a second fixture writing the same key.
 */
function WorkbenchBoot({
  machineId,
  openPath,
  dirty,
  buddy = false,
  openSecondSession,
  markdown = false,
  markdownSource = false,
  markdownSideBySide = false,
  markdownScrollLine,
  pressSplitEditor = false,
  pressWaitingRow = false,
  pressAskParent = false,
  pressMcpStrip = false,
  chooseFile = false,
  openSearch = false,
  searchQuery,
  workspacePage,
  openSubagent,
  openShell,
  openReview,
  openToolDiff,
  openOutsideEdits = false,
  openGitDiff,
  openPlugin = false,
}: {
  machineId: string;
  openPath?: string;
  dirty?: boolean;
  /** Settle buddy mode's arrangement before the page is called ready. */
  buddy?: boolean;
  /** Open a second session tab, so a mode's answer to "two sessions" is visible. */
  openSecondSession?: string;
  /**
   * Open this subagent's tab once the session is on screen - the way a strip row does it. After the
   * session rather than before, because a subagent is a *reference*: it belongs beside the active
   * chat, and opening it first would make it the thing the chat opens beside.
   */
  openSubagent?: string;
  /** Open this shell's pane once the session is on screen, for `openSubagent`'s reason. */
  openShell?: { sessionId: string; taskId: string };
  /** Open this session's Review tab once the session is on screen, for `openSubagent`'s reason. */
  openReview?: { sessionId: string; path?: string; openScopeMenu?: boolean };
  /**
   * Open the last round's work, then the edit call whose header title contains `title`, and wait for
   * its inline diff to colour. With `openDiff`, press the row's "Open diff" button too.
   */
  openToolDiff?: { title: string; openDiff?: boolean };
  /** Unfold every turn card's "N files outside the workspace" row, and scroll to the last card. */
  openOutsideEdits?: boolean;
  /**
   * Open one git diff of `session-editor`'s checkout in its Review tab: a commit, or the working
   * tree's changes to one file. Through `setReviewTarget` + `openReviewEditor`, which is what the
   * plugin bridge's `openReviewDiff` does - the card's built-in git rows that used to be the door
   * are gone (#1103), and the Review tab drawing a git diff is still shipped.
   */
  openGitDiff?: "commit" | "worktree";
  /** `openPath` resolves to the markdown preview pane rather than to a Monaco text editor. */
  markdown?: boolean;
  markdownSource?: boolean;
  /** Put the pair into Side by side and settle on *both* halves being on screen. */
  markdownSideBySide?: boolean;
  /** Scroll the source editor to this 0-based line and let sync carry the preview with it. */
  markdownScrollLine?: number;
  /** Press VS Code's Split Editor button once everything else has settled. */
  pressSplitEditor?: boolean;
  /** Press the "Waiting for N background agents" row so the capture shows its expansion. */
  pressWaitingRow?: boolean;
  /**
   * With `openSubagent`, press its header's "Ask the parent" (#999) and settle on the parent's
   * composer holding the draft. Throws rather than shooting an empty composer.
   */
  pressAskParent?: boolean;
  /** Press the MCP strip above the composer, and settle on the column it opens. */
  pressMcpStrip?: boolean;
  /** With `pressSplitEditor`, press the previewer's own **Choose a file...** and open the picker. */
  chooseFile?: boolean;
  /**
   * Open the search page from the sidebar's workspace nav and land the caret in its query box.
   *
   * Independent of `pressSplitEditor`: search is a page in the editor area, not the split
   * previewer column the first attempt put it in.
   */
  openSearch?: boolean;
  /** With `openSearch`, put this query in the box and run it before the page is called ready. */
  searchQuery?: string;
  /**
   * Open one of the workspace nav's other two pages, so a shot can show the sidebar, the chat list
   * and a page side by side - which is the layout claim the nav makes.
   */
  workspacePage?: "settings" | "members";
  /**
   * Open an editor plugin from the plugin store after the editor layout has
   * settled: `true` is Asset Studio, or name the plugin.
   */
  openPlugin?: boolean | PluginOpenTarget;
}) {
  const [ready, setReady] = useState(false);
  /** The loading marker below, so each wait can say on it what it is still waiting for. */
  const marker = useRef<HTMLDivElement>(null);
  // The scenario's own store, not a module singleton: `setLayoutMode` on the
  // handle has to move the store this shell is rendering from, which is the one
  // the provider above holds.
  //
  // Left out of the effect's dependencies because the identity cannot change:
  // `workbenchScenario` calls `createSessionStore()` once while building the
  // element it returns, and hands that one store to the provider - so there is no
  // second store for the captured one to go stale against. A scenario that ever
  // swapped stores mid-page would have to put this back in the array, and would
  // re-boot the whole workbench doing it.
  const store = useStoreApi();

  useEffect(() => {
    let cancelled = false;
    const alive = (): boolean => !cancelled;
    void (async () => {
      const workbench = await import("../workbench/services.js");
      await workbench.workbenchReady();
      // Restore-only: see the header. Everything below the open branches still
      // runs, so the handle exists and the page still settles.
      const restoreOnly = new URLSearchParams(window.location.search).has("restore");
      // The lazy shell opens the initial session after its own mount. Wait for that
      // before opening fixtures so a later shell effect cannot replace their tabs.
      if (!restoreOnly && store.getState().activeSessionId) {
        if (!(await settleWhen(marker, () => unless(document.querySelector("[data-session-panel]") !== null, "the initial session pane to mount"), alive))) return;
      }
      // **Before** the file, and that ordering is buddy mode's semantics rather than a
      // detail: activating a session tab makes that session active, and a session
      // switch clears the right group (§2.2). A file opened first would belong to the
      // outgoing session and be closed a moment later - correct behaviour, and the
      // wrong picture of "a file open beside the session you are working in".
      if (!restoreOnly && openSecondSession !== undefined) {
        const panes = await import("../workbench/panes.js");
        await panes.openSessionEditor(openSecondSession);
      }
      if (restoreOnly) {
        // Nothing to wait for that this boot caused - the layout restore is the
        // subject, and the test's own assertions poll for it.
      } else if (openPath && markdown) {
        await workbench.openFileEditor(machineId, openPath);
        // The pane resolves its text model asynchronously, so "the tab is open" is not "the
        // document is on screen". Reachable for every scenario that gets here: `markdown` is set
        // only by `openMarkdown`, whose path is always the fixture `.md`, and a `.md` always
        // resolves to this pane.
        if (!(await settleWhen(marker, () => unless(markdownPaneBody() !== null, "the markdown pane to mount"), alive))) {
          return;
        }
        // The local image is read through the provider and painted from a `data:` URL, all of it
        // after first paint - a shot taken before it lands shows a placeholder chip and looks
        // exactly like the image wiring not existing. Reachable for the same reason: the fixture
        // document always carries the image and `workbenchScenario` always installs the PNG.
        if (
          !(await settleWhen(
            marker,
            () => unless(markdownImagePainted(), "the preview's local image to paint"),
            alive,
          ))
        ) {
          return;
        }
        if (markdownSource) {
          markdownPaneBody()?.querySelector<HTMLElement>("[data-markdown-show-source]")?.click();
          // The swap re-resolves the editor and mounts Monaco, which then has to tokenize.
          if (!(await settleWhen(marker, () => unless(editorTokenized(), "the markdown source to tokenize"), alive))) {
            return;
          }
        }
        if (markdownSideBySide) {
          // Through the pane's own button, so the screenshot is of the affordance a user would
          // press rather than of a command only a test can reach.
          //
          // The button is **absent in buddy mode**, and that is the subject of the
          // `buddy-markdown-no-side-by-side` shot rather than a failure to set it up: buddy allows
          // at most two groups, so a third column for the preview could not survive, and the pane
          // withholds the control instead of offering one that flashes and vanishes. Optional
          // chaining alone made that case *hang* rather than fail — the click was a silent no-op
          // and the wait below then blocked for 25s on a source half that must never mount, which
          // is how the scenario reported "still waiting for the source half to mount" while the
          // product was doing exactly what the scenario is named for.
          const sideBySide = markdownPaneBody()
            ?.querySelector<HTMLElement>('[data-markdown-mode-button="sideBySide"]');
          sideBySide?.click();
          // Both halves, and the source half tokenized: a shot of a side-by-side view whose left
          // pane is still uncoloured is a shot of the wrong moment.
          //
          // The Monaco half is named explicitly because the pane body alone tests nothing here -
          // it has been on screen since the wait above and stays on screen in preview-only mode,
          // so a condition made only of it and a document-wide token count would hold before the
          // button was even pressed. Measured, the mode switch is the transition
          // `.monaco-editor` 0 -> 1; the pane body is kept as the other half's liveness.
          //
          // Gated on **buddy**, not on whether the button happened to be there. Those are the same
          // thing today and would stop being the same thing the moment the selector was renamed:
          // a guard that reads "no control, nothing to wait for" turns a real regression into a
          // preview-only screenshot that passes. Only buddy is allowed to have no control, so
          // everywhere else its absence is a settle condition that never holds and the shot fails
          // naming it. Skipped rather than returned early in buddy, because the boot has steps
          // after this one that settle the page.
          if (
            !(await settleWhen(
              marker,
              () => (buddy
                ? []
                : [
                    ...unless(sideBySide != null, "the side by side control to exist"),
                    ...unless(markdownPaneBody() !== null, "the preview half to stay on screen"),
                    ...unless(document.querySelector(".monaco-editor") !== null, "the source half to mount"),
                    ...unless(editorTokenized(), "the source half to tokenize"),
                  ]),
              alive,
            ))
          ) {
            return;
          }
          if (markdownScrollLine !== undefined) {
            await scrollMarkdownSourceToLine(markdownScrollLine);
            // The preview follows through the sync's own path, which is asynchronous by way of the
            // scroll event; two frames is enough for it to land and be laid out.
            await nextFrame();
            await nextFrame();
          }
        }
      } else if (openPath) {
        await workbench.openFileEditor(machineId, openPath);
        // Reachable for every scenario that gets here: the plain-editor branch always opens the
        // `sample.ts` fixture, which `seed.ts` keeps "deliberately dense in TextMate scopes".
        if (!(await settleWhen(marker, () => unless(editorTokenized(), "the editor to tokenize"), alive))) return;
        if (dirty) {
          await typeIntoActiveEditor("// unsaved scenario edit\n");
          // The edit reaches the tab through VS Code's working-copy service, so the marker is not
          // on screen when `applyEdits` returns. Waited here rather than inside the helper on
          // purpose: a helper that returns early on a missing model would skip its own wait and let
          // the page settle over a clean tab, which is the shape being removed.
          if (
            !(await settleWhen(
              marker,
              () => unless(document.querySelector(".tab.dirty") !== null, "the tab to show its unsaved marker"),
              alive,
            ))
          ) {
            return;
          }
        }
      }
      if (buddy) {
        // The arrangement is asynchronous by construction - it reacts to the opens
        // above - so a shot taken now would catch the moment before the split. Wait for the
        // enforcer (`AppShell` starts it from an effect) and then settle it. Reachable wherever it
        // is reached: `buddy` is exactly `layoutMode === "buddy"`, the mode `AppShell` attaches the
        // enforcer for.
        const { activeBuddyLayout, buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        if (
          !(await settleWhen(
            marker,
            () => unless(activeBuddyLayout() !== undefined, "buddy mode's layout enforcer to attach"),
            alive,
          ))
        ) {
          return;
        }
        await buddyLayoutSettled();
        await nextFrame();
        await nextFrame();
      }
      if (openSubagent !== undefined) {
        // Through the same door a strip row uses, so the shot is of the product's own open and not
        // of a test-only route. In buddy mode the reference lands in the right group and the
        // enforcer has nothing to correct; waited on all the same, for `pressSplitEditor`'s reason.
        const { openSubagentEditor } = await import("../workbench/subagentPane.js");
        await openSubagentEditor(openSubagent);
        // The read-only note is the pane's last row, where a session's composer would be - so it is
        // the thing to wait for, and asserting *it* rather than a composer is the point of the shot.
        const mounted = (): boolean => document.querySelector("[data-cadre-subagent-pane] [data-testid='subagent-read-only']") !== null;
        for (let attempts = 0; attempts < 200 && !mounted(); attempts += 1) await sleep(25);
        if (!mounted()) throw new Error("openSubagent: the subagent pane never mounted its read-only note");
        const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        await buddyLayoutSettled();
        await nextFrame();
        await nextFrame();
      }
      if (openOutsideEdits) {
        const toggles = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>("[data-turn-edits-outside-toggle][aria-expanded='false']")];
        for (let attempts = 0; attempts < 200 && document.querySelector("[data-turn-edits-outside-toggle]") === null; attempts += 1) await sleep(25);
        if (document.querySelector("[data-turn-edits-outside-toggle]") === null) throw new Error("openOutsideEdits: no turn card has files outside the workspace");
        for (const toggle of toggles()) toggle.click();
        await nextFrame();
        // The first scoped turn's card, by its key, whatever else the scenario appended after it.
        const first = document.querySelector<HTMLElement>('[data-turn-edits="toolu_scope_0"]');
        if (first === null) throw new Error("openOutsideEdits: the scoped turn drew no card");
        // The transcript's own scroller, as `openToolDiff` below finds it, so the workbench stays put.
        let scroller = first.parentElement;
        while (scroller && getComputedStyle(scroller).overflowY !== "auto" && getComputedStyle(scroller).overflowY !== "scroll") scroller = scroller.parentElement;
        if (scroller) scroller.scrollTop += first.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 56; // below the sticky round header
        await nextFrame();
        await nextFrame();
      }
      if (openToolDiff !== undefined) {
        // The real controls, in the order a reader uses them: the finished round has folded its
        // work away, the edits are grouped under one line, and the call itself opens its card.
        const until = async (what: string, test: () => boolean): Promise<void> => {
          for (let attempts = 0; attempts < 200 && !test(); attempts += 1) await sleep(25);
          if (!test()) throw new Error(`openToolDiff: ${what}`);
        };
        const rounds = [...document.querySelectorAll<HTMLElement>("[data-round-header] button[aria-expanded]")];
        const round = rounds[rounds.length - 1];
        if (round?.getAttribute("aria-expanded") === "false") round.click();
        const row = (): HTMLButtonElement | undefined =>
          [...document.querySelectorAll<HTMLButtonElement>("[data-tool-call] button[data-tool-toggle]")].find((b) => `${b.textContent} ${b.querySelector("[data-tooltip-label]")?.getAttribute("data-tooltip-label") ?? ""}`.includes(openToolDiff.title));
        await until("the round's work never showed", () => document.querySelector("[data-tool-run], [data-tool-call]") !== null);
        if (!row()) {
          for (const group of document.querySelectorAll<HTMLButtonElement>("[data-tool-run] > button[data-tool-toggle='false']")) group.click();
        }
        await until(`no tool row titled "${openToolDiff.title}"`, () => row() !== undefined);
        if (row()!.getAttribute("data-tool-toggle") === "false") row()!.click();
        const call = () => row()!.closest("[data-tool-call]");
        await until("the inline diff never coloured", () => call()?.querySelector('[data-tool-diff] [data-diff-line] span[class^="mtk"]') != null);
        if (openToolDiff.openDiff) {
          call()!.querySelector<HTMLElement>("[data-tool-open-diff]")!.click();
          await until("the Review never opened on the call", () => document.querySelector("[data-cadre-review-pane] [data-review-file]") !== null);
          await until("the Review's rows were never tokenized", () => document.querySelector('[data-cadre-review-pane] [data-diff-line] span[class^="mtk"]') !== null);
        }
        const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        await buddyLayoutSettled();
        await nextFrame();
        // The transcript's own scroller, not `scrollIntoView`, which also scrolls the workbench.
        let scroller = call()!.parentElement;
        while (scroller && getComputedStyle(scroller).overflowY !== "auto" && getComputedStyle(scroller).overflowY !== "scroll") {
          scroller = scroller.parentElement;
        }
        if (scroller) {
          const top = call()!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          scroller.scrollTop += top - 8;
        }
        await nextFrame();
        await nextFrame();
      }
      if (openReview !== undefined) {
        // The same door the turn card's Review button uses.
        const { openReview: open } = await import("../components/openReview.js");
        await open(openReview.sessionId, { kind: "last" }, openReview.path);
        const pane = "[data-cadre-review-pane]";
        const mounted = (): boolean => document.querySelector(`${pane} [data-review-file]`) !== null;
        for (let attempts = 0; attempts < 200 && !mounted(); attempts += 1) await sleep(25);
        if (!mounted()) throw new Error("openReview: the Review pane never listed a file");
        // Syntax colour arrives once the grammars register; a grey diff is the failure this waits out.
        const coloured = (): boolean => document.querySelector(`${pane} [data-diff-line] span[class^="mtk"]`) !== null;
        for (let attempts = 0; attempts < 400 && !coloured(); attempts += 1) await sleep(25);
        if (!coloured()) throw new Error("openReview: the Review pane's rows were never tokenized");
        const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        await buddyLayoutSettled();
        await nextFrame();
        await nextFrame();
        if (openReview.path !== undefined) {
          // Laid out now, so ask again: the first scroll ran before the column had its width.
          const { setReviewTarget } = await import("../diff/reviewTarget.js");
          setReviewTarget(openReview.sessionId, { scope: { kind: "last" }, path: openReview.path });
          await nextFrame();
          await nextFrame();
        }
        if (openReview.openScopeMenu) {
          // A Radix trigger opens on `pointerdown`, which `click()` never sends. See `AutoOpenMenu`.
          const trigger = document.querySelector<HTMLElement>(`${pane} [data-review-scope]`);
          if (!trigger) throw new Error("openReview: no scope menu trigger");
          trigger.click();
          for (let attempts = 0; attempts < 200 && !document.querySelector('[role="menu"]'); attempts += 1) await sleep(25);
          if (!document.querySelector('[role="menu"]')) throw new Error("openReview: the scope menu never opened");
          await sleep(300);
        }
      }
      if (openGitDiff !== undefined) {
        const { setReviewTarget } = await import("../diff/reviewTarget.js");
        const { openReviewEditor } = await import("../workbench/reviewPane.js");
        const { commitTarget, worktreeTarget } = await import("../components/git/gitModel.js");
        // The fixture's (`answerVcs`): this chat's newest commit, and its first changed file.
        const target = openGitDiff === "commit"
          ? commitTarget(GIT_FIXTURE_COMMIT_SHA)
          : worktreeTarget(GIT_FIXTURE_CHANGED_PATH);
        setReviewTarget("session-editor", { scope: { kind: "diff", target } });
        await openReviewEditor("session-editor");
        // Waited on the *fetch*: the pane's file list is empty until `vcs.diff` answers.
        const listed = (): boolean => {
          const pane = document.querySelector("[data-cadre-review-pane] [data-review-file]");
          return pane !== null && pane.textContent !== "";
        };
        for (let attempts = 0; attempts < 200 && !listed(); attempts += 1) await sleep(25);
        if (!listed()) throw new Error("openGitDiff: the Review never listed the diff");
        const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        await buddyLayoutSettled();
        await nextFrame();
        await nextFrame();
      }
      if (openShell !== undefined) {
        // The same door a strip row uses. Waited on the *log* having text rather than on the pane
        // mounting, because the shot is of the output: the mock answers the first read on a tick.
        const { openShellEditor } = await import("../workbench/shellPane.js");
        await openShellEditor(openShell.sessionId, openShell.taskId);
        const filled = (): boolean => {
          const log = document.querySelector("[data-cadre-shell-pane] [data-testid='shell-log']");
          return log !== null && (log.textContent ?? "").includes("\n");
        };
        for (let attempts = 0; attempts < 200 && !filled(); attempts += 1) await sleep(25);
        if (!filled()) throw new Error("openShell: the shell pane never showed its first window");
        const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        await buddyLayoutSettled();
        await nextFrame();
        await nextFrame();
      }
      if (pressWaitingRow) {
        // Pressed **after everything else has settled**: the row mounts with the last chunk of the
        // transcript, so a click that lands mid-boot is undone when the view re-renders under it.
        // Bounded, and it throws rather than shooting a closed row and calling it expanded.
        let opened = false;
        for (let attempt = 0; attempt < 60 && !opened; attempt += 1) {
          const row = document.querySelector<HTMLElement>("[data-testid='waiting-agents'] button");
          if (row === null) throw new Error("pressWaitingRow: no waiting-agents row in the transcript");
          if (row.getAttribute("aria-expanded") !== "true") row.click();
          await nextFrame();
          opened = document.querySelector("[data-waiting-agent]") !== null;
        }
        if (!opened) throw new Error("pressWaitingRow: the row did not open");
      }
      if (pressAskParent) {
        const button = document.querySelector<HTMLElement>("[data-cadre-subagent-pane] [data-testid='subagent-ask-parent']");
        if (button === null) throw new Error("pressAskParent: no Ask the parent action in the subagent header");
        button.click();
        const drafted = (): boolean =>
          [...document.querySelectorAll<HTMLTextAreaElement>("[data-session-panel='session-editor'] textarea[data-cadre-composer]")]
            .some((field) => field.value.trim() !== "");
        for (let attempts = 0; attempts < 200 && !drafted(); attempts += 1) await sleep(25);
        if (!drafted()) throw new Error("pressAskParent: the parent's composer never received the draft");
        await nextFrame();
        await nextFrame();
      }
      if (pressSplitEditor) {
        // VS Code's own button, found by its label rather than by a `data-` hook: it is not our
        // markup, and pressing what the user presses is the whole point of shooting this one.
        const button = document.querySelector<HTMLElement>(
          '[aria-label="Editor actions"] a[aria-label^="Split Editor"]',
        );
        // Thrown rather than skipped with `?.`, so a selector that stops matching - relabelled
        // action, changed markup, wrong editor active - leaves a console error and an unfinished
        // boot instead of quietly shooting a window with nothing in it.
        //
        // It does **not** fail the run: `markReady` in `main.tsx` gates on the loading wrapper and
        // the workbench parts, not on this effect, so the page is marked ready either way and the
        // rejection is unhandled. That is the harness's contract for every boot step here, not
        // something this one changes. The gate for the behaviour is the e2e test
        // ("Split Editor opens a file previewer"), which asserts the column and does fail without
        // it; this scenario is the picture.
        if (!button) throw new Error("pressSplitEditor: no Split Editor action in the editor title bar");
        button.click();
        // The press opens an editor, which is several awaits away - and buddy mode then has to
        // arrange the column it lands in. Waited on rather than assumed, for the same reason.
        for (
          let attempts = 0;
          attempts < 200 && !document.querySelector("[data-cadre-preview-empty]");
          attempts += 1
        ) {
          await sleep(25);
        }
        if (!document.querySelector("[data-cadre-preview-empty]")) {
          throw new Error("pressSplitEditor: Split Editor was pressed and no previewer opened");
        }
        const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        await buddyLayoutSettled();
        await nextFrame();
        await nextFrame();
        if (chooseFile) {
          // Our own markup this time, so a role query rather than a `data-` hook: the button is
          // what a user presses, and its label is part of what the screenshot is evidence for.
          const choose = [...document.querySelectorAll<HTMLButtonElement>("[data-cadre-preview-empty] button")]
            .find((candidate) => candidate.textContent?.startsWith("Choose a file"));
          if (!choose) throw new Error("chooseFile: the previewer offered no Choose a file... button");
          choose.click();
          /*
            The picker lists a directory over the transport before it has rows to show, so "the
            dialog is mounted" is not "the dialog is worth photographing".

            A row of the *tree*, which is what the picker is now: it loads two VS Code modules
            dynamically and then reveals its opening path by expanding every ancestor, so there is a
            visible dialog with an empty tree in it for several frames. This used to look for a
            button whose label started with `[`, which was the flat picker's way of drawing a
            directory -- a probe that cannot fail loudly, because a condition that is never met just
            spends its attempts and then reports the picker as empty.
          */
          const listed = (): boolean =>
            document.querySelector('[role="dialog"] .cadre-path-label') !== null;
          for (let attempts = 0; attempts < 200 && !listed(); attempts += 1) await sleep(25);
          if (!listed()) throw new Error("chooseFile: the picker listed nothing to choose from");
          await nextFrame();
          await nextFrame();
        }
      }
      if (pressMcpStrip) {
        // Our own markup: the icon-only plug button is what a user presses to open the column.
        const button = document.querySelector<HTMLElement>('[data-testid="mcp-strip"]');
        if (!button) throw new Error("pressMcpStrip: no MCP plug in the composer");
        button.click();
        for (
          let attempts = 0;
          attempts < 200 && !document.querySelector("[data-cadre-mcp-pane]");
          attempts += 1
        ) {
          await sleep(25);
        }
        if (!document.querySelector("[data-cadre-mcp-pane]")) {
          throw new Error("pressMcpStrip: the strip was pressed and no MCP column opened");
        }
        const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
        await buddyLayoutSettled();
        await nextFrame();
        await nextFrame();
      }
      if (openSearch) {
        /*
          Search is a dialog now, opened from the icon beside the machine switcher. Driven through
          the module route rather than by clicking the icon, because the icon is what
          `WorkspaceNav.test.tsx` covers and a screenshot that failed on its label would be
          reporting the wrong thing.
        */
        const { openWorkspacePage } = await import("../components/workspacePages/route.js");
        openWorkspacePage("search");
        const boxOf = (): HTMLInputElement | null =>
          document.querySelector<HTMLInputElement>("[data-cadre-search-input]");
        for (let attempts = 0; attempts < 200 && !boxOf(); attempts += 1) await sleep(25);
        const box = boxOf();
        if (!box) throw new Error("openSearch: the search page carried no query box");
        // Focused for the caret, not for a fold: on a page the syntax card is simply visible.
        box.focus();
        await nextFrame();
        if (searchQuery !== undefined) {
          /*
            Published as an intent rather than typed into the box, because the box is controlled:
            assigning `input.value` would move the DOM and leave React's state behind it, so the
            chips, the completion list and the request would all still be built from "".

            This is the same mailbox `Ctrl+Shift+F` and the scoped action use, and the page is
            already mounted here - which is precisely the `onSearchIntent` half of it.
          */
          const { requestSearch } = await import("../search/intent.js");
          requestSearch({ query: searchQuery, run: true });
          // The fixture answers in a microtask per machine, but React still has to paint them.
          const answered = (): boolean =>
            document.querySelector("[data-cadre-search-hit]") !== null
            || document.querySelector("[data-cadre-search-coverage]") !== null;
          for (let attempts = 0; attempts < 200 && !answered(); attempts += 1) await sleep(25);
          if (!answered()) throw new Error("openSearch: the search was run and nothing answered");
        }
        await nextFrame();
        await nextFrame();
      }
      if (workspacePage) {
        /*
          Same module route the nav row presses, and the same reason as `openSearch`: the row's
          label is `WorkspaceNav.test.tsx`'s business, and a screenshot that failed on it would be
          reporting the wrong thing.
        */
        const { openWorkspacePage } = await import("../components/workspacePages/route.js");
        // The roster is a rail entry of the settings page, so a scenario that wants Members open
        // asks for the section rather than for a page that no longer exists.
        if (workspacePage === "members") openWorkspacePage("settings", "members");
        else openWorkspacePage("settings");
        const framed = (): boolean => document.querySelector("[data-cadre-workspace-page]") !== null;
        for (let attempts = 0; attempts < 200 && !framed(); attempts += 1) await sleep(25);
        if (!framed()) throw new Error("workspacePage: the page never framed itself");
        await nextFrame();
        await nextFrame();
      }
      if (openPlugin) {
        const target = PLUGIN_OPEN_TARGETS[openPlugin === true ? "cadre.asset-studio" : openPlugin];
        if ((openPlugin === "cadre.game-design.assets" || openPlugin === "cadre.game-design.toolbox")
          && store.getState().sessions.has("session-editor")) {
          const { openPlugin: openCatalogue } = await import("../components/openPlugin.js");
          await openCatalogue({store},{pluginId:"cadre.game-design",contributionId:openPlugin,title:target.title},
            {machineId:WORKBENCH_PROJECT.machineId,workspacePath:WORKBENCH_PROJECT.path,sessionId:"session-editor"},{contextId:store.getState().active.contextId});
        } else if (openPlugin === "cadre.tripo") {
          const { openPlugin: openTripo } = await import("../components/openPlugin.js");
          const outcome = await openTripo({ store }, { pluginId: openPlugin, contributionId: "cadre.tripo.editor", title: target.title },
            { machineId: WORKBENCH_PROJECT.machineId, sessionId: "session-editor" },
            { contextId: store.getState().active.contextId });
          if (outcome !== "opened") throw new Error(`Tripo Membership did not open: ${JSON.stringify(outcome)}`);
        } else if (openPlugin === "cadre.phone-check" || openPlugin === "cadre.game-preview") {
          const { openPlugin: openPreview } = await import("../components/openPlugin.js");
          const scope = store.getState().sessions.has("session-editor")
            ? { sessionId: "session-editor" }
            : { workspacePath: WORKBENCH_PROJECT.path };
          const outcome = await openPreview({ store }, { pluginId: openPlugin, contributionId: `${openPlugin}.editor`, title: target.title },
            { machineId: WORKBENCH_PROJECT.machineId, ...scope }, { contextId: store.getState().active.contextId });
          if (outcome !== "opened") throw new Error(`${target.title} did not open: ${JSON.stringify(outcome)}`);
        } else if (openPlugin === "cadre.gear-zero-assets") {
          const { openPlugin: openAssets } = await import("../components/openPlugin.js");
          await openAssets({ store }, { pluginId: "cadre.gear-zero-assets", contributionId: "cadre.gear-zero-assets.editor", title: target.title },
            { machineId: WORKBENCH_PROJECT.machineId, ...(store.getState().projects.size ? { workspacePath: WORKBENCH_PROJECT.path } : {}) });
        } else if (openPlugin === "gear-zero-delivery") {
          // Delivery is reached from a downloaded task, not offered in the store.
          const { openPlugin: openDelivery } = await import("../components/openPlugin.js");
          const outcome = await openDelivery({ store }, {
            pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.delivery", title: target.title,
          }, { machineId: WORKBENCH_PROJECT.machineId, workspacePath: WORKBENCH_PROJECT.path });
          if (outcome !== "opened") {
            await settleWhen(marker, () => [`the delivery project editor to open: ${JSON.stringify(outcome)}`], alive);
            return;
          }
        } else {
          // Open through the store, the same entry point used by project and session readers.
          const { openPluginStore } = await import("../components/workspacePages/route.js");
          openPluginStore();
          const pluginItem = (): HTMLButtonElement | null =>
            document.querySelector<HTMLButtonElement>(`button[aria-label="Open ${"openTitle" in target ? target.openTitle : target.title}"]`);
          if (
            !(await settleWhen(
              marker,
              () => unless(pluginItem() !== null, `the ${target.title} action to appear in the plugin store`),
              alive,
            ))
          ) {
            return;
          }
          pluginItem()!.click();
        }
        if (
          !(await settleWhen(
            marker,
            () => unless(
              document.querySelector(
                `[data-cadre-plugin-pane] iframe[title="${target.title}"][data-cadre-plugin-document="loaded"]`,
              ) !== null,
              `the ${target.title} document to load`,
            ),
            alive,
          ))
        ) {
          return;
        }
        if (target.action === "cadre.3d-previewer:cadre.3d-previewer.editor") {
          if (
            !(await settleWhen(
              marker,
              () => unless(
                (window.__cadreThreeDPreviewerFixture?.rendered.length ?? 0) > 0,
                "cadre.3d-previewer to finish its first model",
              ),
              alive,
            ))
          ) {
            return;
          }
        }
        if (buddy) {
          const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
          await buddyLayoutSettled();
        }
        await nextFrame();
        await nextFrame();
      }
      // A handle for the workbench gates in e2e/workbench.spec.ts. Scenario-page
      // only, exactly like `window.__cadreScenario`: the behaviours it exposes
      // (open, close, dirty, history) are all reachable from the UI, but driving
      // them through the DOM would make the test about the chrome rather than
      // about the service it is meant to gate.
      //
      // `setLayoutMode` is the exception to "reachable from the UI", and the
      // reason the exception is worth making. Workbench mode is withdrawn from the
      // GUI but not deleted, so the mode switch it used to be reached by has no
      // DOM route left - and the test that switches away from buddy is precisely
      // the one that proves buddy's `openEditor` decoration comes back off, which
      // is the seam a revival would break first. A retained mode with no way to
      // exercise it is a retained mode that stops working quietly.
      const panes = await import("../workbench/panes.js");
      const history = await import("../workbench/history.js");
      let pinned = scenarioWorkspaceSource();
      /** Filled by `watchEditorPlacement`; see its comment. */
      let placements: string[][][] = [];
      let rosterWhileOffline: { plugins: readonly MachinePluginStateMsg[]; supportsProjectContext?: boolean; supportedLevels?: PluginScopeLevelMsg[] } | undefined;
      window.__cadreWorkbench = {
        panes: await panes.initSessionPanes(),
        mounted: () => panes.mountedSessionPanes(),
        roots: () => workbench.workspaceRoots(),
        folders: () => workbench.workspaceFolders(),
        async setWorkspace(next) {
          // Accumulated, not re-derived: once a test has pinned the workspace it
          // must stay pinned, or changing only the roots would quietly restore
          // the sessions from the store underneath it. The store subscription
          // that re-scopes the tree stands down for the same reason.
          workspacePinned = true;
          pinned = {
            roots: next.roots ?? pinned.roots,
            sessions: next.sessions ?? pinned.sessions,
            localMachineId: machineId,
          };
          const snapshot = pinned;
          workbench.setWorkspaceSource(() => snapshot);
          await workbench.syncWorkspaceRoots();
        },
        openFile: (path: string) => workbench.openFileEditor(machineId, path),
        setLayoutMode: (mode) => store.getState().setLayoutMode(mode),
        activeSessionId: () => store.getState().activeSessionId,
        session: (sessionId) => store.getState().sessions.get(sessionId),
        /**
         * Flip one plugin's enable bit on `machineId`, the way `Controller.settlePlugins` would
         * from a real `machine.plugins.result` -- a test hook because this scenario has no daemon
         * to answer a `machine.plugins.setEnabled`, and item 7's own claim (disabling closes open
         * tabs immediately) has to be provable without one.
         */
        setMachinePluginEnabled(pluginId: string, enabled: boolean) {
          const current = store.getState().machines.get(machineId)?.plugins ?? [];
          const next = current.map((plugin) => (plugin.manifest.id === pluginId ? { ...plugin, enabled } : plugin));
          const row = store.getState().machines.get(machineId);
          store.getState().setMachinePlugins(machineId, next, { supportsProjectContext: row?.supportsProjectContext, supportedLevels: row?.supportedLevels });
          // Both writes `Controller.settlePlugins` would make -- see the note where the plugin
          // roster is first seeded in `workbenchScenario`.
          mirrorMachinePlugins(machineId, next);
        },
        patchMachinePluginContribution(pluginId: string, contributionId: string, patch: Record<string, unknown>) {
          const row = store.getState().machines.get(machineId);
          const next = (row?.plugins ?? []).map((plugin) => (plugin.manifest.id !== pluginId ? plugin : {
            ...plugin,
            manifest: {
              ...plugin.manifest,
              contributions: plugin.manifest.contributions.map((c) => (c.id === contributionId ? { ...c, ...patch } : c)),
            } as MachinePluginStateMsg["manifest"],
          }));
          store.getState().setMachinePlugins(machineId, next, { supportsProjectContext: row?.supportsProjectContext, supportedLevels: row?.supportedLevels });
          mirrorMachinePlugins(machineId, next);
        },
        setPluginInstalled(pluginId: string, installed: boolean) {
          store.getState().setPluginInstalled(pluginId, installed);
        },
        setMachineOnline(online: boolean) {
          // Going offline forgets the roster (the controller does that for real); coming back
          // re-answers it at once, standing in for the daemon this scenario does not have.
          const row = store.getState().machines.get(machineId);
          if (!online && row?.plugins) rosterWhileOffline = { plugins: row.plugins, supportsProjectContext: row.supportsProjectContext, supportedLevels: row.supportedLevels };
          store.getState().setMachines([...store.getState().machines.values()].map((r) => (r.machineId === machineId ? { ...r, online } : r)));
          if (online && rosterWhileOffline) {
            store.getState().setMachinePlugins(machineId, rosterWhileOffline.plugins, { supportsProjectContext: rosterWhileOffline.supportsProjectContext, supportedLevels: rosterWhileOffline.supportedLevels });
            mirrorMachinePlugins(machineId, rosterWhileOffline.plugins);
            rosterWhileOffline = undefined;
          }
        },
        /**
         * End a chat **for good**, as the workbench can and a reader cannot undo.
         *
         * `state: "dead"` is not enough on its own. A dead Claude or Codex chat is *resumable* -- the
         * daemon wakes it in place at the same id when someone types (`SessionPanel`'s
         * `composerReason`), and `pluginAnchorState` therefore keeps it `present` (#1157). So "ended"
         * in the anchor sense means dead **and** a vendor CADRE cannot adopt, which is what a session
         * that has truly expired is. Without the vendor a scenario helper would only be saying the
         * binding went quiet, and `plugin-restore.spec.ts`'s expiry cases would exercise an idle chat
         * while claiming the chat had ended.
         */
        endSession(sessionId: string) {
          const summary = store.getState().sessions.get(sessionId);
          if (!summary) throw new Error(`no session ${sessionId}`);
          store.getState().applyEvent({ type: "session.lifecycle", sessionId, change: "ended", summary: { ...summary, status: "ended", state: "dead", vendor: "gemini" } });
        },
        setPluginFrameLoader: setPluginFrameLoaderForTest,
        setThemeMode(mode) {
          store.getState().setThemeMode(mode);
        },
        setLocale(locale) {
          store.getState().setLocale(locale);
        },
        async runCommand(id: string, ...args: unknown[]) {
          const api = await import("@codingame/monaco-vscode-api");
          const commands = (await api.getService(api.ICommandService)) as unknown as {
            executeCommand(id: string, ...args: unknown[]): Promise<unknown>;
          };
          return commands.executeCommand(id, ...args);
        },
        back: () => history.navigateBack(),
        forward: () => history.navigateForward(),
        reopenClosed: () => history.reopenLastClosedEditor(),
        flush: () => workbench.flushWorkbenchState(),
        async editorMemento() {
          const api = await import("@codingame/monaco-vscode-api");
          const storage = (await api.getService(api.IStorageService)) as unknown as {
            get(key: string, scope: number): string | undefined;
          };
          // 1 === StorageScope.WORKSPACE, the scope the editor part's memento
          // lives in and the one keyed on the workspace identity.
          return storage.get("memento/workbench.parts.editor", 1);
        },
        async hideChatsInMemento() {
          const api = await import("@codingame/monaco-vscode-api");
          const storage = (await api.getService(api.IStorageService)) as unknown as {
            store(key: string, value: string, scope: number, target: number): void;
          };
          // `${container.storageId}.hidden` in PROFILE scope (0), written back as
          // StorageTarget.USER (0) - `ViewDescriptorsState`'s own key, format and
          // scope for "which views has this user hidden".
          storage.store(
            "workbench.explorer.views.state.hidden",
            JSON.stringify([{ id: "cadre.chats", isHidden: true }]),
            0,
            0,
          );
        },
        async closeActiveEditor() {
          const api = await import("@codingame/monaco-vscode-api");
          const groups = await api.getService(api.IEditorGroupsService);
          const group = groups.activeGroup;
          if (group.activeEditor) await group.closeEditor(group.activeEditor);
        },
        async markdownEditorScroll(top?: number) {
          const monaco = await import("monaco-editor");
          const editor = monaco.editor
            .getEditors()
            .find((candidate) => candidate.getModel()?.uri.path.toLowerCase().endsWith(".md"));
          if (!editor) return undefined;
          if (top !== undefined) editor.setScrollTop(top);
          return editor.getScrollTop();
        },
        async setSetting(key: string, value: unknown) {
          const api = await import("@codingame/monaco-vscode-api");
          const configuration = (await api.getService(api.IConfigurationService)) as unknown as {
            updateValue(key: string, value: unknown): Promise<void>;
          };
          await configuration.updateValue(key, value);
        },
        async dragEditor(fromGroup: number, editorIndex: number, toGroup: number) {
          const api = await import("@codingame/monaco-vscode-api");
          const groups = await api.getService(api.IEditorGroupsService);
          const ordered = groups.getGroups(api.GroupsOrder.GRID_APPEARANCE);
          const source = ordered[fromGroup];
          const target = ordered[toGroup];
          const editor = source?.editors[editorIndex];
          if (!source || !target || !editor) throw new Error("no such editor to move");
          source.moveEditor(editor, target);
        },
        async buddySettled() {
          const { buddyLayoutSettled } = await import("../workbench/buddyLayout.workbench.js");
          await buddyLayoutSettled();
        },
        async watchEditorPlacement() {
          const api = await import("@codingame/monaco-vscode-api");
          const groups = await api.getService(api.IEditorGroupsService);
          type WatchedGroup = {
            readonly editors: readonly { typeId?: string; resource?: { toString(): string } }[];
            onDidModelChange(listener: () => void): { dispose(): void };
            onDidActiveEditorChange(listener: () => void): { dispose(): void };
          };
          const service = groups as unknown as {
            readonly groups: readonly WatchedGroup[];
            onDidAddGroup(listener: (group: WatchedGroup) => void): { dispose(): void };
          };
          placements = [];
          const record = (): void => {
            placements.push(
              groups.getGroups(api.GroupsOrder.GRID_APPEARANCE).map((group) =>
                (group as unknown as WatchedGroup).editors.map(
                  (editor) => editor.resource?.toString() ?? editor.typeId ?? "",
                ),
              ),
            );
          };
          const attached = new Set<WatchedGroup>();
          const attach = (group: WatchedGroup): void => {
            if (attached.has(group)) return;
            attached.add(group);
            group.onDidModelChange(record);
            group.onDidActiveEditorChange(record);
          };
          for (const group of service.groups) attach(group);
          // A group added *during* the open has to be watched from the moment it
          // exists: directing a file into a freshly split group is exactly the case
          // this test is about, and a recorder that only knew the groups it started
          // with would see nothing and pass.
          service.onDidAddGroup((group) => {
            attach(group);
            record();
          });
          record();
        },
        async editorPlacements() {
          return placements;
        },
        async openEditorDirected() {
          const api = await import("@codingame/monaco-vscode-api");
          const editorService = await api.getService(api.IEditorService);
          const open = (editorService as unknown as { openEditor: Record<symbol, unknown> }).openEditor;
          // The marker `directBuddyOpens` stamps on its wrapper. An own-property test
          // would answer "someone decorated this", which is a different question.
          return open[Symbol.for("cadre.buddyDirectedOpenEditor")] === true;
        },
        async editorLayout() {
          const api = await import("@codingame/monaco-vscode-api");
          const groups = await api.getService(api.IEditorGroupsService);
          // Grid appearance, so index 0 is the **leftmost** group rather than the oldest.
          // Buddy mode's whole claim is about which side something is on, and creation
          // order answers a different question - it only happens to agree today.
          return groups.getGroups(api.GroupsOrder.GRID_APPEARANCE).map((group) => ({
            typeIds: group.editors.map((editor) => (editor as { typeId?: string }).typeId ?? ""),
          }));
        },
        async activeEditor() {
          const api = await import("@codingame/monaco-vscode-api");
          const editorService = await api.getService(api.IEditorService);
          const active = editorService.activeEditor as unknown as {
            typeId?: string;
            isDirty?(): boolean;
            resource?: { toString(): string };
          } | undefined;
          return active
            ? { typeId: active.typeId, dirty: active.isDirty?.() ?? false, resource: active.resource?.toString() }
            : undefined;
        },
      };
      // Two frames, not a bare timer: the tab's unsaved marker reaches the DOM
      // through VS Code's own layout pass, which is not ordered against a task.
      await nextFrame();
      await nextFrame();
    })()
      // A scenario whose workbench never started (`startsWorkbench: false`) rejects at
      // `workbenchReady()`, and the whole point of that scenario is what the shell looks like
      // afterwards. Without this the marker below is held forever and the page never settles - it
      // fails as "the scenario did not become ready", which says nothing about the boot.
      .catch((error: unknown) => {
        console.error("[cadre] the scenario workbench boot did not finish", error);
      })
      .finally(() => {
        if (!cancelled) setReady(true);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a scenario boots once, from its own knobs; the callbacks it closes over are rebuilt each render
  }, [machineId, openPath, dirty, buddy, openSecondSession, openPlugin]);

  // `data-workbench-boot` is rendered in *both* states, and that is the point: it is how
  // `markReady` knows this scenario has a `window.__cadreWorkbench` coming and must not call the
  // page ready until it arrives. A marker that only existed while loading would vanish at exactly
  // the moment the question is asked. See `main.tsx`'s `workbenchHandle`.
  return ready ? (
    <div data-workbench-boot="settled" className="sr-only" />
  ) : (
    <div ref={marker} data-workbench-boot="pending" data-scenario-loading className="sr-only" />
  );
}

/**
 * Scroll the `.md` **source** editor to a line, and let the sync carry the preview.
 *
 * The editor is moved rather than the preview because that is the direction a reader drives most:
 * type, scroll, watch the rendered side keep up. Driving `setScrollTop` (rather than `revealLine`)
 * is also what a wheel produces, so the scenario exercises the same event path a user does.
 */
async function scrollMarkdownSourceToLine(line: number): Promise<void> {
  const monaco = await import("monaco-editor");
  const editor = monaco.editor
    .getEditors()
    .find((candidate) => candidate.getModel()?.uri.path.toLowerCase().endsWith(".md"));
  if (!editor) return;
  editor.setScrollTop(editor.getTopForLineNumber(line + 1, true));
}

/**
 * Dirty state produced by editing the model, not by setting a flag: the marker in
 * the screenshot is then evidence that the whole edit -> working copy -> tab
 * chain works, which is what the DockTab dot used to prove.
 *
 * Applies the edit and returns; the caller waits for `.tab.dirty`. This used to poll for the
 * marker itself, bounded, and give up - and it also returns without editing when no model has
 * resolved, so the two together let the page settle over a clean tab with nothing said. The wait
 * belongs where it cannot be skipped: see `WorkbenchBoot`'s `dirty` branch.
 */
async function typeIntoActiveEditor(text: string): Promise<void> {
  const monaco = await import("monaco-editor");
  const editor = monaco.editor.getEditors().find((candidate) => candidate.getModel() !== null);
  const model = editor?.getModel();
  if (!model) return;
  model.applyEdits([
    { range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text },
  ]);
}

/**
 * The worktree of the workbench project, and a directory nobody registered.
 *
 * Two different reasons a second root exists, in one fixture: `WORKTREE_CWD` is a
 * *worktree* of the registered project, so it is a labelled sibling of the
 * primary checkout (`cadre (feat/sidebar)` beside `cadre (main)`); `SIDECAR_CWD`
 * belongs to no project at all and is only there because a session is running in
 * it - which since the tree became project-scoped means it is a **separate
 * switcher entry**, not a third root beside the two above. Selecting it is what
 * puts it on screen, and `workbench-loose-session` is that selection.
 */
const WORKTREE_CWD = "C:/work/cadre-sidebar";
const WORKTREE_FILE_PATH = `${WORKTREE_CWD}/packages/client/src/sample.ts`;
const SIDECAR_CWD = "C:/work/sidecar";
const SIDECAR_FILE_PATH = `${SIDECAR_CWD}/notes.md`;
const SIDECAR_FILE_SOURCE = "# Sidecar\n\nA directory no project claims, with a session running in it.\n";

/** The registered project the workbench scenarios take their roots from. */
const WORKBENCH_PROJECT: ProjectInfo = {
  projectId: "project-cadre",
  machineId: "machine-studio",
  name: "cadre",
  path: EDITOR_CWD,
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

const WORKBENCH_WORKTREES: WorktreeInfo[] = [
  { worktreeId: "wt-main", projectId: "project-cadre", ref: "main", path: EDITOR_CWD, isPrimary: true, status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-06-15T09:00:00.000Z" },
  { worktreeId: "wt-sidebar", projectId: "project-cadre", ref: "feat/sidebar", path: WORKTREE_CWD, isPrimary: false, status: { state: "dirty", changedFiles: 4 }, lastActivityAt: "2026-06-15T09:20:00.000Z" },
];

/**
 * A workbench scenario: the real `AppShell` over a seeded store, with the
 * in-memory fixture filesystem installed as the machine's seam so the editor and
 * the `cadre://` provider have something to read.
 */
function workbenchScenario(
  options: ScenarioOptions & {
    setupDaemon?: LocalDaemon;
    openFile?: boolean;
    providerHandover?: boolean;
    sessionVendor?: "claude" | "codex";
    occupiedMirror?: boolean;
    /**
     * Put a message naming the fixture file into the conversation, so a path in a transcript can be
     * *clicked* against a real workbench rather than asserted against a fake.
     *
     * The path is relative, which is the case worth posing: it only reaches a file at all if it is
     * resolved against the session's cwd, so a regression there shows up as nothing opening.
     */
    fileLinkTranscript?: boolean;
    /** The Chinese reply of `session-cjk-links`, and its files, so its image link can be clicked. */
    cjkLinkTranscript?: boolean;
    /** A round that produced images, and the files behind them. See `chatImagesTranscript`. */
    imageTranscript?: boolean;
    /**
     * A conversation long enough to scroll, with `window.__cadreStreamEvent` installed on it, so a
     * spec can stream into the chat **inside the real shell** (either layout) rather than into a bare
     * pane. `transcript-send-and-follow.spec.ts` uses it.
     */
    streamHook?: boolean;
    dirty?: boolean;
    /** Open the fixture `.md`, which resolves to the rendered preview editor. */
    openMarkdown?: boolean;
    /** With `openMarkdown`, press the preview's own **Source** button before settling. */
    markdownSource?: boolean;
    /** With `openMarkdown`, press **Side by side** and settle on both halves. */
    markdownSideBySide?: boolean;
    /** With `markdownSideBySide`, scroll the source to this 0-based line before settling. */
    markdownScrollLine?: number;
    /** Press VS Code's own Split Editor button after settling, and shoot what it answers. */
    pressSplitEditor?: boolean;
    /** Press the MCP strip after settling, and shoot the column it opens in the right group. */
    pressMcpStrip?: boolean;
    /** With `pressSplitEditor`, go on to press **Choose a file...** and shoot the picker. */
    chooseFile?: boolean;
    /**
     * With `pressSplitEditor`, go on to press **Search all chats** and shoot global search.
     *
     * Seeds all three machines rather than the usual one, which is the point: search fans out, and
     * a one-machine roster could show neither a cross-machine answer nor an offline box left alone.
     */
    openSearch?: boolean;
    /** With `openSearch`, run this query and shoot the results. Absent leaves the empty state. */
    searchQuery?: string;
    /** With `openSearch`, make the laptop refuse, so the coverage banner is the subject. */
    searchPartial?: boolean;
    /** Open workspace settings, or its Members section, beside a chat list that stays put. */
    workspacePage?: "settings" | "members";
    secondRoot?: boolean;
    /**
     * Seed and open a second session, so "what does this mode do with two of them"
     * is a picture rather than a claim. Workbench mode gives it its own tab; buddy
     * mode holds the left group to one (I1).
     */
    secondSession?: boolean;
    /**
     * Seed the per-file VCS status the daemon reports (`worktree.status` -> `files`), so the
     * changed files carry their badge. Opt-in rather than always on, so the existing workbench
     * screenshots keep showing undecorated tabs.
     */
    dirtyFiles?: boolean;
    /**
     * Open the *worktree's* modified file rather than the primary checkout's clean one.
     *
     * With `dirtyFiles`, this is what puts a decoration somewhere a person can see it: the
     * sidebar's file tree is gone, so the editor tab is the surface the badge lands on and a
     * scenario that opens no dirty file seeds a status nothing draws. It needs `secondRoot`,
     * which is what puts the worktree's copy of the file in the fixture filesystem.
     */
    openDirtyFile?: boolean;
    /**
     * Scope the window by **focusing this session**, which is the only thing that scopes it now.
     *
     * It used to be `activeProjectKey`, set directly. That stopped working when the project became
     * derived rather than chosen: the sidebar writes the key from whichever session tab has focus,
     * so a seeded key survives only until the editor part reports what is in it and is then
     * overwritten -- which showed up as a scenario whose roots were right in the first frame and
     * wrong a moment later. Naming a session says the same thing in the terms the app now uses.
     */
    activeSession?: string;
    /**
     * Answer the project list **empty**, so the chat is one running in a directory nobody
     * registered.
     *
     * For a plugin like Asset Studio, whose editor accepts a project, this is what leaves the
     * Store a **chat** anchor to open: with an eligible project checkout on the machine it
     * deliberately prefers the *project*, so a project-capable tool survives a chat switch
     * (`PluginStorePage`'s `openEditor`; its own "uses project scope only when the daemon supports
     * it" test pins both directions). It is not the only way to make that preference fall through
     * -- a contribution not offered at project scope, or a target the availability check rejects,
     * does it too -- but it is the one a fixture can arrange without also disabling the plugin or
     * ageing the daemon. Dropping only the chat's `projectId` does not work: the chat's directory
     * *is* the project's, and the preference is per machine rather than per chat.
     *
     * Rejects the options that only mean something with a project rather than silently ignoring
     * them, so a future scenario cannot half-configure itself.
     */
    noProject?: boolean;
    /**
     * Give the seeded session a name far wider than the sidebar, so the chat row is photographed
     * under the one condition that broke it.
     *
     * It has to be a *workbench* scenario rather than a `sidebarFrame()` one, which is the whole
     * point: `sidebarFrame` puts the list in a fixed-width column, so the width was decided for it
     * and every title truncated. The real pane is a **row** flex container, where the list had to
     * refuse to overflow on its own -- see the note on `ChatList`'s section.
     */
    longChatTitle?: boolean;
    /**
     * Name the seeded session with a whole pasted prompt (`LONG_SESSION_TITLE`, 1,920 characters),
     * so its editor tab is photographed under the condition that made it push every other tab out
     * of the strip (#985). Wins over `longChatTitle` when both are set.
     */
    pastedPromptTitle?: boolean;
    /**
     * Put other people in the primary session, so the header's faces have somebody to draw.
     *
     * Opt-in for the same reason `dirtyFiles` is: every existing workbench screenshot is of a solo
     * session, and `PresenceAvatars` self-hides at zero viewers, so turning this on everywhere would
     * redraw a dozen unrelated shots to prove one thing.
     */
    presence?: boolean;
    /**
     * Seed two subagents of the primary session - one Claude still running, one Codex that has
     * finished - so the strip under the board, the previewer's list and a child's own pane all have
     * something to draw. Opt-in like `presence`, and for the same reason.
     */
    subagents?: boolean;
    /**
     * Answer the git commands for the primary session, so the Summary card's git sections draw and a
     * commit or a changed file can be opened into the Review tab (#1063). Opt-in like `subagents`.
     */
    vcs?: boolean;
    /**
     * Enable the bundled `cadre.git-panel` plugin **and** serve its `plugin.data.*` reads, so its
     * Summary-card section renders real content in a scenario (#1103).
     *
     * The plugin was the first consumer of the panel and data API and shipped without anyone seeing
     * it draw: no screenshot or e2e harness existed for a section that reads `plugin.data.*`, which
     * is how it shipped reading nothing at all (#1116). This is the harness.
     */
    gitPanelEnabled?: boolean;
    /**
     * With `subagents`, open the running child's tab the way a strip row does. A session id opens
     * that child instead (the `subagentOutcomes` one, say).
     */
    openSubagent?: boolean | string;
    /**
     * Three more delegations in the primary session's turn, one per ending: completed (with a child
     * session whose transcript is shaped like a real sidechain file), failed, and cancelled by the
     * human. For the per-turn "Subagents (N)" list and a finished subagent's tab (#1035).
     */
    subagentOutcomes?: boolean;
    /**
     * Three agents Claude launched into the background, all still running: the transcript shows the
     * CLI's "Waiting for N background agents to finish" row (#1082).
     */
    backgroundAgents?: boolean;
    /** With `backgroundAgents`, press the waiting row so it is captured expanded. */
    pressWaitingRow?: boolean;
    /** With `openSubagent`, press "Ask the parent" and shoot the parent's drafted composer (#999). */
    pressAskParent?: boolean;
    /** Append two turns that edited files (`editsFixture.ts`) to the primary session. */
    edits?: boolean;
    /** Make the primary session a Codex one whose turn edited files, in the rollout's shapes. */
    codexEdits?: boolean;
    /**
     * Append two turns whose files are not all the session's own (`scopedEditsTranscript`): a sibling
     * worktree, a temp script, a home-directory file, and one file changed in two checkouts. Lists
     * the project's worktrees so the sibling counts as the workspace, and unfolds the outside rows.
     */
    scopedEdits?: boolean;
    /** With `edits`, open the session's Review tab on the last turn - at a file, or with its scope menu open. */
    openReview?: boolean | { path?: string; openScopeMenu?: boolean };
    /** With `edits`, open one edit call's row (by header title) and optionally its "Open diff". */
    openToolDiff?: { title: string; openDiff?: boolean };
    /** With `vcs`, open a git diff in the Review tab before settling. See `WorkbenchBoot`. */
    openGitDiff?: "commit" | "worktree";
    /**
     * Seed two background shells of the primary session - one still running, one finished with
     * exit code 0 - so the board and the strip have shell rows, and answer `session.taskOutput`
     * with two windows of a fake file (`docs/superpowers/specs/2026-09-07-claude-shells-design.md`).
     */
    shells?: boolean;
    /** With `shells`, open the running shell's pane the way a strip row does. */
    openShell?: boolean;
    /**
     * Put an `mcp_status` roster at the front of the primary session's transcript, where claude's
     * init frame puts it, so the strip above the composer has something to say and the MCP column
     * has something to list. Opt-in for the reason `presence` is.
     */
    mcpRoster?: boolean;
    /**
     * Run the primary session on `codex` instead of `claude`, which is what decides **which of the
     * two refresh affordances** the MCP column draws: codex can be asked for its roster again, so
     * each row offers a re-query; claude cannot, so each row offers a restart behind a
     * confirmation. Only interesting with `mcpRoster`, and the reason two shots of one column exist.
     */
    mcpVendor?: "claude" | "codex";
    /**
     * Enable Asset Studio on `machine-studio`, so `SessionHeader`'s plugins menu offers its editor.
     *
     * Written straight onto the store's roster row, the same fact `Controller.settlePlugins`
     * would write from a `machine.plugins.result` -- this scenario has no daemon to answer one, so
     * the seed is the read.
     */
    pluginEnabled?: boolean;
    remoteFilesEnabled?: boolean;
    noSession?: boolean;
    extraPluginProject?: boolean;
    /** With `pluginEnabled`, open an editor plugin before marking the screenshot ready: `true` is Asset Studio. */
    openPlugin?: boolean | PluginOpenTarget;
    /** With `pluginEnabled`, turn the Desktop Pet on too, so its widget floats over the workbench. */
    petEnabled?: boolean;
    /** With `pluginEnabled`, turn UI Studio on too, answered by its in-page fixture. */
    uiStudioEnabled?: boolean;
    /** With `pluginEnabled`, turn cadre.3d-previewer on too, answered by its in-page model fixture. */
    pbrEnabled?: boolean;
    modelActionsEnabled?: boolean;
    blenderSaveCardsEnabled?: boolean;
    /**
     * With `pluginEnabled`, report the client-owned panel fixture too: one Summary-card section and
     * one right-panel view. It is the only package here that exercises the two panel kinds, because
     * `plugins/` is a submodule and the host half of those kinds is what it exists to test.
     */
    panelFixtureEnabled?: boolean;
    /** With `panelFixtureEnabled`, the fixture's view declares `frame: "native"` (see `panelFixture`). */
    panelFixtureNativeView?: boolean;
    /**
     * With `pluginEnabled`, turn `cadre.core` on too, and install the `plugin.data.*` seam over this
     * scenario's store.
     *
     * Two halves, because a section that reads real data needs both: the plugin must be enabled on
     * the machine (or the family is refused), and the harness must answer the family at all -- which
     * no scenario did until this one, which is why the git panel shipped without a rendering ever
     * being seen (#1103).
     */
    corePluginEnabled?: boolean;
    godotPlayEnabled?: boolean;
    /** Enable the Perforce plugin and answer its service in the page (`perforceFixture.ts`). */
    perforceEnabled?: boolean;
    gameExportEnabled?: boolean;
    gearZeroSyncEnabled?: boolean;
    gearZeroHelpEnabled?: boolean;
    gearZeroAssetsEnabled?: boolean;
    gameIdeasEnabled?: boolean;
    gameLibraryEnabled?: boolean;
    gameDesignEnabled?: boolean;
    gameAssetsEnabled?: boolean;
    toolboxEnabled?: boolean;
    tripoEnabled?: boolean;
    tripoUncertain?: boolean;
    spotEvidenceEnabled?: boolean;
    gamePreviewEnabled?: boolean;
    gamePreviewUnsupported?: boolean;
    phoneCheckEnabled?: boolean;
    godotPlayUnsupported?: boolean;
    /**
     * With `pluginEnabled`, turn the Zero theme plugin on too. Pair it with `themeId:
     * "cadre-zero-theme-zero"` to actually paint in it; on its own it only makes the theme available.
     */
    zeroThemeEnabled?: boolean;
    /**
     * The session's machine is a **remote** one, reached over a relay: the store runs in a relay
     * context, `machine-studio` is a machine that context lists (with this viewer allowed to write
     * to and manage it), and there is no local machine at all. Everything a plugin does for the
     * session -- the roster, the pane, the calls -- is then addressed to that machine.
     */
    remoteMachine?: boolean;
    /** Conversations discovered on the machine in folders no project holds (#944). */
    mirroredSessions?: SessionSummary[];
    /** What `machine.providers.read` answers, for a scenario whose empty editor is the local home. */
    providers?: MachineProvider[];
    /** With `remoteMachine`, the workspace tree the relay answered with. Absent is a tree still loading. */
    orgTree?: OrgTree;
    /** The session column as a person left it: dragged to this width, or hidden from the rail. */
    sessionSidebar?: { width?: number; hidden?: boolean };
    /** The workspace rail auto-hides (frameless design, 2026-10-27, §6). */
    railAutoHide?: boolean;
  },
): ReactElement {
  // Refused at the fixture rather than ignored: with no project there are no workspace roots, so a
  // file cannot be opened, `extraPluginProject` has nothing to add to, and `activeProjectKey` would
  // name a project the list never carried. Each combination would otherwise produce a scenario that
  // renders but means nothing, which is how fixtures rot (found by an outside review).
  if (options.noProject) {
    const conflicting = (["openFile", "openDirtyFile", "chooseFile", "extraPluginProject", "activeSession"] as const)
      .filter((key) => options[key] !== undefined && options[key] !== false);
    if (conflicting.length > 0) {
      throw new Error(`workbenchScenario: noProject cannot be combined with ${conflicting.join(", ")}`);
    }
  }
  const { store, controller, mock } = createScenarioContext(options);
  if (options.sessionSidebar?.width !== undefined) store.getState().setSessionSidebarWidth(options.sessionSidebar.width);
  if (options.sessionSidebar?.hidden) store.getState().setSessionSidebarHidden(true);
  if (options.railAutoHide) store.getState().setWorkspaceRailAutoHide(true);
  if (options.providerHandover) {
    const send = mock.send.bind(mock);
    mock.send = (command) => {
      send(command);
      if (command.type === "session.branchExport") queueMicrotask(() => mock.emit({
        type: "session.branchExport.result", requestId: command.requestId, machineId: command.machineId,
        deferInputSupported: true, providerSwitchSupported: true,
        sessionId: command.sessionId, seed: { text: "Frozen handover: keep the migration evidence.",
          turns: 2, omittedTurns: 0, truncated: false, sourceVendor: "claude" },
      }));
    };
  }
  if (options.remoteMachine) {
    // Before any seeding, so the machines, the session and the roster all land in the relay context.
    activateServer(store);
    store.getState().setMachineAccess(
      [{ machineId: MACHINES[0].machineId, permission: "write", manage: true }],
      RELAY_USER.serverId,
    );
    if (options.orgTree !== undefined) store.getState().setOrgTree(options.orgTree);
  }
  if (options.providers !== undefined) answerProvidersRead(mock, options.providers);
  if (options.chooseFile || options.godotPlayEnabled || options.remoteFilesEnabled) answerBrowse(mock, options.godotPlayEnabled);
  if (options.openSearch) answerSessionSearch(mock, { partial: options.searchPartial === true });
  workspacePinned = false;
  // Search is the one workbench scenario that needs a roster: the fan-out targets every machine the
  // store says is awake, and the offline one has to be present to be visibly *not* asked.
  seedMachines(store, options.openSearch ? MACHINES : [{ ...MACHINES[0], ...(options.occupiedMirror ? {
    models: [
      { vendor: "claude" as const, id: "claude-sonnet-4", label: "Sonnet 4", source: "vendor" as const },
      { vendor: "codex" as const, id: "gpt-5", label: "GPT-5", source: "vendor" as const },
      { vendor: "codex" as const, id: "gpt-5-mini", label: "GPT-5 mini", source: "vendor" as const },
    ],
  } : {}) }]);
  if (options.mirroredSessions !== undefined) {
    store.getState().applyEvent({ type: "session.list.result", sessions: options.mirroredSessions });
  }
  if (options.pluginEnabled) {
    // The panel fixture is not a bundled package, so it joins the roster here rather than in
    // `BUNDLED_PLUGIN_ROSTER` -- which parses every entry with the wire schema and must keep
    // describing exactly what the app ships.
    const roster = options.panelFixtureEnabled === true
      ? [...BUNDLED_PLUGIN_ROSTER, panelFixture(true, { nativeView: options.panelFixtureNativeView === true })]
      : BUNDLED_PLUGIN_ROSTER;
    const enabled = roster.map((plugin) => ({
      ...plugin,
      enabled: plugin.manifest.id === "cadre.asset-studio"
        || (options.remoteFilesEnabled === true && plugin.manifest.id === REMOTE_FILES_ID)
        || (options.petEnabled === true && plugin.manifest.id === "cadre.desktop-pet")
        || (options.zeroThemeEnabled === true && plugin.manifest.id === "cadre.zero-theme")
        || (options.uiStudioEnabled === true && plugin.manifest.id === "cadre.ui-studio")
        || (options.pbrEnabled === true && plugin.manifest.id === "cadre.3d-previewer")
        || (options.godotPlayEnabled === true && plugin.manifest.id === "cadre.godot-play")
        || (options.gameExportEnabled === true && plugin.manifest.id === "cadre.game-export")
        || (options.tripoEnabled === true && plugin.manifest.id === "cadre.tripo")
        || (options.gamePreviewEnabled === true && plugin.manifest.id === "cadre.game-preview")
        || (options.phoneCheckEnabled === true && plugin.manifest.id === "cadre.phone-check")
        || (options.gearZeroSyncEnabled === true && plugin.manifest.id === "cadre.gear-zero-sync")
        || (options.gearZeroHelpEnabled === true && plugin.manifest.id === "cadre.gear-zero-help")
        || ((options.gameDesignEnabled === true || options.gameAssetsEnabled === true || options.toolboxEnabled === true)
          && plugin.manifest.id === "cadre.game-design")
        || (options.gameLibraryEnabled === true && plugin.manifest.id === "cadre.game-library")
        || (options.gameIdeasEnabled === true && plugin.manifest.id === "cadre.game-ideas")
        || (options.gearZeroAssetsEnabled === true && plugin.manifest.id === "cadre.gear-zero-assets")
        || (options.gitPanelEnabled === true && plugin.manifest.id === "cadre.git-panel")
        || (options.perforceEnabled === true && plugin.manifest.id === "cadre.perforce")
        || (options.panelFixtureEnabled === true && plugin.manifest.id === PANEL_FIXTURE_PLUGIN_ID)
        || (options.corePluginEnabled === true && plugin.manifest.id === "cadre.core"),
    }));
    seedPluginRoster(store, "machine-studio", enabled, { supportsProjectContext: true, supportedLevels: ["machine", "project", "session"] });
    // The workbench's own mirror of the same fact (`pluginPane.ts`'s restoration and disable-close
    // paths read this, never the store -- see `pluginRegistry.ts`'s header). A real boot keeps the
    // two in step through `Controller.settlePlugins`; this scenario has no controller round trip
    // to do that, so both writes happen here instead.
    mirrorMachinePlugins("machine-studio", enabled);
    // The studio's frame is the *product* document and asks a real daemon for a real project, so a
    // scenario that seeded the roster and nothing else would grant a frame that renders its error
    // strip. Installed here rather than lazily: a pane is built from a header click or from the
    // editor part's own restore, both of which are later than this render.
    installAssetStudioFixture();
    // The data family, over this scenario's store. Installed **after** the other fixtures so it
    // layers onto their runtime rather than being replaced by it, and only when a scenario asks:
    // a section reading real data is the thing this exists to make visible.
    if (options.corePluginEnabled === true) installPluginDataFixture(store);
    // Layered over the studio's runtime: it answers its own plugin's calls and hands the rest on.
    if (options.uiStudioEnabled) installUiStudioFixture();
    const evidence = options.spotEvidenceEnabled ? installSpotEvidenceFixture(store) : undefined;
    if (options.pbrEnabled) installThreeDPreviewerFixture(store, { modelActions: options.modelActionsEnabled, evidence });
    if (options.godotPlayEnabled) installGodotPlayFixture(options.godotPlayUnsupported, { store, controller });
    if (options.gameExportEnabled) installGameExportFixture();
    if (options.gearZeroSyncEnabled || options.gearZeroHelpEnabled) installGearZeroSyncFixture();
    if (options.gearZeroAssetsEnabled) installGearZeroAssetsFixture();
    if (options.gameDesignEnabled) installGameDesignFixture();
    if (options.gameAssetsEnabled) installGameAssetsFixture(store, controller);
    if (options.toolboxEnabled) installToolboxFixture(store, controller);
    if (options.tripoEnabled) installTripoFixture(options.tripoUncertain);
    if (options.gamePreviewEnabled) installGamePreviewFixture(options.gamePreviewUnsupported, evidence);
    if (options.phoneCheckEnabled) installPhoneCheckFixture();
    if (options.gameLibraryEnabled) installGameLibraryFixture(store);
    if (options.gameIdeasEnabled) installGameIdeasFixture(store);
    if (options.perforceEnabled === true) {
      installPerforceFixture();
      // Offered only when installed; `seedPluginRoster` has already written the set on this path.
      const installed = store.getState().installedPlugins ?? [];
      if (!installed.includes("cadre.perforce")) store.setState({ installedPlugins: [...installed, "cadre.perforce"] });
    }
    // The fixtures' seam, bound to this scenario's store for what only the store knows: the active
    // connection, and whether a tab's machine and chat are here (the pane's placeholder reads these).
    if (options.gitPanelEnabled === true) {
      // The installed set, which `seedPluginRoster` only writes when it is still `undefined` -- and
      // on this path it has already run. Without the id here the contribution is never *offered*,
      // so the pane would find no section even with the roster enabled.
      const installed = store.getState().installedPlugins ?? [];
      if (!installed.includes("cadre.git-panel")) {
        store.setState({ installedPlugins: [...installed, "cadre.git-panel"] });
      }
    }
    setPluginHostRuntime({
      ...requirePluginHostRuntime(),
      currentContextId: () => store.getState().active.contextId,
      anchorState: (anchors) => pluginAnchorState(store.getState(), anchors),
      onAnchorStateChanged: (listener) => store.subscribe(listener),
      /*
        **The `plugin.data.*` family, over this scenario's own controller** (#1103).

        A plugin frame's reads go `frame -> bridge -> dataRegistration -> reader`, and the scenario
        harness installs no `installPluginHost` — so without this every member of the family is
        refused by name and a data-reading section draws its failure copy. That is exactly how the
        git panel shipped unseen: no scenario rendered it, so nothing caught it reading an envelope
        the host does not send (#1116).

        The deps are the **controller's own readers**, not a second set of fake answers, and the
        fixture behind them is `answerVcs` — the same fake checkout the built-in git sections draw
        from. So the panel and the built-in are looking at one set of answers, which is the point of
        dogfooding the API against its first consumer.
      */
      ...(options.gitPanelEnabled === true
        ? {
            dataRegistration: (request: PluginBridgeCallRequest) => pluginDataRegistration(request, {
              getState: () => store.getState() as unknown as ReturnType<PluginDataDeps["getState"]>,
              readVcsSummary: (sessionId: string) => controller.readVcsSummary(sessionId),
              readVcsDiff: (sessionId: string, target: string, maxBytes: number) => controller.readVcsDiff(sessionId, target, maxBytes),
              readVcsRemote: (sessionId: string) => controller.readVcsRemote(sessionId),
              readSessionHistory: (sessionId: string, before: string | undefined, maxBytes: number) =>
                controller.readSessionHistory(sessionId, before, maxBytes),
              isPluginInstalled: (pluginId: string) => store.getState().installedPlugins?.includes(pluginId) === true,
            }),
            openRegistration: (request: PluginBridgeCallRequest) => pluginBridgeOpenRegistration(request, {
              async openReviewDiff(sessionId, target) {
                const { setReviewTarget } = await import("../diff/reviewTarget.js");
                const { openReviewEditor } = await import("../workbench/reviewPane.js");
                setReviewTarget(sessionId, { scope: { kind: "diff", target } });
                await openReviewEditor(sessionId);
              },
            }),
          }
        : {}),
      /*
        **The open family for the panel fixture** (#1103): its own panel view, and a web address.

        Both are the production openers, not fakes: `openPanelViewForFrame` is what `main.tsx`
        wires, over this scenario's store, and the address goes to this page's `Platform`, whose
        `openExternal` records it on `window.__cadreOpenExternal` -- the only way a test outside the
        page can see which address, if any, reached the browser hop. The confirmation in between is
        the real one too: the bridge raises it, `PluginConfirmDialog` draws it.
      */
      ...(options.panelFixtureEnabled === true && options.gitPanelEnabled !== true
        ? {
            openRegistration: (request: PluginBridgeCallRequest) => pluginBridgeOpenRegistration(request, {
              openReviewDiff: () => Promise.reject(new Error("the panel fixture opens no review")),
              openPanelView: (identity, contributionId, input) => openPanelViewForFrame({ store }, identity, contributionId, input),
              openExternal: (url) => scenarioPlatform().openExternal(url),
            }),
          }
        : {}),
    });
  }
  if(options.blenderSaveCardsEnabled) installBlenderSaveCardsFixture();
  // The project is what the workspace roots come from now, so every workbench
  // scenario seeds one - and the roots are what the `cadre://` provider is allowed
  // to read, so a shell with sessions and no project can open no file at all.
  // `noProject` still *answers*, with an empty list: a daemon that has no projects registered is a
  // different state from one that never replied, and skipping the event would fixture the second
  // while claiming the first -- leaving anything that waits for discovery stuck rather than empty
  // (found by an outside review).
  store.getState().applyEvent({
    type: "project.list.result",
    projects: options.noProject
      ? []
      : [WORKBENCH_PROJECT, ...(options.extraPluginProject ? [{ ...WORKBENCH_PROJECT, projectId: "project-other", name: "Other Game", path: "C:/work/other-game" }] : [])],
  });
  if (!options.noSession) {
  seedSession(
    store,
    claudeSession("session-editor", EDITOR_CWD, {
      machineId: "machine-studio", lastSeq: 5,
      ...(options.providerHandover && !options.occupiedMirror ? { tracked: true } : {}),
      // A chat in an unregistered directory belongs to no project or worktree; claiming one that
      // `project.list.result` never carried would be a dangling reference, not a fixture.
      ...(options.noProject ? {} : { projectId: "project-cadre", worktreeId: "wt-main" }),
      ...(options.mcpVendor === undefined ? {} : { vendor: options.mcpVendor }),
      ...(options.sessionVendor === undefined ? {} : { vendor: options.sessionVendor, model: options.sessionVendor === "codex" ? "gpt-5.4" : "claude-sonnet-4" }),
      ...(options.codexEdits ? { vendor: "codex" as const } : {}),
      ...(options.longChatTitle
        ? { name: "Investigate why the relay reconnect handshake drops the first frame after a TURN credential refresh" }
        : {}),
      ...(options.pastedPromptTitle ? { name: LONG_SESSION_TITLE } : {}),
      ...(options.occupiedMirror ? { state: "occupied" as const, permissionMode: "bypass" as const, model: "claude-sonnet-4",
        occupant: { kind: "process" as const, pid: 4821, processName: "claude" } } : {}),
    }),
    { active: true },
  );
  seedTranscript(
    store,
    "session-editor",
    [
      ...(options.mcpRoster ? [{ kind: "mcp_status" as const, data: MCP_ROSTER_SAMPLE }] : []),
      ...transcriptSample(),
      ...(options.providerHandover && !options.occupiedMirror ? [{ kind: "state_update" as const, data: { state: "idle" } }] : []),
      /*
        The parent's own delegations, as the two vendors write them: Claude's `Agent` call whose result
        names the child (`agentId`), and Codex's `spawn_agent` whose result carries the child's thread
        id and which stays open until `close_agent`. The board draws these; the strip and the previewer
        join them to the child sessions seeded below by those ids.
      */
      ...(options.imageTranscript ? chatImagesTranscript().slice(1) : []),
      ...(options.streamHook
        ? Array.from({ length: 30 }, (_, i) => [
            { kind: "user_message" as const, data: { text: `Earlier question ${i}: what does step ${i} of the build do?` } },
            { kind: "assistant_text" as const, data: { text: `Step ${i} compiles one package and checks its types. `.repeat(5) } },
          ]).flat()
        : []),
      ...(options.cjkLinkTranscript ? cjkLinkTranscriptSample().slice(1) : []),
      ...(options.fileLinkTranscript
        ? [
            {
              kind: "assistant_text" as const,
              data: { text: "The change is in packages/client/src/sample.ts:2 - have a look." },
            },
          ]
        : []),
      ...(options.subagents
        ? [
            { kind: "tool_call" as const, data: { toolCallId: "toolu_sub_a", name: "Agent", input: { description: "Refactor the parser tests", subagent_type: "general-purpose", prompt: "…" } } },
            { kind: "tool_call" as const, data: { toolCallId: "call_sub_b", name: "spawn_agent", input: { agent_type: "worker", message: "Write the migration for the parent column." } } },
            { kind: "tool_result" as const, data: { toolCallId: "call_sub_b", output: "{\"agent_id\":\"019ed048-1212-75e2-b6b0-7417d7c26b7f\",\"nickname\":\"Franklin\"}" } },
            { kind: "tool_call" as const, data: { toolCallId: "call_close_b", name: "close_agent", input: { target: "019ed048-1212-75e2-b6b0-7417d7c26b7f" } } },
          ]
        : []),
      ...(options.subagentOutcomes
        ? [
            { kind: "tool_call" as const, data: { toolCallId: "toolu_sub_done", name: "Agent", input: { description: "Map every grammar rule in the parser", subagent_type: "Explore", prompt: "Map every grammar rule in packages/protocol/src/parser.ts and report which ones have no test. Read only; change nothing." } } },
            { kind: "tool_result" as const, data: { toolCallId: "toolu_sub_done", output: "14 rules; 3 have no test: alternation, lookahead, escapes.", agentId: SUBAGENT_DONE_ID } },
            { kind: "tool_call" as const, data: { toolCallId: "toolu_sub_fail", name: "Agent", input: { description: "Run the flaky e2e shard and bisect the first failure", subagent_type: "general-purpose", prompt: "Run shard 3 of the e2e suite until it fails, then bisect." } } },
            { kind: "tool_result" as const, data: { toolCallId: "toolu_sub_fail", output: "The shard timed out after 10 minutes.", isError: true } },
            { kind: "tool_call" as const, data: { toolCallId: "toolu_sub_stop", name: "Agent", input: { description: "Profile the transcript renderer", subagent_type: "general-purpose" } } },
            { kind: "tool_result" as const, data: { toolCallId: "toolu_sub_stop", output: "[Request interrupted by user for tool use]", isError: true } },
            { kind: "assistant_text" as const, data: { text: "The parser map is back. The e2e shard timed out, and I stopped the profiling run." } },
            // The adapter's live report for the Claude child still running (#1054): what its tab's
            // Stop and "Send to background" are offered from, and the card's activity and tokens.
            { kind: "subagent" as const, data: { subagentId: "a1d1f8561a527f516", toolCallId: "toolu_sub_a", status: "running", totalTokens: 48200, lastToolName: "Edit", canStop: true, canBackground: true } },
          ]
        : []),
      ...(options.backgroundAgents
        ? [
            { kind: "assistant_text" as const, data: { text: "Three refactors in flight. I'll carry on with the parser while they finish." } },
            // The live reports (#1054), as the pump writes them: a whole snapshot per agent, marked
            // `background` because the spawning call returned without waiting for it.
            { kind: "subagent" as const, data: { subagentId: "bg-godel", toolCallId: "toolu_bg_1", status: "running", background: true, name: "Godel", agentType: "general-purpose", description: "Port the shell subsystem", totalTokens: 131_400, durationMs: 24 * 60_000 + 54_000, lastToolName: "Edit", canStop: true } },
            { kind: "subagent" as const, data: { subagentId: "bg-mcclintock", toolCallId: "toolu_bg_2", status: "running", background: true, name: "McClintock", agentType: "general-purpose", description: "Locating user_block in claude/normalize.rs", totalTokens: 81_500, durationMs: 23 * 60_000, lastToolName: "Grep", canStop: true } },
            { kind: "subagent" as const, data: { subagentId: "bg-tesla", toolCallId: "toolu_bg_3", status: "completed", background: true, name: "Tesla", agentType: "Explore", description: "Audit the transcript for plan frames", totalTokens: 37_700, durationMs: 8 * 60_000 + 34_000, summary: "Found 14 frames with no plan" } },
          ]
        : []),
      ...(options.shells
        ? [
            // The real shapes: a `Bash` run in the background, its result naming the task, and for
            // the finished one the notification that closed it (`task` is what the adapter parses).
            { kind: "tool_call" as const, data: { toolCallId: "toolu_sh_run", name: "Bash", input: { command: "pnpm --filter @cadre/client test:e2e 2>&1 | tail -40", description: "Run the e2e suite", run_in_background: true } } },
            { kind: "tool_result" as const, data: { toolCallId: "toolu_sh_run", output: `Command running in background with ID: ${SHELL_RUNNING_TASK}. Output is being written to: /tmp/claude/tasks/${SHELL_RUNNING_TASK}.output.`, isError: false, backgroundTaskId: SHELL_RUNNING_TASK } },
            { kind: "tool_call" as const, data: { toolCallId: "toolu_sh_done", name: "Bash", input: { command: "cargo build -p cadre-cli", description: "Build the daemon", run_in_background: true } } },
            { kind: "tool_result" as const, data: { toolCallId: "toolu_sh_done", output: "Command running in background with ID: b7d0neabc.", isError: false, backgroundTaskId: "b7d0neabc" } },
            { kind: "status" as const, data: { phase: "task_notification", detail: "<task-notification>…</task-notification>", task: { taskId: "b7d0neabc", toolUseId: "toolu_sh_done", status: "completed", summary: 'Background command "Build the daemon" completed (exit code 0)' } } },
          ]
        : []),
      ...(options.edits ? editsTranscript(EDITOR_CWD) : []),
      ...(options.codexEdits ? codexEditsTranscript(EDITOR_CWD) : []),
      ...(options.scopedEdits ? scopedEditsTranscript(EDITOR_CWD, WORKTREE_CWD, "C:/Users/dev") : []),
    ],
  );
  if (options.scopedEdits && !options.secondRoot) {
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "project-cadre", worktrees: WORKBENCH_WORKTREES });
  }
  if (options.streamHook) installStreamHook(store, "session-editor");
  if (options.shells) answerTaskOutput(mock, "session-editor", SHELL_RUNNING_TASK);
  }
  if (options.presence) {
    seedPresence(store, "session-editor", [
      { userId: "gui-scenario", name: "Scenario User", role: "owner", verified: true },
      { userId: "user-bea", name: "Bea", role: "collaborator", verified: true },
      { userId: "user-cal", name: "Cal", role: "observer", verified: true },
    ]);
  }
  /*
    A conversation in the *second* project, whenever there is one -- and **outside** the `noSession`
    guard, deliberately.

    The window's project is derived from the focused conversation (design 2026-09-12 §2), so a
    project holding none can never be the one the window is in: the isolation specs that switch
    between two projects would have no gesture left to make. `noSession` is about the project the
    plugin opens in -- "this opens without a chat" is a claim about *that* one -- so the second
    project having a chat leaves that premise intact while making the switch expressible.
  */
  if (options.extraPluginProject) {
    seedSession(
      store,
      claudeSession("session-other", "C:/work/other-game", {
        machineId: "machine-studio", projectId: "project-other", name: "Other Game groundwork", lastSeq: 1,
      }),
    );
  }
  if (options.secondSession) {
    seedSession(
      store,
      claudeSession("session-second", EDITOR_CWD, {
        machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main", lastSeq: 2,
      }),
    );
    seedTranscript(store, "session-second", [
      { kind: "assistant_text", data: { text: "A second conversation, open at the same time." } },
    ]);
  }
  if (options.vcs) answerVcs(mock, "session-editor");
  // The session's own `pr` records, for the plugin's history read. Only worth answering when the
  // plugin is on: nothing else in a scenario reads `session.history` for this session.
  if (options.gitPanelEnabled) answerPluginHistory(mock, "session-editor", options.sessionVendor);
  if (options.subagents) {
    // The agent's own children, as discovery adopts them: a Claude child under `agent-<agentId>`
    // whose sidecar named the parent's call, still running (its `Agent` call above has no result);
    // a Codex child under its thread id, finished (`close_agent` named it). Both name the primary
    // session as their parent, which is the one fact that makes them subagents rather than two more
    // rows in the sidebar. `dead` for both, as a mirror is when nothing of ours executes it.
    //
    // **`tracked: false`, and `claudeSession`'s default was wrong for a child.** Discovery is the
    // only way a subagent enters the roster (design §2.1), and a discovered session is registered
    // with `tracked: Some(false)` - `cadre-daemon/src/state.rs`, which reserves `true` for what the
    // daemon spawned. The default said `true` here, and that is not a cosmetic slip in a fixture:
    // `SessionPanel` reads `tracked !== true` as one half of `ownsUnattributed`, so the child's
    // brief - which a vendor transcript records with no author at all - was drawn as *somebody
    // else's* message, full-width and captioned with the machine owner's name, beside a parent whose
    // own prompts say "You". Every screenshot of a subagent pane showed that, and it was the
    // fixture's invention rather than the product's behaviour.
    seedSession(
      store,
      claudeSession("agent-a1d1f8561a527f516", EDITOR_CWD, {
        machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main", lastSeq: 3,
        parentSessionId: "session-editor", parentToolCallId: "toolu_sub_a",
        name: "Refactor the parser tests", state: "dead", startedAt: minutesAgo(6),
        tracked: false,
      }),
    );
    seedTranscript(store, "agent-a1d1f8561a527f516", [
      { kind: "user_message", data: { text: "Refactor the parser tests so each case names the grammar rule it covers." } },
      { kind: "assistant_text", data: { text: "Reading `parser.test.ts` first, then grouping by rule." } },
    ]);
    seedSession(
      store,
      claudeSession("019ed048-1212-75e2-b6b0-7417d7c26b7f", EDITOR_CWD, {
        machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main", lastSeq: 4,
        parentSessionId: "session-editor", vendor: "codex", name: "Write the migration",
        status: "ended", state: "dead", startedAt: minutesAgo(4), tracked: false,
      }),
    );
    seedTranscript(store, "019ed048-1212-75e2-b6b0-7417d7c26b7f", [
      { kind: "user_message", data: { text: "Write the migration for the parent column." } },
      { kind: "assistant_text", data: { text: "Done - one additive ALTER TABLE, guarded for reruns." } },
    ]);
  }
  if (options.backgroundAgents) {
    // The running ones as child sessions, so the row's Open has somewhere to go.
    for (const [index, id] of ["bg-godel", "bg-mcclintock"].entries()) {
      seedSession(
        store,
        claudeSession(`agent-${id}`, EDITOR_CWD, {
          machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main", lastSeq: 2,
          parentSessionId: "session-editor", parentToolCallId: `toolu_bg_${index + 1}`,
          name: id === "bg-godel" ? "Port the shell subsystem" : "Locating user_block", state: "alive", startedAt: minutesAgo(25),
          tracked: false,
        }),
      );
      seedTranscript(store, `agent-${id}`, [
        { kind: "assistant_text", data: { text: id === "bg-godel" ? "Moving the shell exec path onto the ported PTY." : "Grepping the normalizer for the block boundary." } },
      ]);
    }
  }
  if (options.subagentOutcomes) {
    // The completed child, adopted by discovery like the ones above, with a transcript shaped like a
    // real `subagents/agent-<id>.jsonl` once normalized: the brief, its tool calls, the answer.
    seedSession(
      store,
      claudeSession(`agent-${SUBAGENT_DONE_ID}`, EDITOR_CWD, {
        machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main", lastSeq: 6,
        parentSessionId: "session-editor", parentToolCallId: "toolu_sub_done",
        name: "Map every grammar rule in the parser", status: "ended", state: "dead", startedAt: minutesAgo(3),
        tracked: false,
      }),
    );
    seedTranscript(store, `agent-${SUBAGENT_DONE_ID}`, [
      { kind: "user_message", data: { text: "Map every grammar rule in packages/protocol/src/parser.ts and report which ones have no test. Read only; change nothing." } },
      { kind: "tool_call", data: { toolCallId: "toolu_c1", name: "Read", input: { file_path: `${EDITOR_CWD}/packages/protocol/src/parser.ts` } } },
      { kind: "tool_result", data: { toolCallId: "toolu_c1", output: "export const RULES = [\n  \"sequence\", \"alternation\", \"lookahead\", …\n];" } },
      { kind: "tool_call", data: { toolCallId: "toolu_c2", name: "Grep", input: { pattern: "describe\\(\"(alternation|lookahead|escapes)", path: "packages/protocol/src" } } },
      { kind: "tool_result", data: { toolCallId: "toolu_c2", output: "No matches found" } },
      { kind: "assistant_text", data: { text: "14 rules. Three have no test: **alternation**, **lookahead** and **escapes**." } },
    ]);
  }
  if (options.secondRoot) {
    // Two second roots, for the two different reasons one exists: a *worktree* of
    // the same project, which must read as its labelled sibling, and a session in
    // a directory no project claims, which must not simply vanish from the tree.
    store.getState().applyEvent({
      type: "worktree.list.result",
      projectId: "project-cadre",
      worktrees: WORKBENCH_WORKTREES,
    });
    seedSession(
      store,
      claudeSession("session-sidecar", SIDECAR_CWD, { machineId: "machine-studio", lastSeq: 2 }),
    );
    seedTranscript(store, "session-sidecar", [
      { kind: "assistant_text", data: { text: "Working in a directory no project claims." } },
    ]);
    // A session in the *worktree*, declaring the project it belongs to. Opening it
    // must reveal `cadre (feat/sidebar)` inside the tree rather than add a root -
    // and it has to name its project, because `projectIdForCwd` matches the
    // project's own path and a worktree lives outside it.
    seedSession(
      store,
      claudeSession("session-worktree", WORKTREE_CWD, {
        machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-sidebar", lastSeq: 1,
      }),
    );
  }
  if (options.dirtyFiles) {
    // Exactly the event the daemon sends: `worktree.status` carries the per-file list, and the store
    // keeps it under the worktree id (`worktreeFiles`). Two worktrees, because the whole risk this
    // guards is a status resolved against the project rather than against its own checkout - the
    // two worktrees hold the same relative path, and only one of them is dirty.
    store.getState().applyEvent({
      type: "worktree.status",
      worktreeId: "wt-sidebar",
      status: { state: "dirty", changedFiles: 3 },
      // `sample.ts` is the one `openDirtyFile` opens, so it is the badge the screenshot shows;
      // the other two are here because a status set of one file is not a realistic one.
      files: [
        { path: "packages/client/src/sample.ts", status: "modified" },
        { path: "packages/client/src/new-pane.tsx", status: "added" },
        { path: "docs/OLD.md", status: "deleted" },
      ],
    });
    store.getState().applyEvent({
      type: "worktree.status",
      worktreeId: "wt-main",
      status: { state: "dirty", changedFiles: 1 },
      files: [{ path: "docs/BUDGETS.md", status: "untracked" }],
    });
  }
  if (options.activeSession !== undefined) {
    // Both halves, because the derivation needs both: which conversation, and that a *session*
    // editor is the thing holding focus. See `SessionState.sessionEditorActive`.
    store.getState().setActiveSession(options.activeSession);
    store.getState().setSessionEditorActive(true);
  }
  /**
   * Re-scope the workspace roots when the store changes, the way `src/main.tsx` does.
   *
   * Without it a project switch would move the chat list and leave the roots on
   * the previous project - which is the defect this scoping exists to fix, so the
   * scenario page has to exercise the same reconciliation the app runs. It stands
   * down once a test pins the workspace through `setWorkspace`, whose whole
   * purpose is to drive the folder list independently of the store.
   */
  store.subscribe(() => {
    if (workspacePinned) return;
    publishScenarioFileDecorations(store);
    // Guarded, because a store update can land before `scenarios/main.tsx` has called
    // `initWorkbench`: `syncWorkspaceRoots` would then log a rejected `workbenchReady()` as a
    // reconciliation failure, which is noise about a workbench that has simply not booted yet.
    if (isWorkbenchStarted()) void syncWorkspaceRoots();
  });
  const platform = scenarioPlatform();
  if (options.freshQuickSetup) { platform.kind = "tauri"; platform.hasLocalDaemon = true; }
  const setupController: Controller = options.freshQuickSetup ? {
    ...controller,
    async readMachineNode() {
      const node = { path: "/usr/local/bin/node", version: "22.12.0", source: "system" as const };
      return { resolution: { node, configured: null, system: node, systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22 }, version: "scenario", installing: false };
    },
  } : controller;
  publishScenarioFileDecorations(store);
  // Before initWorkbench runs (scenarios/main.tsx calls scenario.render() first),
  // so the initial workspace root resolves to the fixture rather than to nothing.
  installMemoryFileSystem(
    {
      [EDITOR_FILE_PATH]: EDITOR_FILE_SOURCE,
      // Always present, not only for the markdown scenarios: a root the `cadre://` provider can
      // list is part of what these scenarios exercise, and one file does not make a project.
      [EDITOR_MARKDOWN_PATH]: EDITOR_MARKDOWN_SOURCE,
      ...(options.imageTranscript ? chatImageFiles() : {}),
      ...(options.cjkLinkTranscript ? cjkLinkFiles().text : {}),
      ...(options.secondRoot
        ? { [WORKTREE_FILE_PATH]: EDITOR_FILE_SOURCE, [SIDECAR_FILE_PATH]: SIDECAR_FILE_SOURCE }
        : {}),
    },
    // Binary, so the preview's local image goes through the widened read rather than through a
    // string the fixture happened to be able to hold.
    {
      [EDITOR_MARKDOWN_IMAGE_PATH]: markdownFixturePng(),
      ...(options.cjkLinkTranscript ? cjkLinkFiles().binary : {}),
      ...(options.pbrEnabled ? threeDPreviewerFixtureFiles(EDITOR_CWD, options.modelActionsEnabled) : {}),
    },
  );
  return (
    <PlatformProvider value={platform}>
      {withDaemon(
        { store, controller: setupController },
        options.setupDaemon ?? null,
        <>
          <WorkbenchBoot
            machineId="machine-studio"
            openPath={
              options.openDirtyFile
                ? WORKTREE_FILE_PATH
                : options.openFile
                  ? EDITOR_FILE_PATH
                  : options.openMarkdown
                    ? EDITOR_MARKDOWN_PATH
                    : undefined
            }
            dirty={options.dirty}
            buddy={options.layoutMode === "buddy"}
            {...(options.secondSession ? { openSecondSession: "session-second" } : {})}
            {...(options.openSubagent
              ? { openSubagent: typeof options.openSubagent === "string" ? options.openSubagent : "agent-a1d1f8561a527f516" }
              : {})}
            {...(options.openShell ? { openShell: { sessionId: "session-editor", taskId: SHELL_RUNNING_TASK } } : {})}
            {...(options.openToolDiff ? { openToolDiff: options.openToolDiff } : {})}
            {...(options.scopedEdits ? { openOutsideEdits: true } : {})}
            {...(options.openGitDiff ? { openGitDiff: options.openGitDiff } : {})}
            {...(options.openReview
              ? { openReview: { sessionId: "session-editor", ...(options.openReview === true ? {} : options.openReview) } }
              : {})}
            // The `.md` path resolves to our own React pane, not to Monaco, so the boot must not
            // wait for TextMate tokens that will never be painted - and `markdownSource` needs the
            // pane's own button, which only exists once that pane has mounted.
            markdown={options.openMarkdown === true}
            markdownSource={options.markdownSource}
            markdownSideBySide={options.markdownSideBySide}
            markdownScrollLine={options.markdownScrollLine}
            pressSplitEditor={options.pressSplitEditor}
            pressWaitingRow={options.pressWaitingRow === true}
            pressAskParent={options.pressAskParent === true}
            pressMcpStrip={options.pressMcpStrip}
            chooseFile={options.chooseFile}
            openSearch={options.openSearch}
            searchQuery={options.searchQuery}
            workspacePage={options.workspacePage}
            openPlugin={options.openPlugin}
          />
          <Suspense fallback={<div data-scenario-loading className="h-screen bg-background text-foreground" />}>
            <App />
          </Suspense>
        </>,
      )}
    </PlatformProvider>
  );
}


/**
 * Clicks a button in the rendered app by aria-label as soon as it mounts, and keeps the
 * scenario marked loading until it has, so screenshots are never captured pre-click. Needed
 * because `App` is lazy-loaded behind `Suspense`.
 *
 * `label` may be a *sequence*, each step waiting for its own button before clicking it. That is
 * what a daemonless launch needs: `AppShell` opens Settings by itself there, so a scenario about
 * the panel underneath has to dismiss the dialog first and only then press the control it is
 * about. Two nested `AutoClickByLabel`s would race - both effects run in the same commit - so the
 * ordering lives here, where each step's wait is the previous step's proof.
 */
function AutoClickByLabel({ label, children }: { label: string | string[]; children: ReactNode }) {
  const [done, setDone] = useState(false);
  const marker = useRef<HTMLDivElement>(null);
  // A stable key for the effect: the array literal a caller writes is a new object every render.
  // Joined on a newline, which no aria-label in this app contains, so the split below is exact.
  const labels = Array.isArray(label) ? label.join("\n") : label;

  useLayoutEffect(() => {
    let cancelled = false;
    const alive = (): boolean => !cancelled;
    const button = (name: string): HTMLButtonElement | null =>
      document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

    async function run(): Promise<void> {
      for (const name of labels.split("\n")) {
        // Each label is the scenario's own declaration of a control it is about, so the button is
        // reachable wherever this is rendered - and a label that never mounts is a broken scenario,
        // which is worth a named failure rather than a screenshot of the screen before the click.
        if (!(await settleWhen(marker, () => unless(button(name) !== null, `the "${name}" button to mount`), alive))) return;
        button(name)!.click();
        // A fixed beat for the click's own effect rather than a poll: what the click produces
        // differs per scenario, and `markReady` waits for React to commit it afterwards regardless.
        await sleep(60);
        if (cancelled) return;
      }
      setDone(true);
    }

    void run();
    return () => { cancelled = true; };
  }, [labels]);

  return (
    <>
      {!done ? <div ref={marker} data-scenario-loading className="sr-only" /> : null}
      {children}
    </>
  );
}

/**
 * Opens a Radix menu by aria-label and holds the scenario "loading" until its animation settles.
 *
 * `AutoClickByLabel` is not enough here: a Radix trigger opens on `pointerdown`, which
 * `HTMLElement.click()` never dispatches. Doing it from the scenario keeps the production
 * component free of an `open`/`defaultOpen` prop that would exist only for screenshots.
 */
/**
 * The same idea as {@link AutoOpenMenu}, for a **popover** rather than a menu.
 *
 * It has to be a separate helper because the two primitives open on different events: Radix's
 * `DropdownMenu.Trigger` opens on `pointerdown`, and `Popover.Trigger` opens on `click`. Sending
 * `pointerdown` at a popover trigger does nothing at all, which is exactly how the project card
 * scenario came to render with the card shut, and the e2e test reading it to report an absent
 * dialog rather than a closed one.
 */
/** A title the length of a whole pasted first prompt: what issue #976's giant hover was made of. */
const LONG_SESSION_TITLE = (
  "Fix the transport race where the relay reconnect drops the first frame after a resume, "
  + "and while you are there audit every other place the socket can be replaced underneath a pending request. "
).repeat(10).slice(0, 2000);

/**
 * Open a card that has **no trigger**, by focusing the thing it hangs off.
 *
 * The session card is not a `PopoverTrigger`: the row's click has to keep opening the conversation,
 * so the card is driven from the pointer entering the row and from focus reaching it. A scenario has
 * no pointer, and `.click()` would open the session -- but focus is the other half of the same
 * contract and is what a keyboard reader uses, so this poses the card exactly as they meet it.
 *
 * The wait outlasts the row's own open delay rather than matching it, because a shot taken on the
 * boundary is a coin toss between a card and an empty frame.
 */
function AutoFocusCard({ label, children }: { label: string; children: ReactNode }) {
  const [done, setDone] = useState(false);
  const marker = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    let cancelled = false;
    const alive = (): boolean => !cancelled;
    const target = (): HTMLElement | null => document.querySelector<HTMLElement>(`[aria-label^="${label}"]`);

    async function run(): Promise<void> {
      if (!(await settleWhen(marker, () => unless(target() !== null, `the "${label}" row to mount`), alive))) {
        return;
      }
      target()!.focus();
      await sleep(1200);
      if (!cancelled) setDone(true);
    }

    void run();
    return () => { cancelled = true; };
  }, [label]);

  return (
    <>
      {!done ? <div ref={marker} data-scenario-loading className="sr-only" /> : null}
      {children}
    </>
  );
}

/** The `cadre` project heading's name button, which carries no `aria-label` since it folds the project. */
const PROJECT_HEADING_CADRE = 'div[role="group"][aria-label="cadre"] [data-project-fold]';

function AutoOpenPopover({ label, selector, gesture = "click", children }: {
  label: string;
  /** A CSS selector for the trigger, for one with no `aria-label` to find it by. Defaults to the label. */
  selector?: string;
  /**
   * How to open it. `"focus"` is for a popover that opens on focus arriving rather than on a click -
   * the project card, whose heading's click folds the project - and waits out its open delay.
   */
  gesture?: "click" | "focus";
  children: ReactNode;
}) {
  const [done, setDone] = useState(false);
  const marker = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    let cancelled = false;
    const alive = (): boolean => !cancelled;
    const trigger = (): HTMLElement | null => document.querySelector<HTMLElement>(selector ?? `[aria-label="${label}"]`);

    async function run(): Promise<void> {
      if (!(await settleWhen(marker, () => unless(trigger() !== null, `the "${label}" popover trigger to mount`), alive))) {
        return;
      }
      if (gesture === "focus") {
        trigger()!.focus();
        // The card opens at once; wait out the animation.
        await sleep(400);
      } else {
        trigger()!.click();
        // The open animation, waited out for the reason `AutoOpenMenu` gives.
        await sleep(400);
      }
      if (!cancelled) setDone(true);
    }

    void run();
    return () => { cancelled = true; };
  }, [label, selector, gesture]);

  /*
    The marker is **transient**, exactly as `AutoOpenMenu`'s is, and that is what makes the page
    report itself ready. `settleWhen` writes `data-scenario-loading` onto whatever node the ref
    holds and leaves the attribute there when it settles -- so a wrapper that survives the whole
    scenario keeps an empty `data-scenario-loading` on screen for ever, and `gotoScenario` waits out
    its full timeout on a page that finished rendering long before. Unmounting the marker is the
    signal.
  */
  return (
    <>
      {!done ? <div ref={marker} data-scenario-loading className="sr-only" /> : null}
      {children}
    </>
  );
}

function AutoOpenMenu({ label, children }: { label: string; children: ReactNode }) {
  const [done, setDone] = useState(false);
  const marker = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    let cancelled = false;
    const alive = (): boolean => !cancelled;
    const trigger = (): HTMLElement | null => document.querySelector<HTMLElement>(`[aria-label="${label}"]`);

    async function run(): Promise<void> {
      if (!(await settleWhen(marker, () => unless(trigger() !== null, `the "${label}" menu trigger to mount`), alive))) {
        return;
      }
      trigger()!.click();
      // Long enough for the menu's open animation to finish, so the shot is not a half-faded
      // panel; markReady only waits two frames. A fixed beat, not a poll with a give-up: it is
      // waiting out an animation of known length rather than testing for an event.
      await sleep(400);
      if (!cancelled) setDone(true);
    }

    void run();
    return () => { cancelled = true; };
  }, [label]);

  return (
    <>
      {!done ? <div ref={marker} data-scenario-loading className="sr-only" /> : null}
      {children}
    </>
  );
}

/** The registered project the sidebar scenarios scope to. */
const SIDEBAR_PROJECT: ProjectInfo = {
  projectId: "project-cadre",
  machineId: "machine-studio",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

/**
 * A plain directory on the same machine: no VCS, so no `run in` control and no worktree to attach
 * into. It is here to give the quick-start chips a second folder to draw on the draft's own machine.
 */
const SCRATCH_PROJECT: ProjectInfo = {
  projectId: "project-scratch",
  machineId: "machine-studio",
  name: "api",
  path: "D:/scratch/api",
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  health: "ok",
};

/** The same shape on the *other* machine, which is what makes a chip a move rather than a change. */
const LAPTOP_PROJECT: ProjectInfo = {
  projectId: "project-laptop-relay",
  machineId: "machine-laptop",
  name: "relay",
  path: "C:/work/relay",
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  health: "ok",
};

const SIDEBAR_WORKTREES: WorktreeInfo[] = [
  { worktreeId: "wt-main", projectId: "project-cadre", ref: "main", path: "C:/work/cadre", isPrimary: true, status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-06-15T09:00:00.000Z" },
  { worktreeId: "wt-sidebar", projectId: "project-cadre", ref: "feat/sidebar", path: "C:/work/cadre-sidebar", isPrimary: false, status: { state: "dirty", changedFiles: 4 }, lastActivityAt: "2026-06-15T09:20:00.000Z" },
];

/**
 * #914 fixtures. An unregistered repository with sessions in its main checkout, in an in-repo
 * `.claude/worktrees/…` worktree and in a worktree elsewhere on disk -- each carrying the `repoRoot`
 * the daemon resolves from git's own `.git` / `commondir` records -- and a second registered folder
 * to file under `cadre`.
 */
function seedLocalWorktrees(store: StoreApi<SessionState>): void {
  const inGear = (id: string, cwd: string, name: string, minutes: number): SessionSummary =>
    claudeSession(id, cwd, { machineId: "machine-studio", repoRoot: "D:/work/gear", name, startedAt: minutesAgo(minutes), lastSeq: 2 });
  seedSession(store, inGear("chat-gear-main", "D:/work/gear", "Tidy the asset pipeline", 4));
  seedSession(store, inGear("chat-gear-inside", "D:/work/gear/.claude/worktrees/cover-upload", "Accept full-size cover uploads", 12));
  seedSession(store, inGear("chat-gear-outside", "E:/wt/gear-godot-picker", "Show the Godot directory beside the picker", 30));
}

const NOTES_PROJECT: ProjectInfo = {
  ...SIDEBAR_PROJECT,
  projectId: "project-notes",
  name: "notes",
  path: "C:/work/notes",
  vcs: { kind: "none", refKind: "none", capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } },
};

/** The add-folder dialog for one entry, resolved off the live chat-list model like the menu does. */
function AddFolderDialogFor({ entryKey }: { entryKey: string }) {
  const entry = useChatListModel().entries.find((candidate) => candidate.key === entryKey);
  return entry
    ? <AddFolderToProjectDialog entry={entry} machineId="machine-studio" machineName="Studio Workstation" onClose={() => {}} />
    : null;
}

/**
 * One registered project with a spread of session shapes - named, titled from its first user
 * message, untitled, mirrored, errored - across two hosts, plus sessions in a directory nobody
 * registered and one with no cwd at all, so the project switcher has all three kinds of entry.
 */
/**
 * Three runs scripts and agents started on the studio machine (#977): two `claude -p` reviews and a
 * `codex exec` one, discovered from disk (`tracked: false`) and flagged by the daemon.
 */
function seedAutomatedRuns(store: StoreApi<SessionState>): void {
  const run = (id: string, name: string, overrides: Partial<SessionSummary>): SessionSummary =>
    claudeSession(id, "C:/work/cadre", {
      machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main", name,
      tracked: false, state: "dead", status: "ended", automated: true, ...overrides,
    });
  seedSession(store, run("run-review-sidebar", "Review the sidebar diff", {
    vendor: "codex", spawnSource: "codex-exec", spawnSourceDetail: "codex_exec · exec",
    startedAt: minutesAgo(26), modifiedAt: minutesAgo(21),
  }));
  seedSession(store, run("run-review-protocol", "Review the protocol change", {
    spawnSource: "claude-sdk", spawnSourceDetail: "sdk-cli", startedAt: minutesAgo(47), modifiedAt: minutesAgo(44),
  }));
  seedSession(store, run("run-check-docs", "Check the doc links", {
    spawnSource: "claude-sdk", spawnSourceDetail: "sdk-cli", startedAt: minutesAgo(95), modifiedAt: minutesAgo(93),
  }));
}

function seedSidebar(store: StoreApi<SessionState>): void {
  seedMachines(store, [MACHINES[0], MACHINES[1]]);
  store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "project-cadre", worktrees: SIDEBAR_WORKTREES });

  const inCadre = (id: string, overrides: Partial<SessionSummary>): SessionSummary =>
    claudeSession(id, "C:/work/cadre", { machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main", name: "", ...overrides });

  seedSession(store, inCadre("chat-race", { name: "Fix the transport race", startedAt: minutesAgo(2), lastSeq: 24 }), { active: true });
  seedSession(store, inCadre("chat-frames", { startedAt: minutesAgo(18), lastSeq: 9 }));
  seedTranscript(store, "chat-frames", [
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Why does the relay drop frames after a reconnect?" } },
  ]);
  seedSession(store, inCadre("chat-untitled", { startedAt: minutesAgo(190), status: "ended" }));
  // A mirror the client HAS now attached to: started 41 minutes ago, still being typed into 9
  // minutes ago, and clicked just now - so the daemon has replayed its transcript. Those replay
  // events are stamped with the clock at the moment the tailer read each line, not when the line
  // was written, so every one of them claims "now". The row must still read 9m ago and hold its
  // place in the order: `modifiedAt` is the transcript's mtime and the only honest witness here.
  seedSession(store, inCadre("chat-mirror", { vendor: "codex", state: "occupied", tracked: false, startedAt: minutesAgo(41), modifiedAt: minutesAgo(9), lastSeq: 3, worktreeId: "wt-sidebar" }));
  // Four events for `lastSeq: 3`, because a replay delivers the whole transcript: a fixture whose
  // seeded seqs stop short of the summary's would pose a half-attached session, not this one.
  seedTranscript(store, "chat-mirror", [
    { kind: "status", data: { phase: "spawned" }, ts: minutesAgo(0) },
    { kind: "user_message", data: { userId: "mirror", name: "Them", text: "Rerun the codex smoke test" }, ts: minutesAgo(0) },
    { kind: "assistant_text", data: { text: "Running it against the packaged binary now." }, ts: minutesAgo(0) },
    { kind: "status", data: { phase: "idle" }, ts: minutesAgo(0) },
  ]);
  /**
   * The same mirror one step further on: attached to, and then **taken over**, so a binding of ours
   * is executing it now (#206).
   *
   * Seeded in that order on purpose - occupied, replay, then the lifecycle that makes it `alive` -
   * because the order is the whole point. The replay is still in the store, still carrying the
   * tailer's "now" stamps, and take-over-in-place emits nothing of its own to correct it. The row
   * must read 34m ago and stay between the 18m and the 190m one; reading "just now" at the top of the
   * list is the bug.
   */
  const takenOver = inCadre("chat-taken-over", {
    vendor: "codex", tracked: false, state: "occupied",
    startedAt: minutesAgo(88), modifiedAt: minutesAgo(34), lastSeq: 2, worktreeId: "wt-sidebar",
  });
  seedSession(store, takenOver);
  seedTranscript(store, "chat-taken-over", [
    { kind: "status", data: { phase: "spawned" }, ts: minutesAgo(0) },
    { kind: "user_message", data: { userId: "mirror", name: "Them", text: "Trim the archive manifest" }, ts: minutesAgo(0) },
    { kind: "assistant_text", data: { text: "Dropping the per-chunk copy of the epoch table." }, ts: minutesAgo(0) },
  ]);
  seedSession(store, { ...takenOver, state: "alive" });
  seedSession(store, inCadre("chat-failed", { name: "Bump the bundle budget", startedAt: minutesAgo(2 * 24 * 60), status: "error" }));
  // Same checkout path, other machine: the project spans hosts, which is what the host headings
  // in the chat list are for.
  seedSession(store, claudeSession("chat-laptop", "C:/work/cadre", {
    machineId: "machine-laptop", vendor: "codex", name: "Port the CLI smoke test", startedAt: minutesAgo(7), lastSeq: 5,
  }));

  seedSession(store, claudeSession("chat-api", "D:/scratch/api", {
    machineId: "machine-studio", name: "Sketch the ingest endpoint", startedAt: minutesAgo(26), lastSeq: 2,
  }));
  seedSession(store, claudeSession("chat-api-2", "D:/scratch/api", {
    machineId: "machine-studio", name: "", startedAt: minutesAgo(300), status: "ended",
  }));
  seedSession(store, claudeSession("chat-nowhere", "", { machineId: "machine-studio", name: "", startedAt: minutesAgo(75) }));
}

/**
 * The regime removing the discovery bounds creates: a project with **months** of conversations in
 * it, not a day's.
 *
 * Discovery used to adopt only transcripts modified in the last 24 hours and list at most 200 of
 * them, so this list could not exist -- on the machine the defect was reported from it held 6 rows
 * where the disk held 323. With no window and no cap the sidebar has to render the whole history,
 * and this is the shot that says whether it does.
 *
 * 320 rows, dated across four months, which is the reporter's own project to within three.
 *
 * **The fixture was half placeholders until #436.** Every discovered conversation was named after its
 * folder, so a column of three hundred said the same word three hundred times — which is the whole
 * of that issue, and is what this shot was used to argue. Now the daemon derives a title behind the
 * roster: Claude's own `ai-title` where the vendor wrote one (measured, 69.5% of the transcripts on
 * this machine), the first thing the human said otherwise. The mix below is that measurement — a
 * roughly two-to-one split, with a handful of rows left on the folder name because the transcript
 * offered neither, which is the honest tail rather than a fixture that hid it.
 */
function seedDeepHistory(store: StoreApi<SessionState>): void {
  seedMachines(store, [MACHINES[0]]);
  store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });

  // The vendor tier: short, declarative, the shape Claude Code actually writes.
  const vendorTitles = [
    "Replace SSH key on remote host", "Migrate Perforce server to new host",
    "Uninstall Codex installed via winget", "Trim the archive manifest",
    "Rewrite the worktree probe", "Audit the key grants",
  ];
  // The first-message tier: longer, lower case, and sometimes cut — a person typing, not a summary.
  const prompts = [
    "why does the relay drop the second uplink when two machines share a binding",
    "port the CLI smoke test to the new runner",
    "the deploy server is throwing oauth errors again, have a look",
    "bump the bundle budget and tell me what grew",
  ];
  for (let index = 0; index < 320; index++) {
    // Roughly half an hour apart, so the newest are minutes old and the oldest are four months
    // back -- the span is the point, since every row past the first day is one the old window hid.
    const age = 3 + index * 34;
    // 6 of 10 vendor, 3 of 10 first-message, 1 of 10 neither: the measured split, rounded.
    const tier = index % 10;
    const title =
      tier < 6 ? vendorTitles[index % vendorTitles.length]!
      : tier < 9 ? prompts[index % prompts.length]!
      : undefined;
    seedSession(store, claudeSession(`deep-${String(index).padStart(3, "0")}`, "C:/work/cadre", {
      machineId: "machine-studio",
      projectId: "project-cadre",
      vendor: index % 3 === 0 ? "codex" : "claude",
      // The daemon resolves the chain into `name`, so this is exactly what the wire carries: the
      // title when there is one, the folder when there is not.
      name: title ?? "cadre",
      title,
      startedAt: minutesAgo(age + 20),
      modifiedAt: minutesAgo(age),
      status: age > 60 ? "ended" : "running",
      state: age > 60 ? "dead" : "alive",
      tracked: false,
      lastSeq: 12,
    }));
  }
}

/**
 * The four tiers of issue #436's title chain, one row each, in the order they are tried.
 *
 * A scenario rather than four assertions because the thing worth looking at is whether the *list*
 * reads: a vendor title, a first prompt and a person's own name have different lengths, registers and
 * casing, and a column mixing them either looks like one list or looks like a bug. The fourth row is
 * the last resort — the folder — which is what all 323 of the reporter's conversations said before
 * this, and it is here so the difference is visible in one shot rather than remembered.
 *
 * The Codex row is deliberately a first-prompt one: Codex records no title of its own (an exhaustive
 * scan of 1,137 rollouts found nothing), so that tier is empty for it by construction and every Codex
 * row in the product is one of these or a folder name.
 */
function seedTitleTiers(store: StoreApi<SessionState>): void {
  seedMachines(store, [MACHINES[0]]);
  store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });

  const rows: [string, Partial<SessionSummary>][] = [
    // Tier 1. `title` is carried alongside, which is what a cleared name falls back to.
    ["title-renamed", { name: "the deploy one", title: "Replace SSH key on remote host" }],
    // Tier 2, Claude's own `ai-title`.
    ["title-vendor", { name: "Migrate Perforce server to new host", title: "Migrate Perforce server to new host" }],
    // Tier 3, and on Codex the only tier there is.
    ["title-prompt-codex", {
      vendor: "codex",
      name: "the deploy server is throwing oauth errors again, have a look",
      title: "the deploy server is throwing oauth errors again, have a look",
    }],
    // Tier 3 again, non-ASCII: 6 of the 386 vendor titles on this machine are Chinese, and a cap that
    // counted bytes would have split one.
    ["title-prompt-cjk", { name: "修复部署服务器的登录错误，并补上回归测试", title: "修复部署服务器的登录错误，并补上回归测试" }],
    // Tier 4: neither a vendor title nor a human turn inside the read budget.
    ["title-folder", { name: "cadre" }],
  ];
  rows.forEach(([id, over], index) => {
    const age = 4 + index * 37;
    seedSession(store, claudeSession(id, "C:/work/cadre", {
      machineId: "machine-studio",
      projectId: "project-cadre",
      startedAt: minutesAgo(age + 20),
      modifiedAt: minutesAgo(age),
      status: "ended",
      state: "dead",
      tracked: false,
      lastSeq: 12,
      ...over,
    }));
  });
}

/**
 * Two machines against an explicitly selected week: one it trims, one it empties.
 * Studio shows four of eleven sessions; Travel Laptop explains why its older chats are hidden.
 * With narrowing disabled, the same fixture exercises the All time default.
 *
 * The ages straddle both boundaries deliberately. Studio's middle tier at 10 days is inside "last
 * month" and outside "last 7 days", so widening one step is a visible change rather than a jump
 * straight to everything.
 */
function seedSessionHorizon(store: StoreApi<SessionState>, narrowed = true): void {
  seedMachines(store, [MACHINES[0], MACHINES[1]]);
  store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
  /*
    A batch big enough to hold every row, because this fixture is about the **horizon**.

    Eleven conversations spread across four months is one more than a default batch, so at "all time"
    the oldest sat behind a "1 more chat" -- and a test asking whether widening the window *reaches*
    a conversation would have been answering whether batching *drew* it. Two controls narrow this
    list and a fixture for one of them should not be filtered by the other.
  */
  store.getState().setMachineSessionView("machine-studio", { ...DEFAULT_MACHINE_SESSION_VIEW, ...(narrowed ? { window: "7d" as const } : {}), pageSize: 25 });
  if (narrowed) store.getState().setMachineSessionView("machine-laptop", { ...DEFAULT_MACHINE_SESSION_VIEW, window: "7d" });

  const DAY = 24 * 60;
  const rows: [string, string, number][] = [
    ["horizon-race", "Fix the transport race", 6],
    ["horizon-frames", "Trim the archive manifest", 90],
    ["horizon-budget", "Bump the bundle budget", 5 * DAY],
    ["horizon-ingest", "Sketch the ingest endpoint", 6 * DAY + 400],
    // Inside a month, outside a week: the rows the middle option is for.
    ["horizon-shell", "Port the shell subsystem", 9 * DAY],
    ["horizon-turn", "Rewrite the turn splitter", 11 * DAY],
    ["horizon-keys", "Rotate the relay signing keys", 24 * DAY],
    // Older than every window but "all time".
    ["horizon-oauth", "Chase the oauth redirect loop", 47 * DAY],
    ["horizon-schema", "Regenerate the Rust protocol types", 63 * DAY],
    ["horizon-turn-2", "Split the rollout reader", 88 * DAY],
    ["horizon-first", "Stand the daemon up", 121 * DAY],
  ];
  rows.forEach(([id, name, age], index) => {
    seedSession(store, claudeSession(id, "C:/work/cadre", {
      machineId: "machine-studio",
      projectId: "project-cadre",
      name,
      title: name,
      startedAt: minutesAgo(age + 40),
      modifiedAt: minutesAgo(age),
      status: age > DAY ? "ended" : "running",
      state: age > DAY ? "dead" : "alive",
      tracked: false,
      lastSeq: 8 + index,
    }));
  });

  // Every one of these is months old, so the default empties the machine outright.
  const laptop: [string, string, number][] = [
    ["horizon-smoke", "Port the CLI smoke test", 33 * DAY],
    ["horizon-sandbox", "Teach the sandbox about UNC paths", 58 * DAY],
  ];
  laptop.forEach(([id, name, age]) => {
    seedSession(store, claudeSession(id, "C:/work/cadre", {
      machineId: "machine-laptop",
      vendor: "codex",
      name,
      title: name,
      startedAt: minutesAgo(age + 40),
      modifiedAt: minutesAgo(age),
      status: "ended",
      state: "dead",
      tracked: false,
      lastSeq: 4,
    }));
  });
}

/**
 * A relay workspace whose one project is checked out on both machines, plus a second workspace the
 * window is not scoped to.
 *
 * `project.list.result` carries one daemon `ProjectInfo` *per checkout*, so listing it directly gave
 * two identically named projects, each scoped to a single host. The org tree is what says the two
 * checkouts are one project - and only then can the chat list group its sessions by host.
 */
/**
 * A relay context holding one workspace, with the caller in it at `role`.
 *
 * The role is the argument because it is the only thing the workspace-settings scenarios differ by:
 * every management control on that page is gated on it, so a fixture that hard-coded `owner` could
 * only ever photograph half the page.
 */
function seedManagedWorkspace(store: StoreApi<SessionState>, role: WorkspaceRole): void {
  activateServer(store);
  seedMachines(store, [MACHINES[0], MACHINES[1]]);
  store.getState().setOrgTree({
    workspaces: [
      {
        workspaceId: "workspace-core",
        name: "Core",
        role,
        createdAt: "2026-06-25T00:00:00.000Z",
        projects: [],
      },
    ],
  }, RELAY_USER.serverId);
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-core" });
}

/**
 * The edit-project panel on its own, with a rail that works: the shots render the panel body the way
 * the machine-settings shots render theirs, without the page frame every page shares.
 */
function ProjectPanelShot({ entry, section = "general", machineId, machineName }: {
  entry: ProjectEntry;
  section?: ProjectSettingsSection;
  machineId?: string;
  machineName?: string;
}) {
  const [current, setCurrent] = useState<ProjectSettingsSection>(section);
  return (
    <div className="h-[560px] w-[860px] bg-card">
      <ProjectEditPanel
        entry={entry}
        machineId={machineId ?? entry.checkouts[0]?.project.machineId}
        machineName={machineName}
        section={current}
        onSection={setCurrent}
      />
    </div>
  );
}

/**
 * The project the project-settings shots configure: one workspace project, checked out nowhere.
 *
 * A checkout would add nothing -- the page holds the name and nothing else -- and leaving it out is
 * the honest fixture for a workspace project, which is a name first and a directory later.
 */
function settingsProjectEntry(name = "cadre"): ProjectEntry {
  return {
    key: `${ORG_PROJECT_PREFIX}op-core`,
    name,
    path: "C:/work/cadre",
    kind: "registered",
    sessionCount: 4,
    checkouts: [],
    orgProject: {
      projectId: "op-core",
      workspaceId: "workspace-core",
      name,
      createdAt: "2026-07-01T00:00:00.000Z",
      checkouts: [],
    },
    health: "ok",
  };
}

/**
 * The project the worktree shots configure: one **daemon** project, so it carries `vcs.capabilities`
 * and a machine — which is what decides whether the section can list anything at all.
 *
 * Its own entry rather than `settingsProjectEntry`'s, which is a workspace project checked out
 * nowhere: `checkouts` is empty there, and the section reads the daemon project to know whether the
 * VCS isolates. A fixture that reused it would photograph the "not a repository" sentence in every
 * shot and look like the feature was broken.
 */
function worktreeProjectEntry(project = WORKTREE_PROJECT): ProjectEntry {
  return {
    key: `${ORG_PROJECT_PREFIX}op-worktrees`,
    name: project.name,
    path: project.path,
    kind: "registered",
    sessionCount: 2,
    checkouts: [{ project }],
    health: "ok",
  };
}

const WORKTREE_PROJECT: ProjectInfo = {
  projectId: "project-worktrees",
  machineId: "machine-studio",
  name: "cadre",
  path: "/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

/**
 * One machine, its project, and the worktrees the shot needs.
 *
 * **Four rows plus the main checkout**, and each is a state the page has to say something about
 * rather than decoration: the main checkout (which cannot be removed), a clean one nobody has ever
 * run a chat in, a dirty one with a chat in it, and one whose directory is gone. `onlyPrimary` is the
 * empty state, which is the shot that has to explain the concept; `isolation: "none"` is a folder
 * that is not a repository, which must say so rather than show an empty list.
 */
function seedWorktreeProject(
  store: StoreApi<SessionState>,
  role: WorkspaceRole | "observer",
  options: { onlyPrimary?: boolean; isolation?: VcsIsolation; project?: ProjectInfo; idle?: boolean } = {},
): void {
  /*
    **The local context, deliberately.** These shots are about a *daemon* project — its worktrees are
    on a machine and its `vcs.capabilities` decide whether the section can list anything — and a
    relay workspace is the wrong context for that: `activateServer` moves the active context to the
    relay and files `project.lifecycle`/`worktree.list.result` under *that* context, so a section
    rendering the daemon's context would show an empty list while its own listing arrived somewhere
    else. (Measured: the first version of these shots did exactly that.)
  */
  seedMachines(store, [{ ...MACHINES[0], machineId: "machine-studio" }]);
  /*
    **The project the list belongs to is a parameter, and it has to be.** The settings modal renders the
    entry the *sidebar tree* built, so a scenario that draws the real shell must attach the rows to
    that entry's project id — applying them to a second project id would list nothing and look like the
    page was broken. (Measured: the first version of the sidebar shots did exactly that.)
  */
  const base = options.project ?? WORKTREE_PROJECT;
  const project: ProjectInfo = {
    ...base,
    vcs: {
      ...base.vcs!,
      capabilities: { ...base.vcs!.capabilities, isolation: options.isolation ?? "worktree" },
    },
  };
  store.getState().applyEvent({ type: "project.lifecycle", change: "added", project });
  /*
    The linked checkouts are **sidecar** — under `~/.cadre/worktrees`, the daemon's own root — which is
    where `WorktreeManager::create` puts them, and the main checkout is the project's own path.
  */
  const sidecar = (slug: string): string => `/home/u/.cadre/worktrees/${project.name}/${slug}`;
  const rows = options.onlyPrimary === true
    ? [worktree(project, "wt-main", "main", project.path, true, "clean", 0)]
    : [
        worktree(project, "wt-main", "main", project.path, true, "clean", 0),
        worktree(project, "wt-feature", "feat/parser", sidecar("feat-parser"), false, "clean", 0, "2026-09-28T09:12:00.000Z"),
        worktree(project, "wt-dirty", "fix/1113", sidecar("fix-1113"), false, "dirty", 3, "2026-10-01T18:40:00.000Z"),
        // A directory somebody deleted outside CADRE: still listed, marked, and removable so the
        // record can be cleared.
        worktree(project, "wt-gone", "feat/abandoned", sidecar("feat-abandoned"), false, "clean", 0, undefined, true),
        // #1385: two finished checkouts the daemon judged idle, measured by a `sizes` listing.
        ...(options.idle === true
          ? [
              { ...worktree(project, "wt-idle-a", "feat/tooltips", sidecar("feat-tooltips"), false, "clean", 0, "2026-10-14T10:05:00.000Z"), idle: true, diskBytes: 1_840_000_000 },
              { ...worktree(project, "wt-idle-b", "fix/1290", sidecar("fix-1290"), false, "clean", 0, "2026-10-09T16:30:00.000Z"), idle: true, diskBytes: 912_000_000 },
            ]
          : []),
      ];
  store.getState().applyEvent({ type: "worktree.list.result", projectId: project.projectId, worktrees: rows });
  if (options.onlyPrimary !== true) {
    // A chat in the dirty one, so the row can say a session is using it and the dialog can be reached
    // in the state where the daemon refuses a removal.
    seedSession(store, claudeSession("session-dirty-wt", sidecar("fix-1113"), {
      machineId: project.machineId, projectId: project.projectId, worktreeId: "wt-dirty", lastSeq: 1,
    }));
  }
  /*
    **The write gate reads the relay's own answer, not a role.** `useMachineWritable` consults
    `machineAccess` — `GET /machines/access`, the same predicate the daemon enforces — so an observer
    is seeded by writing *that* map rather than by withholding a role somewhere else. It is written
    into the local context directly, because that is the context these shots render; in production
    `refreshMachineAccess` always files it under a `serverId` (see `MachinePermissionIcon`), and a
    local context with no relay to ask is writable by construction, which is the state the other three
    shots are in.
  */
  if (role === "observer") {
    // Through the store's own setter, which is the seam `GET /machines/access` lands on — mutating the
    // context map directly would publish no new identity for the top-level `machineAccess` the
    // selector actually reads.
    store.getState().setMachineAccess([{ machineId: "machine-studio", permission: "read" }]);
  }
}

function worktree(
  project: ProjectInfo,
  worktreeId: string,
  ref: string,
  path: string,
  isPrimary: boolean,
  state: WorktreeState,
  changedFiles: number,
  lastActivityAt?: string,
  missing = false,
): WorktreeInfo {
  return {
    worktreeId,
    projectId: project.projectId,
    ref,
    path,
    isPrimary,
    status: { state, changedFiles },
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
    ...(missing ? { missing: true } : {}),
  };
}

/** The create dialog, alone: the same component the section opens, with a refusal when asked for one. */
function WorktreeCreateShot({ refused = false }: { refused?: boolean }) {
  const [busy] = useState(false);
  return (
    <WorktreeCreateDialog
      project="cadre"
      defaultBase="main"
      refKind="branch"
      busy={busy}
      onSubmit={async (ref) => {
        if (refused) throw new Error(`git worktree add failed: fatal: a branch named '${ref}' already exists`);
      }}
      onClose={() => {}}
    />
  );
}

/** The remove confirmation, clean or dirty. `dirty` is the second question the dialog asks. */
function WorktreeRemoveShot({ dirty = false }: { dirty?: boolean }) {
  const [busy] = useState(false);
  const target = dirty
    ? worktree(WORKTREE_PROJECT, "wt-dirty", "fix/1113", "/home/u/.cadre/worktrees/cadre/fix-1113", false, "dirty", 3)
    : worktree(WORKTREE_PROJECT, "wt-feature", "feat/parser", "/home/u/.cadre/worktrees/cadre/feat-parser", false, "clean", 0);
  return (
    <WorktreeRemoveDialog
      worktree={target}
      status={target.status}
      busy={busy}
      onSubmit={async () => {}}
      onClose={() => {}}
    />
  );
}

/** The same shape for a folder no workspace project claims: nothing to rename, and a sentence saying so. */
function settingsFolderEntry(): ProjectEntry {
  return {
    key: "cwd:D:/scratch/api",
    name: "api",
    path: "D:/scratch/api",
    kind: "inferred",
    sessionCount: 2,
    checkouts: [],
    health: "ok",
  };
}

/**
 * The route every machine-settings shot renders, differing only in where the rail is standing.
 *
 * `nonce: 1` because nothing in a still image re-opens a page: the field exists so that asking for
 * the *same* anchor twice is honoured twice, and a screenshot asks once. A helper rather than a
 * literal per scenario so that a new field on the route is added in one place instead of seventeen.
 */
function machineSettingsRoute(section: MachineSettingsSection, vendor?: Vendor): MachineSettingsRoute {
  return {
    page: "machine",
    machineId: "machine-studio",
    machineName: "Studio Workstation",
    section,
    ...(vendor === undefined ? {} : { vendor }),
    nonce: 1,
  };
}

/**
 * The machine the machine-settings shots configure: one registered folder, and a session running
 * in one nobody has claimed.
 *
 * The unclaimed folder is not decoration -- it is the whole reason the Discovered list exists, and a
 * fixture without one photographs the section's empty state while looking like its populated one.
 */
/**
 * The daemon's refusal when an install has no Claude host (#1366), verbatim from
 * `crates/cadred/src/adapters.rs`'s `missing_claude_host_reason`.
 */
const CLAUDE_HOST_MISSING = {
  vendor: "claude",
  reason: "the Claude host script was not found (claude-host/host.mjs), so Claude cannot start. "
    + "Reinstall Gear Cadre from an official installer, which ships it, or set CADRE_CLAUDE_HOST to "
    + "the script's path and restart the engine",
} as const;

function seedMachineSettings(store: StoreApi<SessionState>): void {
  seedMachines(store, [MACHINES[0]]);
  store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
  store.getState().applyEvent({ type: "worktree.list.result", projectId: "project-cadre", worktrees: SIDEBAR_WORKTREES });
  seedSession(store, claudeSession("chat-scratch", "D:/scratch/api", {
    machineId: "machine-studio", name: "Sketch the ingest endpoint", startedAt: minutesAgo(12), lastSeq: 3,
  }));
}

/**
 * A machine that has run claude, so `machine.providers.read` has a vendor list to answer with.
 *
 * **These are the ids the live vendor really returns**, measured on `claude 2.1.280` on 2026-10-14:
 * CLI aliases, each with what the CLI says it runs (`resolvedModel`), which is how the page files
 * `opus[1m]` under `claude-opus-5-5`. CADRE adds no rows of its own. A fixture of invented ids would
 * photograph a blind union looking perfectly fine, which is the exact defect the grouping rule
 * exists to prevent.
 *
 * Codex is absent from the answer entirely, which the page must read as "not harvested yet" rather
 * than "runs nothing".
 */
const MACHINE_MODELS_HARVESTED: MachineModel[] = [
  { vendor: "claude", id: "default", label: "Default", description: "Whatever the CLI is configured for", source: "vendor", origin: "cli", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { vendor: "claude", id: "opus[1m]", label: "Opus (1M context)", source: "vendor", origin: "cli", resolvedModel: "claude-opus-5-5[1m]", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { vendor: "claude", id: "claude-fable-5-1", label: "Fable", source: "vendor", origin: "cli", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { vendor: "claude", id: "sonnet", label: "Sonnet", description: "Balanced", source: "vendor", origin: "cli", resolvedModel: "claude-sonnet-5", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { vendor: "claude", id: "sonnet[1m]", label: "Sonnet (1M context)", source: "vendor", origin: "cli", resolvedModel: "claude-sonnet-5[1m]", efforts: ["low", "medium", "high", "xhigh", "max"] },
  { vendor: "claude", id: "haiku", label: "Haiku", source: "vendor", origin: "cli", resolvedModel: "claude-haiku-4-5-20251001" },
  { vendor: "claude", id: "claude-next-preview", label: "claude-next-preview", source: "custom" },
];

/**
 * A daemon that has just started: it has harvested nothing, and one custom gemini id is all it holds.
 *
 * The state the whole "absent is not empty" rule exists for, and the one where the page is the only
 * thing standing between the user and an unspawnable machine. It also puts **gemini** on screen,
 * whose sentence is different in kind from the other two: `agent-client-protocol` 2.0.0 discards the
 * `availableModels` the agent really does send, so its list can never be harvested at all rather than
 * merely not yet (design 2026-08-21 §5.2).
 */
const MACHINE_MODELS_FRESH: MachineModel[] = [
  { vendor: "gemini", id: "gemini-3.7-flash", label: "Gemini 3.7 Flash", source: "vendor" },
  { vendor: "gemini", id: "gemini-3-pro", label: "gemini-3-pro", source: "custom" },
];

/**
 * Seed one machine's roster the way `Controller.applyPlugins` lands a real `machine.plugins.result`:
 * the roster row, and -- once, for a store that never recorded one -- the app-wide installed set from
 * what is enabled there (spec §3). Scenarios must do both, or nothing is offered anywhere.
 *
 * The set is **recorded directly** rather than through `seedInstalledPlugins`, so a scenario is an
 * existing install whose answer is exactly what its roster enables - not a fresh one that would also
 * carry `DEFAULT_INSTALLED_PLUGINS` (#752). The store scenarios start with the pet uninstalled, and
 * the e2e specs that install it from there depend on that.
 */
function seedPluginRoster(store: StoreApi<SessionState>, machineId: string, plugins: readonly MachinePluginStateMsg[], capability?: Parameters<SessionState["setMachinePlugins"]>[2]): void {
  store.getState().setMachinePlugins(machineId, plugins, capability);
  if (store.getState().installedPlugins === undefined) {
    store.setState({ installedPlugins: plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.manifest.id) });
  }
}

/** Which editor plugin `openPlugin` opens: the menu item's action key and the frame's title. */
const PLUGIN_OPEN_TARGETS = {
  "cadre.game-design.assets": { action: "cadre.game-design:cadre.game-design.assets", title: "Game Assets", openTitle: "Game Assets" },
  "cadre.game-design.toolbox": { action: "cadre.game-design:cadre.game-design.toolbox", title: "Toolbox" },
  "cadre.tripo": { action: "cadre.tripo:cadre.tripo.editor", title: "Tripo Membership" },
  "cadre.game-preview": { action: "cadre.game-preview:cadre.game-preview.editor", title: "Game Preview" },
  "cadre.phone-check": { action: "cadre.phone-check:cadre.phone-check.editor", title: "Phone Check" },
  "cadre.game-design": { action: "cadre.game-design:cadre.game-design.editor", title: "Game Design", openTitle: "Game Design" },
  "cadre.game-library": { action: "cadre.game-library:cadre.game-library.editor", title: "Game Library", openTitle: "Game Library" },
  "cadre.game-ideas": { action: "cadre.game-ideas:cadre.game-ideas.editor", title: "Game Ideas", openTitle: "Game Ideas" },
  "cadre.gear-zero-assets": { action: "cadre.gear-zero-assets:cadre.gear-zero-assets.editor", title: "Asset Library" },
  "cadre.godot-play": { action: "cadre.godot-play:cadre.godot-play.editor", title: "Godot Play" },
  "cadre.game-export": { action: "cadre.game-export:cadre.game-export.editor", title: "Game Export", openTitle: "Game Export" },
  "cadre.gear-zero-sync": { action: "cadre.gear-zero-sync:cadre.gear-zero-sync.editor", title: "Gear Zero Sync", openTitle: "Gear Zero Sync" },
  "cadre.gear-zero-help": { action: "cadre.gear-zero-help:cadre.gear-zero-help.editor", title: "Gear Zero Assistant" },
  "gear-zero-delivery": { action: "cadre.gear-zero-help:cadre.gear-zero-help.delivery", title: "Gear Zero Assistant · Delivery" },
  "cadre.asset-studio": { action: "cadre.asset-studio:cadre.asset-studio.editor", title: "2D Asset Studio" },
  "cadre.3d-previewer": { action: "cadre.3d-previewer:cadre.3d-previewer.editor", title: "3D Asset Studio" },
  "cadre.ui-studio": { action: "cadre.ui-studio:cadre.ui-studio.editor", title: "UI Studio" },
} as const;
type PluginOpenTarget = keyof typeof PLUGIN_OPEN_TARGETS;

/** What the Plugin Store's Apply button sets for the Zero theme, for the scenarios that paint in it. */
const ZERO_FONTS: FontSelection = { display: "Space Grotesk", body: "Space Grotesk", mono: "Space Mono" };

/**
 * The auth half: claude signed in through the CLI, codex pointed at a CADRE profile, gemini bare.
 *
 * The `reference` entries are a *display* of the vendors' own files and nothing here can edit them --
 * which is the property the whole page rests on. Gemini carries none at all, because CADRE reads no
 * gemini configuration: an empty entry list would claim a look that never happened.
 */
const MACHINE_PROVIDERS: MachineProvider[] = [
  {
    vendor: "claude",
    mode: "cli",
    profiles: [],
    reference: {
      path: "/home/ada/.claude.json",
      entries: [
        { key: "account.email", value: "ada@example.com" },
        { key: "account.organization", value: "Northwind Research" },
      ],
    },
    /*
      **Which binary, and which build** — a fact this page could not report at all until now, and
      one no reader can work out from anywhere else on it: `CADRE_CLAUDE_PATH` outranks the `PATH`
      search, and `claude` updates itself in place.

      Deliberately *not* the `reference` path and not the `settingsFile` path — this is a third file
      and photographing it beside the other two is what shows the three are different questions.
    */
    executable: {
      path: "/home/ada/.local/bin/claude",
      version: "2.1.251",
      raw: "2.1.251 (Claude Code)",
      // Found by searching, the default: nothing stored, and the variable unset.
      method: "auto",
      envVar: "CADRE_CLAUDE_PATH",
      state: "ok",
      configVersion: "exec-claude-1",
    },
    /*
      **A different file from the `reference` above, and that is the whole point of the fixture.**

      The reference is the OAuth login in `~/.claude.json`; `settings-file` mode reads an `env` block
      out of `~/.claude/settings.json`. The page used to name the first while the mode read the
      second, and to describe the first's account under the second's mode — the two reported defects.
      A fixture where both files said the same thing would photograph that looking fine.
    */
    settingsFile: {
      paths: ["/home/ada/.claude/settings.json"],
      baseUrl: "https://gateway.northwind.example/v1",
      hasToken: true,
    },
  },
  {
    vendor: "codex",
    mode: "profile",
    activeProfileId: "profile-proxy",
    // The second of the four states: a path this machine resolved, dated. See claude's above.
    executable: {
      path: "/home/ada/.local/share/openai/codex",
      version: "0.153.4",
      raw: "codex-cli 0.153.4",
      // A path the owner chose, which is why it is not on `PATH`.
      method: "path",
      configuredPath: "/home/ada/.local/share/openai/codex",
      envVar: "CADRE_CODEX_PATH",
      state: "ok",
      configVersion: "exec-codex-1",
    },
    profiles: [
      { id: "profile-proxy", name: "Work proxy", baseUrl: "https://gateway.example/v1", hasToken: true, models: ["gpt-5.6-sol", "gpt-5.5"] },
    ],
    reference: {
      path: "/home/ada/.codex/config.toml",
      entries: [
        { key: "provider.name", value: "gateway" },
        { key: "provider.baseUrl", value: "https://gateway.example/v1" },
        { key: "provider.envKey", value: "OPENAI_API_KEY" },
      ],
    },
    // **Two files**, because codex's endpoint and its key live apart: `config.toml` names the
    // provider, `auth.json` holds the key `codex login` stored. Naming one and reading the other was
    // the same defect in a worse place — the unnamed file is the one with the secret in it.
    settingsFile: {
      paths: ["/home/ada/.codex/config.toml", "/home/ada/.codex/auth.json"],
      baseUrl: "https://gateway.example/v1",
      hasToken: true,
    },
  },
  {
    vendor: "gemini",
    mode: "cli",
    profiles: [],
    // **The third state: nothing installed**, said with the resolver's own sentence rather than
    // hidden. `VendorUnavailable`'s argument, on the page where somebody would act on it.
    executable: {
      detail:
        "CADRE_GEMINI_PATH is not set in the CADRE daemon's environment, so there is no Antigravity CLI "
        + "executable to launch. Set it and restart the daemon, or choose another method in "
        + "Providers › Executable / CLI.",
      // The variable method with the variable unset: nothing found, so the page below is hidden.
      method: "env",
      envVar: "CADRE_GEMINI_PATH",
      state: "missing",
      configVersion: "exec-gemini-1",
    },
  },
];

/**
 * Claude pointed at a program that **runs but names no vendor** — `node`, picked by mistake.
 *
 * The one-sided rule photographed: it is accepted (auth and models stay on the page) and the doubt is
 * a warning beside it, never a refusal, because a renamed binary or a wrapper script would look the
 * same and refusing those would lock a person out of a working CLI.
 */
const MACHINE_PROVIDERS_EXECUTABLE_WARNING: MachineProvider[] = MACHINE_PROVIDERS.map((entry) =>
  entry.vendor === "claude"
    ? {
        ...entry,
        executable: {
          path: "/opt/homebrew/bin/node",
          version: "26.9.0",
          raw: "v26.9.0",
          method: "path",
          configuredPath: "/opt/homebrew/bin/node",
          envVar: "CADRE_CLAUDE_PATH",
          state: "ok",
          warning:
            "Neither its --version output nor its file name mentions Claude Code. It was accepted "
            + "because it runs, but check that this is the right program.",
          configVersion: "exec-claude-2",
        },
      }
    : entry,
);

/**
 * The same machine with claude on **`settings-file`**, which is the mode that changed meaning.
 *
 * Until now it stored a word and injected nothing, so choosing it was `cli` under another label.
 * `cadred` now reads an allowlist of credential variables out of `~/.claude/settings.json` — and
 * still refuses to hand the file itself to the CLI, so the `permissions` block in it cannot ungate
 * approvals. This fixture exists to photograph the sentence that says both halves of that.
 */
const MACHINE_PROVIDERS_FILE: MachineProvider[] = MACHINE_PROVIDERS.map((entry) =>
  entry.vendor === "claude" ? { ...entry, mode: "settings-file" } : entry,
);

/**
 * Claude on **`profile`**, so the three modes can be compared on one agent's page.
 *
 * The block at the top of the page follows the mode now, and the only way to review that is to
 * photograph the same agent under each of them: `machine-settings-providers` is claude on `cli`
 * (the OAuth account), `machine-settings-providers-file` is claude on `settings-file` (the gateway
 * out of its settings file), and this is claude on `profile` (an endpoint CADRE owns). Three shots
 * of one page, because the defect was that all three looked identical.
 */
const MACHINE_PROVIDERS_CLAUDE_PROFILE: MachineProvider[] = MACHINE_PROVIDERS.map((entry) =>
  entry.vendor === "claude"
    ? {
        ...entry,
        mode: "profile",
        activeProfileId: "profile-alaya",
        profiles: [
          {
            id: "profile-alaya",
            name: "Alaya proxy",
            baseUrl: "https://api.alayalab.ai/v1",
            hasToken: true,
            models: ["claude-fable-5"],
          },
        ],
      }
    : entry,
);

/**
 * A claude profile whose model list is **empty**, so discovery has something visible to do (#450).
 *
 * Empty on purpose rather than pre-filled: the shot exists to review the "Ask the endpoint" control
 * and the sentence beside it, and a profile that already listed ids would photograph the *outcome*
 * of the feature while hiding the state a person is actually in when they reach for it.
 */
const MACHINE_PROVIDERS_DISCOVER: MachineProvider[] = MACHINE_PROVIDERS.map((entry) =>
  entry.vendor === "claude"
    ? {
        ...entry,
        mode: "profile",
        activeProfileId: "profile-alaya",
        profiles: [
          { id: "profile-alaya", name: "Alaya proxy", baseUrl: "http://192.0.2.20:18789", hasToken: true, models: [] },
        ],
      }
    : entry,
);

/**
 * **What the endpoint this feature was measured against really answers**, on 2026-08-27.
 *
 * Twenty-two ids, of which exactly two are claude's — and a floor of five claude ids, four of which
 * are not among them. A fixture of invented ids would photograph the feature looking useful without
 * showing the thing that motivates it: that a proxied endpoint's list and the vendor's catalogue are
 * different documents.
 */
const DISCOVERED_MODEL_IDS: string[] = [
  "claude-fable-5", "claude-opus-5", "codex-auto-review", "gpt-4o-audio-preview", "gpt-4o-realtime-preview",
  "gpt-5.2", "gpt-5.2-2025-12-11", "gpt-5.2-chat-latest", "gpt-5.2-pro", "gpt-5.2-pro-2025-12-11",
  "gpt-5.3-codex-spark", "gpt-5.4", "gpt-5.4-2026-03-05", "gpt-5.4-mini", "gpt-5.5", "gpt-5.6",
  "gpt-5.6-luna", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-image-1", "gpt-image-1.5", "gpt-image-2",
];

/** Codex on **`settings-file`**: the two-file case, which is the one a single path cannot describe. */
const MACHINE_PROVIDERS_CODEX_FILE: MachineProvider[] = MACHINE_PROVIDERS.map((entry) =>
  entry.vendor === "codex" ? { ...entry, mode: "settings-file" } : entry,
);

/**
 * `settings-file` chosen on a machine whose settings file is **bare** — the state where the mode
 * injects nothing and the vendor signs in as itself.
 *
 * Worth its own shot because it is the one render that shows two things at once: the sentence saying
 * the mode supplies nothing, and under it the login sessions really do fall back to. Getting that
 * pair wrong in either direction is the reported defect — silence hides the credential in play, and
 * the account alone claims a mode is using it.
 */
const MACHINE_PROVIDERS_FILE_BARE: MachineProvider[] = MACHINE_PROVIDERS.map((entry) =>
  entry.vendor === "claude"
    ? { ...entry, mode: "settings-file", settingsFile: { paths: ["/home/ada/.claude/settings.json"], hasToken: false } }
    : entry,
);

/**
 * Claude's harvest **ran and failed**; gemini's can never run; codex has not been tried.
 *
 * Three states that were rendered identically -- as "Nothing harvested yet" -- until
 * `MachineModelHarvest` landed, and two of the three sentences were lies.
 */
const MACHINE_HARVEST_FAILED: MachineModelHarvest[] = [
  { vendor: "claude", outcome: "timed-out", detail: "initialize did not answer within 5s" },
  { vendor: "gemini", outcome: "unsupported" },
];

/**
 * The compare-and-swap tokens a real daemon answers with (#370).
 *
 * A scenario has no daemon, so these are stand-ins -- but they are present rather than `undefined`,
 * because a screenshot is meant to show what a current machine looks like and a current machine
 * offers the check.
 */
const MACHINE_MODEL_VERSIONS: MachineModelVersion[] = [
  { vendor: "claude", version: "scenario-claude-1" },
  { vendor: "codex", version: "scenario-codex-1" },
  { vendor: "gemini", version: "scenario-gemini-1" },
];

/**
 * The same advertisement from a machine that **has** chosen a default.
 *
 * One field differs, and it is the whole of what a composer ever sees of this setting: the `default`
 * row's description. `cadred::models::describe_default` replaces the vendor's own sentence, because
 * with a machine default configured "currently Opus 4.8" is no longer true of that row. The id stays
 * `default`, so a spawn still drops the key and the machine still does the substituting.
 */
const MACHINE_MODELS_MACHINE_DEFAULT: MachineModel[] = MACHINE_MODELS_HARVESTED.map((model) =>
  model.id === "default"
    ? { ...model, description: "This machine is set to start claude-sonnet-5." }
    : model,
);

/**
 * A machine that has chosen the model claude starts with when a spawn names none.
 *
 * Codex and gemini are deliberately absent rather than present-and-empty: a vendor missing from
 * this array has no default here, which is what most machines look like, so one scenario shows both
 * states of the control at once.
 */
const MACHINE_MODEL_DEFAULTS: MachineModelDefault[] = [{ vendor: "claude", modelId: "claude-sonnet-5" }];

/** The same stand-ins for the auth half's compare-and-swap (#419). */
const MACHINE_PROVIDER_VERSIONS: MachineProviderVersion[] = [
  { vendor: "claude", version: "scenario-claude-auth-1" },
  { vendor: "codex", version: "scenario-codex-auth-1" },
  { vendor: "gemini", version: "scenario-gemini-auth-1" },
];

function seedOrgSpannedProject(store: StoreApi<SessionState>): void {
  // After the server, not before: everything below has to land in the relay context this scopes to.
  activateServer(store);
  seedMachines(store, [MACHINES[0], MACHINES[1]]);
  store.getState().setOrgTree({
    workspaces: [
      {
        workspaceId: "workspace-core",
        name: "Core",
        role: "owner",
        createdAt: "2026-06-25T00:00:00.000Z",
        projects: [{
          projectId: "org-project-cadre",
          workspaceId: "workspace-core",
          name: "cadre",
          createdAt: "2026-06-25T00:00:00.000Z",
          checkouts: [
            { checkoutId: "co-studio", projectId: "org-project-cadre", machineId: "machine-studio", path: "C:/work/cadre", daemonProjectId: "daemon-cadre-studio", createdAt: "2026-06-25T00:00:00.000Z" },
            { checkoutId: "co-laptop", projectId: "org-project-cadre", machineId: "machine-laptop", path: "D:/work/cadre", daemonProjectId: "daemon-cadre-laptop", createdAt: "2026-06-25T00:00:00.000Z" },
          ],
        }],
      },
      {
        workspaceId: "workspace-side",
        name: "Side",
        role: "member",
        createdAt: "2026-06-25T00:00:00.000Z",
        projects: [{
          projectId: "org-project-side",
          workspaceId: "workspace-side",
          name: "side-quest",
          createdAt: "2026-06-25T00:00:00.000Z",
          checkouts: [{ checkoutId: "co-side", projectId: "org-project-side", machineId: "machine-studio", path: "C:/work/side-quest", daemonProjectId: "daemon-side", createdAt: "2026-06-25T00:00:00.000Z" }],
        }],
      },
    ],
  }, RELAY_USER.serverId);
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-core" });

  store.getState().setDaemonBindings([{ relayUrl: RELAY_USER.relayUrl, machineId: "machine-studio", workspaceId: "workspace-core" }]);
  const daemonProject = (projectId: string, machineId: string, path: string): ProjectInfo => ({
    ...SIDEBAR_PROJECT,
    projectId,
    machineId,
    path,
  });
  store.getState().applyEvent({
    type: "project.list.result",
    projects: [
      daemonProject("daemon-cadre-studio", "machine-studio", "C:/work/cadre"),
      daemonProject("daemon-cadre-laptop", "machine-laptop", "D:/work/cadre"),
      daemonProject("daemon-side", "machine-studio", "C:/work/side-quest"),
      { ...daemonProject("daemon-local-only", "machine-studio", "C:/work/local-only"), name: "Local only" },
    ],
  });

  seedSession(store, claudeSession("chat-org-race", "C:/work/cadre", {
    machineId: "machine-studio", projectId: "daemon-cadre-studio", name: "Fix the transport race", startedAt: minutesAgo(2), lastSeq: 24,
  }), { active: true });
  seedSession(store, claudeSession("chat-org-budget", "C:/work/cadre", {
    machineId: "machine-studio", projectId: "daemon-cadre-studio", name: "Bump the bundle budget", startedAt: minutesAgo(95), status: "ended",
  }));
  seedSession(store, claudeSession("chat-org-cli", "D:/work/cadre", {
    machineId: "machine-laptop", projectId: "daemon-cadre-laptop", vendor: "codex", name: "Port the CLI smoke test", startedAt: minutesAgo(7), lastSeq: 5,
  }));
  // Another workspace's project: the switcher must not offer it and the list must not carry it.
  seedSession(store, claudeSession("chat-org-side", "C:/work/side-quest", {
    machineId: "machine-studio", projectId: "daemon-side", name: "Side quest", startedAt: minutesAgo(15),
  }));
  seedSession(store, claudeSession("chat-local-only", "C:/work/local-only", {
    machineId: "machine-studio", projectId: "daemon-local-only", name: "Local scratch chat", startedAt: minutesAgo(20),
  }));
}

/**
 * A relay project with **no** checkout anywhere - the state a project is created in.
 *
 * The thing to look at is that it is not a dead end: `createOrgProject` never took a path, so a
 * brand-new project has nothing registered under it, and the sidebar used to answer that by listing
 * no machines and disabling the one `+`. Every machine in the workspace is listed instead, each with
 * its own `+`, because the machine is what a spawn has to name and the path is asked for after it.
 */
function seedOrgVirtualProject(store: StoreApi<SessionState>): void {
  activateServer(store);
  seedMachines(store, [MACHINES[0], MACHINES[1]]);
  store.getState().setOrgTree({
    workspaces: [{
      workspaceId: "workspace-core",
      name: "Core",
      role: "owner",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [{
        projectId: "org-project-fresh",
        workspaceId: "workspace-core",
        name: "ingest-rewrite",
        createdAt: "2026-06-25T00:00:00.000Z",
        checkouts: [],
      }],
    }],
  }, RELAY_USER.serverId);
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-core" });
  store.getState().setActiveProjectKey("org:org-project-fresh");
}

/**
 * All three access answers at once, under three machine names in the chat list.
 *
 * A fresh project with no checkouts is the fixture that makes this readable: with nothing checked
 * out, the sidebar lists *every* machine in the workspace as its own host group, so the three
 * badges land one under another and can be compared without scrolling.
 *
 * The three states are the whole point of the shot. `write` is the box you can drive, `read` is one
 * you can watch and not type into, and `none` is one whose name you can see and whose sessions you
 * cannot open -- a distinction that used to reach the user only as a red workbench notice after the
 * fact, and only for the last of the three.
 */
function seedMachineAccessIcons(store: StoreApi<SessionState>): void {
  activateServer(store);
  seedMachines(store, MACHINES);
  store.getState().setOrgTree({
    workspaces: [{
      workspaceId: "workspace-core",
      name: "Core",
      role: "member",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [{
        projectId: "org-project-fresh",
        workspaceId: "workspace-core",
        name: "ingest-rewrite",
        createdAt: "2026-06-25T00:00:00.000Z",
        checkouts: [],
      }],
    }],
  }, RELAY_USER.serverId);
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-core" });
  store.getState().setActiveProjectKey("org:org-project-fresh");
  // What `GET /machines/access` would have answered. Seeded directly rather than through a fetch
  // seam, because the shot is of the badge and not of the round trip that fills it.
  store.getState().setMachineAccess([
    // Manageable, which is what makes the rename field live in the General scenarios:
    // `write` alone is not enough, because the relay gates a rename on `CanManage`.
    { machineId: "machine-studio", permission: "write", manage: true },
    { machineId: "machine-laptop", permission: "read" },
    { machineId: "machine-lab", permission: "none" },
  ], RELAY_USER.serverId);
}

/**
 * The sharing toggle beside the permission glyph, so the substitution can be seen rather than
 * described.
 *
 * The same three-machine fixture as {@link seedMachineAccessIcons}, and the comparison is the point:
 * two of the rows are **this user's own** machines, so they wear the toggle the third does not.
 *
 * - **Studio** is owned and shared: `Users`, and colleagues can reach it at whatever the grid says.
 * - **Travel Laptop** is owned and *not* shared: `Lock`, which is the state every machine starts in
 *   after `00011_machine_sharing.sql` and the one the shot exists to make visible.
 * - **Shared Build Box** belongs to somebody else, so there is no switch to offer and the row keeps
 *   `Keyboard` -- the permission glyph, unchanged.
 *
 * All three carry `permission: "write"` deliberately. On your own machine the relay always answers
 * `write`, so the permission cannot be what distinguishes the rows; what does is whether the access
 * row carried a `shared` member at all, which the relay sends to the owner alone.
 */
function seedMachineSharingMarks(store: StoreApi<SessionState>): void {
  seedMachineAccessIcons(store);
  store.getState().setMachineAccess([
    { machineId: "machine-studio", permission: "write", shared: true },
    { machineId: "machine-laptop", permission: "write", shared: false },
    { machineId: "machine-lab", permission: "write" },
  ], RELAY_USER.serverId);
}

/**
 * The machines you cannot use, **said rather than hidden**, and the checkout on one of them.
 *
 * Three rows, and each is a state the sidebar used to get wrong:
 *
 * - **Shared Build Box** is *online* and off limits. That is the ordinary shape of a machine
 *   somebody else owns -- it is running, because they are working on it -- and painting the dot from
 *   liveness alone drew it the same green as the box you are typing into.
 * - **Offline Lab Box** is off limits *and* down, so the two facts have to be told apart: red says
 *   which one the reader can do something about.
 * - **machine-elsewhere** is the project's third checkout, on a machine the roster has no row for.
 *   It used to be dropped: the tree said the project was checked out somewhere and the sidebar
 *   showed nowhere. There is no name to show, so it wears its id -- which is worse than a name and
 *   far better than silence, and is what every other surface already falls back to.
 *
 * A member's tree deliberately, not an owner's: the whole point is what someone *else's* machines
 * look like from inside a workspace they share.
 */
function seedNoAccessMachines(store: StoreApi<SessionState>): void {
  activateServer(store);
  const shared = machine("machine-shared", "Shared Build Box", true, ["claude", "codex"], "windows");
  seedMachines(store, [MACHINES[0]!, shared, MACHINES[2]!]);
  store.getState().setOrgTree({
    workspaces: [{
      workspaceId: "workspace-core",
      name: "Core",
      role: "member",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [{
        projectId: "org-project-cadre",
        workspaceId: "workspace-core",
        name: "cadre",
        createdAt: "2026-06-25T00:00:00.000Z",
        checkouts: [
          { checkoutId: "co-studio", projectId: "org-project-cadre", machineId: "machine-studio", path: "C:/work/cadre", daemonProjectId: null, createdAt: "2026-06-25T00:00:00.000Z" },
          { checkoutId: "co-shared", projectId: "org-project-cadre", machineId: "machine-shared", path: "D:/srv/cadre", daemonProjectId: null, createdAt: "2026-06-25T00:00:00.000Z" },
          { checkoutId: "co-elsewhere", projectId: "org-project-cadre", machineId: "machine-elsewhere", path: "/srv/cadre", daemonProjectId: null, createdAt: "2026-06-25T00:00:00.000Z" },
        ],
      }],
    }],
  }, RELAY_USER.serverId);
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-core" });
  store.getState().setActiveProjectKey("org:org-project-cadre");
  // What `GET /machines/access` would have answered. Seeded directly, like `seedMachineAccessIcons`:
  // the shot is of the row, not of the round trip that fills it.
  store.getState().setMachineAccess([
    { machineId: "machine-studio", permission: "write" },
    { machineId: "machine-shared", permission: "none" },
    { machineId: "machine-lab", permission: "none" },
  ], RELAY_USER.serverId);
}

/**
 * The other half of the same defect: a machine only a **session** names, inside a project.
 *
 * `seedNoAccessMachines` covers the machine an org *checkout* names, which is the half #404 fixed.
 * This is the half it missed. `DESKTOP-2ULEA0L` is in the roster of nobody looking at this window:
 * `GET /machines` is ownership OR share OR workspace membership (`relay/pgstore.go`), and a box in
 * none of the three is genuinely absent -- so the id a session carries is the only identity there
 * is. It used to be thrown away and the row drawn as "Unknown machine", which told the reader
 * nothing about a machine the client could name perfectly well.
 *
 * No checkout mentions it, deliberately: that is what puts it outside the path #404 repaired.
 *
 * Three states in one shot, which is the point of doing it here rather than in a unit test:
 *
 * - **Studio Workstation** -- roster row, online, writable. A green dot and a name.
 * - **DESKTOP-2ULEA0L** -- named by its id, with a *hollow* dot: nobody has said whether it is up,
 *   and drawing the offline swatch would report a machine down on no evidence. Its `+` is refused,
 *   because there is nothing to spawn against.
 * - The access map answers for the roster machine only. `DESKTOP-2ULEA0L` is absent from it too, so
 *   no "no access" badge is invented either -- an unanswered question is not a refusal.
 */
function seedOffRosterSessionMachine(store: StoreApi<SessionState>): void {
  activateServer(store);
  seedMachines(store, [MACHINES[0]!]);
  store.getState().setOrgTree({
    workspaces: [{
      workspaceId: "workspace-core",
      name: "Core",
      role: "member",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [{
        projectId: "org-project-cadre",
        workspaceId: "workspace-core",
        name: "cadre",
        createdAt: "2026-06-25T00:00:00.000Z",
        checkouts: [
          { checkoutId: "co-studio", projectId: "org-project-cadre", machineId: "machine-studio", path: "C:/work/cadre", daemonProjectId: null, createdAt: "2026-06-25T00:00:00.000Z" },
        ],
      }],
    }],
  }, RELAY_USER.serverId);
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-core" });
  store.getState().setActiveProjectKey("org:org-project-cadre");
  seedSession(store, claudeSession("chat-studio", "C:/work/cadre", {
    machineId: "machine-studio", name: "Trim the archive manifest", startedAt: minutesAgo(6), lastSeq: 7,
  }));
  seedSession(store, claudeSession("chat-off-roster", "C:/work/cadre", {
    machineId: "DESKTOP-2ULEA0L", vendor: "codex", name: "Rebuild the ingest index", startedAt: minutesAgo(23), lastSeq: 3,
  }));
  store.getState().setMachineAccess(
    [{ machineId: "machine-studio", permission: "write", manage: true }], RELAY_USER.serverId);
}

/**
 * The reported symptom (#51): joined a server, joined a workspace, and the roster is **empty**.
 *
 * No machines, because that is the state a new member is in - signing in registered a credential, and
 * nothing has ever enrolled this box.
 */
function seedOrgUnenrolledWorkspace(store: StoreApi<SessionState>): void {
  activateServer(store);
  seedMachines(store, []);
  store.getState().setOrgTree({
    workspaces: [{
      workspaceId: "workspace-core",
      name: "Core",
      role: "member",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [{
        projectId: "org-project-fresh",
        workspaceId: "workspace-core",
        name: "ingest-rewrite",
        createdAt: "2026-06-25T00:00:00.000Z",
        checkouts: [],
      }],
    }],
  }, RELAY_USER.serverId);
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-core" });
  store.getState().setActiveProjectKey("org:org-project-fresh");
  /*
    Not connected to the local daemon, which is the ordinary case and used to be the *interesting* one:
    a restored relay context never dials it, so this client could not prove the daemon was idle and the
    enrolment click had to offer a restart instead of taking one. Nothing turns on it now - the daemon
    reconciles `bindings/` on its own - and the line stays because it is what a restored relay context
    really looks like.
  */
  store.getState().setConnection("disconnected", undefined, "local");
}

/**
 * The scenario controller with the relay fan-out dial removed.
 *
 * `connectRelayFanout` builds a **real** `MultiMachineTransport` against the seeded relay URL and hands
 * it to the engine, replacing the `MockSessionTransport` every scenario is fixtured through. No relay
 * answers a scenario page, so the dial fails and takes the seeded workspace and roster down with it -
 * the sidebar then photographs "No workspace"/"No projects yet" instead of the row under test. What the
 * call is *for* here (re-fetching a roster that would come back identical) has no observable effect, so
 * it does nothing.
 */
function withoutRelayDial(controller: Controller): Controller {
  return { ...controller, connectRelayFanout: async () => {} };
}

/**
 * The rail beside the sidebar's *contents*.
 *
 * After the views cutover the real sidebar is VS Code's sidebar part, and its
 * only pane is the same `ChatList` rendered through a portal. These scenarios
 * exist to shoot that component and the switcher above it, so they compose them
 * directly rather than booting the whole workbench - which keeps them fast and
 * deterministic. The *composition* (the pane in its container, titled, filling
 * the column) is covered by `workbench-shell` and by the layout assertions in
 * `e2e/workbench.spec.ts`, which is where a claim about the sidebar part belongs.
 */
function sidebarFrame(): ReactNode {
  return (
    <div className="flex h-full">
      <WorkspaceRail onOpenSettings={() => {}} />
      <SidebarPanes />
      {/*
        The editor area, holding only what `AppShell` overlays there: the workspace pages. It renders
        nothing until a route is open, so every sidebar shot is unchanged -- but a sidebar control that
        opens a page (Add project, Edit project) now opens one a reader can see and a spec can drive,
        instead of setting a route nothing paints.
      */}
      <div className="relative min-w-0 flex-1">
        <WorkspacePageHost />
      </div>
      {/* Search and the Plugin Store open as dialogs over all of it, as in `AppShell`. */}
      <WorkspaceDialogHost />
    </div>
  );
}

function SidebarPanes() {
  return (
    // The column's default width, fixed: the drag edge is `SessionSidebarFrame`'s, shot in the workbench.
    <div data-session-sidebar className="flex shrink-0 flex-col bg-card text-sm" style={{ width: SESSION_SIDEBAR_DEFAULT_WIDTH }}>
      {/* The head row, as in `AppShell`: the chat-list toggle and the Gear Cadre lockup. */}
      <SidebarHead />
      <MachineSwitcher />
      {/* Under the switcher, as in `AppShell`. It carries New chat, which starts a chat on the machine
          the switcher names, so a sidebar frame without it would have no way to start one. */}
      <WorkspaceNav />
      {/* Where `AppShell` puts it, and unconditional for the same reason: it renders null unless
          this machine's engine is genuinely older than the app (#451), so every other scenario is
          unaffected and the one that arranges it gets the real component in the real slot. */}
      <StaleEngineNotice />
      {/* Likewise: null unless the engine is stopped, failed or starting, so only the scenarios
          that arrange one of those draw it — in the slot `AppShell` gives it. */}
      <DaemonStoppedNotice onOpenSettings={() => {}} />
      {/* Unconditional, like the real thing: Chats is the sidebar container's only view and is
          registered `canToggleVisibility: false` (`workbench/views.tsx`), so there is no hidden
          state for this frame to reproduce. */}
      <div className="flex min-h-0 flex-1 flex-col">
        <ChatList onOpenSession={() => {}} />
      </div>
    </div>
  );
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function arrayBufferOf(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

const shareFetch: typeof fetch = async (input, init) => {
  const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
  const url = new URL(rawUrl);
  const method = init?.method?.toUpperCase() ?? "GET";

  if (url.pathname === "/auth/challenge") {
    return jsonResponse({ challengeId: "challenge-scenario", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" });
  }
  if (url.pathname === "/auth/verify") {
    return jsonResponse({ token: "scenario-token" });
  }
  if (url.pathname === "/users") {
    return jsonResponse([
      { userId: "gui-scenario", displayName: "Scenario User", online: true },
      { userId: "user-bea", displayName: "Bea", online: true },
      { userId: "user-cal", displayName: "Cal", online: false },
    ]);
  }
  if (url.pathname === "/machines/machine-studio/permissions" && method === "GET") {
    // The three rows the pane has to tell apart: inherited, raised by name, and denied by name.
    return jsonResponse({
      machineId: "machine-studio",
      workspaceId: "workspace-scenario",
      // On, because the grid below it is only meaningful on a machine that is on offer -- which is
      // what this shot is of. The off state has its own scenario.
      shared: true,
      roles: { owner: "write", admin: "write", member: "read", viewer: "read" },
      users: [
        { userId: "user-bea", displayName: "Bea", workspaceRole: "member", grant: null, effective: "read" },
        { userId: "user-cal", displayName: "Cal", workspaceRole: "member", grant: "write", effective: "write" },
        { userId: "user-dee", displayName: "Dee", workspaceRole: "admin", grant: "none", effective: "none" },
        { userId: "user-eli", displayName: "Eli", workspaceRole: null, grant: "read", effective: "read" },
      ],
    });
  }
  if (url.pathname === "/machines/machine-studio/shares" && method === "POST") {
    return jsonResponse({});
  }
  if (url.pathname === "/machines/machine-studio/sharing" && method === "PUT") {
    return jsonResponse({ ok: true });
  }
  return jsonResponse({ error: "not found" }, 404);
};

/**
 * {@link shareFetch} with the sharing switch **off**, for the shot of what that costs.
 *
 * Only the one member differs, and it is layered rather than copied so the people list and the grid
 * below cannot drift between the two scenarios -- the shot is of the difference, and a second copy of
 * the fixture would eventually stop being one.
 */
const unsharedFetch: typeof fetch = async (input, init) => {
  const response = await shareFetch(input, init);
  const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
  if (!new URL(rawUrl).pathname.endsWith("/permissions")) return response;
  return jsonResponse({ ...(await response.json() as object), shared: false });
};

/**
 * The relay as the Members page sees it: one permissions read per seeded machine, pivoted per person.
 *
 * `laptop` is the whole point of the pair of shots this serves. `"ok"` answers for both machines, so
 * every row's `machines:` line is complete. `"refused"` gives the Travel Laptop the relay's uniform
 * owner-only 401, which is the ordinary state of a fleet with more than one owner in it - and the
 * page must then say that a machine was not shown rather than silently render access it could not
 * read as access nobody has.
 */
function membersFetch(laptop: "ok" | "refused"): typeof fetch {
  const users = (studio: boolean) => [
    {
      userId: "gui-scenario",
      displayName: "Scenario User",
      workspaceRole: "owner" as const,
      grant: null,
      effective: "write" as const,
    },
    {
      userId: "user-bea",
      displayName: "Bea",
      workspaceRole: "admin" as const,
      grant: studio ? "write" : null,
      effective: studio ? ("write" as const) : ("read" as const),
    },
    // Cal reaches neither machine, which is why no row says "(none)": a list of places somebody
    // cannot go is every machine they were never granted.
    ...(studio
      ? [
          {
            userId: "user-cal",
            displayName: "Cal",
            workspaceRole: "viewer" as const,
            grant: "none" as const,
            effective: "none" as const,
          },
        ]
      : []),
  ];
  return async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    const machine = /^\/machines\/([^/]+)\/permissions$/.exec(url.pathname);
    if (machine) {
      const machineId = machine[1]!;
      if (machineId === "machine-laptop" && laptop === "refused") {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return jsonResponse({
        machineId,
        workspaceId: "workspace-core",
        roles: { owner: "write", admin: "write", member: "read", viewer: "read" },
        users: users(machineId === "machine-studio"),
      });
    }
    return shareFetch(input, init);
  };
}

interface ArchivedScenarioFixture {
  server: JoinedServer & { usk: string; recoverySecretKey: string; recoveryPublicKey: string };
  chunkBytes: Uint8Array;
  contents: ArchiveContentsResponse;
  sessionId: string;
  /** The sealed portable transcript, when the fixture was given one. */
  projectionBytes?: Uint8Array;
}

/** Options for {@link archivedScenarioFixture} beyond the raw transcript. */
interface ArchivedScenarioOptions {
  vendor?: ArchiveContentsResponse["archive"]["vendor"];
  /** A portable CADRE transcript document, sealed beside the raw chunk under the same key. */
  projection?: unknown;
}

/**
 * A three-week-old conversation, in the exact record shape Claude Code writes to
 * `~/.claude/projects/<slug>/<session>.jsonl` — envelope fields and all, because the point of the
 * fixture is that the stamp survives the envelope.
 *
 * Absolute UTC literals rather than `dayAt`, which is the opposite choice from
 * `session-time-separators` and for the opposite reason: that fixture wants the relative branches —
 * `Yesterday`, then a weekday — which only exist inside a seven-day band, and this one wants the
 * branch an *old* conversation actually lands on: `Intl`'s plain date. A literal holds that still
 * between two captures where `dayAt` would not.
 *
 * The first pair sits **~23½ hours** before the second rather than overnight, and that is
 * load-bearing: the divider is drawn in the *reader's* zone, so a pair a few hours apart across
 * midnight UTC is the same local day in half the world and the day divider would simply not appear
 * for those readers. A day apart is a day apart everywhere.
 *
 * Three separators are earned, each by a different rule: the calendar day changes; a five-hour
 * afternoon pause gives the clock time alone; and the ninety-minute `cargo test` splits the run
 * *after* the tool's own output rather than between the call and its result, which is the boundary
 * a tool call is forbidden to anchor. Before #455 every event here was stamped
 * `1970-01-01T00:00:00.000Z`, so no day changed and no gap existed anywhere in the file, and not one
 * divider was drawn.
 */
const OLD_ARCHIVE_JSONL = [
  { type: "user", uuid: "a1", timestamp: "2026-06-15T09:40:12.101Z", message: { role: "user", content: "Where does the sidebar decide its widths?" } },
  { type: "assistant", uuid: "a2", parentUuid: "a1", timestamp: "2026-06-15T09:41:03.882Z", message: { role: "assistant", content: [{ type: "text", text: "In `AppShell`, and the chat list is the only region that scrolls." }] } },
  { type: "user", uuid: "a3", parentUuid: "a2", timestamp: "2026-06-16T09:11:44.007Z", message: { role: "user", content: "Good. Run the suite against it." } },
  { type: "assistant", uuid: "a4", parentUuid: "a3", timestamp: "2026-06-16T09:12:20.415Z", message: { role: "assistant", content: [{ type: "text", text: "Running it now." }] } },
  { type: "assistant", uuid: "a5", parentUuid: "a4", timestamp: "2026-06-16T09:12:21.006Z", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cargo test --workspace" } }] } },
  { type: "user", uuid: "a6", parentUuid: "a5", timestamp: "2026-06-16T10:47:55.310Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "test result: ok. 2174 passed; 0 failed" }] } },
  { type: "assistant", uuid: "a7", parentUuid: "a6", timestamp: "2026-06-16T10:48:02.774Z", message: { role: "assistant", content: [{ type: "text", text: "Green - 2,174 passed, nothing failed." }] } },
  { type: "user", uuid: "a8", parentUuid: "a7", timestamp: "2026-06-16T14:40:09.550Z", message: { role: "user", content: "Back. What was left over?" } },
  { type: "assistant", uuid: "a9", parentUuid: "a8", timestamp: "2026-06-16T14:40:41.219Z", message: { role: "assistant", content: [{ type: "text", text: "The width fixture still pins `75ch`, which the metrics change made meaningless." }] } },
  { type: "assistant", uuid: "a10", parentUuid: "a9", timestamp: "2026-06-16T14:41:16.884Z", message: { role: "assistant", content: [{ type: "text", text: "And the chat row's title cell has no `min-w-0`, so a long title pushes the clock off the edge." }] } },
].map((r) => `${JSON.stringify(r)}\n`).join("");

function archivedScenarioFixture(rawJsonl?: string, options: ArchivedScenarioOptions = {}): ArchivedScenarioFixture {
  const server = {
    ...RELAY_USER,
    usk: RELAY_USER.secretKey,
    recoverySecretKey: RELAY_USER.secretKey,
    recoveryPublicKey: RELAY_USER.publicKey,
  };
  const sessionId = "session-archived";
  const sessionKey = generateSymmetricKey();
  const jsonl = rawJsonl ?? `${JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "Archived transcript restored from the object store." }] },
  })}\n`;
  const deltaBytes = new TextEncoder().encode(jsonl);
  const sealedChunk = secretboxSeal(b64(deltaBytes), sessionKey);
  const chunkBytes = b64decode(sealedChunk.ciphertext);
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(server.recoveryPublicKey);
  if (recipientCurve === null) throw new Error("invalid scenario recovery public key");
  const sealedKey = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  const getUrl = "https://objects.test/archive/session-archived/0.bin";
  const now = Date.parse("2026-06-26T00:00:00.000Z");
  const projection = options.projection === undefined
    ? undefined
    : (() => {
      const bytes = new TextEncoder().encode(JSON.stringify(options.projection));
      const sealed = secretboxSeal(b64(bytes), sessionKey);
      return {
        bytes: b64decode(sealed.ciphertext),
        entry: {
          revision: 1,
          keyId: 0,
          nonce: sealed.nonce,
          size: bytes.byteLength,
          getUrl: "https://objects.test/archive/session-archived/projection-1.bin",
        },
      };
    })();

  return {
    server,
    chunkBytes,
    sessionId,
    ...(projection === undefined ? {} : { projectionBytes: projection.bytes }),
    contents: {
      ...(projection === undefined ? {} : { projection: projection.entry }),
      archive: {
        id: "archive-session-archived",
        sessionId,
        workspaceId: "workspace-core",
        ownerUserId: server.userId,
        vendor: options.vendor ?? "claude",
        status: "complete",
        currentKeyId: 0,
        chunkCount: 1,
        totalBytes: deltaBytes.byteLength,
        createdAt: now,
        updatedAt: now,
        ownerRecoveryPublicKey: server.recoveryPublicKey,
        orgRecoveryPublicKey: null,
      },
      chunks: [{ index: 0, keyId: 0, nonce: sealedChunk.nonce, size: deltaBytes.byteLength, getUrl }],
      unwraps: [{
        kind: "owner",
        boxed: sealedKey.ciphertext,
        nonce: sealedKey.nonce,
        senderPublicKey: sender.publicKey,
        keyId: 0,
      }],
      urlTtlSeconds: 60,
    },
  };
}

/**
 * The portable transcript `archived-session-portable` seals — version 2, the ATIF trajectory a daemon
 * writes: the reconstructed thread, plus one event no build knows. Each text lives in its ATIF
 * `message`, lifted out of the CADRE record that names it.
 */
const PORTABLE_SCENARIO_PROJECTION = {
  schema_version: "ATIF-v1.7",
  session_id: "session-archived",
  agent: { name: "claude-code", version: "unknown" },
  steps: [
    {
      step_id: 1,
      timestamp: "2026-06-16T09:12:04.120Z",
      source: "user",
      message: "Ship the portable archive.",
      extra: {
        cadre: {
          events: [
            {
              seq: 0,
              ts: "2026-06-16T09:12:04.120Z",
              kind: "user_message",
              sourceId: "u-1",
              data: { userId: "u", name: "Liu" },
              lift: { to: "message", key: "text", index: 0 },
            },
          ],
        },
      },
    },
    {
      step_id: 2,
      timestamp: "2026-06-16T09:12:09.000Z",
      source: "agent",
      message: "Rendered from the portable CADRE transcript.",
      extra: {
        cadre: {
          events: [
            {
              seq: 120,
              ts: "2026-06-16T09:12:09.000Z",
              kind: "assistant_text",
              sourceId: "a-1",
              data: {},
              lift: { to: "message", key: "text", index: 0 },
            },
          ],
        },
      },
    },
    {
      step_id: 3,
      timestamp: "2026-06-16T09:12:11.000Z",
      source: "system",
      message: "cadre:acme.deploy",
      extra: {
        cadre: {
          events: [{ seq: 260, ts: "2026-06-16T09:12:11.000Z", kind: "acme.deploy", data: { target: "staging", ok: true } }],
        },
      },
    },
  ],
  extra: {
    cadre: {
      format: "cadre.portable-transcript",
      version: 2,
      provider: "claude",
      revision: 1,
      producedAt: "2026-06-26T00:00:00.000Z",
      producer: { name: "cadred scenario", reader: "cadre-adapter/history.read_full" },
      coverage: { complete: true, sourceBytes: 4096, omittedEvents: 0 },
      evidence: [],
    },
  },
};

/* The media `archived-session-media` carries: two 96x64 PNGs (blue, orange) and a tiny PDF. */
const MEDIA_PASTED_SHA = "24c09e3bc84f5f023a4411fdae6fb924bfcd3ccaac53cb0d45635438dda94367";
const MEDIA_PASTED_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAIAAABqVuVZAAAAeklEQVR4nO3QMQ0AIADAMOQgEbGIwQEPBzuaTMDSMdfWpfH9IB4gQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQG8d0/KiDo46MBsAAAAASUVORK5CYII=";
const MEDIA_SHOT_SHA = "71a0b845423485fd737a3e57a2b15061a3e86acf82e5caac1253c96a96c221b4";
const MEDIA_SHOT_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAGAAAABACAIAAABqVuVZAAAAeklEQVR4nO3QMQ0AIADAMOQgEcXowAEPBzuaTMDSsdfUpfH9IB4gQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQIAAAQoHCBAgQIDCAQIECBCgcIAAAQIEKBwgQG8dgh+SHQKwThIAAAAASUVORK5CYII=";
const MEDIA_PDF_SHA = "94cfc193f4c69cfea7dbb96c501ddf2e508e5001a4d8768b0425aaba6ec4dae2";
const MEDIA_PDF = "JVBERi0xLjQKJSBDQURSRSBzY2VuYXJpbwo=";
const MEDIA_LOST_SHA = "0".repeat(64);

/**
 * `archived-session-media`: what a version-2 projection carries of a session's media, as the Rust
 * builder lays it out (`crates/cadre-adapter/src/atif.rs`). A prompt with a pasted image, an
 * attached PDF and an image the archive's budget did not keep; and a tool whose output says only
 * `[input_image]`, with its screenshot carried beside the result.
 */
const MEDIA_SCENARIO_PROJECTION = {
  schema_version: "ATIF-v1.7",
  session_id: "session-archived",
  agent: { name: "claude-code", version: "unknown" },
  steps: [
    {
      step_id: 1,
      timestamp: "2026-06-16T09:12:04.120Z",
      source: "user",
      message: [
        { type: "text", text: "Here is the mockup and the spec." },
        { type: "image", source: { media_type: "image/png", path: `images/${MEDIA_PASTED_SHA}.png` } },
      ],
      extra: {
        cadre: {
          events: [
            {
              seq: 0,
              ts: "2026-06-16T09:12:04.120Z",
              kind: "user_message",
              data: { userId: "u", name: "Liu" },
              lift: { to: "message", key: "text", index: 0 },
              attachments: [
                { mediaType: "image/png", size: 179, asset: MEDIA_PASTED_SHA },
                { mediaType: "application/pdf", name: "spec.pdf", size: 26, asset: MEDIA_PDF_SHA },
                { mediaType: "image/png", size: 2_400_000, asset: MEDIA_LOST_SHA, missing: "over-budget" },
              ],
            },
          ],
        },
      },
    },
    {
      step_id: 2,
      timestamp: "2026-06-16T09:12:09.000Z",
      source: "agent",
      message: "I will look at the running page.",
      tool_calls: [
        {
          tool_call_id: "t1",
          function_name: "browser_screenshot",
          arguments: {},
          extra: {
            cadre: {
              events: [{ seq: 110, ts: "2026-06-16T09:12:09.100Z", kind: "tool_call", data: {}, lift: { to: "tool_call", key: "input" } }],
            },
          },
        },
      ],
      observation: {
        results: [
          {
            source_call_id: "t1",
            content: [
              { type: "text", text: "[input_image]" },
              { type: "image", source: { media_type: "image/png", path: `images/${MEDIA_SHOT_SHA}.png` } },
            ],
            extra: {
              cadre: {
                events: [
                  {
                    seq: 140,
                    ts: "2026-06-16T09:12:10.000Z",
                    kind: "tool_result",
                    data: { isError: false },
                    lift: { to: "observation", key: "output" },
                    attachments: [{ mediaType: "image/png", size: 179, asset: MEDIA_SHOT_SHA }],
                  },
                ],
              },
            },
          },
        ],
      },
      extra: {
        cadre: {
          events: [
            {
              seq: 100,
              ts: "2026-06-16T09:12:09.000Z",
              kind: "assistant_text",
              data: {},
              lift: { to: "message", key: "text", index: 0 },
            },
          ],
        },
      },
    },
  ],
  extra: {
    cadre: {
      format: "cadre.portable-transcript",
      version: 2,
      provider: "claude",
      revision: 1,
      producedAt: "2026-06-26T00:00:00.000Z",
      producer: { name: "cadred scenario", reader: "cadre-adapter/history.read_full" },
      coverage: { complete: true, sourceBytes: 4096, omittedEvents: 0 },
      evidence: [],
      assets: {
        [MEDIA_PASTED_SHA]: { mediaType: "image/png", size: 179, data: MEDIA_PASTED_PNG },
        [MEDIA_SHOT_SHA]: { mediaType: "image/png", size: 179, data: MEDIA_SHOT_PNG },
        [MEDIA_PDF_SHA]: { mediaType: "application/pdf", size: 26, data: MEDIA_PDF },
      },
    },
  },
};

/** Mount an archive fixture behind a fetch that serves its manifest, its chunk and its projection. */
function archivedScenario(fixture: ArchivedScenarioFixture): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: "light" });
  activateServer(store, fixture.server);
  store.getState().patchContext(fixture.server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = "scenario-token";
  });
  const archiveFetch: typeof fetch = async (input) => {
    const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    if (new URL(rawUrl).pathname === `/archives/${fixture.sessionId}/contents`) {
      return jsonResponse(fixture.contents);
    }
    if (rawUrl === fixture.contents.chunks[0]!.getUrl) {
      return new Response(arrayBufferOf(fixture.chunkBytes), { status: 200 });
    }
    if (fixture.projectionBytes !== undefined && rawUrl === fixture.contents.projection?.getUrl) {
      return new Response(arrayBufferOf(fixture.projectionBytes), { status: 200 });
    }
    return jsonResponse({ error: "not found" }, 404);
  };
  return renderComponent(
    store,
    controller,
    <ArchivedSessionView sessionId={fixture.sessionId} fetchImpl={archiveFetch} />,
  );
}

/**
 * The same archive, chunked the way a long one really is: one chunk per record.
 *
 * A real archive is a stream of deltas, so a long session arrives as many chunks with a byte offset
 * each - which is what the reader prefix-sums to choose a window. The single-chunk fixture above
 * cannot pose that, so this one exists beside it rather than replacing it.
 *
 * `windowBytes` is sized to hold exactly the last `tailRecords` of them, so the seam is a property of
 * the fixture rather than of a magic number in the scenario.
 */
function chunkedArchiveFixture(rawJsonl: string, tailRecords: number) {
  const server = {
    ...RELAY_USER,
    usk: RELAY_USER.secretKey,
    recoverySecretKey: RELAY_USER.secretKey,
    recoveryPublicKey: RELAY_USER.publicKey,
  };
  const sessionId = "session-archived";
  const sessionKey = generateSymmetricKey();
  const records = rawJsonl.split("\n").filter((line) => line.length > 0).map((line) => `${line}\n`);
  const parts = records.map((record) => new TextEncoder().encode(record));
  const sealed = parts.map((bytes, index) => {
    const chunk = secretboxSeal(b64(bytes), sessionKey);
    return {
      entry: {
        index,
        keyId: 0,
        nonce: chunk.nonce,
        size: bytes.byteLength,
        getUrl: `https://objects.test/archive/${sessionId}/${index}.bin`,
      },
      cipherBytes: b64decode(chunk.ciphertext),
    };
  });
  const sender = generateSigningKeyPair();
  const recipientCurve = convertPublicKey(server.recoveryPublicKey);
  if (recipientCurve === null) throw new Error("invalid scenario recovery public key");
  const sealedKey = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  const now = Date.parse("2026-06-26T00:00:00.000Z");

  return {
    server,
    sessionId,
    windowBytes: parts.slice(-tailRecords).reduce((total, part) => total + part.byteLength, 0),
    cipherByUrl: new Map(sealed.map((chunk) => [chunk.entry.getUrl, chunk.cipherBytes])),
    contents: {
      archive: {
        id: "archive-session-archived",
        sessionId,
        workspaceId: "workspace-core",
        ownerUserId: server.userId,
        vendor: "claude" as const,
        status: "complete" as const,
        currentKeyId: 0,
        chunkCount: sealed.length,
        totalBytes: parts.reduce((total, part) => total + part.byteLength, 0),
        createdAt: now,
        updatedAt: now,
        ownerRecoveryPublicKey: server.recoveryPublicKey,
        orgRecoveryPublicKey: null,
      },
      chunks: sealed.map((chunk) => chunk.entry),
      unwraps: [{
        kind: "owner" as const,
        boxed: sealedKey.ciphertext,
        nonce: sealedKey.nonce,
        senderPublicKey: sender.publicKey,
        keyId: 0,
      }],
      urlTtlSeconds: 60,
    },
  };
}

const DAEMON_URL = "ws://127.0.0.1:7878";
const DAEMON_STATE_DIR = "C:/Users/dev/.cadre";
const DAEMON_LOG_FILE = `${DAEMON_STATE_DIR}/logs/daemon.log`;

const DAEMON_LOG_TAIL = [
  "2026-08-06T09:12:03.114Z INFO  daemon === start === pid 61176 port 7878 startedBy app",
  "2026-08-06T09:12:03.402Z INFO  daemon mirror discovery scanning 2 transcript roots",
  "2026-08-06T09:12:04.981Z ERROR daemon project registry failed to open C:/work/cadre/.git",
  "2026-08-06T09:12:04.983Z FATAL daemon Error: EPERM: operation not permitted, open '.git/index.lock'",
  "                                     at Object.openSync (node:fs:596:3)",
  "                                     at ProjectManager.reconcile (file:///C:/Program%20Files/CADRE/engine/cadre.js:41220:17)",
];

/**
 * The boot this app session starts in `daemon-app-started`.
 *
 * A real `daemon.info` always carries one - it is minted per boot - and it is what the app records
 * at start and names again at stop, so the engine's gate can tell this daemon from an adopted one
 * (§7.5). The fixture omitted it entirely, which is half of #340.
 */
const DAEMON_NONCE = "boot-4f2a91";

/**
 * A running `daemon.info.result`, as the probe reports it (bundled-daemon 7.3).
 *
 * **`canStop: true` here is a render-only shortcut**: the engine answers a *poll* with `false` even
 * for a daemon this session started, and the app only has `true` because it re-asserts a right it
 * earned at start (`adoptStopRights`). Handing it straight to a scenario draws the right panel and
 * proves nothing about who owns the daemon, so a scenario whose test **clicks** Stop must start the
 * daemon instead - see `daemon-app-started`, and #340 for what happens when it does not.
 */
function daemonRunning(
  startedBy: "app" | "cli" | "foreground",
  canStop: boolean,
  // The app's own protocol, for the reason `cadreVersion` below is not a literal: a fixture frozen at
  // `0.1.0` became a *protocol-skewed* daemon the day the protocol moved to 0.1.1. A scenario about
  // skew passes its own.
  protocolVersion = PROTOCOL_VERSION,
  /*
    Absent by default, and that is the honest default: a daemon too old to report its bindings, or one
    whose probe has not answered, is *unknown* rather than unbound - and #51's offer must not appear on
    an unknown, because a second redemption is a second machine row on the relay for one box. Pass `[]`
    for a daemon that has answered and carries none.
  */
  bindings?: DaemonBinding[],
): DaemonStatus {
  return {
    state: "running",
    url: DAEMON_URL,
    canStop,
    info: {
      pid: 61176,
      port: 7878,
      stateDir: DAEMON_STATE_DIR,
      logFile: DAEMON_LOG_FILE,
      startedBy,
      nonce: DAEMON_NONCE,
      // The version this harness was built as, not a literal: a fixture frozen at `0.1.0` became a
      // *version-skewed* daemon the day the app moved to 0.2.0, and `StaleEngineNotice` yields to
      // that skew — so the stale-engine scenario went blank for a reason that had nothing to do
      // with the engine's build. A daemon that matches the app is the ordinary case; a scenario
      // about version skew has to arrange its own.
      cadreVersion: BUILD_VERSION,
      protocolVersion,
      // What `cadred` actually answers: a static Rust binary spawns `claude`/`codex` directly and
      // resolves no Node interpreter. The fixture used to claim a `v22.14.0` no daemon reports,
      // which is how the panel's Node copy stayed wrong in every screenshot.
      nodeVersion: "none",
      capabilities: ["claude", "codex"],
      ...(bindings === undefined ? {} : { bindings }),
    },
  };
}

/**
 * An engine built long enough ago that it is older than any commit this repository will ever hold.
 *
 * A fixed date rather than "HEAD minus a week", because the scenario is compared against the app's
 * **real** `APP_BUILD` (there is no define to fake in the harness) and the render has to be the
 * same picture in a year's time as it is today.
 */
const STALE_ENGINE_BUILD = { commit: "9c1e004", committedAt: "2026-01-14T09:31:02+00:00" };

/** The same running daemon, now naming the revision it was built from (#451). */
function daemonBuiltAt(status: DaemonStatus, build: { commit: string; committedAt: string }): DaemonStatus {
  return { ...status, info: { ...status.info!, build } };
}

/**
 * The rejection shape every `cadre daemon <verb> --json` failure arrives in: the engine prints
 * `{ error: { … } }` to stderr and exits non-zero, and `platform.localDaemon` re-throws that text.
 */
function daemonFailure(error: { kind: string; message: string; hint: string; logTail?: string[] }): Error {
  return new Error(JSON.stringify({ error }, null, 2));
}

/**
 * Note one `cadre daemon <verb>` a scenario's stub was asked to run.
 *
 * Module-level rather than closed over inside {@link scenarioDaemon}, because an override passed to
 * it has to record too - and an override that forgot to is a call the interaction tests cannot see.
 */
function recordDaemonCall(verb: string): void {
  window.__cadreDaemonCalls = [...(window.__cadreDaemonCalls ?? []), verb];
}


/**
 * A stand-in for `platform.localDaemon` - the same six methods, answering from a fixture instead of
 * shelling out to the engine. Every call is recorded so an interaction test can prove the UI never
 * asked for something it must not (a stop for an adopted daemon).
 */
function scenarioDaemon(status: DaemonStatus | Error, overrides: Partial<LocalDaemon> = {}): LocalDaemon {
  const answer = async (verb: string): Promise<DaemonStatus> => {
    recordDaemonCall(verb);
    if (status instanceof Error) throw status;
    return status;
  };
  return {
    async paths() {
      return { nativeCli: "C:/Program Files/CADRE/cadre.exe", stateDir: DAEMON_STATE_DIR, isDev: false };
    },
    // A scenario renders in a browser tab: no host, no `daemon.lock`, no token (#746). The stub
    // daemon behind these scenarios is not token-protected.
    loopbackToken: async () => null,
    status: () => answer("status"),
    start: () => answer("start"),
    async stop() {
      recordDaemonCall("stop");
      return { state: "stopped", url: DAEMON_URL, canStart: true };
    },
    async logs() {
      recordDaemonCall("logs");
      return DAEMON_LOG_TAIL;
    },
    async reveal() {
      recordDaemonCall("reveal");
    },
    async mirror() {
      recordDaemonCall("mirror");
      return MIRROR_ON;
    },
    async setMirror(enabled: boolean) {
      recordDaemonCall("setMirror");
      return { ...MIRROR_ON, enabled, explicit: true, changed: true };
    },
    /**
     * A successful enrolment (#51), recorded like every other call so a scenario can assert the click
     * reached the host rather than only that the button moved. `bindingWritten: true` is the first-click
     * answer; a scenario about the second click overrides it.
     */
    async machineAdd(input) {
      recordDaemonCall("machineAdd");
      return {
        machineId: SCENARIO_ENROLLED_MACHINE_ID,
        workspaceId: input.workspaceId ?? "ws-scenario",
        bindingId: SCENARIO_ENROLLED_BINDING_ID,
        name: input.name ?? "this-machine",
        membership: { userId: "user-scenario", role: "member" },
        bindingWritten: true,
      };
    },
    ...overrides,
  };
}

/** What {@link scenarioDaemon}'s enrolment answers with, so a scenario can assert against the ids. */
export const SCENARIO_ENROLLED_MACHINE_ID = "machine-this-box";
export const SCENARIO_ENROLLED_BINDING_ID = "binding-this-box";

/** `cadre daemon mirror --json` on a machine that has never touched the setting: on, by default. */
const MIRROR_ON: MirrorSetting = {
  enabled: true,
  explicit: false,
  file: `${DAEMON_STATE_DIR}/config.json`,
};

/** The no-daemon panel: local context, connection errored with no reason to state. */
function daemonPanelContext(): ScenarioContext {
  const context = createScenarioContext({ connection: "connected", themeMode: "light" });
  context.store.getState().setConnection("error");
  return context;
}

/** One vendor's row as `machine.providers.read` answers it: signed in, or looked at and empty. */
function scenarioProvider(vendor: Vendor, signedIn: boolean): MachineProvider {
  return {
    vendor,
    mode: "cli",
    profiles: [],
    executable: { path: `/usr/local/bin/${vendor}`, version: vendor === "claude" ? "2.1.12" : vendor === "codex" ? "0.147.0" : "0.30.0", state: "ok", method: "auto", configVersion: "scenario" },
    reference: {
      entries: signedIn ? [{ key: "account.email", value: "dev@example.test" }] : [],
    },
  } as unknown as MachineProvider;
}

/**
 * Conversations a machine found on disk in folders no project holds (#944): a repository, a linked
 * worktree of it, and a scratch folder. Two folders to import, because the worktree's session is in
 * its repository's.
 */
function START_PAGE_SESSIONS(machineId: string): SessionSummary[] {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  return [
    claudeSession("mirror-api", "C:/work/api", { machineId, repoRoot: "C:/work/api", state: "dead", name: "Tidy the router", modifiedAt: at(40) }),
    claudeSession("mirror-api-wt", "C:/work/api/.claude/worktrees/auth", { machineId, repoRoot: "C:/work/api", vendor: "codex", state: "dead", name: "Rotate the session keys", modifiedAt: at(90) }),
    claudeSession("mirror-notes", "C:/scratch/notes", { machineId, state: "dead", name: "Outline the talk", modifiedAt: at(300) }),
  ];
}

/** #1382's machine: sessions in every kind of folder an import should not take without asking. */
function VETTED_SESSIONS(machineId: string): SessionSummary[] {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  return [
    claudeSession("vet-game", "C:/work/rust-town", { machineId, repoRoot: "C:/work/rust-town", state: "dead", name: "Build the town square", modifiedAt: at(20) }),
    claudeSession("vet-home", "C:/Users/me", { machineId, state: "dead", name: "What is on this machine", modifiedAt: at(60) }),
    claudeSession("vet-system", "C:/Windows/System32", { machineId, state: "dead", name: "Check the drivers", modifiedAt: at(120) }),
    claudeSession("vet-install", "C:/Program Files/Gear Cadre", { machineId, state: "dead", name: "Read the logs", modifiedAt: at(180) }),
    claudeSession("vet-temp", "C:/Users/me/AppData/Local/Temp/godot-export", { machineId, state: "dead", name: "Export a build", modifiedAt: at(240) }),
    claudeSession("vet-scratch", "C:/Users/me/Documents/Codex/2026-10-15/sprite-sheet", { machineId, vendor: "codex", state: "dead", name: "Cut a sprite sheet", modifiedAt: at(300) }),
    claudeSession("vet-missing", "C:/old/prototype", { machineId, state: "dead", name: "Prototype the jump", modifiedAt: at(360) }),
  ];
}

function seedVettedFolders(): void {
  scenarioFolderVerdicts.set("C:/Users/me", { refusal: "home" });
  scenarioFolderVerdicts.set("C:/Windows/System32", { caution: "system" });
  scenarioFolderVerdicts.set("C:/Program Files/Gear Cadre", { caution: "install" });
  scenarioFolderVerdicts.set("C:/Users/me/AppData/Local/Temp/godot-export", { caution: "temp" });
  scenarioFolderVerdicts.set("C:/Users/me/Documents/Codex/2026-10-15/sprite-sheet", { caution: "scratch" });
  scenarioFolderVerdicts.set("C:/old/prototype", { caution: "missing" });
}

/**
 * The local home page in one stated condition (design 2026-09-06 §4).
 *
 * Renders the page rather than the shell, and seeds the four things it reads: the daemon's state,
 * the roster row's capabilities and `unavailable` list, the provider snapshot, and how many folders
 * are registered. `AppShell` deciding to *open* it is a different claim, covered by a unit test and
 * by the cold-start e2e walk.
 */
function homeScenario(
  store: StoreApi<SessionState>,
  controller: Controller,
  setup: {
    /**
     * `stopped` seeds a **disconnected** store as well as a stopped probe, because the engine step
     * reads the connection and the Start button reads the probe. A scenario that moved only one of
     * them would be a state the app cannot actually be in.
     */
    daemonState: "running" | "stopped";
    capabilities: Vendor[];
    unavailable?: { vendor: Vendor; reason: string }[];
    providers?: MachineProvider[];
    providersPending?: boolean;
    providersReadFails?: boolean;
    projects?: number;
    /** Sessions this machine discovered, for what "Import all local sessions" offers (#944). */
    sessions?: SessionSummary[];
    /** `missing`: no Node runs on this machine, so the Node step is the one offered. Located by default. */
    node?: "located" | "missing";
    tutorial?: QuickSetupTarget;
    /** UI Studio enabled with no Godot path set, and what the daemon's Godot search found (#1384). */
    godotDetected?: string[];
    /** What `machine.environment.check` finds (#1380). A fix removes its issue, as a re-check would. */
    environment?: EnvironmentIssueMsg[];
  },
): ReactElement {
  store.getState().setConnection(setup.daemonState === "running" ? "connected" : "error");
  seedMachines(store, [
    {
      machineId: "local",
      name: "This machine",
      online: true,
      capabilities: setup.capabilities,
      lastSeenAt: "2026-09-06T09:00:00.000Z",
      ...(setup.unavailable === undefined ? {} : { unavailable: setup.unavailable }),
    },
  ]);
  const projects = setup.projects ?? 0;
  if (projects > 0) {
    store.getState().applyEvent({
      type: "project.list.result",
      projects: Array.from({ length: projects }, (_, index) => ({
        projectId: `p-${index}`,
        machineId: "local",
        name: `project-${index}`,
        path: `C:/work/project-${index}`,
        vcs: "git",
        createdAt: "2026-09-06T09:00:00.000Z",
      })),
    } as never);
  }
  if (setup.sessions !== undefined) store.getState().applyEvent({ type: "session.list.result", sessions: setup.sessions });
  const snapshot = () => ({
    providers: setup.providers ?? [],
    models: [],
    harvest: undefined,
    modelVersions: undefined,
    providerVersions: undefined,
    modelDefaults: undefined,
  });
  const located = { path: "/usr/local/bin/node", version: "22.12.0", source: "system" as const };
  let runtime: Awaited<ReturnType<Controller["readMachineNode"]>> = {
    resolution: {
      node: setup.node === "missing" ? null : located,
      configured: null,
      system: setup.node === "missing" ? null : located,
      systemError: setup.node === "missing" ? "node was not found on PATH" : null,
      managed: null, managedVersion: "22.12.0", minimumMajor: 22,
    },
    version: "scenario", installing: false,
  };
  let nodeWrites = 0;
  let environment: EnvironmentIssueMsg[] = setup.environment ?? [];
  const scenarioController: Controller = {
    ...controller,
    async readMachineProviders() {
      if (setup.providersPending) return new Promise<ReturnType<typeof snapshot>>(() => {});
      if (setup.providersReadFails) throw new Error("Provider settings read failed");
      return snapshot();
    },
    // The page asks for a verdict on mount. Answering with the same seeded snapshot keeps a
    // scenario's state exactly what it declared: a probe that invented verdicts here would make the
    // photograph disagree with the description above it.
    async probeMachineProviders() {
      return snapshot();
    },
    async readMachineNode() {
      return runtime;
    },
    async checkMachineEnvironment() {
      return environment;
    },
    async fixMachineEnvironment(machineId, edit) {
      const fixed = environment.find((issue) => issue.edit !== undefined && issue.edit.path.join("\u0000") === edit.path.join("\u0000"));
      environment = environment.filter((issue) => issue !== fixed);
      const file = fixed?.edit?.file ?? "config";
      const backup = `${file.split(/[\\/]/).pop()}.cadre-backup-20261022T093000000Z`;
      return {
        type: "machine.environment.fix.result", machineId, requestId: "scenario", file, key: fixed?.edit?.key ?? "",
        backup: file.replace(/[^\\/]*$/, backup),
        undo: { target: edit.target, path: [...edit.path], backup, written: "0".repeat(64) },
      };
    },
    async undoMachineEnvironment(machineId, undo) {
      environment = setup.environment ?? [];
      return { type: "machine.environment.fix.result", machineId, requestId: "scenario", file: "config", key: undo.path.join("."), backup: undo.backup, restored: "file" };
    },
    ...(setup.godotDetected === undefined ? {} : {
      async readMachinePlugins() {
        const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: plugin.manifest.id === "cadre.ui-studio" }));
        return { plugins, broken: [], unreadable: [], installing: [] };
      },
      async readPluginConfig() {
        return { values: {}, secretsSet: [], detected: { godotPath: setup.godotDetected! } };
      },
    }),
    async writeMachineNode(machineId, path) {
      const valid = path === located.path;
      runtime = { ...runtime, version: `scenario-${++nodeWrites}`, resolution: {
        ...runtime.resolution,
        configured: path === null ? null : { path, version: valid ? located.version : null,
          error: valid ? null : "Node executable was not found at this path." },
        node: valid ? { ...located, source: "configured" } : runtime.resolution.system,
      } };
      store.getState().setMachineNodeRuntime(machineId, runtime.resolution);
      return runtime;
    },
  };
  const daemon = scenarioDaemon(
    setup.daemonState === "running"
      ? daemonRunning("app", true)
      : { state: "stopped", url: DAEMON_URL, canStart: true },
  );
  return renderComponent(store, scenarioController, setup.tutorial ? <QuickSetupHost target={setup.tutorial} onExit={async () => {}} /> : <LocalHomePage />, daemon);
}

function recoveryDeviceOptions(prefix: string, count: number): RecoveryDeviceOption[] {
  return Array.from({ length: count }, (_, index) => {
    const keys = generateSigningKeyPair();
    return {
      deviceId: `${prefix}-${index + 1}`,
      name: `${prefix === "guardian" ? "Guardian" : "Admin"} ${index + 1}`,
      publicKey: keys.publicKey,
    };
  });
}


/**
 * The markdown document surface, rendered directly rather than through the editor pane.
 *
 * Directly, because the pane does not yet hand the renderer a document URI or a way to read - that
 * wiring belongs with the view-mode work - and a local image cannot be shown without both. What
 * this scenario proves is the renderer's half: a relative `src` resolved against the document's
 * URI, bytes turned into a `data:` URL, maths typeset, and a fence coloured by the workbench's own
 * theme (every scenario boots the workbench, so the language service and the `.mtk*` stylesheet
 * are real here).
 *
 * The loader is a lookup over `MARKDOWN_DOCUMENT_IMAGES`, keyed by the **resolved** URI, so the
 * resolution being checked is the renderer's and not the fixture's.
 */
function markdownDocumentScenario(themeMode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode });
  const encoder = new TextEncoder();
  const png = Uint8Array.from(atob(MARKDOWN_DOCUMENT_PNG_B64), (c) => c.charCodeAt(0));
  const loadImage = async (uri: string): Promise<Uint8Array> => {
    if (uri.endsWith("/palette.png")) return png;
    const text = MARKDOWN_DOCUMENT_IMAGES[uri];
    if (text === undefined) throw new Error(`ENOENT: no such file: ${uri}`);
    return encoder.encode(text);
  };
  return renderComponent(
    store,
    controller,
    <PlatformProvider value={scenarioPlatform()}>
      <MarkdownDocumentBoot loadImage={loadImage} themeMode={themeMode} />
    </PlatformProvider>,
  );
}

/**
 * The document, plus the `data-scenario-loading` marker that keeps a screenshot off it until the
 * three asynchronous things have actually landed.
 *
 * All three arrive after the first paint by design - KaTeX through a dynamic import, the fence
 * after the grammar registry settles, the images after their reads - so a shot taken on React's
 * first commit catches raw TeX, grey code and two placeholder chips, and looks exactly like this
 * feature not working. That happened; this is the fix.
 *
 * ## Why it no longer gives up
 *
 * This wait used to be `if (painted() || attempts > 400) setSettled(true)` - 400 polls of 25 ms,
 * and then it settled *anyway*. Past ten seconds the marker came down whether or not the fence had
 * tokenized, so the page declared itself ready over a document that was still loading and
 * `e2e/scenarios.spec.ts` asserted against `data-markdown-fence="plain"`. On a loaded
 * `windows-latest` runner - a TextMate grammar fetch, an `onig.wasm` compile and a theme
 * resolution, all cold - ten seconds is not a generous margin, and the failure it produced
 * ("expected 1 fence, received 0") pointed at the renderer rather than at this line (issue #67).
 *
 * That is the shape #56 removed from `markReady`: a bounded wait whose expiry reports *success*
 * cannot distinguish finished from not-started. So the escape hatch is gone. This settles when the
 * three things have happened and not otherwise, and the page's own frame budget in
 * `scenarios/main.tsx` is the single bound - one that stretches with the machine, and whose expiry
 * publishes `data-scenario-ready=failed` with a reason rather than a green light. The marker
 * carries what is still outstanding so that reason names it.
 *
 * Frames, not a 25 ms timer, for the same reason that budget counts frames: a runner slow enough
 * to need the extra time is slow at painting too, and polling faster than the browser can paint
 * only spends CPU the page needs.
 */
function MarkdownDocumentBoot({
  loadImage,
  themeMode,
}: {
  loadImage: (uri: string) => Promise<Uint8Array>;
  themeMode: "light" | "dark";
}) {
  const host = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    let alive = true;
    /** What has not landed yet, in the words the failure should use. Empty means painted. */
    const outstanding = () => {
      const element = host.current;
      if (!element) return ["the document to mount"];
      const missing: string[] = [];
      if (element.querySelector(".katex") === null) missing.push("KaTeX to typeset the maths");
      if (element.querySelector('[data-markdown-fence="tokenized"]') === null) {
        missing.push("the fence to tokenize");
      }
      if (element.querySelectorAll('img[data-markdown-image="painted"]').length !== 2) {
        missing.push("both images to paint");
      }
      return missing;
    };
    const tick = () => {
      if (!alive) return;
      const missing = outstanding();
      if (missing.length === 0) {
        setSettled(true);
        return;
      }
      // Written straight onto the node rather than held in state: this changes on most frames
      // early on, and re-rendering the document to relabel its own loading marker would be work
      // taken from the very tokenization being waited for.
      marker.current?.setAttribute("data-scenario-loading", missing.join(", "));
      requestAnimationFrame(tick);
    };
    /**
     * The `.mtk*` colours come from the workbench's **active colour theme**, and the only thing
     * that ever switches it is a `MutationObserver` that `AppShell` starts. This scenario renders
     * the component alone, so without these two lines the dark shot is the light theme's token
     * colours on a black background - dark grey on near-black, unreadable, and indistinguishable
     * from "highlighting never happened".
     */
    const stopWatching = watchWorkbenchTheme();
    void applyWorkbenchTheme(themeMode).finally(tick);
    return () => {
      alive = false;
      stopWatching();
    };
  }, [themeMode]);
  return (
    <div ref={host} className="h-full overflow-y-auto px-6 py-4">
      {settled ? null : <span ref={marker} data-scenario-loading="" />}
      <MarkdownContent
        variant="document"
        text={MARKDOWN_DOCUMENT_SOURCE}
        baseUri={MARKDOWN_DOCUMENT_URI}
        loadImage={loadImage}
        className="mx-auto max-w-[90ch] text-sm leading-relaxed"
      />
    </div>
  );
}

/**
 * A palette whose accent has collapsed onto its own background.
 *
 * `theme/schema.ts` accepts any non-empty string for a colour, so this is a *configuration*, not a
 * corruption - and before `theme/contrast.ts` it left the app with no focus indication anywhere,
 * because every control replaces the browser's own ring with `--ring`. The scenario exists so the
 * ring can be photographed and measured under it; `e2e/a11y.spec.ts` does the measuring.
 */
const COLLAPSED_ACCENT_THEME: Theme = {
  id: "collapsed-accent",
  name: "Collapsed Accent (hostile)",
  radius: "0.375rem",
  density: "comfortable",
  light: { bg: "#f4f4f6", surface: "#eeeef1", fg: "#17171c", muted: "#70707c", border: "#e3e3e8", accent: "#f1f1f4", accentFg: "#17171c", ok: "#1a8f5a", warn: "#9a6a12", err: "#c0362c" },
  dark: { bg: "#101014", surface: "#15151a", fg: "#ededf3", muted: "#8a8a97", border: "#232329", accent: "#121216", accentFg: "#ededf3", ok: "#3ecb8a", warn: "#e0a84a", err: "#ef6a5e" },
};

/** Controls to Tab through: one of each primitive that used to suppress the UA focus ring. */
function FocusRingBoard(): ReactElement {
  return (
    <div className="flex flex-col gap-3 p-6 text-sm">
      <p className="text-muted-foreground">Tab through these to see the focus indicator.</p>
      <div className="flex items-center gap-3">
        <Button>Primary</Button>
        <Button variant="outline">Outline</Button>
        <Button variant="ghost">Ghost</Button>
      </div>
      <Input aria-label="a text field" placeholder="a text field" className="max-w-xs" />
      <div className="flex items-center gap-2">
        <Switch aria-label="a switch" />
        <span className="text-muted-foreground">a switch</span>
      </div>
      {/*
       * The composer card, built from the same constants the two real composers use.
       *
       * Not a `DraftPanel` or a `TranscriptComposer`: both need a store, a controller and a live
       * thread, and neither is what this board is measuring. `composer-chrome.ts` describes itself
       * as the styling contract between them, so the contract is what is mounted here -- and it is
       * the thing that actually regressed. The card indicates focus on *itself* rather than on the
       * field (the field's own box carries no radius), which is why `a11y.spec.ts` walks up to the
       * indicating ancestor instead of only reading `document.activeElement`.
       */}
      <div className={`max-w-xs ${COMPOSER_CARD}`}>
        <textarea
          aria-label="a message"
          placeholder="a message"
          rows={2}
          className={COMPOSER_FIELD}
        />
        <div className={COMPOSER_TOOLBAR}>
          <button type="button" aria-label="attach a file" className={COMPOSER_ICON_BUTTON} />
          <div className="flex-1" />
          <button type="button" aria-label="send the message" className={COMPOSER_SEND} />
        </div>
      </div>
    </div>
  );
}

/** The board under a named theme, which the scenario installs beside the built-ins and selects. */
function focusRingScenario(theme: Theme, mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: mode, themeId: theme.id });
  // After `createScenarioContext`: the bootstrap is subscribed to the store, so installing the theme
  // as a user theme is what makes it resolve `themeId` to this one and re-apply. A built-in passed
  // here is already available and this write is a no-op for it.
  store.getState().setUserThemes([theme]);
  return renderComponent(store, controller, <FocusRingBoard />);
}


/**
 * Answer the two filesystem commands the picker sends, over the workbench fixture's own paths.
 *
 * `installMemoryFileSystem` is the seam for *reading a file*, and it is a different seam entirely:
 * the picker browses through the controller and the transport, so a workbench scenario that opens
 * one would otherwise photograph a dialog stuck on its first listing. The tree is small and
 * Windows-shaped because `EDITOR_CWD` is - `machine-studio` is a Windows machine, and a picker
 * showing `/home/u` over it would be a picture of the wrong path rules.
 */
/**
 * The transcript history the fixture daemon pretends to hold, for global search.
 *
 * Spread across two awake machines and four sessions on purpose: the one thing a screenshot of
 * this feature has to show is that the answer *crosses machines*, and the one thing an e2e test
 * has to be able to assert is that the offline third machine was never asked. `ranges` are absent
 * because {@link answerSessionSearch} computes them per query, the way a daemon does.
 */
const SEARCH_CORPUS: Omit<SessionSearchHitMsg, "ranges">[] = [
  {
    sessionId: "session-editor",
    machineId: "machine-studio",
    vendor: "claude",
    sessionName: "Relay reconnect handshake",
    cwd: EDITOR_CWD,
    ts: "2026-06-15T09:04:12.000Z",
    author: "user",
    kind: "user_message",
    has: [],
    excerpt: "before we deploy the relay, can you check the TURN credential refresh path?",
    score: 9.5,
  },
  {
    sessionId: "session-editor",
    machineId: "machine-studio",
    vendor: "claude",
    sessionName: "Relay reconnect handshake",
    cwd: EDITOR_CWD,
    ts: "2026-06-15T09:06:40.000Z",
    author: "agent",
    kind: "assistant_text",
    has: ["code"],
    excerpt: "The deploy script rotates the credential first, so the handshake sees the new one: cadre relay deploy --rotate-turn",
    score: 6.2,
  },
  {
    sessionId: "s-mirror-index",
    machineId: "machine-studio",
    vendor: "codex",
    sessionName: "Mirror index rebuild",
    cwd: WORKTREE_CWD,
    ts: "2026-06-14T16:22:01.000Z",
    author: "tool",
    kind: "tool_result",
    has: ["tool", "error"],
    excerpt: "deploy.sh exited 1: the mirror index is stale, reindex before shipping",
    score: 4.8,
  },
  {
    sessionId: "s-nightly",
    machineId: "machine-laptop",
    vendor: "codex",
    sessionName: "Nightly build triage",
    cwd: "C:/work/nightly",
    ts: "2026-06-15T02:11:55.000Z",
    author: "user",
    kind: "user_message",
    has: [],
    excerpt: "why did the nightly deploy skip the codex adapter tests?",
    score: 8.1,
  },
  {
    sessionId: "s-nightly",
    machineId: "machine-laptop",
    vendor: "codex",
    sessionName: "Nightly build triage",
    cwd: "C:/work/nightly",
    ts: "2026-06-15T02:13:30.000Z",
    author: "agent",
    kind: "assistant_text",
    has: ["file"],
    excerpt: "The deploy job filters by changed path, and nothing under crates/cadre-adapter changed.",
    score: 5.4,
  },
  {
    sessionId: "s-turn-costs",
    machineId: "machine-laptop",
    vendor: "claude",
    sessionName: "TURN egress budget",
    cwd: "C:/work/nightly",
    ts: "2026-06-12T11:47:09.000Z",
    author: "system",
    kind: "status",
    has: ["link"],
    excerpt: "Budget note: a deploy in relay-only mode bills every frame as egress - see DESIGN.md section 12.",
    score: 3.1,
  },
];

/** What each machine claims it read, so the coverage banner has a plausible cost to report. */
const SEARCH_SCAN: Record<string, { scannedSessions: number; scannedBytes: number }> = {
  "machine-studio": { scannedSessions: 42, scannedBytes: 5_242_880 },
  "machine-laptop": { scannedSessions: 11, scannedBytes: 917_504 },
};

/** One range per term, at its first occurrence. Absent when the excerpt does not carry the term. */
function searchRanges(excerpt: string, terms: readonly string[]): { start: number; len: number }[] {
  const haystack = excerpt.toLowerCase();
  const found: { start: number; len: number }[] = [];
  for (const term of terms) {
    const start = haystack.indexOf(term.toLowerCase());
    if (start >= 0) found.push({ start, len: term.length });
  }
  return found.sort((a, b) => a.start - b.start);
}

/**
 * Answer `session.search` out of SEARCH_CORPUS, so the pane can be photographed and driven with no
 * daemon and no transcripts on disk.
 *
 * **Filtered, not canned.** The reply honours the command's `machineId`, `terms`, `authors` and
 * `sessionIds`, because a screenshot of `from:me deploy` that answers with an agent's message about
 * something else is a picture of the feature *not working* - and an e2e test written against a
 * fixture that ignores its query proves only that the fixture returns rows. Terms AND together, as
 * the daemon's do: a row survives only if every one of them is in its excerpt.
 *
 * With `partial`, the laptop answers with `error` set rather than with hits. That is the coverage
 * banner's whole reason for existing (`summarizeCoverage`), and a stated refusal is a different
 * thing from silence - so it is worth a fixture of its own rather than a timeout nobody can wait
 * out in a screenshot.
 */
function answerSessionSearch(mock: MockSessionTransport, options: { partial?: boolean } = {}): void {
  const send = mock.send.bind(mock);
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.type !== "session.search") return;
    const machineId = String(command.machineId);
    const terms = Array.isArray(command.terms) ? (command.terms as string[]) : [];
    const authors = Array.isArray(command.authors) ? (command.authors as string[]) : undefined;
    const sessionIds = Array.isArray(command.sessionIds) ? (command.sessionIds as string[]) : undefined;
    queueMicrotask(() => {
      if (options.partial && machineId === "machine-laptop") {
        mock.emit({
          type: "session.search.result",
          requestId: command.requestId,
          machineId,
          hits: [],
          scannedSessions: 0,
          scannedBytes: 0,
          truncated: false,
          error: "the scan stopped at its 3s deadline",
        } as never);
        return;
      }
      const scan = SEARCH_SCAN[machineId] ?? { scannedSessions: 0, scannedBytes: 0 };
      const hits = SEARCH_CORPUS.filter((row) => row.machineId === machineId)
        .filter((row) => authors === undefined || authors.includes(row.author))
        .filter((row) => sessionIds === undefined || sessionIds.includes(row.sessionId))
        .map((row) => ({ ...row, ranges: searchRanges(row.excerpt, terms) }))
        .filter((row) => row.ranges.length === terms.length);
      mock.emit({
        type: "session.search.result",
        requestId: command.requestId,
        machineId,
        hits,
        scannedSessions: scan.scannedSessions,
        scannedBytes: scan.scannedBytes,
        truncated: false,
      } as never);
    });
  };
}

function answerBrowse(mock: MockSessionTransport, godot = false): void {
  const cwd = EDITOR_CWD;
  const tree: Record<string, { parent: string | null; entries: { name: string; path: string; isDir: boolean }[] }> = {
    "C:/": { parent: null, entries: [{ name: "work", path: "C:/work", isDir: true }] },
    "C:/work": { parent: "C:/", entries: [{ name: "cadre", path: cwd, isDir: true }] },
    [cwd]: {
      parent: "C:/work",
      entries: [
        { name: "docs", path: `${cwd}/docs`, isDir: true },
        { name: "packages", path: `${cwd}/packages`, isDir: true },
        { name: "DESIGN.md", path: `${cwd}/DESIGN.md`, isDir: false },
        { name: "README.md", path: `${cwd}/README.md`, isDir: false },
        { name: "package.json", path: `${cwd}/package.json`, isDir: false },
      ],
    },
    [`${cwd}/docs`]: {
      parent: cwd,
      entries: [{ name: "BUDGETS.md", path: EDITOR_MARKDOWN_PATH, isDir: false }],
    },
  };
  if (godot) {
    tree["C:/work"].entries.push({ name: "other-game", path: "C:/work/other-game", isDir: true });
    tree["C:/work/other-game"] = { parent: "C:/work", entries: [] };
  }
  const send = mock.send.bind(mock);
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    queueMicrotask(() => {
      if (command.type === "fs.roots") {
        mock.emit({
          type: "fs.roots.result",
          requestId: command.requestId,
          machineId: command.machineId,
          home: cwd,
          roots: [{ name: "C:", path: "C:/" }],
          separator: String.fromCharCode(92),
        } as never);
      } else if (command.type === "fs.listDir") {
        const node = tree[String(command.path)];
        mock.emit({
          type: "fs.listDir.result",
          requestId: command.requestId,
          machineId: command.machineId,
          path: command.path,
          parent: node?.parent ?? null,
          entries: node?.entries ?? [],
          ...(node ? {} : { error: `ENOENT no such directory: ${String(command.path)}` }),
        } as never);
      }
    });
  };
}

/** The daemon-backed picker over a fake FS, opened on `initialPath`. */
function pathPickerScenario(initialPath: string, select: "directory" | "file" = "directory", manager = false): ReactElement {
      const { store, controller, mock } = createScenarioContext();
      if (manager) {
        seedMachines(store, [{ ...MACHINES[0], machineId: "local", name: "Studio", online: true }]);
        seedPluginRoster(store, "local", BUNDLED_PLUGIN_ROSTER.filter(plugin => plugin.manifest.id === REMOTE_FILES_ID)
          .map(plugin => ({ ...plugin, enabled: true })));
      }
      const Picker = manager ? BrowsePath : PathPicker;
      const tree: Record<string, { parent: string | null; entries: { name: string; path: string; isDir: boolean }[] }> = {
        "/home/u": {
          parent: "/", entries: [
            // A hidden *folder* beside a hidden *file*: the filter hides both, and only the folder
            // can be reached by naming it in the path field, which is the pair the reveal escape
            // hatch is tested against.
            { name: ".dotdir", path: "/home/u/.dotdir", isDir: true },
            { name: ".dotcfg", path: "/home/u/.dotcfg", isDir: false },
            { name: "code", path: "/home/u/code", isDir: true },
            { name: "notes.txt", path: "/home/u/notes.txt", isDir: false },
            { name: "empty", path: "/home/u/empty", isDir: true },
            { name: "hidden", path: "/home/u/hidden", isDir: true },
          ],
        },
        "/home/u/code": {
          parent: "/home/u", entries: [
            { name: "cadre", path: "/home/u/code/cadre", isDir: true },
            { name: "demo", path: "/home/u/code/demo", isDir: true },
          ],
        },
        "/": { parent: null, entries: [{ name: "home", path: "/home", isDir: true }] },
        /*
          `/home` is listed too, which the flat picker never needed.

          That picker navigated straight to `initialPath` in one call, so intermediate directories
          could be absent from this fixture and nothing noticed. A tree reveals a path by expanding
          each ancestor in turn -- it holds elements, not strings, so every level has to be produced
          before the next can be found -- which makes the chain down to `/home/u` real traffic. A
          filesystem missing `/home` is not a case worth fixturing.
        */
        "/home": { parent: "/", entries: [{ name: "u", path: "/home/u", isDir: true }] },
        // Two folders that exercise the "there is nothing to show, and here is why" cases: one
        // genuinely empty, one holding only dotfiles while the filter hides them.
        "/home/u/empty": { parent: "/home/u", entries: [] },
        "/home/u/.dotdir": { parent: "/home/u", entries: [] },
        "/home/u/hidden": { parent: "/home/u", entries: [{ name: ".ssh", path: "/home/u/hidden/.ssh", isDir: true }] },
      };
      const originalSend = mock.send.bind(mock);
      // intercept fs.* commands by sniffing sent[] after each command
      const proxy = new Proxy(mock, {
        get(target, prop) {
          const v: unknown = Reflect.get(target, prop);
          if (prop !== "send") return v;
          return (cmd: ClientCommandMsg) => {
            originalSend(cmd);
            queueMicrotask(() => {
              if (cmd.type === "fs.roots") {
                target.emit({
                  type: "fs.roots.result", requestId: cmd.requestId, machineId: cmd.machineId,
                  home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/",
                });
              } else if (cmd.type === "fs.listDir") {
                const node = tree[cmd.path];
                if (!node) {
                  target.emit({
                    type: "fs.listDir.result", requestId: cmd.requestId, machineId: cmd.machineId,
                    path: cmd.path, parent: null, entries: [], error: `ENOENT no such directory: ${cmd.path}`,
                  });
                } else {
                  target.emit({
                    type: "fs.listDir.result", requestId: cmd.requestId, machineId: cmd.machineId,
                    path: cmd.path, parent: node.parent, entries: node.entries,
                  });
                }
              }
            });
          };
        },
      });
      // Re-route engine.send to the proxy: replace the engine's transport with the proxy itself
      // The createScenarioContext already wired mock; nothing else needed because controller
      // routes engine.send -> mock.send. We patch mock.send via Proxy above.
      // But since `mock` was already bound, install a shim:
      mock.send = proxy.send.bind(proxy);
      return renderComponent(
        store,
        controller,
        <Picker
          machineId="local"
          select={select}
          initialPath={initialPath}
          onSelect={() => undefined}
          onCancel={() => undefined}
        />,
      );
}


/**
 * The three "there is nothing here" states that used to assert something they did not know, in one
 * frame so the corrected wording can be read at a glance.
 *
 * - A **diff tab** for a worktree nobody has sent a status for. It said "No changes - worktree is
 *   clean", which is a claim about the twenty files it has never been told about.
 * - A **share panel** whose `listShares` failed. It said "loading..." forever, because the pending
 *   test matched the failed state too and the error render below it was unreachable.
 * - A **chat list** with no connection. It told a first-run user to add a project, from a client
 *   that had been told nothing at all.
 */
function unknownStatesScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: mode });
  activateServer(store);
  seedMachines(store, MACHINES);
  // *After* `activateServer`, which marks the relay context connected the way
  // `connectRelayFanout` does. The chat list's state below is the one where nothing has arrived yet.
  store.getState().setConnection("disconnected");
  const failingShares: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
    if (url.pathname === "/auth/challenge") return jsonResponse({ challengeId: "c", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" });
    if (url.pathname === "/auth/verify") return jsonResponse({ token: "scenario-token" });
    void init;
    return jsonResponse({ error: "shares index unavailable" }, 503);
  };
  return renderComponent(
    store,
    controller,
    <div className="grid h-full grid-cols-2 gap-4 p-4 text-sm">
      <section className="rounded-md bg-card">
        <h3 className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
          Diff tab, no status received
        </h3>
        <DiffSummary worktreeId="worktree-nobody-reported" />
      </section>
      <section className="rounded-md bg-card">
        <h3 className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
          Permissions, read failed
        </h3>
        <PermissionsSection machineId="machine-studio" machineName="Studio" fetchImpl={failingShares} />
      </section>
      <section className="col-span-2 flex max-h-64 flex-col rounded-md bg-card">
        <h3 className="px-3 py-1.5 text-xs font-medium text-muted-foreground">
          Chat list, no connection
        </h3>
        <ChatList onOpenSession={() => undefined} heading={false} />
      </section>
    </div>,
  );
}

/** An archive whose keys are not this server's - the failure that used to print a reason token. */
function unreadableArchiveScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: mode });
  const fixture = archivedScenarioFixture();
  activateServer(store, fixture.server);
  store.getState().patchContext(fixture.server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = "scenario-token";
  });
  // A 403 from the relay: `relayFailure` has already built a sentence with the relay's own detail
  // and the advice for that status, and the view now shows it rather than the word "unknown".
  const refusing: typeof fetch = async () => jsonResponse({ error: "not a participant in this session" }, 403);
  return renderComponent(store, controller, <ArchivedSessionView sessionId={fixture.sessionId} fetchImpl={refusing} />);
}

/**
 * A relay that answers `GET /users/{id}/avatar` with a picture drawn on the spot.
 *
 * Drawn rather than checked in as a fixture PNG for two reasons: a base64 blob in this file is a
 * blob nobody can review, and a *rectangular* source is the only thing that can show whether the
 * circle crops or squashes - `object-cover` is the whole of that claim and a square fixture would
 * pass either way. The gradient runs corner to corner and the disc sits off-centre, so a wrong crop
 * is visible rather than merely different.
 */
function drawnFaceFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const who = decodeURIComponent(url.split("/users/")[1]?.split("/")[0] ?? "");
    return new Response(await drawFace(who), { status: 200, headers: { "content-type": "image/png" } });
  }) as unknown as typeof fetch;
}

/** 160x96 on purpose: wider than tall, so the circle has something to crop. */
async function drawFace(seed: string): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 160;
  canvas.height = 96;
  const ctx = canvas.getContext("2d");
  if (ctx === null) return new Blob([], { type: "image/png" });
  // Any spread will do here - this is a fixture, not the identity hash - but it must be a function
  // of the id so a person keeps one face across the scenarios they appear in.
  const hue = Array.from(seed).reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) % 360, 7);
  const gradient = ctx.createLinearGradient(0, 0, 160, 96);
  gradient.addColorStop(0, `hsl(${hue} 70% 55%)`);
  gradient.addColorStop(1, `hsl(${(hue + 60) % 360} 70% 30%)`);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 160, 96);
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.beginPath();
  ctx.arc(96, 40, 22, 0, Math.PI * 2);
  ctx.fill();
  return await new Promise<Blob>((resolve) => {
    canvas.toBlob((blob) => resolve(blob ?? new Blob([], { type: "image/png" })), "image/png");
  });
}

/**
 * The rail's corner as a server switcher, open (#194).
 *
 * Three memberships, **two of them on `relay.test`** - a server can hold more than one of your
 * identities, which is the shape the relay-keyed store could not represent at all. What the shot is
 * evidence of is that the two same-host rows are tellable apart (the host is the primary line and it
 * repeats, so the identity under it is what distinguishes them), that the checked row is the server
 * the rail is scoped to, that `Join a server...` is offered even though three are joined already,
 * and that a long display name and a long host truncate instead of escaping the menu or the 60px
 * rail.
 *
 * `switchContext` is replaced rather than mocked away: clicking a row in the e2e has to land on that
 * membership's own pinned workspace, and the real one would dial a relay that does not exist.
 */
function serverSwitcherScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: mode });
  seedMachines(store, [MACHINES[0], MACHINES[1]]);
  const seats: Array<{ server: JoinedServer; workspaceId: string; name: string }> = [
    { server: RELAY_USER, workspaceId: "workspace-acme", name: "Acme" },
    { server: SAME_RELAY_SECOND_USER, workspaceId: "workspace-review", name: "Review Board" },
    { server: REGIONAL_RELAY_USER, workspaceId: "workspace-platform", name: "Platform Guild" },
  ];
  for (const { server, workspaceId, name } of seats) {
    // Each membership gets its own org tree and its own pin, keyed by `serverId`: two identities on
    // one relay sharing either is precisely the collision this change removes.
    activateServer(store, server);
    store.getState().setOrgTree({
      workspaces: [{ workspaceId, name, role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
    }, server.serverId);
    store.getState().pinWorkspace({ serverId: server.serverId, workspaceId });
  }
  // Back to the first server, which `activateServer` left as the third: the corner names
  // *this* one, and the other two are what the menu has to offer.
  store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-acme" });
  store.getState().setConnection("connected", undefined, RELAY_USER.serverId);
  const scenarioController: Controller = {
    ...controller,
    async switchContext(scope) {
      store.getState().setActiveScope(scope);
      store.getState().setConnection("connected", undefined, scope.contextId);
    },
  };
  return <AutoOpenMenu label="servers">{renderApp(store, scenarioController)}</AutoOpenMenu>;
}

/**
 * The same corner with **nothing joined**, which is where every new install starts and the state
 * this whole round began from: the corner used to be hidden until you had a server, so the one way
 * onto one was reachable only by someone who had already found it.
 *
 * What the shot has to show is that the corner is there (`@`, not an initial), that it says so
 * rather than opening onto a bare empty menu, and that `Join a server...` is offered - present and
 * enabled, not a disabled row explaining what you cannot do.
 */
function noServersScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ connection: "connected", themeMode: mode });
  seedLocalMode(store);
  return <AutoOpenMenu label="servers">{renderApp(store, controller)}</AutoOpenMenu>;
}

/**
 * Step one of joining, as the dialog the corner opens rather than as the step in isolation
 * (`signin-official-login` covers that): what the user reads is "Sign in", and what they are
 * signing in to has already been decided for them — one line at the foot of the dialog is the
 * whole of the choice they used to be handed up front.
 *
 * `officialRelayUrl` is passed because this build has none - see the note on the prop. Without it
 * this shot would be the self-hosted screen, which is not the one nearly every real user meets.
 *
 * `fetchImpl` is passed for a reason that is new with the auto-probe: the dialog now contacts the
 * relay on open, and `relay.cadre.dev` is a real hostname. Left to the real `fetch` this
 * screenshot would be a picture of whatever the network did — the login form on a good day, "we
 * couldn't reach it" on a bad one, and nothing deterministic either way.
 */
function joinServerScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: mode });
  return renderComponent(
    store,
    controller,
    <SignInDialog
      officialRelayUrl="https://relay.cadre.dev"
      fetchImpl={routedFetch({ "/version": { body: CADRE_VERSION } })}
      onClose={() => {}}
      onSignedIn={() => {}}
    />,
  );
}

/**
 * A **live** session whose scrollback has been paged into from `session.history`, with the seam that
 * says so.
 *
 * The archive scenarios below pose the other half of the same policy. This is the half the daemon
 * feeds: the reader scrolled to the top of what the replay ring held, a page of older transcript came
 * back, and the page reported `hasMore` - the window it resolved began mid-file, so the record on
 * screen does not start where the conversation did.
 *
 * `applyHistoryPage` rather than a hand-built store patch, because the flag has to arrive the way a
 * real page delivers it - the slice is the store's own and its `hasMore` is what the bar reads. The
 * page's events are stamped **before** the live ones on purpose: `joinHistory` cuts the overlap by
 * timestamp, so history stamped after the ring's oldest event would be discarded and the scenario
 * would show a seam above nothing.
 */
function liveTranscriptSeamScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: mode });
  const sessionId = seedActiveTranscript(store, "session-claude");
  store.getState().applyHistoryPage(sessionId, {
    // `seq` counts transcript **bytes**, which is why these are not 0 and 1: a history event's key is
    // its byte offset in the file, not its position in the ring.
    events: [
      {
        type: "session.event",
        sessionId,
        seq: 41_200,
        ts: "2026-06-15T08:55:00.000Z",
        event: { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Where did the chat list regress?" } },
      },
      {
        type: "session.event",
        sessionId,
        seq: 41_910,
        ts: "2026-06-15T08:55:12.000Z",
        event: { kind: "assistant_text", data: { text: "In the row's title cell - it stopped shrinking before the timestamp did." } },
      },
    ],
    cursor: "scenario-cursor",
    hasMore: true,
  });
  return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
}

/**
 * One page of older transcript, arriving **because the reader scrolled to the top** rather than
 * seeded into the store in advance.
 *
 * The distinction is the whole reason this exists next to the seam scenario above, which calls
 * `applyHistoryPage` itself and therefore never poses the moment that matters: the reader is standing
 * at the top of the scrollback and a screenful of older transcript is inserted *above* them. Whether
 * the transcript keeps their place across that insertion cannot be shown by a store already holding
 * the page, and it cannot be shown in jsdom either -- assistant-ui's external store does not pick up
 * a re-rendered `events` prop under Testing Library, so the head id the re-anchor keys on never
 * changes there. See `e2e/history-prepend.spec.ts`.
 *
 * Every step is the production one: the scroll listener notices the top, `SessionPanel` calls
 * `Controller.loadOlderHistory`, the command goes out over `MockSessionTransport`, and the answer
 * comes back as a `session.history.result` frame the real controller folds into the real store.
 * Only the daemon is fake.
 *
 * The page is stamped **before** the live events for the reason the seam scenario gives: `joinHistory`
 * cuts the overlap by timestamp, so history stamped after the ring's oldest event is discarded and
 * nothing would be prepended at all.
 *
 * The reply is **held** until a test releases it -- see {@link HistoryGate}, which also records why a
 * timer was not good enough. As a screenshot this therefore shows the transcript before any page has
 * landed, which is the honest picture of a reader who has just reached the top.
 */
function historyPrependScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller, mock } = createScenarioContext({ themeMode: mode });
  const sessionId = seedActiveTranscript(store, "session-claude", [
    ...transcriptSample(),
    // Padding, and the height is the requirement rather than the words. One of the rules under test
    // only applies once the reader has scrolled *past* `WINDOW_LOOKAHEAD_PX` (600px), so the live
    // scrollback has to be deeper than that before any page has arrived - with the standard sample
    // alone the whole thing is 432px in a 240px box, and there is nowhere far enough to go.
    ...Array.from({ length: 8 }, (_, i) => (i % 2 === 0
      ? { kind: "user_message" as const, data: { userId: "gui-scenario", name: "You", text: `And after that? (${i})` } }
      : { kind: "assistant_text" as const, data: { text: transcriptFiller(i) } })),
  ]);
  answerSessionHistory(mock, sessionId);
  return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
}

/** A paragraph of plausible transcript, used to give a scroll box something to scroll. */
function transcriptFiller(n: number): string {
  return `Answering ${n}. The chat list's title cell was the one that gave way, so the timestamp and `
    + "the status dot stayed pinned to the right edge while the name collapsed to an ellipsis. That is "
    + "the behaviour the row was designed around, and it is why the row is one line rather than two: a "
    + "second line would have to be reserved on every row for the few that need it, and an empty "
    + "reserved line reads as a gap in the list rather than as room for a name.";
}

/**
 * A handle on the scenario's `session.history` replies, so a test can hold one open.
 *
 * Scenario-page only, exactly like `window.__cadreScenario` and `window.__cadreWorkbench`, and here
 * for a reason a wall-clock delay could not cover. The behaviour under test is what the transcript
 * does *while a page is in flight*, so the test has to be certain the reply has not landed when it
 * takes its measurement - and "certain" is not what a timer gives you. The first version of this used
 * a 400ms `setTimeout` and was green on a developer machine and red on CI, because a scroll event the
 * page load itself produced asked for history before the test had measured anything, and the reply
 * arrived first. A held reply turns that race into an ordering the test states.
 */
export interface HistoryGate {
  /** How many `session.history` frames the scenario has seen, whoever asked. */
  readonly asks: number;
  /** How many replies are held, undelivered. */
  readonly pending: number;
  /** Deliver every held reply, and say how many there were. */
  release(): number;
}

declare global {
  interface Window {
    __cadreHistoryGate?: HistoryGate;
  }
}

/**
 * Answer `session.history` the way a daemon does - once with a page, thereafter with nothing new -
 * but only when the test says so.
 *
 * Wrapped around `mock.send` exactly as {@link answerProjectAdd} is, and for the same reason: the
 * client's promise resolves on a reply carrying its own `requestId`, so a mock that only records the
 * command leaves the request hanging until `fsTimeoutMs` and the scenario shows a failure the product
 * does not have. What differs is *when*: the reply is queued rather than sent, and
 * {@link HistoryGate.release} is what sends it. See {@link HistoryGate}.
 *
 * The second and later answers repeat the first reply's `cursor` and `hasMore` with no events,
 * which `applyHistoryPage` recognizes as a page with nothing to publish and drops without notifying a
 * single selector. Two things need that. The reader's own restored scroll offset can put them back
 * inside {@link WINDOW_LOOKAHEAD_PX} of the top, which asks again, and a scenario that answered every
 * ask with fresh events would page forever; and a page that comes back empty is one of the four ways a
 * real fetch fails to prepend anything, which is the case `e2e/history-prepend.spec.ts` uses to prove
 * an unanswerable page cannot wedge the scroll listener.
 */
/** The running shell's task id in the `shells` scenarios; the e2e spec opens its pane by it. */
const SHELL_RUNNING_TASK = "bn0zrmlgx";
/** The finished child of `subagentOutcomes`: its session is `agent-<id>`, as Claude names the file. */
const SUBAGENT_DONE_ID = "c0ffee5eed0000001";

/**
 * A fake output file behind `session.taskOutput`: the first read gets the tail, the second read
 * (from the offset the first handed back) gets one more line, and every later read is caught up.
 * Deterministic, so the shot and the spec see the same two windows; nothing depends on a timer.
 */
function answerTaskOutput(mock: MockSessionTransport, sessionId: string, taskId: string): void {
  const send = mock.send.bind(mock);
  const first = "Running 24 tests using 4 workers\n\n  ✓  1 [chromium] › app-boot.spec.ts:12 boots (2.1s)\n  ✓  2 [chromium] › sidebar.spec.ts:8 lists the machines (1.4s)\n";
  const second = "  ✓  3 [chromium] › buddy.spec.ts:19 keeps the chat on the left (3.0s)\n";
  const whole = first + second;
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.type !== "session.taskOutput" || command.sessionId !== sessionId || command.taskId !== taskId) return;
    const offset = typeof command.offset === "number" ? command.offset : undefined;
    // No offset: the tail, which here is the first window. From the first window's end: the second.
    // From the second's end: nothing new. Anything else: a caught-up empty window, as the daemon does.
    const text = offset === undefined ? first : offset < whole.length ? whole.slice(offset) : "";
    setTimeout(() => {
      mock.emit({
        type: "session.taskOutput.result",
        requestId: command.requestId,
        machineId: command.machineId,
        sessionId,
        taskId,
        text,
        offset: offset === undefined ? first.length : whole.length,
        size: offset === undefined ? first.length : whole.length,
      } as never);
    }, 0);
  };
}

/**
 * A fake checkout behind `vcs.summary` / `vcs.diff` / `vcs.remote` (#1063).
 *
 * A scenario has no daemon and no disk, so the git sections would otherwise sit on "Reading git…"
 * for the whole screenshot and every e2e assertion about them would be about a spinner. This answers
 * the three commands the way a daemon does for a session in a repository: a branch with history and
 * one uncommitted file, plus one open PR.
 *
 * Deterministic and fixture-shaped on purpose. The *correctness* of what git reports is the daemon's
 * to prove (`crates/cadred/src/git_view.rs`, over a real temporary repository); what a scenario has
 * to prove is that the card draws what the daemon sends, and for that a fixed answer is better than
 * a real one - a screenshot must not depend on the checkout this repository happens to be in.
 */
/**
 * What a scenario's fake daemon says about the session's own commits and the forge (#1134).
 *
 * - `sessionCommits`: how many of the branch's commits this chat made (the newest ones from the
 *   middle of the list, so the two lists visibly differ), or `"unknown"` for a daemon that could
 *   not read the transcript. Default: two.
 * - `gh`: `"ok"` answers PRs and resolves the references (one issue, one PR); `"absent"` answers
 *   neither and the references come back unchecked.
 */
interface VcsFixtureOptions {
  readonly slowSummaryReopen?: boolean;
  readonly notRepo?: boolean;
  readonly sessionCommits?: number | "unknown";
  readonly partialCommits?: boolean;
  readonly gh?: "ok" | "absent";
}

/**
 * Install the bundled `cadre.git-panel` as an **enabled, installed** plugin, so its Summary-card
 * section is offered.
 *
 * Two separate facts, and both are needed: the machine's roster row must say `enabled`, and
 * `installedPlugins` must name the id (`contribtributionOffered` requires both). The roster marks
 * every bundled package `enabled: false` -- the fresh-machine default -- and `seedPluginRoster`
 * writes `installedPlugins` **once**, from whatever was enabled at that moment, so this runs after
 * the chat is seeded and writes both.
 *
 * Read off the real roster entry rather than a hand-copied manifest: the scenario must describe the
 * package the app ships, and the package the daemon loads, or it is testing a third thing.
 */
/**
 * Answer `session.history` for the plugin's read, the way a daemon does.
 *
 * **This is not optional, and its absence is invisible.** The plugin reads the session's own `pr`
 * records through `plugin.data.sessions.events`, which the host forwards to `session.history`. With
 * no reply the controller's request times out, the panel draws *"This session's own pull requests
 * could not be read"*, and the PR row it does show came from `gh` alone — so a fixture that skipped
 * this would still look like a working panel while the session-authored half of every row was
 * never exercised. The answer carries the **same** PR `gh` reports, which is the dogfooding case:
 * one row, marked with both sources.
 */
function answerPluginHistory(mock: MockSessionTransport, sessionId: string, vendor: "claude" | "codex" = "claude", partial = false): void {
  const send = mock.send.bind(mock);
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.sessionId !== sessionId || command.type !== "session.history") return;
    setTimeout(() => {
      mock.emit({
        type: "session.history.result",
        requestId: command.requestId,
        machineId: command.machineId,
        sessionId,
        events: [{
          seq: 0,
          ts: "2026-10-01T00:00:00Z",
          event: {
            ...(vendor === "codex" ? {
              kind: "status",
              data: { phase: "codex_command_completed", detail: {
                id: "native-pr", command: ["/bin/zsh", "-lc", "gh pr create --title 'Summary card' --body 'Goals, subagents and git'"],
                output: "https://github.com/AlayaGear/gear-cadre/pull/1061\n", exitCode: 0, isError: false,
              } },
            } : {
              kind: "pr",
              data: { number: 1061, repository: "AlayaGear/gear-cadre", url: "https://github.com/AlayaGear/gear-cadre/pull/1061" },
            }),
          },
        }],
        hasMore: partial,
      } as never);
    }, 0);
  };
}

function enableGitPanel(store: StoreApi<SessionState>): void {
  const state = store.getState();
  const row = state.machines.get("machine-studio");
  const existing: readonly MachinePluginStateMsg[] = row?.plugins ?? [];
  const plugin = existing.find((entry) => entry.manifest.id === "cadre.git-panel")
    ?? BUNDLED_PLUGIN_ROSTER.find((entry) => entry.manifest.id === "cadre.git-panel")!;
  const roster: MachinePluginStateMsg[] = existing.some((entry) => entry.manifest.id === "cadre.git-panel")
    ? existing.map((entry) => (entry.manifest.id === "cadre.git-panel" ? { ...entry, enabled: true } : entry))
    : [...existing, { ...plugin, enabled: true }];
  state.setMachinePlugins("machine-studio", roster);
  /*
    **And the workbench's own mirror of the same fact.** The pane reads the roster from
    `workbench/pluginRegistry.ts`, *never* from the store — see that module's header — and a real
    boot keeps the two in step through `Controller.settlePlugins`. A scenario has no controller
    round trip to do that, so both writes happen here; without the mirror the pane sits on
    "Waiting for X's plugins" and the frame is never created at all, which is a blank section rather
    than a wrong one.
  */
  mirrorMachinePlugins("machine-studio", roster);
  const installed = store.getState().installedPlugins ?? [];
  if (!installed.includes("cadre.git-panel")) {
    store.setState({ installedPlugins: [...installed, "cadre.git-panel"] });
  }
}

/**
 * Serve the plugin's `plugin.data.*` reads, over this scenario's own controller.
 *
 * **Why this is needed at all.** A frame's reads go `frame -> bridge -> dataRegistration -> reader`,
 * and the scenario harness installs no `installPluginHost` -- the production boot does (`main.tsx`
 * hands it `pluginDataReaders(controller)`) -- so without a registration on the runtime seam every
 * member of the family is refused by name and a data-reading section draws its *failure* copy.
 * That is a rendered failure rather than a crash, which is exactly how a panel that reads nothing
 * can ship: it looks like an answer.
 *
 * **The deps are the production ones.** `pluginDataReaders` is the same function `main.tsx` passes,
 * and the fixture behind it is `answerVcs` -- the same fake checkout the built-in git sections draw
 * from. So the plugin and the built-in are looking at one set of answers, which is what makes this
 * a test of the API against its first consumer rather than of two fixtures.
 *
 * The scope fence, the anchor check, the redaction and the permission gate are all the real ones:
 * this replaces the *reader*, never the family.
 */
function installPluginGitData(store: StoreApi<SessionState>, controller: Controller): void {
  /*
    **No `requirePluginHostRuntime()` here, deliberately.** Every member of the seam is optional, and
    the `session-*` scenarios install no runtime at all -- that is the workbench path's job, and
    these are not workbench scenarios. Requiring one throws *before the frame is ever built*, which
    is a page that never becomes ready rather than a section that fails to read: a much worse
    failure to debug, and it would have hidden the very thing these scenarios exist to show.
  */
  setPluginHostRuntime({
    // The five members every runtime must carry, as no-ops: this scenario drives `plugin.data.*`
    // only, and the git panel makes no `plugin.call`, uploads nothing and sends no turn. Refusing
    // rather than answering, so a frame that reached one would see the refusal a host gives it
    // rather than a fixture inventing a success.
    canWrite: () => false,
    call: async () => { throw new Error("this scenario answers no plugin.call"); },
    upload: async () => { throw new Error("this scenario accepts no upload"); },
    download: async () => { throw new Error("this scenario hands out no file"); },
    sendInput: () => false,
    currentContextId: () => store.getState().active.contextId,
    anchorState: (anchors) => pluginAnchorState(store.getState(), anchors),
    onAnchorStateChanged: (listener) => store.subscribe(listener),
    dataRegistration: (request: PluginBridgeCallRequest) => pluginDataRegistration(request, {
      getState: () => store.getState() as unknown as ReturnType<PluginDataDeps["getState"]>,
      /*
        **The four readers, spelled out rather than imported from `main.tsx`.** `pluginDataReaders`
        is the production factory and would be the obvious thing to call -- but `main.tsx` is the app
        *entry*: importing it boots the whole application (its `platform`, its `App`, its Tauri
        handle) as a side effect, and in the scenario page that throws `Cannot read properties of
        undefined (reading 'invoke')` and takes **every** scenario down with it, git or not. So the
        four one-line forwards are repeated here. `main.test.ts` pins the production copies.
      */
      readVcsSummary: (sessionId: string) => controller.readVcsSummary(sessionId),
      readVcsDiff: (sessionId: string, target: string, maxBytes: number) => controller.readVcsDiff(sessionId, target, maxBytes),
      readVcsRemote: (sessionId: string) => controller.readVcsRemote(sessionId),
      readSessionHistory: (sessionId: string, before: string | undefined, maxBytes: number) =>
        controller.readSessionHistory(sessionId, before, maxBytes),
      isPluginInstalled: (pluginId: string) => store.getState().installedPlugins?.includes(pluginId) === true,
    }),
  });
}

/** The commit and the changed file `openGitDiff` opens: the first of each that `answerVcs` reports. */
const GIT_FIXTURE_COMMIT_SHA = "4f2a1c9e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39";
const GIT_FIXTURE_CHANGED_PATH = "packages/client/src/components/git/GitSections.tsx";

function answerVcs(mock: MockSessionTransport, sessionId: string, options: boolean | VcsFixtureOptions = {}): void {
  const opts: VcsFixtureOptions = typeof options === "boolean" ? { notRepo: options } : options;
  let summaryReads = 0;
  const notRepo = opts.notRepo === true;
  const send = mock.send.bind(mock);
  if (notRepo) {
    /*
      A folder that is not a git repository, which is an *answer* rather than a failure (#1063) and
      draws no git sections at all. The case a scenario needs whenever its point is something else:
      without an answer the card would sit on "Reading git…" for the whole screenshot.
    */
    (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
      send(command as never);
      if (command.sessionId !== sessionId || command.type !== "vcs.summary") return;
      setTimeout(() => {
        mock.emit({ type: "vcs.summary.result", requestId: command.requestId, sessionId, notRepo: true } as never);
      }, 0);
    };
    return;
  }
  const commits = [
    { sha: "4f2a1c9e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39", shortSha: "4f2a1c9", subject: "keep the session name draft while it is being edited (#1059)", author: "Yihao Liu", at: "2026-09-29T09:12:00Z" },
    { sha: "3e1b0d8c7a6f5e4d3c2b1a0f9e8d7c6b5a493827", shortSha: "3e1b0d8", subject: "fix(desktop): stop the plan frame drawing twice", author: "Yihao Liu", at: "2026-09-28T18:40:00Z" },
    { sha: "2d0a9f7e6d5c4b3a29187f6e5d4c3b2a1908f7e6", shortSha: "2d0a9f7", subject: "feat(desktop): the Summary card, pinned beside the chat (#1063)", author: "Yihao Liu", at: "2026-09-28T11:02:00Z" },
    { sha: "1c9f8e7d6c5b4a3928170f6e5d4c3b2a1908f7e5", shortSha: "1c9f8e7", subject: "docs: the git sections are a plugin boundary", author: "A colleague", at: "2026-09-27T16:20:00Z" },
    { sha: "0b8e7d6c5b4a39281706f5e4d3c2b1a0908f7e6d", shortSha: "0b8e7d6", subject: "chore(desktop): release 0.2.18", author: "A colleague", at: "2026-09-27T10:05:00Z" },
    { sha: "fa7d6c5b4a3928170f6e5d4c3b2a1908f7e6d5c4", shortSha: "fa7d6c5", subject: "fix(cadred): bound a request by idleness", author: "A colleague", at: "2026-09-26T19:44:00Z" },
  ];
  /*
    This chat's commits: the two `(#N)` ones it made, as the daemon would find them in the
    session's transcript. Not the first two of the branch - a colleague's commit sits between
    them - so a screenshot shows the session list is a *selection*, not a prefix.
  */
  const mine = opts.sessionCommits === "unknown"
    ? undefined
    : [commits[0]!, commits[2]!].slice(0, opts.sessionCommits ?? 2);
  const changes = [
    { path: "packages/client/src/components/git/GitSections.tsx", status: "modified" as const, added: 42, removed: 3 },
    { path: "packages/client/src/components/git/gitModel.ts", status: "modified" as const, added: 18, removed: 1 },
    { path: "packages/client/src/components/summary/SectionKit.tsx", status: "added" as const, added: 96, removed: 0 },
    { path: "docs/design-system.md", status: "modified" as const, added: 7, removed: 2 },
    { path: "packages/client/screenshots/session-summary-card-wide.png", status: "untracked" as const },
    { path: "crates/target/debug/cadre", status: "untracked" as const, binary: true },
    { path: "packages/client/src/components/summary/SummaryCard.tsx", status: "modified" as const, added: 12, removed: 9 },
  ];
  const repo = {
    repoName: "gear-cadre",
    root: "C:/work/cadre",
    branch: "summary-git-width",
    comparisonRefs: ["refs/heads/summary-git-width", "refs/remotes/origin/main", "refs/heads/main", "refs/heads/other-topic"],
    comparisonBase: "refs/heads/main",
    isWorktree: true,
    mainRoot: "C:/work/gear-cadre",
    upstream: "origin/main",
    ahead: 2,
    behind: 1,
    commits,
    commitsTruncated: false,
    ...(mine === undefined ? {} : { sessionCommits: mine, sessionCommitsComplete: !opts.partialCommits }),
    changes,
    changesTruncated: false,
  };
  const patch = [
    "--- a/packages/client/src/components/git/GitSections.tsx",
    "+++ b/packages/client/src/components/git/GitSections.tsx",
    "@@ -1,4 +1,6 @@",
    " /**",
    "- * A session's git, as a card of its own.",
    "+ * A session's git, as sections of the Summary card (#1063).",
    "+ *",
    "+ * **This file is the plugin boundary.**",
    "  */",
  ].join("\n");
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.sessionId !== sessionId) return;
    if (command.type === "vcs.summary") {
      const slow = opts.slowSummaryReopen && summaryReads++ > 0;
      setTimeout(() => {
        mock.emit({ type: "vcs.summary.result", requestId: command.requestId, machineId: command.machineId, sessionId, repo: slow ? { ...repo, branch: "refreshed-branch" } : repo } as never);
      }, slow ? 3_000 : 0);
      return;
    }
    if (command.type === "vcs.diff") {
      const target = typeof command.target === "string" ? command.target : "";
      /*
        **A different answer per target**, so a spec that opens one commit or one file and asserts
        what it sees can actually catch the wrong one being sent: a fixture that returned the same
        files for every commit would pass whether or not the click carried the right sha.
        (Raised by an independent review.)
      */
      const files = target.startsWith("commit:")
        ? (() => {
            const sha = target.slice("commit:".length);
            const which = commits.find((commit) => commit.sha === sha);
            return [
              {
                path: `packages/client/src/components/${which?.shortSha ?? sha}.tsx`,
                status: "modified" as const,
                added: 12,
                removed: 9,
                // The patch names the commit, so the pane's text is evidence of *which* commit.
                patch: patch.replace("#1063", `${which?.shortSha ?? sha} (#1063)`),
              },
            ];
          })()
        : target.startsWith("worktree:") ? (() => {
            const named = changes.find((change) => `worktree:${change.path}` === target) ?? changes[0]!;
            return [{ ...named, patch: patch.replace("GitSections.tsx", named.path.split("/").at(-1) ?? named.path) }];
          })() : [{ ...changes[0]!, path: target.startsWith("branch:") ? "branch-comparison.ts" : target.split(":")[0] + ".ts", patch }];
      setTimeout(() => {
        mock.emit({ type: "vcs.diff.result", requestId: command.requestId, machineId: command.machineId, sessionId, target, files } as never);
      }, 0);
      return;
    }
    if (command.type === "vcs.remote") {
      setTimeout(() => {
        mock.emit({
          type: "vcs.remote.result",
          requestId: command.requestId,
          machineId: command.machineId,
          sessionId,
          remoteUrl: "git@github.com:AlayaGear/gear-cadre.git",
          github: { owner: "AlayaGear", repo: "gear-cadre" },
          // The commit subjects above reference #1059 and #1063. Asked of the forge, #1063 is an
          // issue and #1059 is a pull request - which is the case the section exists to get right.
          referencedNumbers: [1059, 1063],
          ...(opts.gh === "absent"
            ? {
                unavailable: "gh is not available on this machine: No such file or directory (os error 2)",
                issuesUnavailable: "gh is not available on this machine: No such file or directory (os error 2)",
              }
            : {
                prs: [{ number: 1061, title: "Summary card: goals, subagents and git", branch: "summary-git-width", url: "https://github.com/AlayaGear/gear-cadre/pull/1061" }],
                issues: [{ number: 1063, title: "Summary card: no inline plan/agent frames, git sections, fixed chat width", url: "https://github.com/AlayaGear/gear-cadre/issues/1063", state: "CLOSED" }],
              }),
        } as never);
      }, 0);
    }
  };
}

function answerSessionHistory(mock: MockSessionTransport, sessionId: string): void {
  const send = mock.send.bind(mock);
  const held: (() => void)[] = [];
  let asks = 0;
  if (typeof window !== "undefined") {
    window.__cadreHistoryGate = {
      get asks() { return asks; },
      get pending() { return held.length; },
      release() {
        const delivered = held.length;
        for (const reply of held.splice(0)) reply();
        return delivered;
      },
    };
  }
  (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
    send(command as never);
    if (command.type !== "session.history" || command.sessionId !== sessionId) return;
    const requestId = command.requestId;
    const machineId = command.machineId;
    const first = asks === 0;
    asks += 1;
    held.push(() => {
      mock.emit({
        type: "session.history.result",
        requestId,
        machineId,
        sessionId,
        events: first ? historyPage() : [],
        cursor: "scenario-cursor",
        hasMore: true,
      } as never);
    });
  };
}

/**
 * The page itself: tall on purpose.
 *
 * A prepend the reader could not feel proves nothing, so this is several screens of older
 * conversation rather than a line or two - the defect it exists to catch pushes the reader down by
 * exactly this much. `seq` counts transcript **bytes**, which is why the numbers are offsets rather
 * than positions in the ring.
 */
function historyPage(): { seq: number; ts: string; event: { kind: string; data: unknown } }[] {
  const paragraph = (n: number): string => `Earlier in the same conversation. ${transcriptFiller(n)}`;
  return Array.from({ length: 8 }, (_, i) => ({
    seq: 41_200 + i * 700,
    ts: new Date(Date.parse("2026-06-15T08:50:00.000Z") + i * 1000).toISOString(),
    event: i % 2 === 0
      ? { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: `Where did the chat list regress? (${i})` } }
      : { kind: "assistant_text", data: { text: paragraph(i) } },
  }));
}

/**
 * A long archive read tail-first: the end of the conversation, and a seam saying the rest is above
 * it.
 *
 * This is the shape that replaced #224's refusal. That decision - render no prefix, ever - was right
 * that an *unmarked* truncation cannot be told from a short conversation, but the price was that a
 * 67 MB session could not be opened at all. So the reader gets the tail, the marker says where the
 * record starts and how much of it is here, and the control extends it.
 *
 * Nothing here is faked past the window size: one chunk per record, sealed the way a real archive is
 * sealed, decrypted in the page, and the window really does select by cumulative bytes. Only the
 * window *size* is injected, because a scenario that had to allocate 8 MB to show a seam is a
 * scenario nobody runs.
 */
function windowedArchiveScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: mode });
  const fixture = chunkedArchiveFixture(OLD_ARCHIVE_JSONL, 3);
  activateServer(store, fixture.server);
  store.getState().patchContext(fixture.server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = "scenario-token";
  });
  const archiveFetch: typeof fetch = async (input) => {
    const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    if (new URL(rawUrl).pathname === `/archives/${fixture.sessionId}/contents`) {
      return jsonResponse(fixture.contents);
    }
    const bytes = fixture.cipherByUrl.get(rawUrl);
    if (bytes !== undefined) return new Response(arrayBufferOf(bytes), { status: 200 });
    return jsonResponse({ error: "not found" }, 404);
  };
  return renderComponent(
    store,
    controller,
    <ArchivedSessionView sessionId={fixture.sessionId} fetchImpl={archiveFetch} windowBytes={fixture.windowBytes} />,
  );
}

/**
 * A handle on the scenario's archive **chunk** fetches, so a test can hold a window step open.
 *
 * The twin of {@link HistoryGate}, and here for a sharper reason than that one. The behaviour under
 * test is what `ArchivedSessionView` does between capturing its scroll anchor and the step landing:
 * the anchor is taken *before* the `await`, so anything that changes the content's height inside that
 * window is a chance to spend it on the wrong growth. A test cannot pose "inside that window" against
 * an in-memory fetch that settles in a microtask - there is nothing to interleave with. Holding the
 * chunk turns the interleaving into an ordering the test writes down.
 *
 * **Open by default**, unlike {@link HistoryGate}: the first window is fetched during the scenario's
 * own load, and a gate that started closed would hang the page before it was ready rather than
 * holding the step the test cares about. A case calls {@link hold} once it is on screen.
 */
export interface ArchiveGate {
  /** How many chunk fetches the scenario has served or held. */
  readonly asks: number;
  /** How many fetches are held, unanswered. */
  readonly pending: number;
  /** Hold every chunk fetch from now on. */
  hold(): void;
  /**
   * Answer everything held and re-open the gate, returning how many were waiting.
   *
   * Re-opening is what lets one call release a whole step: `loadOlder` fetches chunks in sequence
   * (`archive-reader.ts`), so a step spanning several chunks would otherwise need one release each
   * and the test would be describing the reader's chunking rather than its scroll behaviour.
   */
  release(): number;
}

declare global {
  interface Window {
    __cadreArchiveGate?: ArchiveGate;
  }
}

/**
 * A long archive: dozens of records, each one a chunk, whose **tail alone** overflows a full-height
 * pane with room left over to scroll up through.
 *
 * `OLD_ARCHIVE_JSONL` cannot do this job and should not be made to - it is the day-separator fixture,
 * with hand-written stamps that three other scenarios and two unit tests read. What is needed here is
 * bulk: enough wrapped text in the *first* window that the reader can sit several hundred pixels above
 * the end, which is the only place the anchoring under test is observable at all.
 *
 * The filler is doubled per record because the count is the expensive axis, not the length: 48
 * messages of two paragraphs lay out in one pass, where the 200 short ones that would measure the
 * same are 200 more assistant-ui messages to build.
 */
function tallArchiveJsonl(records: number): string {
  return Array.from({ length: records }, (_, i) => {
    const shared = {
      uuid: `t${i}`,
      timestamp: new Date(Date.parse("2026-06-15T09:00:00.000Z") + i * 60_000).toISOString(),
      ...(i === 0 ? {} : { parentUuid: `t${i - 1}` }),
    };
    return i % 2 === 0
      ? { type: "user", ...shared, message: { role: "user", content: `Where did the chat list regress? (${i})` } }
      : {
        type: "assistant",
        ...shared,
        message: {
          role: "assistant",
          content: [{ type: "text", text: `Earlier in the same conversation. ${transcriptFiller(i)} ${transcriptFiller(i + 1)}` }],
        },
      };
  }).map((record) => `${JSON.stringify(record)}\n`).join("");
}

/**
 * The windowed archive again, but in a pane with a **height** and with its step under the test's
 * control - which together are what make the scroll restore reachable.
 *
 * Both halves are the point. `archive-windowed` renders through `renderComponent`, whose block-box
 * host leaves the transcript's scroll box exactly as tall as its content (measured: 170px of both
 * `scrollHeight` and `clientHeight`), so there is no scroll offset to lose and nothing about
 * anchoring can be either right or wrong in it. And its step settles in a microtask, so a case has
 * nowhere to stand between the anchor and the answer. See {@link ArchiveGate}.
 *
 * Deliberately a second scenario rather than a change to the first: that one is a **screenshot** of
 * the seam and is referenced as such, and stretching it to several screens of filler would replace a
 * legible picture with a wall of lorem to serve a test that wants no picture at all.
 */
function tallWindowedArchiveScenario(): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: "light" });
  // 48 records with 16 in the first window: the tail overflows a full-height pane by well over the
  // 900px `SEAM_LOOKAHEAD_PX` the case has to scroll into, and 32 records still above it leave two
  // further steps, so `loadMore` is still offered after the one under test.
  const fixture = chunkedArchiveFixture(tallArchiveJsonl(48), 16);
  activateServer(store, fixture.server);
  store.getState().patchContext(fixture.server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = "scenario-token";
  });

  let holding = false;
  let asks = 0;
  const held: (() => void)[] = [];
  if (typeof window !== "undefined") {
    window.__cadreArchiveGate = {
      get asks() { return asks; },
      get pending() { return held.length; },
      hold() { holding = true; },
      release() {
        holding = false;
        const delivered = held.length;
        for (const answer of held.splice(0)) answer();
        return delivered;
      },
    };
  }

  const archiveFetch: typeof fetch = async (input) => {
    const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    if (new URL(rawUrl).pathname === `/archives/${fixture.sessionId}/contents`) {
      return jsonResponse(fixture.contents);
    }
    const bytes = fixture.cipherByUrl.get(rawUrl);
    if (bytes === undefined) return jsonResponse({ error: "not found" }, 404);
    asks += 1;
    const answer = (): Response => new Response(arrayBufferOf(bytes), { status: 200 });
    if (!holding) return answer();
    return new Promise<Response>((resolve) => { held.push(() => resolve(answer())); });
  };

  return renderPane(
    store,
    controller,
    <ArchivedSessionView sessionId={fixture.sessionId} fetchImpl={archiveFetch} windowBytes={fixture.windowBytes} />,
  );
}

/**
 * A server you can actually join, for looking at rather than for testing.
 *
 * Every other scenario here poses a state; this one poses a *machine* and lets someone walk it.
 * It starts where a new install starts - local workspace, nothing joined - and the corner's
 * "Join a server..." leads all the way through: the public server (the dev define points it at
 * `http://localhost:3000`, and no such relay has to be running) or any address typed into the
 * invite box, then an account, then enrolment, then a recovery code, then a rail full of
 * workspaces belonging to the server just joined.
 *
 * Two fakes and no more. `installVirtualRelay` answers the REST calls (see virtual-relay.ts), and
 * `switchContext` is replaced the way `workspace-rail` and `server-switcher` already replace it,
 * because a joined server is *dialled* next and there is no socket at the other end. Everything
 * between - the dialog, the probe, the keypair, the store, the rail - is the real thing.
 *
 * The roster is seeded on the switch rather than up front, because the `serverId` it has to be
 * keyed by does not exist until someone has typed an address and a name: it is
 * `relayUrl#userId`, both of them chosen in the dialog. Joining a second server produces a second
 * roster, so the switcher has something to switch between.
 */
function virtualServerScenario(mode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ connection: "connected", themeMode: mode });
  seedLocalMode(store);
  installVirtualRelay();

  const rostered = new Set<string>();
  function fillRoster(contextId: string): void {
    if (contextId === "local" || rostered.has(contextId)) return;
    rostered.add(contextId);
    // The machines a relay context would have reported on connecting. Without them a workspace's
    // projects name a machine nothing knows about, which reads as an unhealthy checkout.
    store.getState().setMachines([MACHINES[0], MACHINES[1]], contextId);
    store.getState().setOrgTree({ workspaces: virtualWorkspaces() }, contextId);
  }

  // Counts *workspaces*, and is why this is not `rostered.size`: that counts servers, so every
  // workspace added after a join got the same number, and two with the same name then got the same
  // `workspaceId` - one workspace wearing two icons, both selecting the other.
  let created = 0;

  function addWorkspace(contextId: string, name: string): OrgWorkspaceNode {
    created += 1;
    const workspace: OrgWorkspaceNode = {
      workspaceId: `workspace-virtual-${created}-${slug(name)}`,
      name,
      role: "owner",
      createdAt: new Date().toISOString(),
      projects: [],
    };
    const existing = store.getState().contexts.get(contextId)?.org?.workspaces ?? [];
    store.getState().setOrgTree({ workspaces: [...existing, workspace] }, contextId);
    return workspace;
  }

  const scenarioController: Controller = {
    ...controller,
    async switchContext(scope) {
      store.getState().setActiveScope(scope);
      store.getState().setConnection("connected", undefined, scope.contextId);
      fillRoster(scope.contextId);
    },
    // `+` works too: the dialog's create and join both act on the active context, so a preview
    // that let you open it and not use it would stop exactly where the interesting part starts.
    async createWorkspace(name) {
      return addWorkspace(store.getState().active.contextId, name);
    },
    async joinWorkspace(code) {
      addWorkspace(store.getState().active.contextId, `Invited (${code})`);
    },
  };
  return renderApp(store, scenarioController);
}

/**
 * A joined relay that no longer accepts this device's key (#203 §F). Nothing is posed but the
 * relay's answer: `AppShell` starts the real machine-list registry for the active server, whose
 * handshake reaches the virtual relay's `/auth/verify` and is refused with the relay's 403.
 */
function refusedAccountScenario(refusal: VerifyRefusal): ReactElement {
  const { store, controller } = createScenarioContext({ connection: "connected" });
  installVirtualRelay({ refuseVerify: refusal });
  activateServer(store, RELAY_USER);
  return renderApp(store, controller);
}

/** The roster a freshly joined server hands over: enough to fill the rail and one real project. */
function virtualWorkspaces(): OrgWorkspaceNode[] {
  return [
    {
      workspaceId: "workspace-virtual-acme",
      name: "Acme",
      role: "owner",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [{
        projectId: "org-project-virtual-acme",
        workspaceId: "workspace-virtual-acme",
        name: "Acme App",
        createdAt: "2026-06-25T00:00:00.000Z",
        checkouts: [{
          checkoutId: "checkout-virtual-acme",
          projectId: "org-project-virtual-acme",
          machineId: "machine-studio",
          path: "C:/work/acme",
          daemonProjectId: "daemon-virtual-acme",
          createdAt: "2026-06-25T00:00:00.000Z",
        }],
      }],
    },
    {
      workspaceId: "workspace-virtual-design",
      name: "Design Guild",
      role: "member",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [],
    },
    {
      workspaceId: "workspace-virtual-weekend",
      name: "Weekend Hacks",
      role: "owner",
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [],
    },
  ];
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workspace";
}

// ── Roster-size measurement ───────────────────────────────────────────────────────────────────
//
// Two scenarios that exist to be *timed* rather than looked at, because "the list takes ten
// seconds" has two candidate causes and they need different fixes: the cost of painting N rows
// once, and the cost of N updates each repainting the list. Separating them is the whole point.
//
// Not a substitute for the e2e spec that reads the numbers — `chat-list-roster-size.spec.ts` — but
// the fixture it drives.

/**
 * How many conversations the bulk scenarios seed — `?roster=287` to ask for a real one.
 *
 * Small by default because `screenshots.spec.ts` walks **every** scenario id, and a fixture that
 * drives 287 macrotasks would add ~16 s to that run and be photographed mid-storm. The measurement
 * spec passes the real size explicitly; the default exists so the scenario is still a picture of a
 * long list without being a benchmark nobody asked to run.
 */
function bulkRosterSize(): number {
  const asked = Number(new URLSearchParams(window.location.search).get("roster"));
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, 5000) : 24;
}

/**
 * How many title frames the storm delivers per macrotask — `?burst=8`.
 *
 * One by default: that is the shape the controller's microtask buffer cannot help with, so it is the
 * honest pessimistic baseline. A larger burst models a socket read that carried several frames.
 */
function burstSize(): number {
  const asked = Number(new URLSearchParams(window.location.search).get("burst"));
  return Number.isFinite(asked) && asked > 0 ? Math.min(asked, 512) : 1;
}

/**
 * `count` conversations on one machine, distinct enough that nothing can collapse them.
 *
 * `lastActivityAt` descends so the list's sort has real work to do and the order is deterministic;
 * a constant would let a comparator that never fires look fast.
 */
function bulkRoster(count: number): SessionSummary[] {
  return Array.from({ length: count }, (_, index) => claudeSession(
    `session-bulk-${index}`,
    "C:/work/cadre",
    {
      machineId: MACHINES[0].machineId,
      name: `Conversation ${index}`,
      modifiedAt: minutesAgo(index + 1),
    },
  ));
}

/** Records the time from module evaluation to the first paint after mount, on `window`. */
function PaintClock({ label }: { label: string }): null {
  useEffect(() => {
    // Two frames: the first fires before the browser has painted the commit that mounted us, the
    // second after. Reporting on the first would time React's commit and call it a render.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        (window as unknown as Record<string, number>)[`__cadre${label[0].toUpperCase()}${label.slice(1)}`]
          = performance.now();
      });
    });
  }, [label]);
  return null;
}

/**
 * Applies one `session.lifecycle` per conversation, **each in its own macrotask**.
 *
 * The macrotask is not incidental and the measurement is worthless without it. Every one of these
 * really arrives as a separate WebSocket frame, so each gets its own React render pass; a
 * synchronous loop would be collapsed into one by React 18's automatic batching and would report
 * that the storm is free, which is precisely the wrong answer.
 */
function TitleStorm({ store, count, burst }: { store: StoreApi<SessionState>; count: number; burst: number }): null {
  useEffect(() => {
    let cancelled = false;
    const started = performance.now();
    const step = (index: number): void => {
      if (cancelled) return;
      if (index >= count) {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            (window as unknown as Record<string, number>).__cadreStormMs
              = performance.now() - started;
            (window as unknown as Record<string, boolean>).__cadreStormDone = true;
          });
        });
        return;
      }
      /*
        `burst` frames per macrotask, because that is the variable the controller's coalescing is
        sensitive to and one-per-task is only the pessimistic end of it. A socket read carrying
        several frames dispatches them in one turn, where a microtask buffer collapses them into a
        single publish; a frame arriving alone cannot be collapsed with anything. Measuring only
        `burst=1` would report the coalescing as worthless, and only a large burst would report it as
        a cure.
      */
      for (let offset = 0; offset < burst && index + offset < count; offset += 1) {
        const at = index + offset;
        store.getState().applyEvent({
          type: "session.lifecycle",
          sessionId: `session-bulk-${at}`,
          change: "created",
          summary: claudeSession(`session-bulk-${at}`, "C:/work/cadre", {
            machineId: MACHINES[0].machineId,
            // A *changed* title, so nothing can be skipped as a no-op — the storm being measured is
            // the one that carries new information.
            name: `Derived title for conversation ${at}`,
            modifiedAt: minutesAgo(at + 1),
          }),
        });
      }
      setTimeout(() => step(index + burst), 0);
    };
    setTimeout(() => step(0), 0);
    return () => { cancelled = true; };
  }, [store, count, burst]);
  return null;
}

/** `chat-images` and its dark twin: one Claude session whose round produced images. */
function chatImagesScenario(themeMode: "light" | "dark"): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode });
  const sessionId = `session-chat-images-${themeMode}`;
  seedMachines(store, [MACHINES[0]]);
  seedSession(store, claudeSession(sessionId, EDITOR_CWD, { machineId: "machine-studio", lastSeq: 9 }), { active: true });
  const clipboard = new URLSearchParams(window.location.search).has("codexClipboard");
  seedTranscript(store, sessionId, chatImagesTranscript(clipboard));
  installChatImageFileSystem();
  return renderComponent(
    store,
    controller,
    <PlatformProvider value={scenarioPlatform()}>
      <SessionPanel sessionId={sessionId} />
    </PlatformProvider>,
  );
}

/**
 * `chat-media`: a GIF and a video played in place (#1377) - the GIF with its own controls - and the two failures the reporter met
 * (#1376) as the tiles now word them - one file stat'ed past the chat's ceiling, one whose read
 * times out the way the fs client reports a stuck engine (`ETIMEDOUT`, carried on `.code`). A second
 * answer only *names* a recording, which plays after its paragraph, and names a take that does not
 * exist yet, which stays a mention and draws nothing.
 */
function chatMediaScenario(): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: "light" });
  const sessionId = "session-chat-media";
  seedMachines(store, [MACHINES[0]]);
  seedSession(store, claudeSession(sessionId, EDITOR_CWD, { machineId: "machine-studio", lastSeq: 6 }), { active: true });
  seedTranscript(store, sessionId, chatMediaTranscript());
  installMemoryFileSystem({}, chatMediaFiles());
  const base = memoryFileSystem({}, chatMediaFiles());
  const fs = {
    ...base,
    async stat(path: string) {
      if (path === CHAT_MEDIA_HUGE_PATH) return { size: 80_000_000, isDir: false, mtime: 1_760_000_000_000 };
      if (path === CHAT_MEDIA_STALLED_PATH) {
        throw Object.assign(new Error(`ETIMEDOUT: fs.stat timed out for '${path}'`), { code: "ETIMEDOUT", path });
      }
      return base.stat(path);
    },
  };
  setWorkbenchFileSystems(() => fs);
  return renderComponent(
    store,
    controller,
    <PlatformProvider value={scenarioPlatform()}>
      <SessionPanel sessionId={sessionId} />
    </PlatformProvider>,
  );
}

/** `chat-image-row`: three screenshots in one answer, side by side, sharing a lightbox (#1381). */
function chatImageRowScenario(): ReactElement {
  const { store, controller } = createScenarioContext({ themeMode: "light" });
  const sessionId = "session-chat-image-row";
  seedMachines(store, [MACHINES[0]]);
  seedSession(store, claudeSession(sessionId, EDITOR_CWD, { machineId: "machine-studio", lastSeq: 3 }), { active: true });
  seedTranscript(store, sessionId, chatImageRowTranscript());
  installMemoryFileSystem(chatImageRowFiles());
  return renderComponent(
    store,
    controller,
    <PlatformProvider value={scenarioPlatform()}>
      <SessionPanel sessionId={sessionId} />
    </PlatformProvider>,
  );
}

/**
 * #1477's update banner, mid-download: an opted-in store installs on the launch check, and the
 * scripted install reports twenty seconds at 50 KiB/s on a clock it owns, so the speed and time left
 * on screen are the same on every run. `ending` makes it fail with that reason, or cancel at once;
 * without one it waits, and Cancel settles it as the host's cancel would. Every call is counted on
 * `window.__cadreUpdateInstalls` so an e2e can see Retry and Install start a new download.
 */
function scriptedUpdate(total: number | null, ending?: string) {
  let clock = 0;
  let cancelPending: (() => void) | null = null;
  const install = async (onProgress: (progress: UpdateProgress) => void): Promise<InstallOutcome> => {
    window.__cadreUpdateInstalls = (window.__cadreUpdateInstalls ?? 0) + 1;
    for (let second = 0; second <= 20; second += 1) {
      clock = second * 1000;
      onProgress({ phase: "downloading", downloaded: second * 51_200, total });
    }
    if (ending === "cancel") return { state: "cancelled" };
    if (ending !== undefined) throw new Error(ending);
    return new Promise<InstallOutcome>((resolve) => {
      cancelPending = () => resolve({ state: "cancelled" });
    });
  };
  const cancel = async (): Promise<boolean> => {
    const pending = cancelPending;
    cancelPending = null;
    pending?.();
    return pending !== null;
  };
  return { install, cancel, now: () => clock };
}

function renderUpdateScenario(update: ReturnType<typeof scriptedUpdate>) {
  const { store, controller } = createScenarioContext();
  store.getState().setAutoInstallUpdates(true);
  return renderComponent(
    store,
    controller,
    <PlatformProvider value={scenarioPlatform()}>
      <AppUpdateNotice
        check={async () => ({
          state: "available",
          version: "0.2.24",
          releasePage: "https://github.com/AlayaGear/gear-cadre-releases/releases/tag/v0.2.24",
        })}
        install={update.install}
        cancel={update.cancel}
        now={update.now}
      />
    </PlatformProvider>,
  );
}

export const SCENARIOS: Scenario[] = [
  {
    id: "toolbox-chat", title: "Toolbox", description: "Tool discovery, drafts, and result shelves.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pluginEnabled: true,
        toolboxEnabled: true, openPlugin: "cadre.game-design.toolbox" });
    },
  },
  {
    id: "toolbox-execution-chat", title: "Toolbox execution", description: "Toolbox review and execution with fixture providers.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pluginEnabled: true,
        toolboxEnabled: true, gearZeroAssetsEnabled: true, openPlugin: "cadre.game-design.toolbox" });
    },
  },
  {
    id: "tripo-membership-chat", title: "Tripo Membership", description: "Tripo review and generation with a fixture account.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pluginEnabled: true,
        tripoEnabled: true, openPlugin: "cadre.tripo" });
    },
  },
  {
    id: "tripo-membership-uncertain", title: "Tripo recovery", description: "Uncertain generation recovery with a fixture account.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true,
        tripoEnabled: true, tripoUncertain: true, openPlugin: "cadre.tripo" });
    },
  },
  {
    id: "toolbox-tripo-chat", title: "Toolbox with Tripo", description: "Tripo and Gear Zero routing with fixture providers.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pluginEnabled: true,
        toolboxEnabled: true, tripoEnabled: true, gearZeroAssetsEnabled: true, openPlugin: "cadre.game-design.toolbox" });
    },
  },
  {id:"game-assets-chat",title:"Game Assets in a chat",description:"Bound unsent composer insertion through the product host bridge.",render(){return workbenchScenario({themeMode:"dark",layoutMode:"buddy",pluginEnabled:true,gameAssetsEnabled:true,openPlugin:"cadre.game-design.assets"});}},
  ...(["dark", "light"] as const).map(themeMode => ({
    id: `game-assets-${themeMode}`, title: `Game Assets ${themeMode}`,
    description: "Requirements and asset evidence in the product frame, with explicit daemon file doubles.",
    render() { return workbenchScenario({ themeMode, layoutMode: "buddy", pluginEnabled: true, gameAssetsEnabled: true, noSession: true,
      openPlugin: "cadre.game-design.assets" }); },
  })),
  ...(["dark", "light"] as const).map(themeMode => ({
    id: `game-design-${themeMode}`, title: `Game Design ${themeMode}`,
    description: "Product game design frame and host bridge with explicit daemon/file doubles.",
    render() { return workbenchScenario({ themeMode, layoutMode: "buddy", pluginEnabled: true, gameDesignEnabled: true, noSession: true,
      openPlugin: "cadre.game-design" }); },
  })),
  ...(["dark", "light"] as const).map(themeMode => ({
    id: `game-library-${themeMode}`, title: `Game Library ${themeMode}`,
    description: "Product library frame/actions with real IndexedDB and explicit machine disk doubles.",
    render() { return workbenchScenario({ themeMode, layoutMode: "buddy", pluginEnabled: true, gameLibraryEnabled: true,
      noSession: true, noProject: true, openPlugin: "cadre.game-library" }); },
  })),
  ...(["dark", "light"] as const).map(themeMode => ({
    id: `game-ideas-${themeMode}`, title: `Projectless Game Ideas ${themeMode}`,
    description: "Product frame, bridge and durable IndexedDB with explicit model and machine-file doubles.",
    render() { return workbenchScenario({ themeMode, layoutMode: "buddy", pluginEnabled: true, gameIdeasEnabled: true,
      noSession: true, noProject: true, openPlugin: "cadre.game-ideas" }); },
  })),
  {
    id: "plugin-sidebar-isolation",
    title: "Plugin checkout isolation",
    description: "Private editor tabs survive chat and project switches with separate drafts.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true,
      secondSession: true, extraPluginProject: true }); },
  },
  {
    id: "plugin-sidebar-standalone",
    title: "Independent project plugins",
    description: "Four enabled editor plugins, one project and no conversations.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true,
      uiStudioEnabled: true, pbrEnabled: true, noSession: true }); },
  },
  {
    id: "unknown-states",
    title: "States that do not know",
    description: "A diff with no status, a share panel whose listing failed, and a chat list with no connection.",
    render() {
      return unknownStatesScenario("light");
    },
  },
  {
    id: "unknown-states-dark",
    title: "States that do not know (dark)",
    description: "The same three under the dark tokens.",
    render() {
      return unknownStatesScenario("dark");
    },
  },
  {
    id: "archive-unreadable",
    title: "Archive - cannot be opened",
    description: "The relay refused the archive; the message is the relay's own explanation rather than a reason token.",
    render() {
      return unreadableArchiveScenario("light");
    },
  },
  {
    id: "archive-unreadable-dark",
    title: "Archive - cannot be opened (dark)",
    description: "The same failure under the dark tokens.",
    render() {
      return unreadableArchiveScenario("dark");
    },
  },
  {
    id: "live-transcript-seam",
    title: "Session - the seam at the top of a paged transcript",
    description:
      "A live session whose scrollback has been paged into from `session.history`. The seam says "
      + "earlier history is above the line and names the one thing it cannot promise: a Claude prompt "
      + "edited above the window can appear here more than once.",
    render() {
      return liveTranscriptSeamScenario("light");
    },
  },
  {
    id: "live-transcript-seam-dark",
    title: "Session - the seam at the top of a paged transcript (dark)",
    description: "The same seam under the dark tokens.",
    render() {
      return liveTranscriptSeamScenario("dark");
    },
  },
  {
    id: "history-prepend",
    title: "Session - a history page arriving under a reader at the top",
    description:
      "A live session whose `session.history` page is fetched by the scroll itself: scroll the "
      + "transcript to the top and a screenful of older conversation is inserted above the reader. "
      + "Gates `e2e/history-prepend.spec.ts`, which measures whether their place survives it.",
    render() {
      return historyPrependScenario("light");
    },
  },
  {
    id: "archive-windowed",
    title: "Archive - windowed, read from the end",
    description:
      "A long archive read tail-first. The seam says earlier history is not loaded and how much of "
      + "the file is here, and the control fetches the next step upwards.",
    render() {
      return windowedArchiveScenario("light");
    },
  },
  {
    id: "archive-windowed-dark",
    title: "Archive - windowed, read from the end (dark)",
    description: "The same seam under the dark tokens.",
    render() {
      return windowedArchiveScenario("dark");
    },
  },
  {
    id: "archive-windowed-scrollback",
    title: "Archive - a window step landing under a reader in the scrollback",
    description:
      "The same windowed archive, in a pane that actually has a height and with its chunk fetches "
      + "held until a test releases them. Several screens of tail, so the reader can stand in the "
      + "middle of it while a step is in flight. Gates `e2e/archive-window.spec.ts`, which reflows "
      + "the content mid-step and measures whether their place survives the prepend.",
    render() {
      return tallWindowedArchiveScenario();
    },
  },
  {
    id: "focus-ring-hostile",
    title: "Focus ring - hostile palette",
    description:
      "A palette whose accent has collapsed onto its background. The focus indicator has to survive "
      + "it: the measured ring falls back to a colour that is visible, and to the browser's own ring "
      + "when the palette offers none.",
    render() {
      return focusRingScenario(COLLAPSED_ACCENT_THEME, "dark");
    },
  },
  {
    id: "focus-ring-hostile-light",
    title: "Focus ring - hostile palette (light)",
    description: "The same collapsed palette in light mode, where the fallback has to go the other way.",
    render() {
      return focusRingScenario(COLLAPSED_ACCENT_THEME, "light");
    },
  },
  {
    id: "focus-ring-normal",
    title: "Focus ring - shipped palette",
    description: "The same controls under a built-in theme, whose accent is measurably visible and is kept.",
    render() {
      return focusRingScenario(BUILTIN_THEMES[1]!, "dark");
    },
  },
  {
    id: "disconnected",
    title: "Disconnected",
    description: "Initial app shell with no daemon connection.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "disconnected", themeMode: "light" });
      return renderApp(store, controller);
    },
  },
  {
    id: "connected-empty",
    title: "Connected Empty",
    description: "Connected app shell before any sessions exist.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return renderApp(store, controller);
    },
  },
  {
    /**
     * Where Connect means something other than "dial `daemonUrl`".
     *
     * A relay workspace with its connection down, which is the only state the Connect button is on
     * screen in - and the state in which pressing it used to open a socket to the local daemon and
     * let the relay pool go (local-mode UX spec §7.2). It is also where the bar used to *label*
     * itself `daemonUrl`: the header named a local daemon over a chat list grouped by two remote
     * machines. Both halves of §7.2 read here.
     */
    id: "relay-disconnected",
    title: "Relay Workspace - disconnected",
    description: "A relay workspace with no connection: the Connect button, in the context it must dial.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedOrgSpannedProject(store);
      // After the seeding, which activates the relay server and marks it connected.
      store.getState().setConnection("disconnected");
      store.getState().setTransportMode(undefined);
      // The roster stays, but nothing in it is reachable: no connection means no machine can be
      // seen online, and the chat list still has hosts to group its sessions under. It also keeps
      // a Connect pressed here from dialling machines no scenario can answer for.
      seedMachines(store, [MACHINES[0]!, MACHINES[1]!].map((m) => ({ ...m, online: false })));
      return renderApp(store, controller);
    },
  },
  {
    /**
     * The relay context that outlived its server.
     *
     * `removeServer` drops the server and its pinned workspaces but leaves the context in
     * place - so this is a state a user can be looking at, and the sidebar still names the
     * workspace it was scoped to. The endpoint is still that relay, which is why the Connection
     * page names it, but the connection cannot come up until someone signs in again: without the
     * `signed out` marker that page would read as a relay that is simply down.
     */
    id: "relay-signed-out",
    title: "Relay Workspace - signed out",
    description: "A relay context whose server was signed out from under it: the endpoint, and why it will not connect.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedOrgSpannedProject(store);
      store.getState().setConnection("disconnected");
      store.getState().setTransportMode(undefined);
      seedMachines(store, [MACHINES[0]!, MACHINES[1]!].map((m) => ({ ...m, online: false })));
      // Last, and deliberately not followed by a context switch: signing out is exactly what leaves
      // the active relay context with no server behind it.
      store.getState().removeServer(RELAY_USER.serverId);
      return renderApp(store, controller);
    },
  },
  {
    /**
     * The failure that used to have no surface at all: `cadred` refuses a spawn with an error
     * stamped with a session id it never registers, so there was no row, no panel and no transcript
     * to carry it - the Spawn dialog closed and nothing happened. The banner sits under the
     * switcher, which is where the Spawn button that raised it lives.
     */
    id: "spawn-failed",
    title: "Spawn - refused with no session",
    description:
      "A spawn the daemon refused before any session existed. The reason is the daemon's own words, "
      + "and the notice stays until dismissed.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      store.getState().setSpawnFailure({
        sessionId: "app-7",
        reason: "no adapter for vendor codex (id codex-app-server)",
      });
      return renderApp(store, controller);
    },
  },
  {
    id: "transport-p2p",
    title: "Transport P2P",
    description: "Connected app shell with P2P transport privacy indicator.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected" });
      activateServer(store);
      store.getState().setTransportMode({ mode: "p2p", relayOnly: true });
      return renderApp(store, controller);
    },
  },
  {
    /**
     * **@-mentions: a held exchange, and the turn that carries it.**
     *
     * The shot to look at is the *difference* between the first two bubbles and the third. The first
     * two were never sent to the agent -- each carries a `mentions` list, each renders its `@name` as
     * a link, and each says so underneath -- while the third is an ordinary turn whose disclosure
     * holds the wrapper the model actually received. If the held turns look like every other turn,
     * this feature is lying about what the agent knows.
     */
    id: "session-mentions-held",
    title: "Session - an @-mention held back from the agent",
    description:
      "Two messages addressed to a colleague rather than to the model, then the message that "
      + "flushes them. The held turns carry the 'waiting for a reply' note; the flushing turn shows "
      + "only what was typed, with the full input the model received behind its disclosure.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", mentionTranscriptSample());
      // Bea has to be nameable, or her mention renders as `departed` and the shot shows the wrong
      // state. Presence is the directory's own feed, so seeding it is what a live session does.
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "You" },
        { userId: "user-bea", name: "Bea" },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The two states a reader has to be able to tell apart from a resolvable one: a colleague who
     * has left this relay, and a mention minted on a **different** relay whose user ids mean nothing
     * here. Both fall back to the name recorded at the time and both stay clickable.
     */
    id: "session-mentions-unresolved",
    title: "Session - @-mentions this relay cannot resolve",
    description:
      "Three mentions in one message: one that resolves to a live name, one whose user has left "
      + "this relay, and one minted on another relay entirely. The last two are muted rather than "
      + "hidden - a name with no explanation reads as a bug, so the profile behind it is what says "
      + "which of the two it is.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", foreignMentionTranscriptSample());
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "You" },
        { userId: "user-bea", name: "Bea" },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The badge, which is the whole point of the feature.** A count on a chat row for a
     * conversation the reader is *not* looking at. Two rows so the cap is visible beside a plain
     * count: one owed a single answer, one past nine.
     *
     * Drawn from `mention.state`, filtered to this reader -- so a badge appearing on the wrong row,
     * or on every row, is a filter that is not being applied.
     */
    id: "chats-mention-badges",
    title: "Chats - unanswered @-mentions",
    description:
      "The sidebar with two chats the reader owes an answer in: one at 1, one past the cap at 9+. "
      + "Before the timestamp, so the eye reaches 'somebody needs you' before 'when it last moved', "
      + "and stated in the row's own label rather than in the numeral alone.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
      seedSession(store, claudeSession("session-staging", "C:/work/cadre", {
        machineId: "machine-studio", name: "Staging deploy",
      }));
      seedSession(store, claudeSession("session-transport", "C:/work/cadre", {
        machineId: "machine-studio", name: "Transport reconnect race",
      }));
      seedSession(store, claudeSession("session-quiet", "C:/work/cadre", {
        machineId: "machine-studio", name: "Nobody is waiting on this one",
      }));
      // One at the cap boundary and one below it, plus a session with somebody *else* owed an
      // answer -- which must draw nothing here, because the map is broadcast for the whole session.
      store.getState().applyEvent({
        type: "mention.state", sessionId: "session-staging", pending: { "gui-scenario": 1 },
      });
      store.getState().applyEvent({
        type: "mention.state", sessionId: "session-transport", pending: { "gui-scenario": 42 },
      });
      store.getState().applyEvent({
        type: "mention.state", sessionId: "session-quiet", pending: { "user-bea": 3 },
      });
      return renderComponent(store, controller, <ChatList onOpenSession={() => undefined} />);
    },
  },
  {
    /**
     * **The `@`-menu, open in the composer.**
     *
     * Typing `@` opens it; there is no button. The shot is the menu sitting *above* the field --
     * where there is room, and where every chat client puts it -- filtered by the letters typed so
     * far, with the first row highlighted so Enter has an obvious meaning.
     */
    id: "composer-mention-menu",
    title: "Composer - the @ menu, filtered as you type",
    description:
      "Typing `@` in the message box opens the list of people who can be named here, online first, "
      + "narrowing as more is typed. Enter or Tab takes the highlighted one; Escape dismisses it and "
      + "leaves the text alone. Enter does not send the message while it is open.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", mentionTranscriptSample());
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "You" },
        { userId: "user-bea", name: "Bea" },
      ]);
      return renderComponent(
        store,
        controller,
        <ScenarioTypeaheadMenu sessionId={sessionId} text="@b" />,
      );
    },
  },
  {
    /**
     * **The reader's own name in the list, labelled.**
     *
     * Its own shot because the filtered one above cannot carry it — `@b` narrows to Bea — and
     * because what the label marks is not cosmetic. Picking yourself makes a real mention, and the
     * daemon's answer to one is particular: `may_be_mentioned` authorises it, `is_held` withholds
     * the message from the agent until the next message names nobody, and `bump_pending` skips the
     * sender so no badge is minted. That is a note to yourself in the conversation, which is worth
     * offering and is *not* an ordinary message — so the row says `(You)` where every other row
     * says online or offline, and sorts first.
     */
    id: "composer-mention-you",
    title: "Composer - your own name in the @ menu",
    description:
      "The @ menu lists you as well as your colleagues, first and marked `(You)`. Naming yourself "
      + "writes a note into the conversation that the agent is not shown; it badges nobody, and the "
      + "next message that names no one carries it in.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", mentionTranscriptSample());
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "You" },
        { userId: "user-bea", name: "Bea" },
      ]);
      return renderComponent(
        store,
        controller,
        <ScenarioTypeaheadMenu sessionId={sessionId} text="@" />,
      );
    },
  },
  {
    /**
     * **The `/` menu, and the seam that is the whole feature.**
     *
     * Typing `/` at the start of the draft opens it; there is no button, and nothing opens inside a
     * path, which is what `src/foo` would otherwise cost. The shot is the two halves — CADRE's own
     * commands, which behave identically on claude, codex and gemini because CADRE implements them,
     * above the vendor's own under a heading naming whose they are.
     *
     * **Filtered to `/re` rather than shot wide open**, and that is a decision about what a
     * screenshot can carry rather than a limitation. The list scrolls past five rows — a vendor
     * advertises upwards of eighty commands — so an unfiltered shot is a picture of CADRE's half
     * with the heading below the fold, i.e. of everything except the point. Two letters put a
     * command from each side on screen with the boundary between them.
     */
    id: "composer-slash-menu",
    title: "Composer - the / menu, CADRE's commands above the vendor's",
    description:
      "Typing `/` at the start of a message opens the command list, narrowing as more is typed. "
      + "CADRE's own commands come first and behave the same on every vendor; the vendor's own "
      + "follow under a heading. Enter takes the highlighted one and does not send the message.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", mentionTranscriptSample());
      store.getState().setCommands(sessionId, SLASH_ADVERTISEMENT);
      return renderComponent(
        store,
        controller,
        <ScenarioTypeaheadMenu sessionId={sessionId} text="/re" />,
      );
    },
  },
  {
    /**
     * **Plugin prompts, each plugin under its own name**, between CADRE's commands and the
     * vendor's. They travel as `vendor` rows carrying `plugin` (spec 2026-10-16 "Plugin skills and
     * prompts"); a short advertisement so every section and its heading fit in one shot.
     */
    id: "composer-slash-menu-plugin-prompts",
    title: "Composer - plugin prompts in the / menu",
    description:
      "A plugin's prompts are listed as `/<plugin>:<name>` under the plugin's name, after CADRE's "
      + "own commands and before the agent's. Choosing one and finishing the line sends the "
      + "plugin's full request with your words in it.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", mentionTranscriptSample());
      const prompt = (name: string, description: string, id: string, plugin: string): SlashCommand => ({
        name, source: "vendor", description, argumentHint: "<what to draw>", plugin: { id, name: plugin },
      });
      store.getState().setCommands(sessionId, [
        { name: "goal", source: "cadre" },
        prompt("asset-studio:sprite", "Generate a 2D game sprite with Asset Studio.", "cadre.asset-studio", "2D Asset Studio"),
        prompt("asset-studio:tileset", "Generate a seamless tileset.", "cadre.asset-studio", "2D Asset Studio"),
        { name: "github:triage", source: "vendor", description: "Triage this branch's pull request.", plugin: { id: "cadre.github", name: "GitHub" } },
        { name: "compact", source: "vendor", description: "Clear history but keep a summary" },
      ]);
      return renderComponent(
        store,
        controller,
        <ScenarioTypeaheadMenu sessionId={sessionId} text="/" />,
      );
    },
  },
  {
    /**
     * **A command the vendor cannot run, shown and greyed rather than left out.**
     *
     * The session is Codex, where `can_set_model` is not registered, so the daemon advertises
     * `/model` carrying `vendorLacksCapability`. Its own shot because it is the one thing the
     * filtered list above cannot also show, and because it is the design's answer to a question a
     * missing row answers badly: a reader has to be able to learn that the command exists and why
     * it is not offered here, rather than concluding CADRE has no such thing.
     */
    id: "composer-slash-menu-refused",
    title: "Composer - a command this vendor cannot run",
    description:
      "CADRE implements /model for every vendor, but only Claude can change model without "
      + "restarting the agent. On the others the row is shown with the reason rather than hidden, "
      + "so the command is discoverable even where it is unavailable.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(
        store,
        "session-codex",
        mentionTranscriptSample(),
        { vendor: "codex" },
      );
      store.getState().setCommands(sessionId, SLASH_ADVERTISEMENT.map((command) =>
        command.name === "model"
          ? { ...command, refusal: "vendorLacksCapability" as const }
          : command));
      return renderComponent(
        store,
        controller,
        <ScenarioTypeaheadMenu sessionId={sessionId} text="/mo" />,
      );
    },
  },
  {
    /**
     * **The argument stage.** The name is complete and a space typed, so the menu offers what may
     * follow it — here `/goal`'s three status words — and Enter completes the word rather than
     * sending. Free text after the name closes it; this is the one shape where it stays open.
     */
    id: "composer-slash-menu-argument",
    title: "Composer - completing a command's argument",
    description:
      "Once a command's name is complete, the menu offers its arguments: pause, resume and clear "
      + "for /goal; intervals and the same three for /loop; the machine's models for /model. "
      + "Free text closes it, so the prompt after /loop 5m is never typed under a menu.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", mentionTranscriptSample());
      store.getState().setCommands(sessionId, SLASH_ADVERTISEMENT);
      return renderComponent(
        store,
        controller,
        <ScenarioTypeaheadMenu sessionId={sessionId} text="/goal " />,
      );
    },
  },
  {
    /**
     * **The menu in a new-chat draft**, which had none: the draft is a plain textarea, and before
     * this it answered `/` with nothing at all. The list is the daemon's answer to `commands.list`
     * for the draft's machine, vendor and folder — the same advertisement a session there gets —
     * with the three surfaces greyed, because a session that does not exist yet has nothing to
     * diff, review or list.
     */
    id: "draft-slash-menu",
    title: "New chat - the / menu before a session exists",
    description:
      "A draft asks the machine what it offers for the chosen vendor and folder and shows the same "
      + "list a session would. /model changes the draft's model; /goal and /loop ride the spawn and "
      + "run once the session exists; /diff, /review and /mcp are greyed - nothing exists to open yet.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      seedDraft(store, { path: SIDEBAR_PROJECT.path, vendor: "claude", model: "default" });
      answerCommandsList(mock, SLASH_ADVERTISEMENT);
      return renderComponent(
        store,
        controller,
        <ScenarioTypeaheadMenu text="/">
          <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />
        </ScenarioTypeaheadMenu>,
      );
    },
  },
  {
    id: "draft-plan-review",
    title: "New chat — one-message plan review",
    description: "A tool-free plan is reviewed before this draft can spawn. Only Approve starts work.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedEnhancementMachine(store);
      seedDraft(store, { path: SIDEBAR_PROJECT.path, vendor: "claude", model: "default", text: "Fix the parser and add regression coverage.", permissionMode: "plan", runIn: "project" });
      return renderComponent(store, { ...controller, enhancePrompt: scenarioEnhancePrompt(500) }, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "session-plan-review",
    title: "Chat — one-message plan review",
    description: "Claude assists a Codex working chat; the native permission mode is preserved.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedEnhancementMachine(store);
      seedSession(store, claudeSession("session-plan-review", SIDEBAR_PROJECT.path, { machineId: SIDEBAR_PROJECT.machineId, vendor: "codex", model: "gpt-5.6-luna", status: "running" }), { active: true });
      return renderComponent(store, { ...controller, enhancePrompt: scenarioEnhancePrompt(500) }, <SessionPanel sessionId="session-plan-review" kind="chat" onOpenView={() => {}} />);
    },
  },
  {
    /**
     * **Enhance prompt in the new-chat composer (#1001)**, beside Send, where #114's reference puts it.
     * The draft is the one from #114. Its stand-in answers after a second, so a spec can see the busy
     * state and cancel it.
     */
    id: "draft-enhance-prompt",
    title: "New chat - Enhance prompt offered",
    description:
      "The machine has prompt enhancement on (Claude Sonnet), so the composer offers the sparkle "
      + "beside Send. Pressing it rewrites the draft on that machine and puts the result here for review.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedEnhancementMachine(store);
      seedDraft(store, { path: SIDEBAR_PROJECT.path, vendor: "claude", model: "default", text: ENHANCE_DRAFT });
      return renderComponent(
        store,
        { ...controller, readPromptEnhancement: async () => ENHANCEMENT_ON, enhancePrompt: scenarioEnhancePrompt(1200) },
        <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />,
      );
    },
  },
  {
    /**
     * **After an enhancement**: the rewrite is in the field for review, nothing was sent, and the undo
     * button beside the sparkle restores the draft above.
     */
    id: "draft-enhance-prompt-after",
    title: "New chat - after Enhance prompt",
    description:
      "The rewritten prompt replaces the draft for review. It was not sent; the undo button restores "
      + "the original in one click.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedEnhancementMachine(store);
      seedDraft(store, { path: SIDEBAR_PROJECT.path, vendor: "claude", model: "default", text: ENHANCE_DRAFT });
      return renderComponent(
        store,
        { ...controller, readPromptEnhancement: async () => ENHANCEMENT_ON, enhancePrompt: scenarioEnhancePrompt(50) },
        <ScenarioAutoEnhance>
          <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />
        </ScenarioAutoEnhance>,
      );
    },
  },
  {
    /**
     * **The card, open on the name that opened it.**
     *
     * The shot is the anchoring: five facts beside the mention rather than a column taken over or a
     * window covered. It replaced an editor pane that only the transcript could open -- every other
     * surface naming a person (the machine's people list, inside a modal; a 14px presence avatar)
     * has no editor area to open into.
     */
    id: "user-card-open",
    title: "User card - anchored to the name that opened it",
    description:
      "Clicking an @-mention, a speaker heading, a presence avatar or a person in a machine's people "
      + "list opens this same card, anchored to whatever was clicked.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", mentionTranscriptSample());
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "You" },
        { userId: "user-bea", name: "Bea" },
      ]);
      return renderComponent(store, controller, <ScenarioOpenUserCard sessionId={sessionId} />);
    },
  },
  {
    /**
     * The profile behind a mention, for a person this relay knows nothing about.
     *
     * The sentence in the middle is the reason this pane exists: a `userId` belongs to the relay
     * that minted it, so an unresolvable one is the *expected* outcome for a mention made elsewhere
     * rather than an error, and rendering a blank profile would read as a failure.
     */
    id: "user-profile-foreign",
    title: "Profile - somebody from another relay",
    description:
      "What clicking an @-mention opens when the id was minted on a different relay: the name it "
      + "was mentioned under, the id, and a plain statement that this person is not in this relay.",
    render() {
      const { store, controller } = createScenarioContext();
      return renderComponent(
        store,
        controller,
        <UserProfile userId="user-elsewhere" fallbackName="Someone Else" />,
      );
    },
  },
  {
    id: "session-transcript",
    title: "Session Transcript",
    description: "A running Claude session with transcript and composer.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-transcript-turn-lock",
    title: "Session Transcript - turn-lock experiment on",
    description:
      "The same running session with Settings › Experiments › Turn lock switched on (#752): the "
      + "keyboard row above the composer, free, offering Take the keyboard.",
    render() {
      const { store, controller } = createScenarioContext();
      store.setState({ turnLockExperiment: true });
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **Every surface a file path reaches a reader through**, and every word that must *not* become
     * a link. What to look at:
     *
     * - the `Read(...)` and `Edit(...)` arguments, underlined — and the tool's *name* beside them
     *   still folding the call, which is why the two are separate controls;
     * - the **confirmed** paths underlined — `packages/client/src/sample.ts` in a code span, bare,
     *   in grep output, and with a `:889` carried along — because the fixture filesystem below holds
     *   each of them;
     * - the **unconfirmed** ones as plain text, which is the owner's bug and the point of this
     *   shot: `/auth/verify` and `/work/cadre/.claude/worktrees/gone` look like paths, are written
     *   like paths, and are not files on this machine, so nothing about them invites a press;
     * - the `C:/Temp/...` pair, which *are* fixture files and so carry the `↗` that says they are
     *   outside this project — the session's cwd is `C:/work/cadre`;
     * - and the ones the grammar itself keeps plain: `relay.example.com`, `read/write`, `design`.
     */
    id: "session-file-links",
    title: "Session - file paths as links",
    description:
      "Paths named in tool calls, prose, and tool output. Only the ones this machine actually has "
      + "are underlined; an API route and a deleted worktree stay plain text; a real file outside "
      + "the project opens and is marked; a hostname, an 'and/or' and a bare word stay plain text.",
    render() {
      const { store, controller } = createScenarioContext();
      /*
        The filesystem is what decides the underline now, so this scenario has to *have* one — the
        same reason the chat-image scenarios install theirs. Two real files inside the project, one
        outside it, and deliberately nothing at the paths the transcript names as fake.
      */
      installMemoryFileSystem({
        "C:/work/cadre/packages/client/src/sample.ts": "export const sample = 1;\n",
        "C:/work/cadre/packages/client/src/workbench/services.ts": "export function openFileEditor() {}\n",
        "C:/Temp/cadre-scratch/report.md": "# Scratch\n",
      });
      const sessionId = seedActiveTranscript(store, "session-claude", filePathTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The same conversation under the dark tokens.
     *
     * The distinction this shot exists to prove is carried by **weight and colour** rather than by
     * shape — an underline on the confirmed paths and nothing on the rest — so it has to hold up
     * against the agent's filled bubble as well as the page, which is the one place a theme change
     * could quietly erase it.
     */
    id: "session-file-links-dark",
    title: "Session - file paths as links (dark)",
    description:
      "The same transcript under the dark tokens: the confirmed paths still read as underlined and "
      + "the unconfirmed ones still read as prose, against both the page and the agent's bubble.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      installMemoryFileSystem({
        "C:/work/cadre/packages/client/src/sample.ts": "export const sample = 1;\n",
        "C:/work/cadre/packages/client/src/workbench/services.ts": "export function openFileEditor() {}\n",
        "C:/Temp/cadre-scratch/report.md": "# Scratch\n",
      });
      const sessionId = seedActiveTranscript(store, "session-claude", filePathTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **A Chinese reply on a Windows machine** (#1374, #1375, #1378). What to look at:
     *
     * - the address in the first line is bold and underlined **up to the slash** and no further -
     *   the `**`, the full-width comma and the words after it are prose again;
     * - the image is drawn: it is referenced as `C:\work\cadre\.tools\…`, and the `\.` used to be
     *   read as an escaped dot, so the app looked for `cadre.tools` and said it could not find it;
     * - `games\rust-town\art\walk_loop.gif` and `games/rust-town/README.md` are underlined although
     *   the sentence puts Chinese right against both ends of them;
     * - the last image really is missing, and its tile names the full path it was looked for at.
     */
    id: "session-cjk-links",
    title: "Session - links in a Chinese reply on Windows",
    description:
      "A bold address followed by Chinese, an image referenced by a Windows path with a dot-folder, "
      + "and file paths written against Chinese text: each link ends where the address or path ends.",
    render() {
      const { store, controller } = createScenarioContext();
      installCjkLinkFileSystem();
      const sessionId = seedActiveTranscript(store, "session-claude", cjkLinkTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The file toolbar (#1378, #1379, #1386).** Hover a path in the reply and a small
     * toolbar offers Open in Cadre, Show in folder, Open with default app and Copy path. The
     * scenario pretends to be the desktop app (`setNativeShellForScenarios`) on the session's own
     * machine, so the two native buttons are live; the mock daemon refuses to *open* the `.bat`
     * until the "Run it?" dialog is answered. `screenshots.spec.ts` hovers the link and the tile.
     */
    id: "session-file-actions",
    title: "Session - file toolbar on a link and tab action on an image",
    description:
      "Hovering a file path shows Open in Cadre, Show in folder, Open with default app and "
      + "Copy path. Hovering the image shows Open in new tab.",
    render() {
      const { store, controller } = createScenarioContext();
      installFileActionsFileSystem();
      setNativeShellForScenarios(true);
      const sessionId = seedActiveTranscript(store, "session-claude", fileActionsTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /** The same toolbar for a session on another machine: the native pair is drawn grey, with why. */
    id: "session-file-actions-remote",
    title: "Session - the file toolbar for a file on another machine",
    description:
      "The same reply on Travel Laptop, viewed from Studio Workstation: Show in folder and Open with default app "
      + "are greyed out, and their tooltip says the file opens on that machine, not here.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      installFileActionsFileSystem();
      setNativeShellForScenarios(true);
      const sessionId = seedActiveTranscript(store, "session-claude", fileActionsTranscriptSample(), {
        machineId: "machine-laptop",
      });
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /** The same reply under the dark tokens, where the underline is the only thing marking a link. */
    id: "session-cjk-links-dark",
    title: "Session - links in a Chinese reply on Windows (dark)",
    description: "The Chinese reply above under the dark tokens.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      installCjkLinkFileSystem();
      const sessionId = seedActiveTranscript(store, "session-claude", cjkLinkTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The round chrome, at rest.** Three rounds, none of them running, so every one is folded to
     * its answer plus a header saying how long it took. What to look at:
     *
     * - the margin down both sides, and the two speakers sharing one column - the agent bare, the
     *   human's turn still hugging its content on the right;
     * - the sticky header on each round, and the fact that the second round's six tool calls and its
     *   failure are one line rather than twenty;
     * - the dot rail on the left, with the failed round's dot in `destructive`;
     * - the third round, which ended on a tool call and so shows its summary **alone** - there is no
     *   answer to show, and inventing one would be the worse lie.
     */
    id: "session-rounds",
    title: "Session - rounds at rest",
    description:
      "Three finished rounds. Each folds its work behind one sticky header saying how long it took, "
      + "so the transcript reads as question and answer; the second round hides six tool calls and a "
      + "failure, and the third has no answer to show at all.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", roundsTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The same transcript with the newest round **running**, which inverts the default: its work is
     * expanded, its header counts up rather than reporting a span, and its dot pulses. The earlier
     * rounds stay folded, so the two states sit side by side in one shot.
     */
    id: "session-rounds-running",
    title: "Session - a round still running",
    description:
      "The newest round is live, so its tool calls are on screen and its header says how long it has "
      + "been going. The finished rounds above it stay folded - the two defaults in one shot.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      /*
        What makes the last round live: `sessionActivity` scans **backwards** for a `state_update`
        and gives up the moment it reaches a `user_message`, so the edge has to sit *after* the last
        prompt. Inserted before the closing `tool_call` rather than appended, so that call is inside
        the announced turn and the activity line can name what is running - which is also what a real
        session's ordering looks like.

        One array rather than a second `seedTranscript`: that helper numbers from zero every time, so
        a second call against one session collides on every seq and the store keeps whichever landed
        first.
      */
      events.splice(events.length - 1, 0, {
        kind: "state_update",
        data: { state: "running" },
        ts: new Date(Date.UTC(2026, 7, 31, 9, 11, 2)).toISOString(),
      });
      const sessionId = seedActiveTranscript(store, "session-claude", events);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The send queue above the composer, mid-turn, with one person's message and one plugin's.
     *
     * Two authors rather than one deliberately: a single-author queue is the common case but the
     * multi-author one is what the strip's layout has to survive — two names of different lengths,
     * a remove control on one row and not the other, and the reader's own entry not being first.
     * The turn is running for the same reason `session-rounds-running` makes it run: the send
     * control's wording depends on it, and a queue on an idle session says "Send now" instead.
     *
     * **The second entry is a plugin's**, which is the case #1110 fixed and the reason this scenario
     * carries an origin at all: a queued plugin message used to be drawn under the person's name for
     * as long as the session stayed busy, and for a plugin's send that wait is the ordinary case
     * rather than a race. Its row is here so the attribution is visible in the rendered strip rather
     * than only in a unit test.
     */
    id: "session-queued-messages",
    title: "Session - messages queued mid-turn",
    description:
      "A person and a plugin have each sent while the agent is working. Their messages wait above "
      + "the composer, attributed, with a remove control on the reader's own and a Stop-and-send "
      + "for the batch.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      events.splice(events.length - 1, 0, {
        kind: "state_update",
        data: { state: "running" },
        ts: new Date(Date.UTC(2026, 7, 31, 9, 11, 2)).toISOString(),
      });
      const sessionId = seedActiveTranscript(store, "session-claude", events);
      store.getState().setQueue(sessionId, [
        {
          id: "q-1",
          userId: "u-2",
          name: "Bob",
          text: "don't touch the schema while you're in there",
          at: new Date(Date.UTC(2026, 7, 31, 9, 11, 20)).toISOString(),
        },
        {
          id: "q-2",
          userId: store.getState().userId,
          name: "Ann",
          text: "also check the Windows path handling",
          at: new Date(Date.UTC(2026, 7, 31, 9, 11, 34)).toISOString(),
          // A plugin's message, waiting like any other. The stamp is the sending client's claim —
          // `SessionInput.pluginOrigin` — which is why it is drawn as "reported by".
          pluginOrigin: { pluginId: "cadre.asset-studio", name: "Asset Studio" },
        },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * #1443: steering a running turn. The agent can steer (`canSteer`), so the reader's own waiting
     * message offers 立即引导, and one the agent already holds unread is labelled and offers
     * 等这一轮结束再发. An earlier steer the agent read sits inside the running round as a 引导 row,
     * between the tool calls it fell between, rather than opening a round of its own.
     */
    id: "session-steer-mid-turn",
    title: "Session - steering a running turn",
    description:
      "One message is steering the running turn and waits to be read; another waits for the turn's "
      + "end and can be steered now. A steer the agent already read is shown where it landed.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      events.splice(events.length - 1, 0, {
        kind: "user_message",
        data: { userId: store.getState().userId, name: "Ann", text: "改成只看 Source 目录", steer: true },
        ts: new Date(Date.UTC(2026, 7, 31, 9, 11, 0)).toISOString(),
      }, {
        kind: "state_update",
        data: { state: "running" },
        ts: new Date(Date.UTC(2026, 7, 31, 9, 11, 2)).toISOString(),
      });
      const sessionId = seedActiveTranscript(store, "session-claude", events);
      store.getState().setSteerable(sessionId, true);
      store.getState().setQueue(sessionId, [
        {
          id: "q-1",
          userId: store.getState().userId,
          name: "Ann",
          text: "skip the Docs folder too",
          at: new Date(Date.UTC(2026, 7, 31, 9, 11, 20)).toISOString(),
          steering: true,
        },
        {
          id: "q-2",
          userId: store.getState().userId,
          name: "Ann",
          text: "then write a short summary",
          at: new Date(Date.UTC(2026, 7, 31, 9, 11, 34)).toISOString(),
        },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * #1383: a conversation that fills most of the model's context suggests starting a new one.
     *
     * Driven by the session's own `usage_update`, the reading both engines now report after every
     * turn — here 72% of a 1M window, past the 60% threshold. The hint sits above the composer with
     * the one action that answers it and a dismiss.
     */
    id: "session-long-conversation",
    title: "Session - long conversation, suggest a new chat",
    description:
      "The conversation fills 72% of the model's context. A hint above the composer says that early "
      + "instructions (like the reply language) are followed less reliably now, and offers a new chat "
      + "in the same folder.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      events.push({ kind: "usage_update", data: { used: 720_000, size: 1_000_000 } });
      const sessionId = seedActiveTranscript(store, "session-claude", events);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The MCP plug in the composer, on a session whose roster has something wrong in it.
     *
     * Mixed on purpose: a roster of three connected servers reads the same as one with none of them
     * failing, and the plug's accessible label preserves that status without adding another box. So one
     * of CADRE's own servers is up, one of the machine's is down with the vendor's message, and a
     * third is still starting — every count the line can carry, on one line. The roster sits at the
     * *front* of the transcript, where claude's init frame puts it, so the fold has to reach past
     * every later event to find it.
     */
    id: "session-mcp-strip",
    title: "Session - MCP plug in the composer",
    description:
      "An icon-only plug beside Attach; its label says how many MCP servers are connected, failed, "
      + "or starting. Clicking it opens the MCP column in the right group.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      events.unshift({ kind: "mcp_status", data: MCP_ROSTER_SAMPLE });
      const sessionId = seedActiveTranscript(store, "session-claude", events);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The MCP column's body, alone, over the same roster — the read-only list the strip opens.
     *
     * Rendered as a bare component rather than inside the workbench, for the reason every other
     * pane-body scenario is: the column is a portal into a VS Code editor, and what there is to
     * look at is the list, not the tab chrome around it.
     */
    id: "mcp-panel",
    title: "MCP column - the active session's servers",
    description:
      "Every MCP server the active session has, problems first: status, where it was declared "
      + "(this session or the machine's own config), tool count, and the vendor's error verbatim.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      events.unshift({ kind: "mcp_status", data: MCP_ROSTER_SAMPLE });
      seedActiveTranscript(store, "session-claude", events);
      return renderPane(store, controller, <McpPanel />);
    },
  },
  {
    /** The column's other two sentences: a session nobody has described, and no session at all. */
    id: "mcp-panel-unreported",
    title: "MCP column - a session that has not reported",
    description:
      "A PTY-mode or mirrored session says nothing about MCP, and the column says so rather than "
      + "showing an empty list that would mean \"none\".",
    render() {
      const { store, controller } = createScenarioContext();
      seedActiveTranscript(store, "session-claude", roundsTranscriptSample());
      return renderPane(store, controller, <McpPanel />);
    },
  },
  {
    /**
     * Six rounds of several paragraphs each — a transcript **taller than the pane**, which is the
     * only shape a sticky header can be tested against. See `tallRoundsTranscriptSample`.
     *
     * Its own scenario rather than a longer version of `session-rounds`: that shot is about how the
     * chrome reads, and burying it under six screens of filler prose would cost the thing it is for.
     */
    id: "session-rounds-tall",
    title: "Session - more rounds than fit",
    description:
      "Six rounds of several paragraphs each, so the pane actually scrolls. This is the fixture the "
      + "sticky-header and scroll-spy assertions run against - a header that never leaves the "
      + "viewport cannot fail the test it exists for.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", tallRoundsTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **A conversation the transcript's window has to hold back**, so the rail indexes rounds that
     * are not mounted. See `windowedRoundsTranscriptSample`.
     *
     * The rail exists to reach a round that is not on screen, and `WINDOW_STEP` is 120 messages, so
     * every other scenario in this file is one where pressing a dot never has to mount anything.
     * This is the fixture `round-jump.spec.ts` uses.
     */
    id: "session-rounds-windowed",
    title: "Session - more rounds than the window holds",
    description:
      "Ninety finished rounds, so the pane mounts only the newest stretch of them. The rail indexes "
      + "the whole conversation - pressing an early dot mounts that round back before scrolling to it.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", windowedRoundsTranscriptSample());
      installStreamHook(store, sessionId);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-fixed-gutters",
    title: "Session - fixed gutters across empty, short and long conversations",
    description: "Switch between conversations without changing the transcript or composer column.",
    render() {
      const { store, controller } = createScenarioContext();
      const ids = ["empty", "short", "long"].map((kind) => seedActiveTranscript(store, `gutter-${kind}`,
        kind === "empty" ? [] : [
          { kind: "user_message", data: { text: "Check the column edges." } },
          { kind: "assistant_text", data: { text: kind === "short" ? "A short answer." :
            Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}: a longer answer with the same column edges.`).join("\n\n") } },
          { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
        ]));
      function Switcher() {
        const [selected, select] = useState(0);
        return <div className="flex h-full min-h-0 flex-col">
          <div className="flex shrink-0 gap-2">
            {ids.map((id, index) => <button key={id} onClick={() => select(index)}>{id}</button>)}
          </div>
          <SessionPanel key={ids[selected]} sessionId={ids[selected]!} />
        </div>;
      }
      return renderComponent(store, controller, <Switcher />);
    },
  },
  {
    id: "session-cache-handoff",
    title: "Session - cached transcript replaced by indexed history",
    description: "The same answer remains in place while its cached copy gives way to the round index.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", []);
      const ts = "2026-10-01T10:00:00.000Z";
      const text = Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}: the cached answer and the indexed answer have the same content.`).join("\n\n");
      const prompt = { seq: 500, ts, event: { kind: "user_message" as const, data: { text: "Keep this answer in place." } } };
      const response = { seq: 600, ts, event: { kind: "assistant_text" as const, data: { text } } };
      const end = { seq: 700, ts, event: { kind: "state_update" as const, data: { state: "idle", stopReason: "end_turn" } } };
      const cached: SessionEventMsg[] = [prompt, response, end].map((entry, seq) => ({ ...entry, seq, type: "session.event" as const, sessionId }));
      // Replay includes a harness notice after the answer; indexed history omits that row.
      cached.push({ type: "session.event", sessionId, seq: 3, ts,
        event: { kind: "status", data: { phase: "informational", detail: "Goal paused" } } } as SessionEventMsg);
      const rounds: SessionRoundSummaryMsg[] = [{ id: "cached-round", head: prompt, prompt, response, tail: end,
        startedAt: ts, endedAt: ts, complete: true, outcome: "done", toolCalls: 0, truncated: false }];
      const indexReady = new Promise<void>((resolve) => { window.__cadreLoadRoundIndex = resolve; });
      const historyDelay = new URLSearchParams(window.location.search).get("historyDelay");
      const coldOpen = new URLSearchParams(window.location.search).get("coldOpen") === "true";
      const recentFirst = new URLSearchParams(window.location.search).get("recentFirst") === "true";
      if (coldOpen) for (const event of cached.filter((entry) => entry.event.kind !== "status")) store.getState().applyEvent(event);
      if (historyDelay !== null) setTimeout(() => window.__cadreLoadRoundIndex?.(), Number(historyDelay));
      const indexedController: Controller = { ...controller,
        async readCachedTranscript() { return cached; },
        async readCachedTranscriptView() { return coldOpen ? undefined : { takenAt: Date.now(), events: cached, rounds }; },
        async readSessionRounds(_sessionId, _roundId, cursor) {
          if (recentFirst && cursor === "recent:") {
            return { type: "session.rounds.result", machineId: "machine-local", requestId: "recent-index", sessionId,
              count: 2, rounds: [{ ...rounds[0]!, id: "indexed-round" }], events: [], hasMore: true, cursor: "recent:1:fixture" };
          }
          await indexReady;
          return { type: "session.rounds.result", machineId: "machine-local", requestId: "index", sessionId,
            count: recentFirst ? 2 : 1,
            rounds: recentFirst
              ? [{
                ...rounds[0]!, id: "older-round", response: undefined,
                head: { ...prompt, seq: 100, event: { kind: "user_message", data: { text: "Older prompt" } } },
                prompt: { ...prompt, seq: 100, event: { kind: "user_message", data: { text: "Older prompt" } } },
                tail: { ...end, seq: 200 },
              }]
              : rounds.map((round) => ({ ...round, id: "indexed-round" })),
            events: [], hasMore: false };
        },
      };
      return renderComponent(store, indexedController, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-rounds-lazy",
    title: "Session - indexed rounds with a huge conversation",
    description: "Forty rounds indexed independently of a replay containing only the newest tool work.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        { kind: "tool_call", data: { toolCallId: "tail", name: "Read", input: { file_path: "/repo/large.txt" } } },
        { kind: "tool_result", data: { toolCallId: "tail", output: "replay tail" } },
        { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
      ]);
      const ts = "2026-10-01T10:00:00.000Z";
      const rounds: SessionRoundSummaryMsg[] = Array.from({ length: 40 }, (_, index) => {
        const prompt = { seq: index * 10_000, ts, event: { kind: "user_message" as const, data: { text: `Indexed prompt ${index + 1}` } } };
        return { id: `indexed-${index}`, head: prompt, prompt, tail: {seq: index * 10_000 + 9001, ts, event: {kind: "status", data: {phase: "task_complete"}}},
          response: { seq: index * 10_000 + 9000, ts, event: { kind: "assistant_text", data: { text: `Final answer ${index + 1}\n\n` + "The session history is available for review. ".repeat(12) } } },
          notices: index === 0 ? [{ seq: 5000, ts, event: { kind: "status", data: {phase: "compact_summary", detail: "## Session summary\n\n**Earlier context** stays visible."} } }] : undefined,
          startedAt: ts, endedAt: ts, complete: true, outcome: "done", toolCalls: index === 0 ? 2000 : 1, truncated: false };
      });
      const reads: { roundId?: string; cursor?: string }[] = [];
      Object.assign(window, { __cadreRoundReads: reads });
      const indexReady = new URLSearchParams(window.location.search).has("deferHistory")
        ? new Promise<void>((resolve) => { window.__cadreLoadRoundIndex = resolve; })
        : Promise.resolve();
      const detailsReady = new URLSearchParams(window.location.search).has("deferDetails")
        ? new Promise<void>((resolve) => { window.__cadreLoadRoundDetails = resolve; })
        : Promise.resolve();
      const indexedController: Controller = { ...controller,
        async readSessionRounds(_session, roundId, cursor) {
          reads.push({ roundId, cursor });
          if (roundId === undefined) {
            await indexReady;
            // This fixture models a daemon serving the original chronological index.
            if (cursor === "recent:") throw new Error("invalid round index cursor");
            const start = cursor === undefined ? 0 : Number(cursor);
            return { type: "session.rounds.result", machineId: "machine-local", requestId: "index", sessionId,
              count: 40, rounds: rounds.slice(start, start + 32), events: [], hasMore: start + 32 < 40,
              cursor: start + 32 < 40 ? String(start + 32) : undefined };
          }
          const position = Number(roundId.slice("indexed-".length));
          const first = cursor === "forward:";
          if (!first) await detailsReady;
          const seq = position * 10_000 + (first ? 4000 : 8000);
          return { type: "session.rounds.result", machineId: "machine-local", requestId: "details", sessionId, roundId,
            count: 40, rounds: [], events: [
              { seq, ts, event: { kind: "tool_call", data: { toolCallId: `lazy-${seq}`, name: "Read", input: { file_path: first ? "/repo/earlier-work.ts" : "/repo/newer-work.ts" } } } },
              { seq: seq + 1, ts, event: { kind: "tool_result", data: { toolCallId: `lazy-${seq}`, output: "Lazy tool payload" } } },
            ], hasMore: first, cursor: first ? "forward:8000" : undefined };
        },
      };
      return renderComponent(store, indexedController, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The same long conversation with its newest round **live**: a prompt, a call, a result and a
     * streamed paragraph with no lifecycle edge after it, which is what a mirrored session looks
     * like mid-turn.
     *
     * The shape the "clicking the last dot leaves the bottom blank" report came in on. The anchor is
     * hardest here - there is nothing below the newest round and the round is still growing - so
     * this is the fixture for both the jump and the follow-the-tail assertions.
     */
    id: "session-rounds-windowed-live",
    title: "Session - the newest round of a long conversation, still running",
    description:
      "Ninety finished rounds and a live one at the end, in a conversation long enough that the "
      + "pane is holding the rest back. Pressing the last dot has to land at the live end of the "
      + "conversation rather than in the empty space below it.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", windowedRoundsTranscriptSample(true));
      installStreamHook(store, sessionId);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The word at the end of each round header.** Three rounds, identical but for the lifecycle
     * edge that closes them, each containing a failed tool call. What to look at:
     *
     * - three different verdicts — `done`, `cancelled`, `failed` — over three identical bodies, which
     *   is only possible because the header reads the wire rather than the calls;
     * - the first round saying `done` **with a failed step in it**, which is the case the old header
     *   got wrong on every long round;
     * - one red dot, on the round that actually broke, in the header and in the nav rail.
     */
    id: "session-round-outcomes",
    title: "Session - how each round ended",
    description:
      "Three rounds that each contain a failed tool call and end differently: done, cancelled, "
      + "failed. The header takes the word from the session's lifecycle edge, so a round that "
      + "recovered from a failed step reads as done rather than as a failure.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", roundOutcomesTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-round-expanded",
    title: "Session - a round opened, and the header staying put",
    description:
      "The failed round's work opened, with the pane scrolled past its prompt. Five tool calls read "
      + "as two grouped rows, split where the agent spoke between the bursts - and the header saying "
      + "how long the round took is still at the top of the pane rather than scrolled away with it.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", roundsTranscriptSample());
      return renderComponent(store, controller, <ScenarioExpandedRound sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The banner that is no longer there.** Every chat session used to open with four lines about
     * the Preview pty gate above its transcript; the shot to look at here is the *absence* of that,
     * and the small `CHAT` mark at the right-hand end of the title row that replaced it.
     */
    id: "session-mode-badge",
    title: "Session - the interface mode, folded away",
    description:
      "The mode badge closed, where a four-line paragraph about the Preview terminal gate used to "
      + "sit across the top of every conversation. Same weight as the `this machine` mark on a "
      + "machine row - one word, 9px, no vertical padding, so the title row's height is unchanged.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * ...and the same badge opened, which is the assertion that the paragraph was moved rather than
     * deleted: the mode's name, what the mode is, and every clause of the gate sentence, one click
     * from a control that is a real button rather than a hover target.
     */
    id: "session-mode-badge-open",
    title: "Session - the interface mode, opened",
    description:
      "One click in: the mode's name, what a chat binding is, and - under its own heading - the "
      + "whole of the Preview gate paragraph that used to be a standing banner.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <ScenarioOpenModeBadge sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The distinction the move had to keep.** `terminalAvailability` resolves `cli-missing` before
     * it ever consults the gate, so this machine is told about its own missing CLI - with the
     * daemon's own resolution failure verbatim - and is told nothing about a Preview decision that
     * is not its problem. A reader who has simply never installed Claude Code hunting `node-pty` or
     * waiting for a gate to lift is the failure this shot exists to catch.
     */
    id: "session-mode-badge-cli-missing",
    title: "Session - the mode explained by a machine that cannot run the CLI",
    description:
      "The same badge on a machine whose daemon found no usable claude executable. \"Why this one\" "
      + "names the CLI and quotes the daemon; the Preview gate is not mentioned, because it is not "
      + "the reason here.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      seedMachines(store, [{
        machineId: "machine-studio",
        name: "Studio Workstation",
        online: true,
        lastSeenAt: "2026-06-15T09:00:00.000Z",
        pathStyle: "windows",
        // No `claude` in `capabilities` is what makes this `cli-missing` rather than a missing PTY
        // adapter: the daemon could not resolve the executable at all, and said why.
        capabilities: ["codex"],
        adapters: [{ vendor: "codex", mode: "sdk" }],
        unavailable: [{
          vendor: "claude",
          reason: "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code, or set CADRE_CLAUDE_PATH.",
        }],
      }]);
      return renderComponent(store, controller, <ScenarioOpenModeBadge sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The panel is wider than the pane**, which is the case a split editor hands this surface
     * every day and the one an independent review flagged: the disclosure is 20rem and opens
     * leftward from a badge at the right-hand edge, so a 17rem pane has nowhere to put it.
     *
     * The claim under test is that it *spills* rather than being clipped - a paragraph cut off by an
     * ancestor's `overflow: hidden` is information that became unreachable, which is the one thing
     * this whole change is not allowed to do.
     */
    id: "session-mode-badge-narrow",
    title: "Session - the mode badge in a pane narrower than its panel",
    description:
      "The disclosure opened in a 17rem pane. It is anchored to the badge at the right edge and is "
      + "wider than the pane, so it hangs off the left - readable in full, rather than clipped.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      return renderComponent(
        store,
        controller,
        <ScenarioOpenModeBadge sessionId={sessionId} width="17rem" />,
      );
    },
  },
  {
    /**
     * The overflow case, because a badge beside a title is only small until somebody names a session
     * in a sentence. The input is `flex-1 min-w-0` and the badge is `shrink-0`, so the *name* is what
     * gives way - the badge must still be on the row, at its right-hand end, at its own size.
     */
    id: "session-mode-badge-long-title",
    title: "Session - the mode badge beside a title that will not fit",
    description:
      "A session named far past the width of the row. The name truncates and the badge holds its "
      + "place and its size, rather than being pushed off the end or wrapping the header onto two lines.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", {
          machineId: "machine-studio",
          name: "Investigate why the archive epoch rotates twice on a relay reconnect, work out whether the chunk index or the key grant is the one lying about it, and land the fix with a test that fails without it",
        }),
        { active: true },
      );
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The gap this whole strip exists to fill: between "send" and the answer, a pane used to look
     * exactly like an idle one.
     */
    id: "session-agent-working",
    title: "Session - the agent is working",
    description:
      "A turn in flight. The strip names the call actually outstanding, counts the seconds, and "
      + "offers the stop; the board above it is one line until it is asked for more.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", agentActivityTranscript());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The other half of the strip, and the one no other scenario can reach: with nothing
     * outstanding, the line carries the model's own newest sentence rather than the word
     * `Thinking`. Also the shot to look at for the chrome -- grey text on the left, no fill, one
     * line however long the thought is, `Stop` still on the right.
     */
    id: "session-agent-thinking",
    title: "Session - the agent is thinking",
    description:
      "A turn between tool calls. The strip quotes the newest line of reasoning, truncated to one "
      + "line so it cannot push the stop button off the edge.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", agentThinkingTranscript());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-background-tasks",
    title: "Session - background tasks and where each stands (#1387)",
    description:
      "A turn that left work going: an image done, one still drawing, one refused, an Unreal build "
      + "nothing has been heard of for twelve minutes (stuck), and a dev server in a background "
      + "shell. The row under the chat lists each with its status.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", backgroundTasksTranscript());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-agent-stalled",
    title: "Session - a step that has made no progress (#1396)",
    description:
      "A Bash call that has run for twelve minutes with nothing since. The activity line says how "
      + "long there has been no progress, and the notice under it offers Interrupt and continue.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", agentStalledTranscript());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The moment the line has to survive now that it lives *inside* the transcript: a turn
     * beginning on a conversation already scrolled to its end.
     *
     * Seeded idle and then started after mount, which is the whole point - a scenario that seeds a
     * running turn shows the line at the position the *initial* scroll put it, and so would pass
     * whether or not the viewport follows a row appended later. The event applied is a lone
     * `state_update`, which adds no message: the line is then the only thing that grew, so anything
     * keeping it on screen is the viewport following it rather than following a new bubble.
     */
    id: "session-agent-turn-begins",
    title: "Session - a turn starting on a scrolled transcript",
    description:
      "The activity line appearing after the fact, at the foot of a conversation the reader is "
      + "already at the end of. Nothing else changes, so this is the auto-scroll on its own.",
    render() {
      const { store, controller } = createScenarioContext();
      const transcript = transcriptSample();
      const sessionId = seedActiveTranscript(store, "session-claude", transcript);
      return renderComponent(
        store,
        controller,
        <ScenarioTurnBegins store={store} sessionId={sessionId} seq={transcript.length} />,
      );
    },
  },
  {
    id: "session-summary-card-wide",
    title: "Session - the Summary card, pinned beside a wide chat",
    description:
      "A chat panel on its own: the Summary card pins beside the conversation from 1144px, "
      + "centering as a group until the right margin alone holds the card at 1448px. The "
      + "text column - the plan with its current task highlighted, the loop, the subagents (running, "
      + "done, failed), the background command, the files and image the turn wrote, and the MCP "
      + "servers. No plan or agent frame above the composer.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const [sessionId] = seedSummaryChats(store, false, mock);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-subagents-three-states",
    title: "Session - the Subagents section's three states",
    description:
      "A turn that fanned out to 19 agents: 7 still running, 12 back. The default state lists five "
      + "running agents and offers \"2 more running agents\"; the second lists all seven and offers "
      + "\"7 more completed agents\"; the third lists every one of the 19 inside a scroll region. The "
      + "state is per session and persists, like the section fold.",
    render() {
      const { store, controller, mock } = createScenarioContext({ themeMode: "light" });
      const sessionId = "session-fan-out";
      seedMachines(store, [MACHINES[0]]);
      seedSession(store, claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 40 }), {
        active: true,
      });
      seedTranscript(store, sessionId, subagentFanOutTranscript());
      // The git sections read the daemon; without this they sit on "Reading git…" and the card
      // mixes a feature under test with a request that never lands.
      answerVcs(mock, sessionId);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-summary-card-empty",
    title: "Session - the Summary card before the agent has done anything",
    description:
      "A chat one message old, in a wide panel: the card is pinned like any other, and each section "
      + "says what it is waiting for - no plan yet, no subagents, no files written yet - rather than "
      + "the card being absent or an empty box. The owner's rule: a card that comes and goes as the "
      + "agent works cannot be found.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        { kind: "user_message", data: { text: "Add a retry to the upload path." } },
      ]);
      // The folder is not a repository, so no git sections - the card is about the three empty ones.
      answerVcs(mock, sessionId, true);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-summary-card-narrow",
    title: "Session - the Summary card as a popover in a narrow chat",
    description:
      "The same chat in a 760px panel, below the breakpoint: the card is hidden by default and the list "
      + "icon in the header opens it as a popover over the transcript (opened here by clicking it).",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const [sessionId] = seedSummaryChats(store, false, mock);
      return renderComponent(
        store,
        controller,
        <ScenarioOpenSummary>
          <div className="h-screen w-[760px] border-r border-divider">
            <SessionPanel sessionId={sessionId} />
          </div>
        </ScenarioOpenSummary>,
      );
    },
  },
  {
    id: "session-summary-card-multi",
    title: "Session - two chats side by side, the Summary card hidden in each",
    description:
      "Multi-panel mode: two chat panels share the window, so neither pins its card however wide it is - "
      + "each shows only the header toggle, and opening one pane's card leaves the other's alone.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const [first, second] = seedSummaryChats(store, true, mock);
      return renderComponent(
        store,
        controller,
        <div className="flex h-screen">
          <div className="h-full min-w-0 flex-1">
            <SessionPanel sessionId={first} />
          </div>
          <div className="h-full min-w-0 flex-1 border-l border-divider">
            <SessionPanel sessionId={second!} />
          </div>
        </div>,
      );
    },
  },
  {
    /**
     * #251's rule applied to the newest control: an observer is never offered a stop, because
     * `ops.rs::interrupt` refuses one. The strip still *reads*, which is the half they may have.
     */
    id: "session-agent-observer",
    title: "Session - an observer watching a turn",
    description: "The reading, without the stop. The daemon would refuse it, so it is not offered.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", agentActivityTranscript());
      seedPresence(store, sessionId, [{ userId: "gui-scenario", name: "You", role: "observer" }]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The loop row above the plan row, which is the whole layout decision: a loop is a standing
     * instruction to the session and the plan is the model's own checklist, so the slower-moving of
     * the two sits further from the composer. Seeded beside a real plan precisely because the two
     * together are the case that has to stay legible.
     */
    id: "session-loop-active",
    title: "Session - a loop firing on a period",
    description:
      "CADRE's own engine, so the controls work: pause and stop are offered because `source` is "
      + "`cadre`. The turn each fire causes is an ordinary `user_message` carrying `origin`, which "
      + "is what makes it open a round instead of piling into the previous one.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        ...agentActivityTranscript(),
        {
          kind: "loop",
          data: {
            status: "active",
            source: "cadre",
            schedule: { mode: "interval", everySeconds: 300 },
            prompt: "re-run the transport tests and report only what changed",
            fires: 4,
            setBy: "alice",
            lastFireAt: "2026-09-01T09:20:00.000Z",
            nextFireAt: "2026-09-01T09:25:00.000Z",
          },
          ts: new Date().toISOString(),
        },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * Two states that must not look alike: a loop a person paused (resumable, so the control turns
     * into a play button) and one CADRE paused because another process took the session (not
     * resumable, and the daemon refuses it — `automation_ops.rs`). Both read `paused`; only the
     * second is a fact about who owns the session, which is why the engine keeps a `PauseCause`.
     */
    id: "session-loop-paused",
    title: "Session - a loop paused, and one it may not resume",
    description:
      "The upper row is a loop somebody paused: the control offers to resume it. A loop paused "
      + "because the session went `occupied` looks identical here and is not resumable — the daemon "
      + "refuses, so the difference is enforced there rather than drawn here.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        {
          kind: "loop",
          data: {
            status: "paused",
            source: "cadre",
            schedule: { mode: "dynamic" },
            prompt: "poll the deploy until it reports green",
            fires: 11,
            setBy: "alice",
          },
          ts: new Date().toISOString(),
        },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * A mirrored session's vendor loop: `source` is not `cadre`, so **no controls at all**. Offering
     * a stop button CADRE cannot honour is worse than offering none, and `isControllable` treats an
     * unknown source the same way for the same reason.
     */
    id: "session-loop-vendor",
    title: "Session - a vendor's loop, read-only",
    description:
      "Seen from a mirror, where CADRE observes and cannot drive. The reading is the half a viewer "
      + "may have; the controls are absent because they could not work.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        {
          kind: "loop",
          data: {
            status: "active",
            source: "vendor",
            schedule: { mode: "interval", everySeconds: 60 },
            prompt: "append the time to beat.log",
            fires: 7,
          },
          ts: new Date().toISOString(),
        },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-send-failed",
    title: "Session - a message that never left",
    description:
      "The composer had nothing to hand the daemon: the notice keeps the text assistant-ui already "
      + "cleared, so the only copy of what the user typed is still on screen.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      store.getState().setSendFailure(sessionId, {
        sessionId,
        what: "Your message was not sent",
        draft: "rebase onto main and rerun the transport tests",
      });
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The switch itself: the composer's own footer, naming the model the daemon says is running
     * rather than the one last clicked. Opened on mount because a Radix menu is a portal and a
     * still screenshot of a closed trigger says nothing about what it offers.
     */
    id: "session-model-picker",
    title: "Session - choosing the model for the next message",
    description:
      "`session.setModel` is the one rebind that is never a restart, so the pick applies where it "
      + "is made - not held until send, where a daemon refusal would land after the prompt had "
      + "already gone out on the old model.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      store.getState().setMachineModels("machine-studio", MACHINE_MODELS_HARVESTED);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 4, model: "claude-sonnet-4" }),
        { active: true },
      );
      return renderComponent(store, controller, <ScenarioOpenModelPicker sessionId={sessionId} />);
    },
  },
  {
    /**
     * #1418: the model menu opens while a reply is running. A pick made now is held by the daemon
     * for the end of the turn, so the turn in flight keeps its model.
     */
    id: "session-model-picker-midturn",
    title: "Session - choosing a model while the reply is running",
    description:
      "The menu is live mid-turn. The engine picker beside it stays idle-only, because a vendor "
      + "switch forks the conversation.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      events.splice(events.length - 1, 0, {
        kind: "state_update",
        data: { state: "running" },
        ts: new Date(Date.UTC(2026, 7, 31, 9, 11, 2)).toISOString(),
      });
      const sessionId = seedActiveTranscript(store, "session-claude", events, { model: "opus[1m]", modelSwitchDefers: true });
      store.getState().setMachineModels("machine-studio", MACHINE_MODELS_HARVESTED);
      return renderComponent(store, controller, <ScenarioOpenModelPicker sessionId={sessionId} />);
    },
  },
  {
    /**
     * #1418: after a mid-turn pick, the daemon reports it as `pendingModel`. The trigger shows it,
     * because it is what the next message runs under, and the hint says it is not the model
     * answering now.
     */
    id: "session-model-next-turn",
    title: "Session - a model waiting for the next turn",
    description:
      "Sonnet was picked while Opus was replying. It takes effect when this turn settles, and the "
      + "pill says so in every window, not only the one that picked it.",
    render() {
      const { store, controller } = createScenarioContext();
      const events = roundsTranscriptSample();
      events.splice(events.length - 1, 0, {
        kind: "state_update",
        data: { state: "running" },
        ts: new Date(Date.UTC(2026, 7, 31, 9, 11, 2)).toISOString(),
      });
      const sessionId = seedActiveTranscript(store, "session-claude", events, {
        model: "opus[1m]",
        pendingModel: "sonnet",
        modelSwitchDefers: true,
      });
      store.getState().setMachineModels("machine-studio", MACHINE_MODELS_HARVESTED);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-model-picker-exited",
    title: "Session - choosing a model after exit",
    description: "The selected model is saved for the next message without starting an agent.",
    render() {
      const { store, controller } = createScenarioContext();
      const vendor = new URLSearchParams(window.location.search).get("vendor") === "codex" ? "codex" : "claude";
      const sessionId = seedActiveTranscript(store);
      store.getState().setMachineModels("machine-studio", [
        ...MACHINE_MODELS_HARVESTED,
        { vendor: "codex", id: "gpt-5", label: "GPT-5", source: "vendor" },
        { vendor: "codex", id: "gpt-5-mini", label: "GPT-5 mini", source: "vendor" },
      ]);
      seedSession(store, claudeSession(sessionId, "C:/work/cadre", {
        machineId: "machine-studio", vendor, status: "ended", state: "dead", lastSeq: 4,
        model: vendor === "codex" ? "gpt-5" : "claude-sonnet-4",
      }), { active: true });
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The same menu once the endpoint has been asked** (#454) — the shot the report is about.
     *
     * The scenario above is the ordinary machine: every row is its label and the exact string a
     * spawn will send, and nothing claims more than that. This one is a machine authenticating
     * through a CADRE profile whose endpoint has answered, and the three states are all on screen
     * at once: `claude-opus-5[1m]` resolved to the complete id the endpoint listed, `claude-fable-5`
     * listed as itself, and every CLI alias flagged as absent from that list — which is true, and is
     * the disagreement the alias table used to paper over by printing `claude-opus-4-8`.
     *
     * The ids come from {@link DISCOVERED_MODEL_IDS}, measured against the real gateway rather than
     * invented: a fixture where the endpoint happened to serve `claude-opus-4-8` would photograph the
     * table looking right.
     */
    id: "session-model-picker-endpoint",
    title: "Session - the model menu after the endpoint has been asked",
    description:
      "A row may be named from the endpoint's own list, and otherwise by the string a spawn sends. "
      + "The alias table only ever proposes: `opus` is not spelled `claude-opus-4-8` here, because "
      + "this endpoint does not serve that id and a live spawn refused it.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      store.getState().setMachineModels("machine-studio", MACHINE_MODELS_HARVESTED);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 4, model: "sonnet" }),
        { active: true },
      );
      return renderComponent(
        store,
        // Stubbed on the controller for the reason the providers scenarios stub it: the read is a
        // daemon command and a scenario has no daemon.
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_CLAUDE_PROFILE.map((entry) =>
              entry.vendor === "claude"
                ? { ...entry, profiles: entry.profiles.map((p) => ({ ...p, models: DISCOVERED_MODEL_IDS })) }
                : entry,
            ),
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <ScenarioOpenModelPicker sessionId={sessionId} />,
      );
    },
  },
  {
    id: "session-model-picker-many",
    title: "Session - independently scrolling model list",
    description: "A long model list keeps its provider controls visible.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      store.getState().setMachineModels("machine-studio", Array.from({ length: 40 }, (_, index) => ({
        vendor: "claude" as const, id: `claude-scroll-${index}`, label: `Model ${index + 1}`, source: "vendor" as const,
      })));
      seedSession(store, claudeSession(sessionId, "C:/work/cadre", {
        machineId: "machine-studio", lastSeq: 4, model: "claude-scroll-0",
      }), { active: true });
      return renderComponent(store, controller, <ScenarioOpenModelPicker sessionId={sessionId} />);
    },
  },
  {
    /**
     * **The transcript a reader actually gets, and the noise it no longer has in it.**
     *
     * Every machinery row below was measured in a real corpus (496 Claude transcripts, 1,195 Codex
     * rollouts) and most of them are withheld here, because the shipped default is `info`. The four
     * that drove the whole change accounted for 1,421 rows across that corpus: `task_notification`,
     * `interrupted`, `local_command_stdout` and Codex `compacted`.
     *
     * The one that is still on screen is `interrupted`, at `[info]` - and it is the shot's real
     * subject. It used to read `[status] interrupted [Request interrupted by user]`: a wire enum,
     * then the same fact again in the vendor's punctuation. It is one translated sentence now, with
     * the marker carrying the severity rather than the word "status", which said only "this is not
     * speech".
     */
    id: "session-log-levels-default",
    title: "Session - machinery rows at the default level",
    description:
      "The shipped default (`info`). Eight machinery events are seeded; the reader sees the three "
      + "that report something happening to the conversation - an interruption, a compaction, a "
      + "rebind - and none of the vendor bookkeeping around them. No raw payload is on any line.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        ...transcriptSample(),
        ...machineryTranscript(),
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The same eight events with the setting at the bottom of the ladder.
     *
     * Its own shot because the pair is the argument: the rows are **withheld, never deleted**, and
     * the only way to see that is to see the same transcript twice. It is also the shot that keeps
     * the payload honest - every one of these has a `▸`, and nothing a vendor emitted is inline.
     *
     * `trace` rather than `debug` so the raw-payload tier is on screen too: `task_notification`'s
     * temp paths and `local_command_stdout`'s tags are what the disclosure exists to hold.
     */
    id: "session-log-levels-trace",
    title: "Session - the same transcript at trace",
    description:
      "The reader has asked for everything. The same eight events, now all drawn, each under its "
      + "own level marker and each with its payload behind a collapsed disclosure rather than on "
      + "the line. Nothing was deleted to produce the quiet version above.",
    render() {
      const { store, controller } = createScenarioContext();
      store.getState().setLogLevel("trace");
      const sessionId = seedActiveTranscript(store, "session-claude", [
        ...transcriptSample(),
        ...machineryTranscript(),
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The two rows whose payload stays **on the line**, because for them the payload is the message.
     *
     * `error` has nothing to unfold, and the `structured: false` degradation notice is the one row a
     * reader has to actually read - it is why a `pty` session's chat is empty while the terminal
     * beside it looks healthy, and burying that behind a click would re-open defect #93 in a milder
     * form. Its retraction is here too, so a stale warning is never the last word.
     */
    id: "session-log-levels-loud",
    title: "Session - the rows that keep their words on the line",
    description:
      "An error, a terminal that died, a chat with no transcript to show, and the notice that it "
      + "started arriving after all. Coloured by level - destructive, warn, warn, info - and none "
      + "of them behind a disclosure, because for these four the payload is the message.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        ...transcriptSample(),
        { kind: "error", data: { message: "api_error: 529 overloaded, retrying in 4s" } },
        {
          kind: "status",
          data: {
            phase: "running",
            reason:
              "this terminal's output stream ended (eof) and pid 8124 reported no exit in the "
              + "2000ms since; nothing more can be read from this terminal - stop it and rebind",
          },
        },
        {
          kind: "status",
          data: { phase: "running", structured: false, reason: "no transcript path; terminal bytes only" },
        },
        {
          kind: "status",
          data: {
            phase: "running",
            structured: true,
            reason: "transcript ~/.claude/projects/cadre/abc.jsonl is being read after all",
          },
        },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * What the pick above leaves behind in the scrollback, one turn later.
     *
     * Worth a shot of its own because it used to be the loudest thing on the screen: `[status]
     * switched to claude-opus-4` over an open block of `{ tier, from, to }` JSON, three lines of
     * wire shape between two sentences of conversation, describing a change the reader had made
     * from the picker a second earlier. It is one centred grey line now, and the shot exists to
     * keep it that way - if a payload ever comes back, it comes back here first.
     */
    id: "session-model-switched",
    title: "Session - the line a model switch leaves behind",
    description:
      "A T0 rebind in the scrollback: one grey line, centred with the other asides, naming only "
      + "what is answering now. An `[info]` marker and nothing else - no from/to pair, nothing to "
      + "unfold.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        ...transcriptSample(),
        {
          kind: "binding_changed",
          data: {
            conversationId: "conv-1",
            tier: "T0",
            from: { vendor: "claude", mode: "sdk", model: "claude-sonnet-4" },
            to: { vendor: "claude", mode: "sdk", model: "claude-opus-4" },
            restarted: false,
            lost: [],
          },
        },
        { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Now redo the sidebar review with that one." } },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * The same line, with the person who caused it on the front of it.
     *
     * Its own shot rather than a variant of the one above, because the two are answering different
     * questions and both have to keep working: on a machine one person drives, nobody is named and
     * the sentence is a fact about the session; on a shared one, "what is answering now" is only
     * half of what a reader scrolling past needs, and the other half is which of them changed it.
     *
     * The name comes off the event, which the daemon stamped from the identity it resolved — over
     * the relay, the one the relay stamped on the frame. Not a thing the client decides, and not a
     * thing a sender can assert about itself.
     */
    id: "session-model-switched-by",
    title: "Session - a model switch with the person who made it",
    description:
      "The same one grey line, attributed. On a shared machine a rebind is somebody's doing, and the "
      + "line says whose - by name, never as `You`, because the scrollback is one set of bytes read "
      + "by several people and `You` would mean a different person in each of their windows.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        ...transcriptSample(),
        {
          kind: "binding_changed",
          data: {
            conversationId: "conv-1",
            tier: "T0",
            from: { vendor: "claude", mode: "sdk", model: "claude-sonnet-4" },
            to: { vendor: "claude", mode: "sdk", model: "claude-opus-4" },
            restarted: false,
            lost: [],
            by: { userId: "u-ada", name: "Ada" },
          },
        },
        { kind: "user_message", data: { userId: "u-ada", name: "Ada", text: "Now redo the sidebar review with that one." } },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * Every separator rule in one scrollback, because the rules are only legible against each other.
     *
     * Four things are on screen at once and each is a different claim:
     *
     * - a **day divider** where the conversation was picked up the next morning, naming the day
     *   because that is the fact the reader does not have;
     * - a **gap divider** later the same day, printing the clock time *alone* — repeating "Today"
     *   above every pause is the noise `session-model-switched` exists to have removed — and the
     *   turn below it is *today*, which is the only case that prints no day word at all;
     * - a **tool call that ran for ninety minutes** with nothing between the call and its own
     *   output, because those are one thing and a separator through the middle of them would be a
     *   lie about what happened;
     * - and a **burst of three replies inside a minute** with nothing between them at all.
     *
     * **Every divider here sits above a human turn**, which is #1062's rule: the agent's own
     * messages carry no time, because a clock on that side reads as the agent's and the round header
     * directly above already says when the turn ended. That is also what makes the ninety-minute run
     * legible — the time comes back on the *prompt* that follows it, not on the answer.
     *
     * Timestamps come from `dayAt`, so the dividers land on the relative-day branches —
     * `Yesterday`, and a weekday — rather than the absolute-date one a fixture pinned to
     * `FIXED_NOW` would always take, and the clock times are identical between two captures.
     */
    id: "session-time-separators",
    title: "Session - the time between the runs",
    description:
      "Centred, muted, above a human turn and never above the agent's. A turn from an earlier day "
      + "names it; one from today gives the clock time alone. A tool call is never split from its "
      + "own result, and a run of replies inside a minute is never split at all.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", [
        { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Where does the sidebar decide its widths?" }, ts: dayAt(2, 16, 40) },
        { kind: "assistant_text", data: { text: "In `AppShell`, and the chat list is the only region that scrolls." }, ts: dayAt(2, 16, 41) },
        // The next morning: the day changed, so the divider names the day as well as the time.
        { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Good. Now run the suite against it." }, ts: dayAt(1, 9, 15) },
        { kind: "assistant_text", data: { text: "Running it now." }, ts: dayAt(1, 9, 16) },
        // Ninety minutes inside one turn, which is why the threshold is an hour rather than half of
        // one - and why a tool call cannot anchor a separator.
        { kind: "tool_call", data: { toolCallId: "tool-9", name: "Bash", input: { command: "cargo test --workspace" } }, ts: dayAt(1, 9, 16) },
        { kind: "tool_result", data: { toolCallId: "tool-9", output: "test result: ok. 2174 passed; 0 failed" }, ts: dayAt(1, 10, 47) },
        { kind: "assistant_text", data: { text: "Green - 2,174 passed, nothing failed." }, ts: dayAt(1, 10, 48) },
        // Hours later, same day: the time alone, because the reader already knows the day.
        { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Back. What was left over?" }, ts: dayAt(1, 15, 30) },
        { kind: "assistant_text", data: { text: "Two things." }, ts: dayAt(1, 15, 30) },
        { kind: "assistant_text", data: { text: "The width fixture still pins `75ch`, which the metrics change made meaningless." }, ts: dayAt(1, 15, 30) },
        { kind: "assistant_text", data: { text: "And the chat row's title cell has no `min-w-0`, so a long title pushes the clock off the edge." }, ts: dayAt(1, 15, 31) },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-1m-context",
    title: "Session - the 1M switch, reporting the model the daemon runs",
    description:
      "The same control as on the new-chat card, and the one difference is the whole design: here it "
      + "does **not** read the stored preference. This session is running `sonnet[1m]`, so the picker "
      + "says `Sonnet` and the switch says on - the model and the modifier are two halves of one id, "
      + "and both report the daemon's word rather than what somebody would like. Flipping it is an "
      + "ordinary `session.setModel` to `sonnet`, sharing the picker's dedup window because turning "
      + "1M off and picking the plain sibling are the same command.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      store.getState().setMachineModels("machine-studio", MACHINE_MODELS_HARVESTED);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 4, model: "sonnet[1m]" }),
        { active: true },
      );
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * Only Claude can change model without restarting the agent (`adapters.rs`'s `can_set_model`),
     * and the liveness design's §7 says a per-vendor difference is reported rather than hidden - so
     * the control stays and carries its reason, instead of vanishing for two of the three vendors.
     */
    id: "session-model-vendor-refused",
    title: "Session - a vendor that cannot switch in place",
    description:
      "Codex has no equivalent of Claude's `set_model` control request, so switching it would mean "
      + "restarting the agent. The picker is offered disabled with that sentence rather than "
      + "omitted, which is how a reader learns the boundary before the click rather than after it.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", {
          machineId: "machine-studio",
          lastSeq: 4,
          vendor: "codex",
          model: "gpt-5.6-sol",
        }),
        { active: true },
      );
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "session-composer-attachment",
    title: "Session - a pasted image and a dragged file",
    description:
      "Two attachments waiting in the composer. `session.input` carries a string and nothing else, "
      + "so on send the bytes go up the fs channel to `<cwd>/.cadre/attachments/` and the message "
      + "carries the paths - which is why the chips name files rather than showing thumbnails.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <ScenarioComposerAttachment sessionId={sessionId} />);
    },
  },
  {
    id: "session-terminal",
    title: "Session - running in a terminal",
    description:
      "PTY mode: the vendor CLI under a daemon-owned pseudo-terminal, its bytes rendered here. The "
      + "screen is fixed at the binding's 80x24 and letterboxed (§7.3) - there is no resize path, "
      + "because changing the size is a T1 rebind.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedPtySession(store);
      return renderComponent(
        store,
        controller,
        <ScenarioTerminal mock={mock} sessionId={sessionId} chunks={TERMINAL_SCREEN} settleOn={TERMINAL_SETTLE} />,
      );
    },
  },
  {
    id: "session-terminal-light",
    title: "Session - running in a terminal (light)",
    description:
      "The same terminal on a light theme. xterm's own default palette is black-on-white-text, so "
      + "this is the shot that catches a terminal that ignored the app's colours.",
    render() {
      const { store, controller, mock } = createScenarioContext({ themeMode: "light", themeId: "quiet-editorial" });
      const sessionId = seedPtySession(store);
      return renderComponent(
        store,
        controller,
        <ScenarioTerminal mock={mock} sessionId={sessionId} chunks={TERMINAL_SCREEN} settleOn={TERMINAL_SETTLE} />,
      );
    },
  },
  {
    id: "session-terminal-refused",
    title: "Session - a keystroke the daemon refused",
    description:
      "Every PTY write is lease-gated in cadred and refused by name (§7.2 R3). A terminal renders no "
      + "transcript for that error to land in, so without this notice a keystroke that reached no "
      + "process would be indistinguishable from one the agent ignored.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedPtySession(store);
      store.getState().setSendFailure(sessionId, {
        sessionId,
        what: "The daemon refused that",
        reason: "Dana holds the turn; acquire it before writing to this session",
      });
      return renderComponent(
        store,
        controller,
        <ScenarioTerminal mock={mock} sessionId={sessionId} chunks={TERMINAL_SCREEN} settleOn={TERMINAL_SETTLE} />,
      );
    },
  },
  {
    id: "spawn-draft-empty",
    title: "New chat - nothing chosen yet, and nothing red about it",
    description:
      "What `+` on a machine row opens now. The modal that collected folder / vendor / interface / "
      + "worktree and then left an empty session to type into is gone (design 2026-08-21 §3.6); the "
      + "composer collects all of it, centred in the pane with its controls **inside** the card rather "
      + "than in a strip above it (D4 as superseded 2026-08-21). That is the whole of the shot: the "
      + "surface reads as a place to start a chat, not as a transcript that happens to be empty. Every "
      + "unset control is **neutral** - no warning colour, no asterisk, no red ring (D7) - and the only "
      + "thing reporting incompleteness is the dead Send and the one line under the card, which names "
      + "the next control rather than complaining. The interface radio pair is absent by decision "
      + "(D10): the pty gate leaves it one selectable value.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      seedDraft(store, {});
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-empty-light",
    title: "New chat - nothing chosen yet (light)",
    description:
      "The same neutral card on a light theme, where a stray warning colour would show worst - and "
      + "where the card's border has to separate it from the background on its own, with no shadow.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light", themeId: "quiet-editorial" });
      seedMachines(store, [MACHINES[0]]);
      seedDraft(store, {});
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-ready",
    title: "New chat - every control set, and the worktree one that only some folders get",
    description:
      "A draft somebody came back to: folder, provider, model and text all persisted (D6), so Send is "
      + "live and no reason line is drawn at all. The fourth control is the point of the shot - it exists "
      + "only because this folder's VCS reports `isolation: worktree` (D9), which is why a plain "
      + "directory's card carries three controls and this one carries four. `Default` is the vendor's own id "
      + "for its default model, not an invention of CADRE's, and it is dropped from `SpawnArgs` rather "
      + "than sent - so this spawn is byte-identical to the one the dialog sent.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "default",
        runIn: "worktree.new",
        text: "Port the shell subsystem to the Rust daemon and keep the approval routing intact.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-oversize-paste",
    title: "New chat - a paste longer than what a restart would bring back",
    description:
      "The composer used to cut this text at 8 KiB and say nothing (#438): the field is controlled by "
      + "the draft store's string, so a pasted spec snapped back mid-paste and the session's first "
      + "message was the prefix. Nothing is cut now - Send is live and delivers every character - and "
      + "the one bound that remains is on the settings document, which is rewritten whole on every "
      + "write. That is what the line under the card is for. It is deliberately neutral rather than "
      + "destructive and deliberately not a blocker: the message is going out whole, so refusing the "
      + "send would invent a second loss to explain the first.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "default",
        runIn: "worktree.new",
        // A plausible over-cap paste: a spec pasted in whole, then the question about it. Built
        // rather than written out, because the shot is of the line and not of the prose.
        text: `Here is the whole spec, please implement §4:\n\n${"the transport re-establishes on a channel-bound identity change. ".repeat(2100)}`,
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-vendor-unavailable",
    title: "New chat - the machine cannot run the provider this draft names",
    description:
      "The one blocker that gets a whole note rather than a line, because it is the only one whose fix is "
      + "off-screen. A persisted draft can name a provider the machine has since stopped advertising - a "
      + "CLI uninstalled, a `capabilities` list that came back shorter - and the note carries the daemon's "
      + "own sentence, which names the executable it looked for and both ways to fix it. The reader is "
      + "*not* silently switched to the other vendor: the selection is theirs, and a control that quietly "
      + "changed it would send a spawn nobody asked for.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{
        ...machine("machine-studio", "Studio Workstation", true, ["codex"]),
        adapters: [{ vendor: "codex", mode: "sdk" }],
        unavailable: [{
          vendor: "claude",
          reason: "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code "
            + "(https://docs.claude.com/en/docs/claude-code/setup), or set CADRE_CLAUDE_PATH to the "
            + "full path of the executable.",
        }],
      }]);
      seedDraft(store, { path: SIDEBAR_PROJECT.path, vendor: "claude", model: "default", text: "Start on the ingest rewrite." });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-claude-host-missing",
    title: "New chat - Claude unavailable because the install has no Claude host",
    description:
      "#1366: installers 0.2.20 to 0.2.22 shipped without `claude-host/host.mjs`, so the daemon refused "
      + "Claude while the `claude` CLI was installed and signed in. Open the provider menu: Claude is "
      + "listed, disabled, headed **Claude unavailable**, with the daemon's sentence naming the missing "
      + "script and both fixes, and `Configure providers…` is offered as the way out. Before, the row "
      + "only faded and read as \"this build has no Claude\".",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{
        ...machine("machine-studio", "Studio Workstation", true, ["codex"]),
        adapters: [{ vendor: "codex", mode: "sdk" }],
        unavailable: [CLAUDE_HOST_MISSING],
      }]);
      seedDraft(store, { path: SIDEBAR_PROJECT.path, vendor: "codex", model: "default", text: "Start on the ingest rewrite." });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-attach",
    title: "New chat - the paperclip, live because the worktree already exists",
    description:
      "An attachment is staged into the session's own working directory (D4-A), which is why the "
      + "paperclip is a function of `run in` rather than of the folder alone. Here `run in` names an "
      + "**existing** worktree, so that directory is on disk now and the control is live. Compare the "
      + "ready shot above, whose draft defaults to a *new* worktree: there the same control is dead, "
      + "because the directory it would write into is cut by the spawn and does not exist yet. Nothing "
      + "is said in red about it - the reason rides on the control's title, in the shape D7 gives a "
      + "dead Send.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "default",
        runIn: "worktree.existing:wt-sidebar",
        text: "Compare this profile against the one from before the block rewrite.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-recent-folders",
    title: "New chat - quick-start chips, one of them on another machine",
    description:
      "The folder control lists every folder on every machine, which is right for browsing and wrong "
      + "for the common case: the reader is starting another chat where they were ten minutes ago. The "
      + "chips are that folder, already on screen, ordered by the sessions the chat list already holds. "
      + "The last one wears a machine name because it is **not** on this draft's machine - clicking it "
      + "moves the whole draft there (text, provider and model carried over, `run in` dropped), which "
      + "is a bigger action than the others and has to look like one. A chip is only drawn for a "
      + "directory the picker also offers: a session `cwd` in an unregistered folder would set a path "
      + "nothing resolves, and the folder control would silently show its placeholder.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      store.getState().applyEvent({
        type: "project.list.result",
        projects: [SIDEBAR_PROJECT, SCRATCH_PROJECT, LAPTOP_PROJECT],
      });
      store.getState().applyEvent({
        type: "worktree.list.result",
        projectId: "project-cadre",
        worktrees: SIDEBAR_WORKTREES,
      });
      seedSession(store, claudeSession("chip-api", "D:/scratch/api", {
        machineId: "machine-studio", name: "Sketch the ingest endpoint", startedAt: minutesAgo(12),
      }));
      seedSession(store, claudeSession("chip-laptop", "C:/work/relay", {
        machineId: "machine-laptop", vendor: "codex", name: "Port the CLI smoke test", startedAt: minutesAgo(40),
      }));
      store.getState().setDraft(SIDEBAR_PROJECT.machineId, { path: SIDEBAR_PROJECT.path });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-narrow",
    title: "New chat - in a pane half the window wide",
    description:
      "The surface has no minimum width of its own: it is an editor, so a split, a wide sidebar or a "
      + "small window all hand it whatever is left. The claim under test is that the control row "
      + "**wraps** rather than clipping or scrolling sideways - four controls plus a paperclip do not "
      + "fit on one line here, and a control pushed off the edge is a control that cannot be set at "
      + "all. The card stays centred and keeps its padding; only the row reflows.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "default",
        runIn: "worktree.new",
        text: "Trim the archive manifest so a resumed tail does not re-read the epoch table.",
      });
      return renderComponent(
        store,
        controller,
        <div className="mx-auto h-full w-[27rem] border-x border-border">
          <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />
        </div>,
      );
    },
  },
  {
    id: "spawn-draft-1m-on",
    title: "New chat - 1M context, on by default and beside the model it modifies",
    description:
      "#408's other half. `[1m]` is a **modifier, not a model**, so machine settings folded its rows "
      + "into a badge and the choice lives here, where a chat is started. The picker holds the model "
      + "and the switch holds the context window: this draft names `sonnet` and will spawn "
      + "`sonnet[1m]`, which is a string the machine advertised rather than one the client assembled. "
      + "It is **on out of the box** - the setting is a `~/.cadre/gui` document, so it survives the "
      + "chat it was set in - and the menu behind the trigger now lists one row per model rather than "
      + "one per advertised string.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: MACHINE_MODELS_HARVESTED }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "sonnet",
        runIn: "worktree.new",
        text: "Port the shell subsystem to the Rust daemon and keep the approval routing intact.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-native-1m",
    title: "New chat - native 1M context",
    description: "Native extended context needs no modifier, even alongside legacy variants.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: [
        { vendor: "claude", id: "claude-opus-4-7", label: "Opus 4.7", source: "vendor" },
        { vendor: "claude", id: "claude-opus-4-6", label: "Opus 4.6", source: "vendor" },
        { vendor: "claude", id: "claude-opus-4-6[1m]", label: "Opus 4.6 (1M)", source: "vendor" },
      ] }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path, vendor: "claude", model: "claude-opus-4-7",
        runIn: "worktree.new", text: "Review the transport retry budget.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-1m-unsupported",
    title: "New chat - the switch goes dead on a model with no 1M form",
    description:
      "**Measured, not assumed**: a live `claude 2.1.218` offers `[1m]` siblings for opus and sonnet "
      + "and none for haiku, which matches Haiku 4.5 being a 200K model. So \"on by default\" must not "
      + "mean \"on for a model that cannot take it\" - the switch is *unavailable* here rather than "
      + "merely off, and it reads unchecked so nothing on screen claims a window this chat will not "
      + "get. The reason is on the control's title and in the accessibility tree ('Haiku has no "
      + "1M-context option.'), in the shape D7 gives a dead Send: stated, not coloured.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: MACHINE_MODELS_HARVESTED }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "haiku",
        runIn: "worktree.new",
        text: "Summarise what changed in the manifest between the last two runs.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-1m-default",
    title: "New chat - Default is exempt from the modifier entirely",
    description:
      "`default` is CADRE's sentinel rather than a model: the spawn drops the `model` key for it, so "
      + "there is no id to modify and no model whose context window this could be about. The switch is "
      + "unavailable rather than off, for the same reason it is on haiku - and its sentence says which "
      + "of the two cases this is, because 'greyed out' is not an explanation.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: MACHINE_MODELS_HARVESTED }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "default",
        runIn: "worktree.new",
        text: "Have a look at the failing transport test and tell me what you find.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    /**
     * **The new-chat card's model menu, opened, with the endpoint's answer in it** (#454).
     *
     * The second of the two pickers, and it is here for the reason `LongContextToggle` has shots on
     * both surfaces: one component draws the id line, and a change that renders correctly in a live
     * session and wrongly on the card is exactly what a single shot would miss. It also carries the
     * one thing the composer's menu cannot show — the vendor's own sentence *under* the id, which is
     * the order these two lines have to be in, because on this endpoint the prose is the half that
     * was measured wrong.
     */
    id: "spawn-draft-model-menu",
    title: "New chat - the model menu, named from the endpoint",
    description:
      "Each row is the vendor's name, the id, and then the vendor's sentence. `Default` keeps its "
      + "resolution line and gains no id, because it is never sent.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: MACHINE_MODELS_HARVESTED }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "sonnet",
        runIn: "worktree.new",
        text: "Have a look at the failing transport test and tell me what you find.",
      });
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_CLAUDE_PROFILE.map((entry) =>
              entry.vendor === "claude"
                ? { ...entry, profiles: entry.profiles.map((p) => ({ ...p, models: DISCOVERED_MODEL_IDS })) }
                : entry,
            ),
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <ScenarioOpenDraftModelPicker machineId={SIDEBAR_PROJECT.machineId} />,
      );
    },
  },
  {
    id: "spawn-draft-1m-custom",
    title: "New chat - a custom id that is already the 1M variant",
    description:
      "`claude-opus-5[1m]` is what the local CLI really reports as a custom model, and there is no "
      + "`claude-opus-5` beside it - so folding the suffix away would delete a model rather than a "
      + "spelling, and offering an 'off' would name an id nobody has claimed exists. The switch is "
      + "therefore on and locked, and the spawn carries the id verbatim. The row keeps the vendor's "
      + "own label.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: MACHINE_MODELS_HARVESTED }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        model: "claude-opus-5[1m]",
        runIn: "worktree.new",
        text: "Trace the epoch table read on a resumed tail.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-model-unpicked",
    title: "New chat - nobody picked a model, so it is Default",
    description:
      "The reported defect, fixed. A draft nobody had touched had **no** model: the picker drew a "
      + "placeholder and the line under the card said \"Choose a model.\", so a new chat could not be "
      + "sent until somebody opened a menu and chose the entry that means \"do what you would have "
      + "done anyway\". `resolveModel` now lands on `default` whenever the list offers it - which is "
      + "every vendor, since claude's own `initialize` lists it and CADRE's floor leads with it - so "
      + "this draft has never had its model control touched and Send is live. Nothing about the wire "
      + "changed: `modelArgs` still drops `default`, so this spawn carries no `model` key at all.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: MACHINE_MODELS_HARVESTED }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        runIn: "worktree.new",
        text: "Have a look at the failing transport test and tell me what you find.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "spawn-draft-machine-default",
    title: "New chat - Default, on a machine that has chosen what Default means",
    description:
      "The same card against a machine whose settings name a default model. `default` is still the "
      + "selection and still dropped from the spawn - the substitution happens **on the machine**, in "
      + "`BridgedAdapter::start`, so it applies to `cadre run` in a terminal there and to anyone else "
      + "sharing the box just as much as to this composer. What changes is what the row *says*: the "
      + "daemon replaces the vendor's own \"currently Opus 4.8\" with what it will really start, "
      + "because leaving the vendor's sentence there would make it a lie. Open the model menu to read "
      + "it; the trigger carries the label alone, since a one-line pill cannot hold a sentence.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [{ ...MACHINES[0], models: MACHINE_MODELS_MACHINE_DEFAULT }]);
      seedDraft(store, {
        path: SIDEBAR_PROJECT.path,
        vendor: "claude",
        runIn: "worktree.new",
        text: "Trace the epoch table read on a resumed tail.",
      });
      return renderComponent(store, controller, <DraftPanel machineId={SIDEBAR_PROJECT.machineId} />);
    },
  },
  {
    id: "session-born-in-terminal",
    title: "Session - born in a terminal, both views reachable with no restart",
    description:
      "What the spawn-time choice produces, and the user's actual request: one agent process, `Chat` and "
      + "`Terminal` both in the switch, and moving between them free. Note what is *absent* - there is no "
      + "\"Run in a terminal…\" button, because there is nothing to enter. That button is the T1 rebind this "
      + "whole increment exists to make unnecessary.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedBornInTerminal(store);
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={sessionId} kind="chat" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-born-in-terminal-light",
    title: "Session - born in a terminal (light)",
    description: "The same two-entry switch on a light theme.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light", themeId: "quiet-editorial" });
      const sessionId = seedBornInTerminal(store);
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={sessionId} kind="chat" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-views-terminal",
    title: "Session views - the transcript of a PTY session",
    description:
      "The chat | terminal | diff switch with all three available, on the transcript. The status line "
      + "is §7.2 R1: PTY events arrive a content block at a time, so the terminal runs slightly ahead of "
      + "this view, and saying so is what keeps side-by-side viewing from reading as broken.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedPtySession(store);
      seedDiffableWorktree(store, sessionId);
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={sessionId} kind="chat" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-views-terminal-light",
    title: "Session views - the transcript of a PTY session (light)",
    description: "The same switch on a light theme.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light", themeId: "quiet-editorial" });
      const sessionId = seedPtySession(store);
      seedDiffableWorktree(store, sessionId);
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={sessionId} kind="chat" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-views-sdk",
    title: "Session views - the way *into* a terminal",
    description:
      "An sdk session, whose pane offers Terminal as a destination rather than as a state it is "
      + "already in. There is no confirmation dialog and no size picker in front of it any more: "
      + "asking for the view is the request, the client sends the T1 rebind, and the daemon still "
      + "computes the real tier and refuses anything costlier. The consent that survived is the one "
      + "that stops somebody else's process - see session-no-terminal-mirror. The machine advertises "
      + "claude/pty, because D9 gates the mode out of Preview and an advertisement is what a build "
      + "with it re-enabled sends - see session-no-terminal-gated for what a Preview build shows.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-sdk");
      store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId,
        change: "created",
        summary: { ...store.getState().sessions.get(sessionId)!, mode: "sdk" },
      });
      /*
        Stated rather than inherited, exactly as `terminal-entry.spec.ts` states it against the real
        daemon: `terminalAvailability` asks the machine first and falls back to a product table that
        D9 emptied, so without this row the pane has no Terminal entry at all and this scenario would
        illustrate the gate instead of the entry point it is named for.
      */
      seedMachines(store, [{
        machineId: store.getState().sessions.get(sessionId)!.machineId,
        name: "This machine",
        online: true,
        lastSeenAt: "2026-06-15T09:00:00.000Z",
        capabilities: ["claude"],
        adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }],
      }]);
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={sessionId} kind="chat" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-views-diff",
    title: "Session views - the diff of a PTY session",
    description:
      "The third state of the switch. The entry the reader is on is marked rather than disabled, so it "
      + "stays in the tab order.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedPtySession(store);
      seedDiffableWorktree(store, sessionId);
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={sessionId} kind="diff" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-no-terminal-mirror",
    title: "Session - why a mirror has no terminal",
    description:
      "The view bar used to render nothing at all when it had no action to hold, so a mirror - which "
      + "is most of a real roster - showed no switch, no button and no sentence about terminals. It "
      + "now says which rule applies and offers the take-over that lifts it, caveat included.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-occupied-no-terminal");
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, mirrorTranscriptSample());
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={session.sessionId} kind="chat" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-no-terminal-gated",
    title: "Session - why a Preview build has no terminal",
    description:
      "What every ordinary session looks like in a Preview build: no Terminal entry on the switch, and "
      + "a note saying the mode is gated off rather than missing (ACP alignment design D9). The "
      + "sentence it replaced - \"CADRE has no terminal adapter for it\" - was written when only Codex "
      + "had no adapter, and read to a Claude user as a permanent boundary of the product. This is the "
      + "state session-views-sdk deliberately does not show: that one has a machine advertising the "
      + "pair, which is what a build with the mode re-enabled sends.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-sdk-gated");
      store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId,
        change: "created",
        summary: { ...store.getState().sessions.get(sessionId)!, mode: "sdk" },
      });
      // A healthy machine that can run the vendor - so the note cannot be read as an install problem,
      // which is the whole point of separating the gate from `cli-missing`.
      seedMachines(store, [{
        machineId: store.getState().sessions.get(sessionId)!.machineId,
        name: "This machine",
        online: true,
        lastSeenAt: "2026-06-15T09:00:00.000Z",
        capabilities: ["claude"],
        adapters: [{ vendor: "claude", mode: "sdk" }],
      }]);
      return renderComponent(
        store,
        controller,
        <SessionPanel sessionId={sessionId} kind="chat" onOpenView={() => {}} />,
      );
    },
  },
  {
    id: "session-terminal-busy",
    title: "Session - the terminal is working right now",
    description:
      "§7.2 R1's live half. A PTY transcript trails the terminal by a block boundary, so the chat view also "
      + "says whether the terminal is working at this moment - driven by the daemon's edge-triggered "
      + "pty.activity, not by a second subscription to the byte stream.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedPtySession(store);
      seedDiffableWorktree(store, sessionId);
      return renderComponent(
        store,
        controller,
        <ScenarioPtyActivity mock={mock} sessionId={sessionId} idle={false} />,
      );
    },
  },
  {
    id: "session-terminal-busy-light",
    title: "Session - the terminal is working right now (light)",
    description: "The same indicator on a light theme, where a dot that relied on a dark background would vanish.",
    render() {
      const { store, controller, mock } = createScenarioContext({ themeMode: "light", themeId: "quiet-editorial" });
      const sessionId = seedPtySession(store);
      seedDiffableWorktree(store, sessionId);
      return renderComponent(
        store,
        controller,
        <ScenarioPtyActivity mock={mock} sessionId={sessionId} idle={false} />,
      );
    },
  },
  {
    id: "session-terminal-idle",
    title: "Session - the terminal has gone quiet",
    description:
      "The other edge: the daemon reports idle after a debounce of silence, so a reader waiting on a "
      + "turn can tell 'finished' from 'still going'. Compare session-views-terminal, where the "
      + "terminal has never reported and there is deliberately no light at all.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedPtySession(store);
      seedDiffableWorktree(store, sessionId);
      return renderComponent(
        store,
        controller,
        <ScenarioPtyActivity mock={mock} sessionId={sessionId} idle />,
      );
    },
  },
  {
    id: "render-failure",
    title: "A panel that failed to render",
    description:
      "What a caught render error looks like now. Before the boundary this state did not exist: "
      + "React unmounted the whole tree and the window went blank with nothing to read.",
    render() {
      const { store, controller } = createScenarioContext();
      function Boom(): ReactNode {
        throw new TypeError("Cannot read properties of undefined (reading 'seq')");
      }
      return renderComponent(
        store,
        controller,
        <ErrorBoundary label="this panel" offerReload>
          <Boom />
        </ErrorBoundary>,
      );
    },
  },
  {
    id: "app-update-check-failed",
    title: "An update check that failed",
    description:
      "#750: a broken or unreachable update feed used to read as \"updates disabled\" and render "
      + "nothing, so people stayed on an old build without knowing. Now it is one quiet, dismissible "
      + "line with the host's reason, which says offline is the likely cause and that it retries.",
    render() {
      const { store, controller } = createScenarioContext();
      return renderComponent(
        store,
        controller,
        <AppUpdateNotice
          check={async () => ({
            state: "failed",
            reason: "cannot reach the update feed: error sending request for url (https://example.test/latest.json)",
          })}
          install={() => new Promise(() => {})}
        />,
      );
    },
  },
  {
    id: "app-update-downloading",
    title: "An update downloading, with progress",
    description:
      "#1477: the install used to say \"Installing...\" for the whole of a download that takes "
      + "fifteen minutes at 44 KB/s. Now there is a bar, the size, a smoothed speed, the time left, "
      + "Cancel, and a link to the version's Releases page for downloading it by hand.",
    render() {
      return renderUpdateScenario(scriptedUpdate(40_000_000));
    },
  },
  {
    id: "app-update-downloading-unknown-size",
    title: "An update downloading from a server that sent no size",
    description:
      "#1477: with no Content-Length the total and the time left say \"unknown\" and the bar moves "
      + "without claiming a percentage, rather than sitting at zero.",
    render() {
      return renderUpdateScenario(scriptedUpdate(null));
    },
  },
  {
    id: "app-update-download-failed",
    title: "An update download that failed",
    description:
      "#1477: a failed download says why and offers Retry beside the manual-download link, instead of "
      + "\"It will be offered again next time the app starts\".",
    render() {
      return renderUpdateScenario(scriptedUpdate(40_000_000, "the update could not be downloaded: error decoding response body: connection reset by peer"));
    },
  },
  {
    id: "app-update-download-cancelled",
    title: "An update download that was cancelled",
    description: "#1477: after Cancel the banner says so and offers the install again.",
    render() {
      return renderUpdateScenario(scriptedUpdate(40_000_000, "cancel"));
    },
  },
  {
    id: "silent-failures-surfaced",
    title: "Failures that used to reach only the console",
    description:
      "#750: a settings write and a sign-out that did not reach the machine's stores, as the workbench "
      + "problem cards that now say so. Before, both were a console line in a build with no console.",
    render() {
      const { store, controller } = createScenarioContext();
      reportWorkbenchProblem(SETTINGS_WRITE_FAILED, new Error("EACCES: permission denied, open '~/.cadre/gui/settings.json'"));
      reportWorkbenchProblem(credentialWriteFailed("a sign-out", "Dee on relay.example.com"), new Error("cadre accounts upsert exited with 1"));
      return renderComponent(store, controller, <WorkbenchProblems />);
    },
  },
  {
    id: "diagnostics-preview",
    title: "Copy diagnostics - the preview",
    description:
      "#750: what \"Copy diagnostics\" shows before anything is copied. Versions, commits, platform, "
      + "the relay host only, the data path, and the logs - with a token and a home-directory path "
      + "planted in the log so the masking is visible.",
    render() {
      const { store, controller } = createScenarioContext();
      const text = buildDiagnostics({
        appVersion: "0.2.0",
        appBuild: { commit: "3b13a18", committedAt: "2026-09-25T04:00:00Z" },
        engine: { cadreVersion: "0.2.0", protocolVersion: "0.1.0", build: { commit: "8516cf5", committedAt: "2026-09-25T03:00:00Z" } },
        platform: "MacIntel — Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        relayUrls: ["https://relay.example.com/api?token=scenario_fixture_0123456789abcdefABCDEF"],
        transportMode: "p2p",
        transportLog: ["[cadre:webrtc] data path open path=relay-turn pairLocal=relay pairRemote=srflx"],
        daemonLog: [
          "2026-09-25T04:00:00.120Z INFO cadred === start === {\"port\":7878}",
          "2026-09-25T04:00:01.004Z INFO cadred loopback token=scenario_fixture_0123456789abcdefABCDEF accepted",
          "2026-09-25T04:00:02.511Z WARN relay reconnecting in 2000ms (/Users/you/.cadre/logs/daemon.log)",
        ],
        lastServerRequestId: undefined,
        homeDir: "/Users/you",
        now: new Date("2026-09-25T04:10:00Z"),
      });
      return renderComponent(store, controller, <div className="p-6"><CopyDiagnostics defaultOpen build={() => text} /></div>);
    },
  },
  {
    id: "markdown-transcript",
    title: "Markdown transcript",
    description:
      "Agent turns rendered as markdown - headings, inline code, a fenced block, both list kinds, "
      + "a GFM table, a quote and a link - beside a human turn clamped to a plain-text preview "
      + "because its cut lands inside an open fence.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = "session-markdown";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 6 }),
        { active: true },
      );
      seedTranscript(store, sessionId, markdownTranscriptSample());
      /*
        `./notes.md` is in the sample, and since #1076 a path is a link only when the machine has
        the file — so the scenario needs one, or the e2e case that asserts the label and the real
        destination are both on screen finds nothing to assert against. `forward.ts` is here for the
        same reason, and `docs/` deliberately is not: the sample names it, nothing holds it, and a
        path the machine does not have is prose now rather than a broken link.
      */
      installMemoryFileSystem({
        "C:/work/cadre/notes.md": "# Notes\n",
        "C:/work/cadre/forward.ts": "export function acknowledge() {}\n",
      });
      // The scenario platform, so a markdown link's `openExternal` is a recorded no-op rather
      // than the module default's `window.open` - the e2e gate asserts that clicking one opens
      // nothing at all, and a real popup would make "did not navigate" untestable.
      return renderComponent(
        store,
        controller,
        <PlatformProvider value={scenarioPlatform()}>
          <SessionPanel sessionId={sessionId} />
        </PlatformProvider>,
      );
    },
  },
  {
    id: "chat-inline-code",
    title: "Chat inline code",
    description:
      "Inline code in prose, a heading, list items, a link, a table, a quote and the reader's own "
      + "bubble (#1025): a subtle token-filled chip on the text's baseline, beside an untouched fence.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = "session-chat-inline-code";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 3 }),
        { active: true },
      );
      seedTranscript(store, sessionId, inlineCodeTranscriptSample());
      return renderComponent(
        store,
        controller,
        <PlatformProvider value={scenarioPlatform()}>
          <WorkbenchThemed>
            <SessionPanel sessionId={sessionId} />
          </WorkbenchThemed>
        </PlatformProvider>,
      );
    },
  },
  {
    id: "chat-inline-code-dark",
    title: "Chat inline code - dark theme",
    description:
      "Inline code in prose, a heading, list items, a link, a table, a quote and the reader's own "
      + "bubble (#1025): a subtle token-filled chip on the text's baseline, beside an untouched fence.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = "session-chat-inline-code-dark";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 3 }),
        { active: true },
      );
      seedTranscript(store, sessionId, inlineCodeTranscriptSample());
      return renderComponent(
        store,
        controller,
        <PlatformProvider value={scenarioPlatform()}>
          <WorkbenchThemed>
            <SessionPanel sessionId={sessionId} />
          </WorkbenchThemed>
        </PlatformProvider>,
      );
    },
  },
  {
    id: "chat-images",
    title: "Chat images",
    description:
      "Images drawn in the chat (#1026): the person's attachment under their bubble, a markdown "
      + "image in the answer read from the session's machine through the daemon, one the viewer may "
      + "not read drawn as a no-permission tile, and the turn's generated images - a Write, a "
      + "generation and a screenshot block - as a strip in the per-turn summary.",
    render() {
      return chatImagesScenario("light");
    },
  },
  {
    id: "chat-image-row",
    title: "Chat image row",
    description:
      "Consecutive images in one answer (#1381): three screenshots an agent showed one after another, "
      + "laid side by side in one row that wraps, sharing one lightbox the arrow keys walk.",
    render() {
      return chatImageRowScenario();
    },
  },
  {
    id: "chat-media",
    title: "Chat video and GIF",
    description:
      "Media played in the chat (#1377): an animated GIF and a video an agent referenced in its "
      + "answer, read from the session's machine and played in place - the video with the webview's "
      + "own controls plus a loop toggle, the GIF on a canvas with play/pause, a seek bar, loop and "
      + "open-larger; a file over the 64 MiB ceiling, and a read that timed out because the "
      + "engine did not answer (#1376), each worded as such.",
    render() {
      return chatMediaScenario();
    },
  },
  {
    id: "chat-images-dark",
    title: "Chat images - dark theme",
    description: "The same round under the dark tokens: tiles, the error tile and the strip heading.",
    render() {
      return chatImagesScenario("dark");
    },
  },
  {
    id: "buddy-chat-images",
    title: "Buddy - images in the conversation",
    description:
      "The chat-image round inside the workbench, where a tile's Open in new tab button opens an image tab. "
      + "`e2e/chat-images.spec.ts` presses it.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", imageTranscript: true });
    },
  },
  {
    id: "markdown-transcript-dark",
    title: "Markdown transcript - dark theme",
    description:
      "The same conversation under the dark tokens: code chips, fenced blocks and table borders "
      + "all have to stay legible against the agent's filled bubble in both themes.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = "session-markdown-dark";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 6 }),
        { active: true },
      );
      seedTranscript(store, sessionId, markdownTranscriptSample());
      /*
        `./notes.md` is in the sample, and since #1076 a path is a link only when the machine has
        the file — so the scenario needs one, or the e2e case that asserts the label and the real
        destination are both on screen finds nothing to assert against. `forward.ts` is here for the
        same reason, and `docs/` deliberately is not: the sample names it, nothing holds it, and a
        path the machine does not have is prose now rather than a broken link.
      */
      installMemoryFileSystem({
        "C:/work/cadre/notes.md": "# Notes\n",
        "C:/work/cadre/forward.ts": "export function acknowledge() {}\n",
      });
      // The scenario platform, so a markdown link's `openExternal` is a recorded no-op rather
      // than the module default's `window.open` - the e2e gate asserts that clicking one opens
      // nothing at all, and a real popup would make "did not navigate" untestable.
      return renderComponent(
        store,
        controller,
        <PlatformProvider value={scenarioPlatform()}>
          <SessionPanel sessionId={sessionId} />
        </PlatformProvider>,
      );
    },
  },
  {
    id: "archived-session",
    title: "Archived Session",
    description: "Daemon-independent archive reader with relay manifest and object-store bytes.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const fixture = archivedScenarioFixture();
      activateServer(store, fixture.server);
      store.getState().patchContext(fixture.server.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      const archiveFetch: typeof fetch = async (input) => {
        const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl);
        if (url.pathname === `/archives/${fixture.sessionId}/contents`) {
          return jsonResponse(fixture.contents);
        }
        if (rawUrl === fixture.contents.chunks[0]!.getUrl) {
          return new Response(arrayBufferOf(fixture.chunkBytes), { status: 200 });
        }
        return jsonResponse({ error: "not found" }, 404);
      };
      return renderComponent(
        store,
        controller,
        <ArchivedSessionView sessionId={fixture.sessionId} fetchImpl={archiveFetch} />,
      );
    },
  },
  {
    /**
     * **Issue #455, end to end and through the real code**: relay manifest, encrypted chunk, the
     * page's own decryption, the real `normalizeClaudeTranscript`, the real `toSessionEventMsgs`,
     * and the real converter deciding where a separator goes.
     *
     * Nothing here is seeded past the bytes. `OLD_ARCHIVE_JSONL` is a Claude transcript in the shape
     * the vendor writes one, sealed into the archive the way a real archive is sealed, and every
     * time on screen was read back out of it. Before this change the whole conversation was stamped
     * `new Date(0)` — 1970 — so the separators #447 added could not appear on an old session at all,
     * which is the report this fixes.
     */
    id: "archived-session-old",
    title: "Archived Session - a conversation from months ago",
    description:
      "The times come out of the vendor's own transcript, so an old archive reads as what it is. "
      + "Three separators, three different rules: the calendar day changes and the divider names "
      + "it; a ninety-minute `cargo test` splits the run after the tool's own output and never "
      + "between the call and its result; and the afternoon's return after a five-hour pause gets "
      + "the clock time alone. Every instant is the vendor's, read out of the archived bytes in "
      + "this page - before #455 all of them said 1970-01-01 and no separator was drawn at all.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const fixture = archivedScenarioFixture(OLD_ARCHIVE_JSONL);
      activateServer(store, fixture.server);
      store.getState().patchContext(fixture.server.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      const archiveFetch: typeof fetch = async (input) => {
        const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl);
        if (url.pathname === `/archives/${fixture.sessionId}/contents`) {
          return jsonResponse(fixture.contents);
        }
        if (rawUrl === fixture.contents.chunks[0]!.getUrl) {
          return new Response(arrayBufferOf(fixture.chunkBytes), { status: 200 });
        }
        return jsonResponse({ error: "not found" }, 404);
      };
      return renderComponent(
        store,
        controller,
        <ArchivedSessionView sessionId={fixture.sessionId} fetchImpl={archiveFetch} />,
      );
    },
  },
  {
    /**
     * **Portable history**: an archive that carries the daemon's own reconstructed transcript beside
     * the vendor's raw one, and the reader rendering *that* — not re-parsing the raw bytes.
     *
     * The raw chunk here says something the projection does not ("raw transcript, not rendered"), so
     * a reader that fell back by mistake is visible on screen. The projection also carries a
     * namespaced event from a provider this build has never heard of, which renders as a bounded
     * generic row naming the provider rather than vanishing or failing the archive.
     */
    id: "archived-session-portable",
    title: "Archived Session - portable CADRE transcript",
    description:
      "The archive's sealed portable transcript is preferred over the vendor's raw one, and an "
      + "unknown namespaced event from another provider becomes a bounded generic row.",
    render() {
      return archivedScenario(archivedScenarioFixture(
        `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Raw transcript, not rendered." }] } })}\n`,
        { projection: PORTABLE_SCENARIO_PROJECTION },
      ));
    },
  },
  {
    /**
     * **Media in an archive**: the images and files the portable transcript carries in its bundle —
     * a pasted image beside its prompt, an attached PDF to save, an image the archive did not keep
     * (marked, and counted above the transcript), and a tool screenshot carried beside a result
     * whose output says only `[input_image]`.
     */
    id: "archived-session-media",
    title: "Archived Session - images and files",
    description:
      "A portable transcript's bundle draws a pasted image and a tool's screenshot without a daemon, "
      + "offers an attached PDF to save, and marks the one image the archive did not keep.",
    render() {
      return archivedScenario(archivedScenarioFixture(
        `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Raw transcript, not rendered." }] } })}\n`,
        { projection: MEDIA_SCENARIO_PROJECTION },
      ));
    },
  },
  {
    /**
     * An archive written by a provider this page has no raw reader for, and with no portable
     * transcript in it: retained, intact, and said to be unreadable here - never guessed at through
     * another vendor's parser. The raw bytes are shaped like a Claude transcript on purpose, so a
     * reader that guessed would put words on screen.
     */
    id: "archived-session-unreadable",
    title: "Archived Session - no reader for this provider",
    description:
      "A Gemini archive with no portable transcript renders a clear unavailable state instead of "
      + "being parsed as some other vendor's file.",
    render() {
      return archivedScenario(archivedScenarioFixture(
        `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Guessed through the Claude parser." }] } })}\n`,
        { vendor: "gemini" },
      ));
    },
  },
  {
    id: "fork-session",
    title: "Fork Session",
    description: "Archive fork dialog resealing a session key to a target machine.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const fixture = archivedScenarioFixture();
      const studioKey = generateSigningKeyPair();
      const laptopKey = generateSigningKeyPair();
      activateServer(store, fixture.server);
      store.getState().patchContext(fixture.server.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      const forkFetch: typeof fetch = async (input, init) => {
        const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
        const url = new URL(rawUrl);
        const method = init?.method?.toUpperCase() ?? "GET";
        if (url.pathname === `/archives/${fixture.sessionId}/contents`) {
          return jsonResponse(fixture.contents);
        }
        if (url.pathname === "/machines/machine-studio/key-grants" && method === "POST") {
          return jsonResponse({ ok: true });
        }
        if (url.pathname === "/machines/machine-laptop/key-grants" && method === "POST") {
          return jsonResponse({ ok: true });
        }
        if (url.pathname === `/archives/${fixture.sessionId}/fork` && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { newSessionId: string };
          return jsonResponse({ newSessionId: body.newSessionId, archiveId: `archive-${body.newSessionId}` });
        }
        return jsonResponse({ error: "not found" }, 404);
      };
      return renderComponent(
        store,
        controller,
        <ForkSessionDialog
          sessionId={fixture.sessionId}
          cwd="C:/work/cadre"
          targetMachines={[
            { machineId: "machine-studio", name: "Studio Workstation", publicKey: studioKey.publicKey, online: true },
            { machineId: "machine-laptop", name: "Travel Laptop", publicKey: laptopKey.publicKey, online: true },
          ]}
          newSessionId={() => "session-fork-scenario"}
          onClose={() => undefined}
          fetchImpl={forkFetch}
        />,
      );
    },
  },
  {
    id: "recovery-config",
    title: "Recovery Config",
    description: "Workspace recovery settings for guardian and org-key provisioning.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const userKey = generateSigningKeyPair();
      const recoveryFetch: typeof fetch = async () => jsonResponse({ ok: true });
      return renderComponent(
        store,
        controller,
        <RecoveryConfigPanel
          relayUrl="http://relay.test"
          token="scenario-token"
          userId="gui-scenario"
          workspaceId="workspace-core"
          uskB64={userKey.secretKey}
          guardianDevices={recoveryDeviceOptions("guardian", 3)}
          adminDevices={recoveryDeviceOptions("admin", 5)}
          initialMode="guardians"
          fetchImpl={recoveryFetch}
        />,
      );
    },
  },
  /*
   * Recovery rotation, three screenshots deep, because the copy *is* the feature here.
   *
   * The consent screen carries the one thing a user can most easily come away believing wrongly --
   * that rotating a code contains a leak -- so it needs to be reviewable as rendered rather than as
   * source. `AccountSettings` is rendered directly rather than through `SettingsModal` for the reason
   * `recovery-config` is: the seams that decide which of the three row states appears are props, and
   * the modal (correctly) passes none.
   */
  {
    id: "settings-account-local",
    title: "Settings - Local profile",
    description: "Account settings with the local display name and no relay memberships.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      store.getState().setName("Ada Lovelace");
      return renderComponent(store, controller, <SettingsModal open onClose={() => {}} initialSection="account" />);
    },
  },
  {
    id: "settings-account",
    title: "Settings - Account",
    description: "Recovery status per joined server: rotatable, no key on this device, never set up.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      // A real keypair, because the row is only rotatable when the held secret derives the account's
      // public key -- a placeholder would render the key-mismatch row instead.
      const accountKey = generateSigningKeyPair();
      const signedIn: JoinedServer = { ...RELAY_USER, usk: accountKey.secretKey };
      store.setState({
        servers: [
          signedIn,
          {
            ...RELAY_USER,
            serverId: "http://staging.relay.test#gui-scenario",
            relayUrl: "http://staging.relay.test",
            usk: undefined,
            recoverySecretKey: undefined,
          },
          {
            ...RELAY_USER,
            serverId: "http://fresh.relay.test#gui-scenario",
            relayUrl: "http://fresh.relay.test",
          },
        ],
      });
      // Only the first membership is signed in here, which is what puts both halves of the picture
      // control in one shot: a row that can change its face, and two that say why they cannot.
      store.getState().ensureContextForServer(signedIn);
      store.getState().patchContext(signedIn.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      const faces = drawnFaceFetch();
      const withPicture: typeof fetch = async (input, init) => (
        String(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
          .startsWith(signedIn.relayUrl)
          ? await faces(input, init)
          : new Response("", { status: 404 })
      );
      // Provisioned everywhere but the third host, so all three rows appear at once.
      const statusImpl: AccountSettingsProps["statusImpl"] = async (relayUrl) => ({
        provisioned: !relayUrl.includes("fresh"),
        recoveryPublicKey: relayUrl.includes("fresh") ? null : accountKey.publicKey,
        devicesMissingWrap: [],
      });
      return renderComponent(
        store,
        controller,
        <AccountSettings statusImpl={statusImpl} fetchImpl={withPicture} />,
      );
    },
  },
  /*
   * #980, owner decision 2026-10-26: an account that chose Secure tier keeps it and is told so, read
   * only. Two memberships so the shot shows both halves: the Secure account carries the note, the
   * default-mode one beneath it shows nothing new.
   */
  {
    id: "settings-account-secure-mode",
    title: "Settings - Account (Secure mode)",
    description: "The read-only Secure mode note on an account that chose it, and none on a default account.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const accountKey = generateSigningKeyPair();
      store.setState({
        servers: [
          { ...RELAY_USER, usk: accountKey.secretKey },
          {
            ...RELAY_USER,
            serverId: "http://default.relay.test#gui-scenario",
            relayUrl: "http://default.relay.test",
            usk: accountKey.secretKey,
          },
        ],
      });
      const statusImpl: AccountSettingsProps["statusImpl"] = async (relayUrl) => {
        const chose = !relayUrl.includes("default");
        return {
          provisioned: true,
          recoveryPublicKey: accountKey.publicKey,
          devicesMissingWrap: [],
          rootWrapKinds: chose ? [] : ["password"],
          secure: chose,
          secureTierChosen: chose,
        };
      };
      return renderComponent(store, controller, <AccountSettings statusImpl={statusImpl} />);
    },
  },
  {
    id: "settings-account-consent",
    title: "Settings - Account (consent)",
    description: "The warning shown before a code is regenerated, including the leaked-code caveat.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const accountKey = generateSigningKeyPair();
      store.setState({ servers: [{ ...RELAY_USER, usk: accountKey.secretKey }] });
      const statusImpl: AccountSettingsProps["statusImpl"] = async () => ({
        provisioned: true,
        recoveryPublicKey: accountKey.publicKey,
        devicesMissingWrap: [],
      });
      return renderComponent(
        store,
        controller,
        <AutoClickByLabel label="Regenerate recovery code">
          <AccountSettings statusImpl={statusImpl} />
        </AutoClickByLabel>,
      );
    },
  },
  {
    id: "settings-account-export-key",
    title: "Settings - Account (export recovery key)",
    description: "The warning shown before the recovery key is exported: the file is the account.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const accountKey = generateSigningKeyPair();
      store.setState({ servers: [{ ...RELAY_USER, usk: accountKey.secretKey }] });
      const statusImpl: AccountSettingsProps["statusImpl"] = async () => ({
        provisioned: true,
        recoveryPublicKey: accountKey.publicKey,
        devicesMissingWrap: [],
      });
      return renderComponent(
        store,
        controller,
        // `exportKeyAvailable`, because a scenario runs in a browser page with no Tauri host, and
        // the desktop render is the one worth a picture.
        <AutoClickByLabel label="Export recovery key">
          <AccountSettings statusImpl={statusImpl} exportKeyAvailable exportKeyImpl={async () => false} />
        </AutoClickByLabel>,
      );
    },
  },
  {
    id: "settings-account-delete",
    title: "Settings - Account (delete)",
    description: "The account-deletion confirm: what is deleted, and the password it needs (#747).",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const accountKey = generateSigningKeyPair();
      const signedIn: JoinedServer = { ...RELAY_USER, usk: accountKey.secretKey };
      store.setState({ servers: [signedIn] });
      store.getState().ensureContextForServer(signedIn);
      store.getState().patchContext(signedIn.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      const statusImpl: AccountSettingsProps["statusImpl"] = async () => ({
        provisioned: true,
        recoveryPublicKey: accountKey.publicKey,
        devicesMissingWrap: [],
      });
      return renderComponent(
        store,
        controller,
        <AutoClickByLabel label="Delete account...">
          <AccountSettings statusImpl={statusImpl} fetchImpl={async () => new Response("", { status: 404 })} />
        </AutoClickByLabel>,
      );
    },
  },
  {
    id: "settings-account-export",
    title: "Settings - Account (download my data)",
    description: "The data export (#992): the control beside account deletion, after a file was saved.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const accountKey = generateSigningKeyPair();
      const signedIn: JoinedServer = { ...RELAY_USER, usk: accountKey.secretKey };
      store.setState({ servers: [signedIn] });
      store.getState().ensureContextForServer(signedIn);
      store.getState().patchContext(signedIn.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      const statusImpl: AccountSettingsProps["statusImpl"] = async () => ({
        provisioned: true,
        recoveryPublicKey: accountKey.publicKey,
        devicesMissingWrap: [],
      });
      // Both seams stubbed: a scenario page has neither a relay nor a native save dialog, and the
      // state worth a picture is the confirmation after the dialog was accepted.
      const exportDataImpl: AccountSettingsProps["exportDataImpl"] = async () => ({
        kind: "exported",
        filename: "cadre-account-export-2026-10-26.json",
        bytes: new TextEncoder().encode("{}"),
      });
      const saveDataImpl: AccountSettingsProps["saveDataImpl"] = async () => ({ saved: true, confirmed: true });
      return renderComponent(
        store,
        controller,
        <AutoClickByLabel label="Download my data">
          <AccountSettings
            statusImpl={statusImpl}
            fetchImpl={async () => new Response("", { status: 404 })}
            exportDataImpl={exportDataImpl}
            saveDataImpl={saveDataImpl}
          />
        </AutoClickByLabel>,
      );
    },
  },
  {
    id: "settings-account-new-code",
    title: "Settings - Account (new code)",
    description: "The regenerated code with Copy and Save to file, reached through the consent step.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const accountKey = generateSigningKeyPair();
      store.setState({ servers: [{ ...RELAY_USER, usk: accountKey.secretKey }] });
      const statusImpl: AccountSettingsProps["statusImpl"] = async () => ({
        provisioned: true,
        recoveryPublicKey: accountKey.publicKey,
        devicesMissingWrap: [],
      });
      // A fixed code, since a screenshot of a random one changes every run and reviews as a diff.
      const rotateImpl: AccountSettingsProps["rotateImpl"] = async () => ({
        status: "rotated",
        code: "QRST-7HJK-2WXY-4MNP",
      });
      return renderComponent(
        store,
        controller,
        <AutoClickByLabel label={["Regenerate recovery code", "Generate a new code"]}>
          <AccountSettings statusImpl={statusImpl} rotateImpl={rotateImpl} />
        </AutoClickByLabel>,
      );
    },
  },
  {
    id: "settings-account-approvals",
    title: "Settings - Account (machine waiting)",
    description: "A second machine waiting to be added, with the code to compare against its screen.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const accountKey = generateSigningKeyPair();
      const signedIn: JoinedServer = { ...RELAY_USER, usk: accountKey.secretKey, deviceId: "d-self" };
      store.setState({ servers: [signedIn] });
      // The panel lists over a bearer token from *this membership's* context, so a row with no
      // token renders the "sign in on this server" line instead of the list.
      store.getState().ensureContextForServer(signedIn);
      store.getState().patchContext(signedIn.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      // A fixed key, so the six digits in the screenshot are the same every run -- a random one
      // changes the image on every capture and reviews as a diff.
      const joinerKey = "5dc35fmmk4uBIQAfDTw2u4FkTvQrd20HV5oGbEslO4c=";
      const statusImpl: AccountSettingsProps["statusImpl"] = async () => ({
        provisioned: true,
        recoveryPublicKey: accountKey.publicKey,
        devicesMissingWrap: ["d-2"],
        rootWrapKinds: ["code", "password"],
        secure: false,
      });
      const listImpl: AccountSettingsProps["listImpl"] = async () => [
        { deviceId: "d-self", publicKey: RELAY_USER.publicKey, name: "This machine", revokedAt: null },
        { deviceId: "d-2", publicKey: joinerKey, name: "Ada's laptop", revokedAt: null },
      ];
      return renderComponent(
        store,
        controller,
        <AccountSettings statusImpl={statusImpl} listImpl={listImpl} />,
      );
    },
  },
  {
    id: "recovery-ceremony",
    title: "Recovery Ceremony",
    description: "Manual quorum share entry for guardian or org-key recovery.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(
        store,
        controller,
        // The check is bound to a throwaway key, so pasting arbitrary shares here reports the
        // mismatch rather than "recovering" something (issue #143) - which is the state worth
        // looking at, since a real ceremony's success leaves no visible trace in this dialog.
        <RecoveryCeremonyDialog
          flow="guardians"
          check={matchesPublicKey(generateSigningKeyPair().publicKey)}
          threshold={2}
          onRecovered={() => undefined}
          onClose={() => undefined}
        />,
      );
    },
  },
  {
    /**
     * Codex's tool-use design with its flaw fixed (#1029): one quiet line per call, a Shell card with
     * `$ command`, the output and the exit code — and the long line **wrapped**, where the reference
     * cuts it and scrolls sideways. Opened: the long command, the long output (capped, with "Show full
     * output"), and the in-flight call. Left closed: the grouped pair, which reads "Ran …" as one row.
     */
    id: "tool-rows",
    title: "Tool rows",
    description: "Tool calls as quiet lines: a long command, long wrapped output, an error, a group and a running call.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-tool-rows", toolRowsTranscript(), { vendor: "codex" });
      return renderComponent(
        store,
        controller,
        <ScenarioToolRows sessionId={sessionId} openTargets={["$outDir", "pip install openai", "generate.py"]} />,
      );
    },
  },
  {
    id: "tool-file-details",
    title: "Tool file details",
    description: "Separate file rows with create/edit/delete labels and inline diffs.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const imagePath = `${EDITOR_CWD}/out/shots/front.svg`;
      installMemoryFileSystem(chatImageRowFiles());
      const changes = [
        { path: "C:/work/cadre/application/client/src/components/window-layout/tool-details/App.tsx", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-export const title = 'Old';\n+export const title = 'New';" },
        { path: "C:\\workspace\\client\\src\\new.ts", kind: { type: "add" }, diff: "+export const enabled = true;" },
        { path: "/workspace/client/src/gone.ts", kind: { type: "delete" }, diff: "-export const legacy = true;" },
      ];
      const sessionId = seedActiveTranscript(store, "session-tool-files", [
        { kind: "user_message", data: { text: "Update the files and check the result." } },
        { kind: "tool_call", data: { toolCallId: "files", name: "fileChange", input: { changes } } },
        { kind: "tool_result", data: { toolCallId: "files", output: "completed", changes } },
        { kind: "tool_call", data: { toolCallId: "check", name: "Bash", input: { command: "git status --short" } } },
        { kind: "tool_result", data: { toolCallId: "check", output: "Unable to check status", isError: true, exitCode: 1 } },
        { kind: "tool_call", data: { toolCallId: "view", name: "view_image", input: { path: imagePath } } },
        { kind: "tool_result", data: { toolCallId: "view", output: "" } },
        { kind: "assistant_text", data: { text: "The files are updated." } },
      ], { vendor: "codex" });
      return renderComponent(store, controller, <ScenarioToolRows sessionId={sessionId} openTargets={[]} />);
    },
  },
  {
    id: "codex-exec-activities",
    title: "Codex exec activities",
    description: "Codex wrapper calls retain file-edit and command labels with their original input and result.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-codex-exec", [
        { kind: "user_message", data: { text: "Update the file and run tests." } },
        { kind: "tool_call", data: { toolCallId: "edit", name: "exec", input: { input: 'text(await tools.apply_patch("*** Update File: src/a.ts"));' } } },
        { kind: "tool_result", data: { toolCallId: "edit", output: "Patch applied." } },
        { kind: "assistant_text", data: { text: "The file is updated." } },
        { kind: "tool_call", data: { toolCallId: "run", name: "exec", input: { input: 'text(await tools.exec_command({cmd: "pnpm test"}));' } } },
        { kind: "tool_result", data: { toolCallId: "run", output: "Tests passed." } },
        { kind: "assistant_text", data: { text: "Tests passed." } },
        { kind: "tool_call", data: { toolCallId: "mixed", name: "exec", input: { input: 'await tools.apply_patch("*** Update File: src/b.ts"); text(await tools.exec_command({cmd: "pnpm lint"}));' } } },
        { kind: "tool_result", data: { toolCallId: "mixed", output: "Patch and lint finished." } },
        { kind: "assistant_text", data: { text: "Lint finished. Checking the commands in parallel." } },
        { kind: "tool_call", data: { toolCallId: "batch", name: "exec", input: { input: 'const results = await Promise.allSettled([tools.exec_command({cmd: "pnpm test"}), tools.exec_command({cmd: "pnpm lint"}), tools.exec_command({cmd: "git diff --check"})]); results.forEach(text);' } } },
        { kind: "tool_result", data: { toolCallId: "batch", output: "Script completed\nWall time: 2.5 seconds\nOutput:\n\n" + [0, 1, 2].map((i) => JSON.stringify({ status: "fulfilled", value: { chunk_id: `cmd-${i}`, output: `Command ${i} output`, wall_time_seconds: [1.2, 2.3, 0.5][i], exit_code: i === 1 ? 1 : 0 } })).join("\n") } },
        { kind: "assistant_text", data: { text: "Parallel checks completed." } },
        { kind: "tool_call", data: { toolCallId: "process", name: "exec", input: { input: 'await tools.write_stdin({session_id: 42, chars: ""}); await tools.write_stdin({session_id: 42, chars: "yes\\n"});' } } },
        { kind: "tool_result", data: { toolCallId: "process", output: "Output received and input sent." } },
        { kind: "assistant_text", data: { text: "Starting a background check." } },
        { kind: "tool_call", data: { toolCallId: "background", name: "exec_command", input: { cmd: "verify-background" } } },
        { kind: "tool_result", data: { toolCallId: "background", output: "Chunk ID: bg\nWall time: 1 seconds\nProcess running with session ID 99\nOutput:\nCheck started.\n" } },
        { kind: "tool_call", data: { toolCallId: "background-poll", name: "write_stdin", input: { session_id: 99, chars: "yes\n" } } },
        { kind: "tool_result", data: { toolCallId: "background-poll", output: "Chunk ID: bg\nWall time: 2 seconds\nProcess exited with code 0\nFinal output:\nCheck finished." } },
        { kind: "assistant_text", data: { text: "Inspecting the result." } },
        { kind: "tool_call", data: { toolCallId: "js", name: "js", input: { title: "Reading the test results", code: "console.log(results)" } } },
        { kind: "tool_result", data: { toolCallId: "js", output: "16 tests passed" } },
        { kind: "tool_call", data: { toolCallId: "unfinished", name: "exec_command", input: { cmd: "check-detached-process" } } },
        { kind: "tool_result", data: { toolCallId: "unfinished", output: "Chunk ID: detached\nWall time: 1 seconds\nProcess running with session ID 11\nOutput:\nProcess started." } },
        { kind: "assistant_text", data: { text: "Finished." } },
        { kind: "status", data: { phase: "task_complete", durationMs: 82_000 } },
        { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
      ], { vendor: "codex", state: "alive" });
      return renderComponent(store, controller, <ScenarioToolRows sessionId={sessionId} openTargets={[]} />);
    },
  },
  {
    id: "codex-native-command-outputs",
    title: "Codex native command outputs",
    description: "Native command items pair reversed parallel completions with distinct input and output sections.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-native-codex-commands", [
        { kind: "user_message", data: { text: "Check the changes and run tests." } },
        { kind: "tool_call", data: { toolCallId: "native-parallel", name: "exec", input: { input:
          'await Promise.all([tools.exec_command({cmd: "git status --short", workdir: "/workspace/project", max_output_tokens: 1500}), tools.exec_command({cmd: "pnpm test", workdir: "/workspace/project"})]);' } } },
        { kind: "status", data: { phase: "codex_command_completed", detail: {
          id: "native-tests", command: ["/bin/zsh", "-lc", "pnpm test"], cwd: "file:///workspace/project", output: "Tests passed: 12", exitCode: 0, durationMs: 2300, isError: false,
        } } },
        { kind: "status", data: { phase: "codex_command_completed", detail: {
          id: "native-status", command: ["/bin/zsh", "-lc", "git status --short"], cwd: "file:///workspace/project", output: " M README.md\n M src/main.ts", exitCode: 0, durationMs: 1200, isError: false,
        } } },
        { kind: "tool_result", data: { toolCallId: "native-parallel", output: "Script completed\nWall time: 2.5 seconds\nOutput:\n\n" } },
        { kind: "assistant_text", data: { text: "Checks completed." } },
        { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
      ], { vendor: "codex", state: "alive" });
      return renderComponent(store, controller, <ScenarioToolRows sessionId={sessionId} openTargets={[]} />);
    },
  },
  {
    /** The same rows in a narrow pane, where wrapping is what keeps the output readable at all. */
    id: "tool-rows-narrow",
    title: "Tool rows (narrow pane)",
    description: "The tool rows at 560px: long commands and output lines wrap, and nothing scrolls sideways.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store, "session-tool-rows", toolRowsTranscript(), { vendor: "codex" });
      return renderComponent(
        store,
        controller,
        <ScenarioToolRows sessionId={sessionId} openTargets={["$outDir", "pip install openai"]} width={560} />,
      );
    },
  },
  {
    /**
     * Codex's reasoning gets its own rows during a live round.
     */
    id: "tool-rows-thinking-codex",
    title: "Tool rows - live thinking (Codex)",
    description: "Live Codex reasoning between tool rows.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-tool-thinking", toolThinkingTranscript("codex"), { vendor: "codex" });
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /**
     * Each group header summarised by kind (#1094): "Ran 3 commands", "Edited 2 files", "Created 2
     * agents", a two-kind run, a four-kind run that names its two largest and counts the rest, and a
     * mixed run still in flight. Its `-dark` twin is the other theme; the zh-CN shots switch the
     * locale on this same page rather than duplicating it.
     */
    id: "tool-rows-summary",
    title: "Tool rows - group headers by kind",
    description: "Every group header case: uniform commands, edits and agents, two kinds, four kinds, and one running.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = seedActiveTranscript(store, "session-tool-summary", toolSummaryTranscript());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "tool-rows-summary-dark",
    title: "Tool rows - group headers by kind (dark)",
    description: "The same group headers under the dark tokens.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store, "session-tool-summary", toolSummaryTranscript());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    /** The same behaviour for Claude, whose thinking arrives as `agent_thought_chunk`. */
    id: "tool-rows-thinking-claude",
    title: "Tool rows - live thinking (Claude)",
    description: "Live Claude reasoning between tool rows.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store, "session-tool-thinking", toolThinkingTranscript("claude"));
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "tool-calls",
    title: "Tool Calls",
    description: "A running Claude session with rich tool call and result payloads.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = "session-tool-calls";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 5 }),
        { active: true },
      );
      seedTranscript(store, sessionId, [
        { kind: "status", data: { phase: "session started" } },
        { kind: "assistant_text", data: { text: "I will inspect the transcript rendering path and summarize the output." } },
        {
          kind: "tool_call",
          data: {
            toolCallId: "tool-read-transcript",
            name: "Read",
            input: {
              file_path: "packages/client/src/components/TranscriptView.tsx",
              start_line: 1,
              end_line: 240,
              include_line_numbers: true,
              reason:
                "Inspect the full transcript component so tool call and tool result events can render their payloads without changing non-tool transcript output.",
            },
          },
        },
        {
          kind: "tool_result",
          data: {
            toolCallId: "tool-read-transcript",
            output:
              "TranscriptView.tsx currently routes every event through lineFor.\n" +
              "The tool_call branch only prints the tool name, and the tool_result branch only prints the tool call id.\n" +
              "Both event payloads already include structured data that can be shown in a details block while preserving the existing transcript container and color classes.",
          },
        },
        {
          kind: "tool_call",
          data: { toolCallId: "tool-summary", name: "Summarize", input: { target: "TranscriptView", format: "json" } },
        },
        {
          kind: "tool_result",
          data: {
            toolCallId: "tool-summary",
            output: {
              files: ["packages/client/src/components/TranscriptView.tsx"],
              changes: ["render tool input JSON", "render result content", "preserve non-tool output"],
              complete: true,
            },
          },
        },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "agent-question",
    title: "Agent Question",
    description: "The agent is asking, and the composer is inert until it is answered or skipped.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = "session-question";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 6 }),
        { active: true },
      );
      seedTranscript(store, sessionId, [...transcriptSample(), agentQuestionEvent("request-q1")]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "codex-mcp-pending",
    title: "Codex MCP call pending",
    description: "A CUA call stays visible after command approval; the resolved approval leaves the composer.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = "session-codex-mcp";
      seedMachines(store, [MACHINES[0]]);
      seedSession(store, { ...claudeSession(sessionId, "/projects/pond-kitchen", {
        machineId: "machine-studio", lastSeq: 6,
      }), vendor: "codex" }, { active: true });
      seedTranscript(store, sessionId, [
        { ts: minutesAgo(40), kind: "user_message", data: { text: "Inspect the macOS game window", userId: "u-1", name: "Ann" } },
        { ts: minutesAgo(40), kind: "permission_request", data: { requestId: "r-1", tool: "commandExecution" } },
        { ts: minutesAgo(40), kind: "approval_resolved", data: { requestId: "r-1", decision: "allow", name: "Ann" } },
        { ts: minutesAgo(40), kind: "assistant_text", data: { text: "The game is running. I am checking its window." } },
        { ts: minutesAgo(40), kind: "tool_call", data: { toolCallId: "mcp-1", name: "mcp__cua_repl__js",
          input: { code: "await cua.getApp('鱼塘小馆')" } } },
        { ts: minutesAgo(40), kind: "state_update", data: { state: "running" } },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "no-approval-mode",
    title: "No-approval mode (#1417)",
    description:
      "A session with approvals switched off: the gate's automatic approvals stay out of the chat, so only the tool calls and their results show.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = "session-no-approval";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        { ...claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 12 }), permissionMode: "bypass" },
        { active: true },
      );
      // What a daemon from before #1417 produced for every call, now marked `automatic`.
      const automatic = (requestId: string, tool: string, input: Record<string, unknown>) => [
        { ts: minutesAgo(9), kind: "permission_request" as const, data: { requestId, tool, input } },
        {
          ts: minutesAgo(9),
          kind: "approval_resolved" as const,
          data: { requestId, userId: "u-1", name: "joker", decision: "allow", scope: "once", origin: "local", automatic: true },
        },
      ];
      seedTranscript(store, sessionId, [
        { ts: minutesAgo(10), kind: "user_message", data: { text: "读一下 README.md，再运行 `dir`", userId: "u-1", name: "joker" } },
        ...automatic("toolu_01", "Read", { file_path: "README.md" }),
        { ts: minutesAgo(9), kind: "tool_call", data: { toolCallId: "toolu_01", name: "Read", input: { file_path: "README.md" } } },
        { ts: minutesAgo(9), kind: "tool_result", data: { toolCallId: "toolu_01", output: "# CADRE\n\nA multi-agent control plane." } },
        ...automatic("toolu_02", "Bash", { command: "dir" }),
        { ts: minutesAgo(8), kind: "tool_call", data: { toolCallId: "toolu_02", name: "Bash", input: { command: "dir" } } },
        { ts: minutesAgo(8), kind: "tool_result", data: { toolCallId: "toolu_02", output: "README.md  crates  packages  services" } },
        { ts: minutesAgo(8), kind: "assistant_text", data: { text: "README 介绍了 CADRE；目录里有 crates、packages 和 services。" } },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "local-attribution",
    title: "Local approval and disabled file writes (#893)",
    description:
      "A session started in the home directory is told CADRE will not write files there, and an approval from a local connection names its claimed decider as unverified.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = "session-local-attribution";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "/Users/ann", { machineId: "machine-studio", lastSeq: 6 }),
        { active: true },
      );
      seedTranscript(store, sessionId, [
        { ts: minutesAgo(12), kind: "status", data: { phase: "spawned" } },
        {
          ts: minutesAgo(12),
          kind: "status",
          data: {
            phase: "fs_writes_disabled",
            reason:
              "It is your home directory, which is too broad for CADRE to write files in. Start the session in a project folder to edit files from CADRE.",
          },
        },
        { ts: minutesAgo(11), kind: "user_message", data: { text: "List what is in my notes folder", userId: "u-1", name: "Ann" } },
        { ts: minutesAgo(11), kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
        {
          ts: minutesAgo(10),
          kind: "approval_resolved",
          data: { requestId: "r-1", userId: "u-1", name: "Ann", decision: "allow", scope: "once", origin: "local" },
        },
        { ts: minutesAgo(10), kind: "assistant_text", data: { text: "Your notes folder has three files." } },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "permission-prompt",
    title: "Permission Prompt",
    description: "Running session with a pending permission request.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = "session-permission";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 6 }),
        { active: true },
      );
      seedTranscript(store, sessionId, [...transcriptSample(), permissionRequestEvent("request-1", "Bash")]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  /*
    `multi-machine-roster` stood here: a `SessionSidebar` of sessions on two machines beside the open
    relay picker. It went with `SessionSidebar` itself, which was mounted in no shipping surface, and
    both of its halves already have a scenario that shows the surface a user actually sees -
    `sidebar-default` seeds sessions on both machines and groups them under host headings in the real
    chat list, and `relay-picker` below is the same picker with the same roster.
  */
  {
    id: "relay-picker",
    title: "Workspace Settings — machines",
    description: "The machine roster in workspace settings: online status, capability chips, fan-out connect.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      activateServer(store);
      seedMachines(store, MACHINES);
      return renderComponent(
        store,
        controller,
        <div className="h-full p-4">
          <MachinesSection />
        </div>,
      );
    },
  },
  /*
    The same section with no *active* relay server - the state that used to render a
    relay-URL / invite-code / display-name join form POSTing to `/enroll/user`, a route the relay
    does not serve, so it could only ever answer `enroll failed (404)` (#40). Two scenarios because
    the state has two causes needing different advice, and the wrong one would be a fresh lie:
    `relay-controls-no-workspace` is the reachable one in the shipping app - workspace settings opens
    from the sidebar in every context, so a user on a server who is viewing the local context lands
    here and must be told to switch workspaces, not to join a server they are already on.
  */
  {
    id: "relay-controls-no-workspace",
    title: "Machines — no relay workspace",
    description: "Machines for a user on a server whose active workspace is local: points at the sidebar, no join form.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      // Server persisted but never made active: the active context stays "local".
      store.getState().addServer(RELAY_USER);
      return renderComponent(
        store,
        controller,
        <div className="h-full p-4">
          <MachinesSection />
        </div>,
      );
    },
  },
  {
    id: "relay-controls-signed-out",
    title: "Machines — no server joined",
    description: "Machines with no server joined at all: names the rail's corner, no join form.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(
        store,
        controller,
        <div className="h-full p-4">
          <MachinesSection />
        </div>,
      );
    },
  },
  /*
    Workspace settings, the home the shell grew when the `ConnectionBar` header was deleted - now a
    page in the editor area rather than a 560x820 dialog, reached from the sidebar's workspace nav.

    Three shots because the page is *role-dependent* and that is the whole point of it: an owner sees
    live controls, a member sees the same controls disabled with a reason, and the invite section has
    a before and an after. A screenshot of the owner alone would prove nothing about the gate, which
    is the part a relay 401 would otherwise be the first to tell anybody about.
  */
  {
    id: "workspace-settings-owner",
    title: "Workspace Settings — owner",
    description:
      "The workspace settings page for an owner, on its first rail entry: General, with rename "
      + "enabled. The rail down the left holds the workspace's name and its five sections - "
      + "General, Invite, Connection, Machines and Members, the roster that used to be a page of "
      + "its own.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "owner");
      return renderComponent(store, controller, <WorkspaceSettingsPage />);
    },
  },
  {
    id: "workspace-settings-member",
    title: "Workspace Settings — member",
    description:
      "The same page for a plain member: rename disabled, with the reason on the control rather "
      + "than hidden, so a member can see what to ask for - and Invite one rail row down is gated "
      + "the same way, while Members at the bottom of the rail says whom to ask.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "member");
      return renderComponent(store, controller, <WorkspaceSettingsPage />);
    },
  },
  {
    id: "workspace-members",
    title: "Members — the roster and what each role can do",
    description:
      "The Members section of workspace settings, which answers *who can do what here* - a page of "
      + "its own until it became the settings rail's last row. An owner row that cannot be edited, two rows that can, "
      + "the add-someone picker, and under each name the `can:` line that spells out what the role "
      + "in the control beside it actually permits.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "owner");
      return renderComponent(
        store,
        // The roster is a relay read, and a scenario has no relay. Stubbed on the controller rather
        // than through `fetchImpl`, because `listWorkspaceMembers` is a controller method: the
        // directory beside it is the one part that *is* a fetch, and `shareFetch` already serves it.
        {
          ...controller,
          listWorkspaceMembers: async () => [
            { userId: "gui-scenario", displayName: "Scenario User", role: "owner" as const, createdAt: "2026-06-25T00:00:00.000Z" },
            { userId: "user-bea", displayName: "Bea", role: "admin" as const, createdAt: "2026-07-02T00:00:00.000Z" },
            { userId: "user-cal", displayName: "Cal", role: "viewer" as const, createdAt: "2026-08-01T00:00:00.000Z" },
          ],
        },
        <WorkspaceSettingsPage section="members" fetchImpl={membersFetch("ok")} />,
      );
    },
  },
  {
    id: "workspace-members-permissions",
    title: "Members — a machine the viewer does not own",
    description:
      "The same roster with the Travel Laptop answering the relay's owner-only 401. This is the "
      + "shot the machines column exists for: absent machines would read as *this person has no "
      + "access there*, which is a different claim and usually a false one, so the refusal is "
      + "counted and said out loud above the list while the machine that did answer is still "
      + "reported in full.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "owner");
      return renderComponent(
        store,
        {
          ...controller,
          listWorkspaceMembers: async () => [
            { userId: "gui-scenario", displayName: "Scenario User", role: "owner" as const, createdAt: "2026-06-25T00:00:00.000Z" },
            { userId: "user-bea", displayName: "Bea", role: "admin" as const, createdAt: "2026-07-02T00:00:00.000Z" },
            { userId: "user-cal", displayName: "Cal", role: "viewer" as const, createdAt: "2026-08-01T00:00:00.000Z" },
          ],
        },
        <WorkspaceSettingsPage section="members" fetchImpl={membersFetch("refused")} />,
      );
    },
  },
  {
    id: "workspace-invite-code",
    title: "Workspace Invite — generated",
    description: "A minted single-use invite: the code, the cadre://join link, and the expiry.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "owner");
      // Relative to now, not a fixed stamp: the line under the code is a *countdown*, and a 2026
      // literal would photograph as "expired" the moment the fixture aged past it.
      const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      return renderComponent(
        store,
        {
          ...controller,
          createWorkspaceInvite: async () => ({
            code: "wsinv_7Q2K4M9XA3TB",
            workspaceId: "workspace-core",
            role: "member" as const,
            expiresAt,
          }),
        },
        <AutoPress label="create invite">
          <WorkspaceSettingsPage section="invite" />
        </AutoPress>,
      );
    },
  },
  /*
    Project settings, whose one page is the project's name.

    Three shots, and the split is the same one the workspace pair needs plus a third the project scope
    has and the workspace scope does not: an owner sees a live control, a member sees it disabled with
    the reason on it, and a *folder nobody registered* sees a field that can never be live and the
    sentence explaining why. A shot of the owner alone would photograph none of the states a reader
    would otherwise first learn about from a relay 401 or from a field that silently does nothing.
  */
  {
    id: "project-settings-owner",
    title: "Project Settings — owner",
    description: "The General page for a workspace owner: the project's name, with Rename live.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "owner");
      return renderComponent(
        store,
        controller,
        <ProjectPanelShot entry={settingsProjectEntry()} />,
      );
    },
  },
  {
    id: "project-settings-member",
    title: "Project Settings — member",
    description: "The same page for a plain member: Rename disabled, with the reason on the control.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "member");
      return renderComponent(
        store,
        controller,
        <ProjectPanelShot entry={settingsProjectEntry()} />,
      );
    },
  },
  {
    id: "project-settings-unregistered",
    title: "Project Settings — an unclaimed folder",
    description: "A directory sessions are running in that no project claims: named after itself, and told so.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedManagedWorkspace(store, "owner");
      return renderComponent(
        store,
        controller,
        <ProjectPanelShot entry={settingsFolderEntry()} />,
      );
    },
  },
  /*
    The project panels (the new-project and edit-project pages that replaced the two dialogs), in the
    whole sidebar frame so the page sits where it does in the app: beside the list, in the editor area.

    Four shots. The empty create panel; the same panel with several folders staged, which is the
    multi-folder project a local workspace could previously only build one "Add folder…" at a time; a
    workspace project's create, whose folders span machines; and the edit panel on a project checked out
    on two machines, which has to say where *all* of it is -- this machine's folders above, the other
    machine's below.
  */
  {
    id: "project-new-local",
    title: "New project — local",
    description: "The + beside PROJECTS opens a panel in the editor area: the machine, a folder field with Browse, and detected folders to pick from.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      openNewProject({ kind: "local" });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "project-new-multi-folder",
    title: "New project — several folders",
    description: "Three folders staged before Create: the first names the project, the others are filed under it.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      openNewProject({ kind: "local" }, [
        { path: "C:/work/ledger" },
        { path: "C:/work/ledger-docs" },
        { path: "C:/work/ledger-infra/terraform" },
      ]);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "project-new-org",
    title: "New project — workspace",
    description: "A workspace project: a name, and checkouts on two machines staged with it.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedOrgSpannedProject(store);
      const workspace = store.getState().org!.workspaces[0]!;
      openNewProject({ kind: "org", workspace }, [
        { machineId: "machine-studio", path: "C:/work/ledger" },
        { machineId: "machine-laptop", path: "D:/work/ledger" },
      ]);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "project-edit-other-machines",
    title: "Edit project — folders on other machines",
    description: "Project settings: this computer's editable folder and a read-only folder on another machine.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgSpannedProject(store);
      openProjectSettings({
        entryKey: "org:org-project-cadre",
        projectName: "cadre",
        section: "folders",
      });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "project-edit-local-folders",
    title: "Edit project — a local project with several folders",
    description: "A local project's root folder and the folder filed under it, each removable, with the add field below.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedSidebar(store);
      store.getState().applyEvent({
        type: "project.list.result",
        projects: [
          SIDEBAR_PROJECT,
          { ...SIDEBAR_PROJECT, projectId: "project-cadre-docs", name: "cadre-docs", path: "C:/work/cadre-docs", parentProjectId: "project-cadre" },
        ],
      });
      openProjectSettings({
        entryKey: "project-cadre",
        projectName: "cadre",
        section: "folders",
      });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "project-edit-local-named",
    title: "Edit project — a local project with a name of its own",
    description: "A local project the user renamed: the box holds a name the machine's registry has no field for, and Rename is live with nobody to ask.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedSidebar(store);
      store.getState().applyEvent({
        type: "project.list.result",
        projects: [SIDEBAR_PROJECT],
      });
      // What a rename wrote: the name, against the key the model names a project by -- its root
      // folder's identity, which is what `ProjectGeneralSection` passes back from the record.
      store.getState().renameLocalProject(folderKey(SIDEBAR_PROJECT.machineId, SIDEBAR_PROJECT.projectId), "Cadre Platform");
      openProjectSettings({
        entryKey: "project-cadre",
        projectName: "Cadre Platform",
      });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  /*
    The move confirm, in its two provenances.

    The dialog is one component and the shots are of the *sentence*, because that is the only part
    that differs. A holder found in the store always has a name; a holder found by the relay refusing
    the create (#383) may not, and the empty string that arrives then used to reach the screen as
    "is already part of ." -- a sentence that reads as a broken app rather than as a fact about what
    the relay would disclose. The pair is what shows the substitution reads as a sentence either way.
  */
  /*
    Worktrees (#1138): the list, the create dialog, and the two remove confirmations.

    Five shots, and each exists because it is a *different sentence* rather than a different
    decoration. The list has three states a reader meets in order -- a repository with none ("what is
    a worktree"), a repository with four (one of them the main checkout, one dirty, one with a chat
    running in it, one whose directory is gone, and the last with no chat ever), and a project whose
    VCS cannot isolate at all. The dialogs are the two destructive flows: a clean removal, where the
    only question is the branch, and a dirty one, where the reader is asked a second and narrower
    question about files that are about to stop existing.

    Both themes for the list and for the dirty confirmation, because the destructive ink and the
    warning both have to read on a light background as well as a dark one.
  */
  {
    id: "project-worktrees-list",
    title: "Project Settings — worktrees",
    description: "A repository's linked checkouts: the main one, a dirty one, one a chat is running in, and one whose directory is gone.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner");
      return renderComponent(
        store,
        controller,
        <div className="w-[820px] max-w-[90vw] p-4"><WorktreesSection entry={worktreeProjectEntry()} /></div>,
      );
    },
  },
  {
    id: "project-worktrees-list-dark",
    title: "Project Settings — worktrees (dark)",
    description: "The same page on a dark background: the destructive ink and the missing marker both have to read.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedWorktreeProject(store, "owner");
      return renderComponent(
        store,
        controller,
        <div className="w-[820px] max-w-[90vw] p-4"><WorktreesSection entry={worktreeProjectEntry()} /></div>,
      );
    },
  },
  /*
    #1385: idle worktrees. The list with the "can be discarded" badge and the cleanup button, and the
    cleanup dialog with the two idle rows measured and selected.
  */
  {
    id: "project-worktrees-idle",
    title: "Project Settings — idle worktrees",
    description: "Two finished, clean checkouts marked as discardable, and the Clean up idle button.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner", { idle: true });
      return renderComponent(
        store,
        controller,
        <div className="w-[820px] max-w-[90vw] p-4"><WorktreesSection entry={worktreeProjectEntry()} /></div>,
      );
    },
  },
  {
    id: "project-worktrees-idle-cleanup",
    title: "Clean up idle worktrees",
    description: "The batch cleanup: each idle worktree with its size, picked for removal before a confirmation.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedWorktreeProject(store, "owner", { idle: true });
      return renderComponent(
        store,
        controller,
        <IdleWorktreesDialog machineId={WORKTREE_PROJECT.machineId} onClose={() => {}} />,
      );
    },
  },
  {
    id: "project-worktrees-empty",
    title: "Project Settings — no worktrees yet",
    description: "A repository with none: what a worktree is, and the button that makes one.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner", { onlyPrimary: true });
      return renderComponent(
        store,
        controller,
        <div className="w-[820px] max-w-[90vw] p-4"><WorktreesSection entry={worktreeProjectEntry()} /></div>,
      );
    },
  },
  {
    id: "project-worktrees-unavailable",
    title: "Project Settings — a folder that cannot isolate",
    description: "A non-repository project says so rather than showing an empty worktree list.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner", { isolation: "none" });
      return renderComponent(
        store,
        controller,
        <div className="w-[820px] max-w-[90vw] p-4"><WorktreesSection entry={worktreeProjectEntry({
          ...WORKTREE_PROJECT, vcs: { ...WORKTREE_PROJECT.vcs, capabilities: { ...WORKTREE_PROJECT.vcs.capabilities, isolation: "none" } },
        })} /></div>,
      );
    },
  },
  {
    id: "project-worktrees-member",
    title: "Project Settings — worktrees, read-only",
    description: "An observer may list them and may not change them: New worktree and Remove are absent, not refused.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "observer");
      return renderComponent(
        store,
        controller,
        <div className="w-[820px] max-w-[90vw] p-4"><WorktreesSection entry={worktreeProjectEntry()} /></div>,
      );
    },
  },
  {
    id: "project-worktree-create",
    title: "New worktree…",
    description: "The name, the base it defaults to, and the rule the field validates against.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner", { onlyPrimary: true });
      return renderComponent(store, controller, <WorktreeCreateShot />);
    },
  },
  {
    id: "project-worktree-create-dark",
    title: "New worktree… (dark)",
    description: "The same dialog on a dark background.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedWorktreeProject(store, "owner", { onlyPrimary: true });
      return renderComponent(store, controller, <WorktreeCreateShot />);
    },
  },
  {
    id: "project-worktree-create-refused",
    title: "New worktree — a taken branch",
    description: "The daemon's refusal, routed back under the field that caused it rather than to a notice elsewhere.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner", { onlyPrimary: true });
      return renderComponent(store, controller, <WorktreeCreateShot refused />);
    },
  },
  {
    id: "project-worktree-remove-clean",
    title: "Remove a worktree",
    description: "A clean checkout: what the removal deletes, and the branch question, answered honestly.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner");
      return renderComponent(store, controller, <WorktreeRemoveShot />);
    },
  },
  {
    id: "project-worktree-remove-dirty",
    title: "Remove a worktree with uncommitted changes",
    description: "The second, narrower question: three uncommitted files are named, and deleting them is its own button.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorktreeProject(store, "owner");
      return renderComponent(store, controller, <WorktreeRemoveShot dirty />);
    },
  },
  {
    id: "project-worktree-remove-dirty-dark",
    title: "Remove a worktree with uncommitted changes (dark)",
    description: "The same warning on a dark background.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedWorktreeProject(store, "owner");
      return renderComponent(store, controller, <WorktreeRemoveShot dirty />);
    },
  },
  {
    id: "move-folder-named-holder",
    title: "Move folder — the holder is named",
    description: "The collision the store's own snapshot found: the holding project is known, so it is named.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(
        store,
        controller,
        <MoveFolderConfirm path="C:/work/cadre" holder="Cadre" onCancel={() => {}} onConfirm={() => {}} />,
      );
    },
  },
  {
    id: "move-folder-unnamed-holder",
    title: "Move folder — the holder has no name",
    description: "The same offer built from a relay 409 that disclosed no project name: the sentence still reads.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(
        store,
        controller,
        <MoveFolderConfirm path="C:/work/cadre" holder="" onCancel={() => {}} onConfirm={() => {}} />,
      );
    },
  },
  /*
    Machine settings, one shot per section.

    Several rather than one because the rail is the point: the sections answer different questions
    about the same machine, and a single screenshot could only ever show the page that happened to be
    open. They render {@link MachineSettingsPage} directly, like the workspace-settings shots above
    and for the same reason - the machine name that opens it lives on a chat-list row, which is a
    different scenario's subject.

    Directly means *without* `WorkspacePageHost`, so these shots have no title bar and no close
    button. That is the same trade the workspace-settings shots make: the frame is one component
    photographed by every page in the app, and reproducing it here would only put the same header
    over seventeen more images.
  */
  {
    /*
      The one machine-settings scenario that is the **whole app**, because the claim it exists for
      spans two components that the others deliberately isolate: the machine's name on a chat-list
      row asks for a route, and `WorkspacePageHost` -- mounted in `AppShell`, one level above
      everything a sidebar scenario renders -- is what turns that into a page.

      A component shot cannot make that claim from either end. `sidebarFrame()` has no host, so the
      click would set a route nothing paints; the shots below render the page with a route handed to
      them, so they never exercise a click at all. Driven by `e2e/machine-settings-view.spec.ts`.
    */
    id: "machine-settings-from-row",
    title: "Machine Settings — reached from the row",
    description:
      "The full shell, so the machine name on a chat-list row can be pressed and the page it opens "
      + "can be seen -- the seam the isolated shots below step over from both sides.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "dark" });
      seedMachineAccessIcons(store);
      return renderApp(store, controller);
    },
  },
  {
    id: "machine-settings-general",
    title: "Machine Settings — general, following the default",
    description:
      "A machine nobody has renamed here: the field holds the name its daemon advertises, the helper "
      + "line says it is being followed, and there is no Reset to offer.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      seedMachines(store, [
        machine("machine-studio", "Studio Workstation", true, ["claude", "codex"], "windows", {
          defaultName: "Studio Workstation", nameOverridden: false,
        }),
      ]);
      store.getState().setMachineAccess([{ machineId: "machine-studio", permission: "write", manage: true }]);
      // The machine's own name is a field on this page now (design 2026-09-07 §D3), answered by the
      // machine; unset here, so it photographs its placeholder -- the hostname the daemon reports.
      return renderComponent(
        store,
        { ...controller, async readMachineName() { return { name: null, hostname: "STUDIO-WS", version: "v1" }; } },
        <MachineSettingsPage route={machineSettingsRoute("general")} />,
      );
    },
  },
  {
    id: "machine-settings-general-renamed",
    title: "Machine Settings — general, renamed here",
    description:
      "The override state: the workspace's own name in the field, the machine's own name named in "
      + "the helper line, and Reset to default beside Rename.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      seedMachines(store, [
        machine("machine-studio", "The loud one", true, ["claude", "codex"], "windows", {
          defaultName: "Studio Workstation", nameOverridden: true,
        }),
      ]);
      store.getState().setMachineAccess([{ machineId: "machine-studio", permission: "write", manage: true }]);
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    id: "machine-settings-general-old-relay",
    title: "Machine Settings — general, relay too old",
    description:
      "The reported bug, as it now reads: a relay that predates PATCH /machines/{id} sends no "
      + "defaultName and no manage, and the page blames the relay instead of telling the owner they "
      + "lack a permission they hold.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      // No `defaultName`, no `nameOverridden` — the shape an older relay produces.
      seedMachines(store, [machine("machine-studio", "Studio Workstation", true, ["claude", "codex"], "windows")]);
      // `write` with no `manage`, which is also what that relay answers.
      store.getState().setMachineAccess([{ machineId: "machine-studio", permission: "write" }]);
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    id: "machine-settings-general-read-only",
    title: "Machine Settings — general, no permission to rename",
    description:
      "A workspace member: `write` on the machine and not `manage`, so the field and the button are "
      + "disabled rather than offered and then refused.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      seedMachines(store, [
        machine("machine-studio", "Studio Workstation", true, ["claude", "codex"], "windows", {
          defaultName: "Studio Workstation", nameOverridden: false,
        }),
      ]);
      // `write` beside an empty manage set is the state this scenario exists for: the two gates
      // genuinely disagree for a plain member, and every other section on this page stays editable.
      // `write` with no `manage` is the state this scenario exists for: the two gates genuinely
      // disagree for a plain member, and every other section on this page stays editable.
      store.getState().setMachineAccess([{ machineId: "machine-studio", permission: "write" }]);
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    id: "machine-settings-folders",
    title: "Machine Settings — general",
    description:
      "The merged first section (design 2026-09-02): the name fields, then Local folders under a rule "
      + "with one registered folder and the two ways to add another. The session running in an unclaimed "
      + "folder is what enables Select from detected…, and nothing about it is on the page.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    /*
      The dialog on its own, over the history, because it is what the page's button opens and a
      still image cannot press a button. `folders` is what `LocalFoldersSection` would hand it: the
      chat-list model's `discovered`, filtered to this machine. Built with `buildChatListModel` rather
      than by hand so the shot shows the same counts and times the product would derive.
    */
    id: "machine-settings-detected",
    title: "Machine Settings — detected folders, a real history",
    description:
      "Nine unclaimed folders, including a drive root the list refuses, which is what a machine somebody "
      + "has actually used hands this dialog: grouped by drive, busiest first inside each, with the filter "
      + "and the sort above. Driven by `e2e/machine-settings-detected.spec.ts`.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachines(store, [MACHINES[0]]);
      store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
      /*
        The shape a mirror history really has, which no hand-built fixture of two tidy folders can
        stand in for: a couple of folders with real work in them, a long tail of one-offs, and a
        `claude` run from `D:\` that the list used to offer to register as a project.
      */
      const history: [string, number][] = [
        ["D:/scratch/api", 9],
        ["C:/Users/admin", 6],
        ["D:/games/daodun-godot", 4],
        ["D:/stitch/develop/MyProject", 3],
        ["C:/XboxGames/Minecraft Launcher", 2],
        ["C:/Users/admin/Documents/Unreal Projects/wardrobeTest", 2],
        ["D:/blender/hunchao_build", 1],
        ["C:/Users/admin/AppData/Local/Temp", 1],
        ["D:\\", 1],
      ];
      let n = 0;
      for (const [cwd, count] of history) {
        for (let i = 0; i < count; i += 1) {
          n += 1;
          seedSession(store, claudeSession(`mirror-${n}`, cwd, {
            machineId: "machine-studio", name: "", tracked: false, startedAt: minutesAgo(n * 7), lastSeq: 1,
          }));
        }
      }
      const state = store.getState();
      const folders = buildChatListModel({
        machines: [...state.machines.values()],
        sessions: [...state.sessions.values()],
        projects: [...state.projects.values()],
        transcripts: state.transcripts,
        contextKind: "local",
      }).discovered.filter((folder) => folder.machineId === "machine-studio");
      return renderComponent(
        store,
        controller,
        <DetectedFoldersDialog
          machineName="Studio Workstation"
          folders={folders}
          writable
          busy={[]}
          onAdd={() => {}}
          onClose={() => {}}
        />,
      );
    },
  },
  /*
    Update Claude, with the plan the daemon would answer: the command, two CADRE chats, and three
    processes -- one of them a terminal session CADRE never started, which is the line the dialog
    exists to show before anything is closed. `e2e/provider-cli-update.spec.ts` opens it.
  */
  {
    id: "machine-settings-providers-cli-update",
    title: "Machine Settings — updating Claude in place",
    description:
      "Claude's page with an update planned: pressing Update Claude lists every Claude process on the "
      + "machine, CADRE's and the rest, and the command it will run, before anything is closed.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
          planProviderCliUpdate: async (machineId, vendor) => ({
            type: "machine.providerCli.planned" as const,
            machineId,
            requestId: "scenario",
            vendor,
            command: ["/home/ada/.local/bin/claude", "update"],
            processes: [
              { pid: 2008, executable: "/home/ada/.local/share/claude/versions/2.1.280", cwd: "/home/ada/src/atlas" },
              { pid: 4117, executable: "/home/ada/.local/share/claude/versions/2.1.280", cwd: "/home/ada/work/clients/northwind/infrastructure/terraform-modules" },
              { pid: 5230, executable: "/home/ada/.local/share/claude/versions/2.1.251" },
              // A long file name: the row still fits on one line, the name truncating.
              { pid: 6114, executable: "/opt/tools/claude-code-enterprise-managed-launcher-with-a-very-long-name", cwd: "/home/ada" },
            ],
            sessions: 2,
            sessionIds: ["s-1", "s-2"],
          }),
          updateProviderCli: async (machineId, { vendor }, onOutput) => {
            // Streamed a line at a time, as the daemon forwards the CLI's own output.
            const lines = ["Checking for updates to latest version...\n", "Successfully updated from 2.1.280 to version 2.1.290\n"];
            for (const line of lines) {
              await new Promise((resolve) => setTimeout(resolve, 150));
              onOutput?.(line);
            }
            return {
              type: "machine.providerCli.updated" as const,
              machineId,
              requestId: "scenario",
              vendor,
              sessions: 2,
              ended: 4,
              survivors: [],
              unconfirmed: [],
              output: lines.join(""),
            };
          },
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />,
      );
    },
  },
  {
    id: "machine-settings-providers",
    title: "Machine Settings — providers",
    description:
      "The nested rail: Providers is a heading with one entry per agent, and Claude's page carries the "
      + "three auth choices above its model list.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        // The read is a daemon command, and a scenario has no daemon. Stubbed on the controller
        // rather than answered from `MockSessionTransport`, exactly as `listWorkspaceMembers` is
        // above: the section calls a controller method, so that is the seam.
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers")} />,
      );
    },
  },
  {
    /** Machine settings › Prompt enhancement (#1001), beside Providers: on, Claude Sonnet, one instruction. */
    id: "machine-settings-prompt-enhancement",
    title: "Machine Settings — prompt enhancement",
    description:
      "Per-machine: whether the composer offers Enhance prompt, which of this machine's models "
      + "rewrites the draft, and an optional instruction. Owner only.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      seedEnhancementMachine(store);
      return renderComponent(
        store,
        { ...controller, readPromptEnhancement: async () => ENHANCEMENT_ON },
        <MachineSettingsPage route={machineSettingsRoute("promptEnhancement")} />,
      );
    },
  },
  {
    id: "plugin-store-timeout",
    title: "Plugin Store — machine timeout recovery",
    description: "A failed remote read keeps the catalog and a retry available. One machine, so no picker.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedMachineSettings(store);
      return renderComponent(store, {
        ...controller,
        readMachinePlugins: async () => { throw new Error("The selected machine did not respond."); },
      }, <PluginStorePage />);
    },
  },
  {
    id: "plugin-store-disabled",
    title: "Plugin Store — Asset Studio available",
    description: "The local bundled catalog before Asset Studio is installed.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      // The roster this machine answers with, flipped in place by the enable write below: the two
      // layers (spec §3) are only provable when Install can land its machine half without a daemon.
      let roster: readonly MachinePluginStateMsg[] = BUNDLED_PLUGIN_ROSTER;
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async (machineId) => {
            seedPluginRoster(store, machineId, roster);
            return { plugins: roster, broken: [], unreadable: [], installing: [] };
          },
          setMachinePluginEnabled: async (machineId, pluginId, enabled) => {
            roster = roster.map((plugin) => (plugin.manifest.id === pluginId ? { ...plugin, enabled } : plugin));
            store.getState().setMachinePlugins(machineId, roster);
            return { plugins: roster, broken: [], unreadable: [], installing: [] };
          },
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-no-node",
    title: "Plugin Store — Asset Studio needs Node.js",
    description:
      "The daemon has reported that it found no Node.js on this machine: the one plugin with a background "
      + "service wears the notice and the route to Settings › Connection, and the pet, which needs none, says nothing.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      store.getState().setMachineNodeRuntime("machine-studio", {
        node: null, configured: null, system: null, systemError: "no `node` on PATH", managed: null,
        managedVersion: "22.12.0", minimumMajor: 22,
      });
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async (machineId) => {
            seedPluginRoster(store, machineId, BUNDLED_PLUGIN_ROSTER);
            return { plugins: BUNDLED_PLUGIN_ROSTER, broken: [], unreadable: [], installing: [] };
          },
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-details-open",
    title: "Plugin Store — Asset Studio details",
    description: "The right-side details drawer with permissions, contributions, and install action.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      seedPluginRoster(store, "machine-studio", BUNDLED_PLUGIN_ROSTER);
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins: BUNDLED_PLUGIN_ROSTER, broken: [], unreadable: [], installing: [] }),
        },
        <ScenarioPluginStoreDetails />,
      );
    },
  },
  {
    id: "plugin-store-godot-detected",
    title: "Plugin Store — UI Studio finds several Godot installs",
    description:
      "#1384: UI Studio's Godot path is empty and the daemon found three installs -- WinGet's, Scoop's "
      + "and Steam's. The first fills the box, unsaved, and all three are listed to choose from.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: plugin.manifest.id === "cadre.ui-studio" }));
      seedPluginRoster(store, "machine-studio", plugins);
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken: [], unreadable: [], installing: [] }),
          readPluginConfig: async () => ({
            values: {},
            secretsSet: [],
            detected: {
              godotPath: [
                "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GodotEngine.GodotEngine_Microsoft.Winget.Source_8wekyb3d8bbwe\\Godot_v4.7-stable_win64.exe",
                "C:\\Users\\dev\\scoop\\apps\\godot\\current\\godot.exe",
                "D:\\SteamLibrary\\steamapps\\common\\Godot Engine\\godot.windows.opt.tools.64.exe",
              ],
            },
          }),
        },
        <ScenarioPluginStoreDetails plugin="UI Studio" />,
      );
    },
  },
  {
    id: "plugin-store-installed",
    title: "Plugin Store — Asset Studio installed",
    description: "The local catalog after Asset Studio is installed, with Open available for the current chat.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: new URLSearchParams(location.search).get("mode") === "dark" ? "dark" : "light" });
      seedMachineSettings(store);
      store.getState().setActiveSession("chat-scratch");
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin, index) => ({ ...plugin, enabled: index !== 1 }));
      seedPluginRoster(store, "machine-studio", plugins);
      for (const plugin of plugins) store.getState().setPluginInstalled(plugin.manifest.id, true);
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken: [], unreadable: [], installing: [] }),
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-providers",
    title: "Plugin Store — Claude, Codex and Gemini as plugins",
    description:
      "The built-in agent providers listed beside the bundled plugins, each drawn as its agent and under the Agent "
      + "filter. Claude and Codex are on, as the daemon turns them on for every machine; Gemini has been turned off.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: new URLSearchParams(location.search).get("mode") === "dark" ? "dark" : "light" });
      seedMachineSettings(store);
      let plugins: readonly MachinePluginStateMsg[] = [
        ...BUILTIN_PROVIDER_ROSTER.map((plugin) => (plugin.manifest.id === "cadre.gemini" ? { ...plugin, enabled: false } : plugin)),
        ...BUNDLED_PLUGIN_ROSTER,
      ];
      seedPluginRoster(store, "machine-studio", plugins);
      for (const plugin of plugins) store.getState().setPluginInstalled(plugin.manifest.id, true);
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken: [], unreadable: [], installing: [] }),
          setMachinePluginEnabled: async (machineId, pluginId, enabled) => {
            plugins = plugins.map((plugin) => (plugin.manifest.id === pluginId ? { ...plugin, enabled } : plugin));
            store.getState().setMachinePlugins(machineId, plugins);
            return { plugins, broken: [], unreadable: [], installing: [] };
          },
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-not-loaded",
    title: "Plugin Store — packages the daemon could not load",
    description:
      "The daemon found two directories under its installed root and refused both -- one with a manifest it could "
      + "not parse, one whose engine range excludes this CADRE -- and the Store names them under the installed strip "
      + "rather than letting a package a person put there vanish without a word. One roster entry is sideloaded. "
      + "Beside them are two entries this *client* could not read: a package carrying a contribution kind from a "
      + "newer CADRE, and one whose manifest will not parse at all. Those come from the reader rather than the "
      + "daemon, so they carry no directory to delete -- only what the failed document gave up, and why.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => {
        if (plugin.manifest.id !== "cadre.ui-studio") return { ...plugin, enabled: true };
        // A package installed from a local directory beside the bundled ones: the badge that says
        // so -- and, since a stranger's package cannot name a glyph this build ships, the *other*
        // icon path. The manifest declares none and the daemon reports the `icon.svg` it found at
        // the package root, which `PluginIcon` draws as a `blob:` `<img>` from the machine's bytes.
        const { icon: _glyph, ...manifest } = plugin.manifest;
        return {
          ...plugin,
          manifest,
          enabled: true,
          iconFile: "icon.svg" as const,
          installed: plugin.installed
            ? { ...plugin.installed, source: "path" as const, installedAt: "2026-09-07T14:02:00Z" }
            : plugin.installed,
        };
      });
      const broken = [
        // Root-relative, the way the daemon reports one: `<id>/<version>` under the plugins root,
        // never an absolute path (`packages.rs::broken`).
        { directory: "sprite-tools/0.4.0", reason: "manifest.json: contributions[0].entry must match frame/<name>.html (got \"editor/index.js\")", category: "malformed-manifest" as const },
        { directory: "legacy-pixel/1.2.0", reason: "engines.cadre \">=1.0.0\" does not admit this CADRE (0.2.0)", category: "incompatible-engines" as const },
      ];
      // What the *client* could not read, as `MachinePluginsResult.unreadable` carries it. No
      // directory and, in the third case, no id either: the document that would have held them is
      // the one that failed, and a reader that invents either would be inventing a path.
      const unreadable = [
        { pluginId: "cadre.timeline", name: "Timeline", reason: "unknown-contribution" as const },
        { pluginId: "cadre.half-written", reason: "malformed-manifest" as const },
        { reason: "missing-file" as const },
      ];
      seedPluginRoster(store, "machine-studio", plugins, { broken, unreadable });
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken, unreadable, installing: [] }),
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-not-loaded-dark",
    title: "Plugin Store — packages that could not be loaded (dark)",
    description:
      "The daemon found two directories under its installed root and refused both -- one with a manifest it could "
      + "not parse, one whose engine range excludes this CADRE -- and the Store names them under the installed strip "
      + "rather than letting a package a person put there vanish without a word. One roster entry is sideloaded. "
      + "Beside them are two entries this *client* could not read: a package carrying a contribution kind from a "
      + "newer CADRE, and one whose manifest will not parse at all. Those come from the reader rather than the "
      + "daemon, so they carry no directory to delete -- only what the failed document gave up, and why.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedMachineSettings(store);
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => {
        if (plugin.manifest.id !== "cadre.ui-studio") return { ...plugin, enabled: true };
        // A package installed from a local directory beside the bundled ones: the badge that says
        // so -- and, since a stranger's package cannot name a glyph this build ships, the *other*
        // icon path. The manifest declares none and the daemon reports the `icon.svg` it found at
        // the package root, which `PluginIcon` draws as a `blob:` `<img>` from the machine's bytes.
        const { icon: _glyph, ...manifest } = plugin.manifest;
        return {
          ...plugin,
          manifest,
          enabled: true,
          iconFile: "icon.svg" as const,
          installed: plugin.installed
            ? { ...plugin.installed, source: "path" as const, installedAt: "2026-09-07T14:02:00Z" }
            : plugin.installed,
        };
      });
      const broken = [
        // Root-relative, the way the daemon reports one: `<id>/<version>` under the plugins root,
        // never an absolute path (`packages.rs::broken`).
        { directory: "sprite-tools/0.4.0", reason: "manifest.json: contributions[0].entry must match frame/<name>.html (got \"editor/index.js\")", category: "malformed-manifest" as const },
        { directory: "legacy-pixel/1.2.0", reason: "engines.cadre \">=1.0.0\" does not admit this CADRE (0.2.0)", category: "incompatible-engines" as const },
      ];
      // What the *client* could not read, as `MachinePluginsResult.unreadable` carries it. No
      // directory and, in the third case, no id either: the document that would have held them is
      // the one that failed, and a reader that invents either would be inventing a path.
      const unreadable = [
        { pluginId: "cadre.timeline", name: "Timeline", reason: "unknown-contribution" as const },
        { pluginId: "cadre.half-written", reason: "malformed-manifest" as const },
        { reason: "missing-file" as const },
      ];
      seedPluginRoster(store, "machine-studio", plugins, { broken, unreadable });
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken, unreadable, installing: [] }),
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-not-loaded-zh-CN",
    title: "Plugin Store — packages that could not be loaded (zh-CN, dark)",
    description:
      "The daemon found two directories under its installed root and refused both -- one with a manifest it could "
      + "not parse, one whose engine range excludes this CADRE -- and the Store names them under the installed strip "
      + "rather than letting a package a person put there vanish without a word. One roster entry is sideloaded. "
      + "Beside them are two entries this *client* could not read: a package carrying a contribution kind from a "
      + "newer CADRE, and one whose manifest will not parse at all. Those come from the reader rather than the "
      + "daemon, so they carry no directory to delete -- only what the failed document gave up, and why.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      // The host language chosen the way Settings → Appearance chooses it, so every category reads in
      // Chinese -- which is why the reason travels as a category: a label a reader can translate.
      store.getState().setLocale("zh-CN");
      seedMachineSettings(store);
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => {
        if (plugin.manifest.id !== "cadre.ui-studio") return { ...plugin, enabled: true };
        // A package installed from a local directory beside the bundled ones: the badge that says
        // so -- and, since a stranger's package cannot name a glyph this build ships, the *other*
        // icon path. The manifest declares none and the daemon reports the `icon.svg` it found at
        // the package root, which `PluginIcon` draws as a `blob:` `<img>` from the machine's bytes.
        const { icon: _glyph, ...manifest } = plugin.manifest;
        return {
          ...plugin,
          manifest,
          enabled: true,
          iconFile: "icon.svg" as const,
          installed: plugin.installed
            ? { ...plugin.installed, source: "path" as const, installedAt: "2026-09-07T14:02:00Z" }
            : plugin.installed,
        };
      });
      const broken = [
        // Root-relative, the way the daemon reports one: `<id>/<version>` under the plugins root,
        // never an absolute path (`packages.rs::broken`).
        { directory: "sprite-tools/0.4.0", reason: "manifest.json: contributions[0].entry must match frame/<name>.html (got \"editor/index.js\")", category: "malformed-manifest" as const },
        { directory: "legacy-pixel/1.2.0", reason: "engines.cadre \">=1.0.0\" does not admit this CADRE (0.2.0)", category: "incompatible-engines" as const },
      ];
      // What the *client* could not read, as `MachinePluginsResult.unreadable` carries it. No
      // directory and, in the third case, no id either: the document that would have held them is
      // the one that failed, and a reader that invents either would be inventing a path.
      const unreadable = [
        { pluginId: "cadre.timeline", name: "Timeline", reason: "unknown-contribution" as const },
        { pluginId: "cadre.half-written", reason: "malformed-manifest" as const },
        { reason: "missing-file" as const },
      ];
      seedPluginRoster(store, "machine-studio", plugins, { broken, unreadable });
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken, unreadable, installing: [] }),
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-install-dialog",
    title: "Plugin Store — confirming a package",
    description:
      "The one thing between a person and a package that runs with the daemon's authority. *Add from URL…* "
      + "refuses a URL this page cannot accept beside the box, without sending anything, and an admissible "
      + "one opens the confirmation — whose fixed sentence is the whole of this release's permission "
      + "disclosure, since nothing here can show a manifest nobody in this window has opened.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: true }));
      seedPluginRoster(store, "machine-studio", plugins);
      // Reset on render, so a reload starts from nothing rather than from the previous page's sends.
      window.__cadrePluginInstalls = [];
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken: [], unreadable: [], installing: [] }),
          // Recorded, not performed: see `__cadrePluginInstalls`. The roster it answers with is the
          // one it was given, so nothing new appears -- this scenario is about the dialog, and
          // installing for real is `e2e/plugin-install.spec.ts`'s job against a real daemon.
          installMachinePlugin: async (_machineId, source) => {
            (window.__cadrePluginInstalls ??= []).push(JSON.stringify(source));
            return { plugins, broken: [], unreadable: [], installing: [] };
          },
        },
        <PluginStorePage />,
      );
    },
  },
  ...permissionChangeScenarios(),
  ...registryCatalogScenarios(),
  {
    id: "plugin-store-zero-theme-details",
    title: "Plugin Store — Zero theme details",
    description: "The details drawer of the installed Zero theme plugin, with its one theme contribution and the Apply action.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: plugin.manifest.id === "cadre.zero-theme" }));
      seedPluginRoster(store, "machine-studio", plugins);
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken: [], unreadable: [], installing: [] }),
        },
        <ScenarioPluginStoreDetails plugin="Gear Zero Theme" />,
      );
    },
  },
  {
    id: "plugin-store-zero-theme-applied",
    title: "Plugin Store — painted in the Zero theme",
    description: "The store itself after the Zero theme has been applied: paper background, ink borders and hard offset shadows on every raised surface.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light", themeId: "cadre-zero-theme-zero", fonts: ZERO_FONTS });
      seedMachineSettings(store);
      const plugins = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: true }));
      seedPluginRoster(store, "machine-studio", plugins);
      return renderComponent(
        store,
        {
          ...controller,
          readMachinePlugins: async () => ({ plugins, broken: [], unreadable: [], installing: [] }),
        },
        <PluginStorePage />,
      );
    },
  },
  {
    id: "plugin-store-remote-unavailable",
    title: "Plugin Store — a relay context listing no machine of its own",
    description:
      "A relay workspace with no machine in its roster, so what the page can be about is decided entirely "
      + "by this box's own connection -- and this scenario opens a real one, which makes the shot depend on "
      + "whether a daemon is listening. With one, this machine is offered and managed from inside the shared "
      + "workspace (#643); without one, the app-level plugins are the floor, because they need no daemon at "
      + "all. The 'switch to Local' boundary this used to photograph is gone either way: a machine is now the "
      + "page's subject rather than a reason to send the reader elsewhere (#682).",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      activateServer(store);
      return renderComponent(store, controller, <PluginStorePage />);
    },
  },
  {
    id: "machine-settings-providers-file",
    title: "Machine Settings — the file option",
    description:
      "Claude authenticated from its own settings file: the mode that used to store a word and do nothing, "
      + "with the sentence that names both what crosses over and what deliberately does not.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_FILE,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />,
      );
    },
  },
  /*
    Claude under `profile` and `settings-file`-with-nothing-in-it, plus codex under `settings-file`.

    The block at the top of each page now answers "what will my sessions use" rather than "what does
    the vendor hold on disk", and the only way to review that is to photograph **one agent under each
    mode**: `machine-settings-providers` is claude on `cli`, `-file` is claude on `settings-file`, and
    these are the rest of the matrix. Before this change all three showed the same OAuth account,
    which is the reported defect and is exactly what a single shot cannot reveal.
  */
  {
    id: "machine-settings-providers-claude-profile",
    title: "Machine Settings — Claude through a CADRE profile",
    description:
      "The third of Claude's three modes: the block names the profile and its endpoint, not the OAuth "
      + "account in ~/.claude.json, because that account is not what a session would authenticate with.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_CLAUDE_PROFILE,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />,
      );
    },
  },
  {
    /*
      Every source at once, so the tags and the filter have something to show: the CLI's failed
      harvest with the built-in floor under it, an endpoint that has been asked, and two ids a person
      added — one of which (`claude-opus-5`) the CLI and the endpoint also name, so it is one row
      wearing three tags.
    */
    id: "machine-settings-providers-model-sources",
    title: "Machine Settings — models from every source, tagged",
    description:
      "One list of claude models where each row is tagged by every source that names it — CLI, "
      + "Upstream, User — with a filter over the tags above it, all on by default.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_CLAUDE_PROFILE.map((entry) =>
              entry.vendor === "claude"
                ? {
                    ...entry,
                    profiles: entry.profiles.map((p) => ({
                      ...p,
                      models: ["claude-fable-5", "claude-opus-5", "claude-fable-5-1"],
                    })),
                  }
                : entry,
            ),
            models: [
              ...MACHINE_MODELS_HARVESTED,
              { vendor: "claude" as const, id: "claude-opus-5", label: "Opus 5 via proxy", source: "custom" as const },
            ],
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-model-refresh",
    title: "Machine Settings — models after a refresh, by which side listed them",
    description:
      "A refresh asked the claude CLI (its aliases) and the provider endpoint (its complete ids). "
      + "The CLI's own list is tagged CLI; what the endpoint listed is tagged Upstream.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      const cli = (id: string, label: string) =>
        ({ vendor: "claude" as const, id, label, source: "vendor" as const, origin: "cli" as const });
      const endpoint = (id: string) =>
        ({ vendor: "claude" as const, id, label: id, source: "vendor" as const, origin: "endpoint" as const });
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_CLAUDE_PROFILE,
            models: [
              cli("default", "Default"),
              cli("sonnet", "Sonnet"),
              cli("opus", "Opus"),
              cli("haiku", "Haiku"),
              endpoint("claude-sonnet-5"),
              endpoint("claude-fable-5-1"),
              endpoint("claude-opus-5-5"),
            ],
            harvest: [{ vendor: "claude" as const, outcome: "ok" as const, detail: "3 from https://gateway.example/v1/models, plus the local CLI's own list" }],
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <ScenarioProviderModels heading="The ids Studio Workstation can start Claude with." />,
      );
    },
  },
  {
    /**
     * **#1373, as the owner settled it**: an aggregating proxy (the reporter's cliproxyapi) serves
     * GPT, Gemini, DeepSeek and Kimi to Claude, and translates them, so every one is listed — the
     * cross-vendor rows badged — with Hide on each endpoint row and one already hidden, waiting in
     * the Hidden list with its Restore.
     */
    id: "machine-settings-providers-models-proxy",
    title: "Machine Settings — a proxy's cross-vendor models, badged, with one hidden",
    description:
      "Every id the endpoint serves is listed for Claude, own vendor's first. Another vendor's id wears "
      + "a badge; Hide takes one out of this machine's Claude menus on this device, and Restore brings it back.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      store.getState().setHiddenModels("machine-studio", "claude", ["kimi-k3"]);
      const cli = (id: string, label: string) =>
        ({ vendor: "claude" as const, id, label, source: "vendor" as const, origin: "cli" as const });
      const endpoint = (id: string) =>
        ({ vendor: "claude" as const, id, label: id, source: "vendor" as const, origin: "endpoint" as const });
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_CLAUDE_PROFILE,
            models: [
              cli("default", "Default"),
              cli("sonnet", "Sonnet"),
              endpoint("claude-fable-5-1"),
              endpoint("claude-opus-5-5"),
              endpoint("gpt-5.6-sol"),
              endpoint("gemini-3-pro"),
              endpoint("deepseek-v3.2"),
              endpoint("kimi-k3"),
            ],
            harvest: [{ vendor: "claude" as const, outcome: "ok" as const, detail: "6 from http://10.0.0.5:18789/v1/models (4 not named as claude models, listed after those that are), plus the local CLI's own list" }],
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <ScenarioProviderModels heading="The ids Studio Workstation can start Claude with." />,
      );
    },
  },
  {
    /**
     * **The composer's menu on that proxy** (#1373): Claude's own models first, then a section per
     * other vendor, then the ids nothing names — and the one hidden on this machine left out.
     */
    id: "session-model-picker-proxy",
    title: "Session - a proxy's models, in a section per vendor",
    description:
      "An aggregating proxy that translates can run every vendor's model for Claude, so all are offered: "
      + "Claude's first, then OpenAI, Gemini and the unrecognised under their own headings. A model "
      + "hidden on the machine's Models list is not offered.",
    render() {
      const { store, controller } = createScenarioContext();
      const sessionId = seedActiveTranscript(store);
      const endpoint = (id: string) =>
        ({ vendor: "claude" as const, id, label: id, source: "vendor" as const, origin: "endpoint" as const });
      store.getState().setMachineModels("machine-studio", [
        ...MACHINE_MODELS_HARVESTED,
        endpoint("claude-opus-5-5"),
        endpoint("gpt-5.6-sol"),
        endpoint("gemini-3-pro"),
        endpoint("deepseek-v3.2"),
        endpoint("kimi-k3"),
      ]);
      store.getState().setHiddenModels("machine-studio", "claude", ["kimi-k3"]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 4, model: "claude-sonnet-4" }),
        { active: true },
      );
      return renderComponent(store, controller, <ScenarioOpenModelPicker sessionId={sessionId} />);
    },
  },
  {
    id: "machine-settings-providers-codex-file",
    title: "Machine Settings — Codex's two files",
    description:
      "Codex on its own settings file, whose endpoint and key live apart: config.toml and auth.json are "
      + "both named, because naming one while reading the other hides the file holding the secret.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_CODEX_FILE,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "codex")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-file-bare",
    title: "Machine Settings — a settings file with nothing in it",
    description:
      "The mode is selected and the file is bare, so nothing crosses over: the panel says the mode "
      + "supplies nothing and then shows the CLI login sessions really fall back to.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_FILE_BARE,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />,
      );
    },
  },
  /*
    **Discovery** (#450): the one control on this page that leaves the machine.

    Two scenarios rather than one, because the interesting halves are before and after. This is the
    resting state — a profile with no model ids, the "Ask the endpoint" button beside it and the
    paragraph that says what pressing it does and what the answer is worth. `-discovered` is the same
    page after the endpoint has answered, which `e2e/provider-discovery.spec.ts` drives by clicking.
  */
  {
    id: "machine-settings-providers-discover",
    title: "Machine Settings — asking the endpoint what it serves",
    description:
      "A CADRE profile with no model ids yet. The button beside it makes the machine request the "
      + "endpoint's own list, and the paragraph under it says what that answer is and is not.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_DISCOVER,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
          // The real 22 ids the dev endpoint serves. The write that follows answers with the profile
          // carrying them, so the row a screenshot catches is the one a real machine would hold.
          discoverProviderModels: async () => ({
            vendor: "claude" as const,
            profileId: "profile-alaya",
            endpoint: "http://192.0.2.20:18789/v1/models",
            modelIds: DISCOVERED_MODEL_IDS,
            reported: DISCOVERED_MODEL_IDS.length,
          }),
          writeMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_DISCOVER.map((entry) =>
              entry.vendor === "claude"
                ? { ...entry, profiles: entry.profiles.map((p) => ({ ...p, models: DISCOVERED_MODEL_IDS })) }
                : entry,
            ),
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-claude-unavailable",
    title: "Machine Settings — Claude unavailable on this machine",
    description:
      "#1366: the CLI, its sign-in and its models all read fine, because the `claude` CLI is installed; "
      + "what is missing is the Claude host the installer should have shipped. The page says so at the "
      + "top, in the daemon's words, instead of looking healthy while the new-chat menu refuses Claude.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      seedMachines(store, [{ ...MACHINES[0], capabilities: ["codex"], unavailable: [CLAUDE_HOST_MISSING] }]);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "claude")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-executable-missing",
    title: "Machine Settings — no usable executable",
    description:
      "Gemini set to read CADRE_GEMINI_PATH, which the daemon does not have: the three methods, the "
      + "reason, and auth and models hidden until a program is found.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "gemini")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-executable-restart",
    title: "Machine Settings — restart the daemon for a variable",
    description:
      "Gemini on the variable method on this machine, with its daemon running: the description links "
      + "the restart that makes a newly set CADRE_GEMINI_PATH take effect.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      // A static set of controls rather than `withDaemon`: this page only reads the status, and a
      // scripted daemon would add a Tauri round trip that has nothing to do with what is shown.
      const daemon = { ...INERT_LOCAL_DAEMON, available: true, status: daemonRunning("app", true) };
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <LocalDaemonContext.Provider value={daemon}>
          <MachineSettingsPage route={machineSettingsRoute("providers", "gemini")} />
        </LocalDaemonContext.Provider>,
      );
    },
  },
  {
    id: "machine-settings-providers-executable-warning",
    title: "Machine Settings — an executable accepted with a doubt",
    description:
      "Claude pointed at a path that runs but names no vendor: accepted, with the identity warning "
      + "beside it and the path field open.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS_EXECUTABLE_WARNING,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-profile",
    title: "Machine Settings — the CADRE config option",
    description: "Codex authenticated through a profile CADRE owns: an endpoint, a stored token, and the models it serves.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        // Opens on Codex's page, which is the only one with a profile on it.
        <MachineSettingsPage route={machineSettingsRoute("providers", "codex")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-models",
    title: "Machine Settings — harvest beside the built-in floor",
    description: "The models half on its own: the vendor's CLI aliases and CADRE's API-form floor, in two labelled groups.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      /*
        The section outside its modal, and that is what this shot is for. The auth half is about
        380px of a 560px dialog, so the model groups -- the whole point of the floor-versus-harvest
        rule -- are below the fold in every framed shot. Photographing the section on its own is the
        only way to see the two groups together, which is the thing worth reviewing.
      */
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <div className="h-full w-[640px] overflow-y-auto p-4">
          <ProvidersSection machineId="machine-studio" machineName="Studio Workstation" />
        </div>,
      );
    },
  },
  {
    id: "machine-settings-read-only",
    title: "Machine Settings — read-only",
    description: "The same page on a machine the relay only lets you read: every control disabled, and one sentence saying why.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      // The relay's answer for this caller. `read` rather than `none` deliberately: it is the state
      // that used to be indistinguishable from `write` here, because every control was live and only
      // the daemon's refusal told you otherwise.
      store.getState().setMachineAccess([{ machineId: "machine-studio", permission: "read" }]);
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    id: "machine-settings-providers-read-only",
    title: "Machine Settings — providers, read-only",
    description: "A machine you may only read: the account and the model list still legible, every credential control disabled.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      store.getState().setMachineAccess([{ machineId: "machine-studio", permission: "read" }]);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_HARVESTED,
            harvest: MACHINE_HARVEST_FAILED,
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers")} />,
      );
    },
  },
  {
    id: "machine-settings-access-unknown",
    title: "Machine Settings — the relay never answered",
    description:
      "Somebody else's machine, reached over a relay whose access route failed: read-only, with a "
      + "sentence that does not pretend to be a refusal, and a way to ask again.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      // A *relay* context, which is the whole point: there is a relay here, it was asked, and it
      // never answered. On a local machine there is nothing to ask and nothing to lock.
      activateServer(store);
      seedMachineSettings(store);
      store.getState().setMachineAccessFailed(RELAY_USER.serverId);
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    id: "machine-settings-access-checking",
    title: "Machine Settings — still asking",
    description:
      "The same machine one request earlier: the page is still editable, because an owner must not "
      + "be told they lack access for the length of one fetch — and it says which state it is in.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      activateServer(store);
      seedMachineSettings(store);
      store.getState().setMachineAccessPending(RELAY_USER.serverId);
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    id: "machine-settings-local-no-relay",
    title: "Machine Settings — your own machine, no relay",
    description:
      "The machine you are sitting at, with a failure written against the access fetch anyway: "
      + "fully usable, and nothing on screen about a relay it never needed.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      // Deliberately *not* `activateServer`: a local context. The failure below is unreachable in
      // production for exactly that reason, and seeding it is how the shot proves the local escape
      // hatch is a rule rather than an accident of nothing ever writing one here.
      seedMachineSettings(store);
      store.getState().setMachineAccessFailed();
      return renderComponent(store, controller, <MachineSettingsPage route={machineSettingsRoute("general")} />);
    },
  },
  {
    id: "machine-settings-providers-fresh",
    title: "Machine Settings — providers, nothing harvested",
    description:
      "Gemini: the list that can never be harvested, and the one agent whose file option is disabled "
      + "with its reason on the row rather than offered and inert.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            models: MACHINE_MODELS_FRESH,
            // Gemini attempted and permanently unsupported; claude and codex absent, which is "not
            // attempted" -- the third state, and a different sentence again.
            harvest: [{ vendor: "gemini", outcome: "unsupported" }],
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <MachineSettingsPage route={machineSettingsRoute("providers", "gemini")} />,
      );
    },
  },
  {
    id: "machine-settings-providers-custom",
    title: "Machine Settings — providers, models added by hand",
    description:
      "The half of the page that lives below the fold: a custom model wearing the name it was "
      + "given, one wearing only its id, and the two fields the add form now has.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachineSettings(store);
      return renderComponent(
        store,
        {
          ...controller,
          readMachineProviders: async () => ({
            providers: MACHINE_PROVIDERS,
            /*
              Both kinds of custom row, which is the comparison this shot exists to make. A named
              one reads exactly like a harvested row — name, then the id it sends — and an unnamed
              one is its own label, with no id repeated beside it.

              `claude-fable-5-1` is not an invention: it is served by the endpoint this machine's
              `ANTHROPIC_BASE_URL` points at and named by no CLI handshake, which is why somebody
              would be adding it by hand in the first place.
            */
            models: [
              ...MACHINE_MODELS_HARVESTED,
              { vendor: "claude", id: "claude-fable-5-1", label: "Fable 5.1", source: "custom" },
              { vendor: "claude", id: "glm-5.3", label: "glm-5.3", source: "custom" },
            ],
            harvest: [{ vendor: "claude", outcome: "ok" }],
            modelVersions: MACHINE_MODEL_VERSIONS,
            providerVersions: MACHINE_PROVIDER_VERSIONS,
            modelDefaults: MACHINE_MODEL_DEFAULTS,
          }),
        },
        <ScenarioProviderModels heading="Added by you" />,
      );
    },
  },
  {
    /**
     * **A relay workspace whose relay is unreachable.**
     *
     * The whole surface at once, because the pieces only make sense together: the bar says what is
     * wrong and how old the rest of the screen is, the cached rows say which machines are a report
     * rather than an offer, and the one row without a "cached" mark is the box the reader is sitting
     * at — reached over loopback, still able to start a chat.
     *
     * `snapshotTakenAt` is relative to now, like every other date in this file: a fixed 2026 stamp
     * would render as a date rather than "as of 40m ago", which is the string the shot exists to
     * show, and would rot past the sidebar's seven-day horizon.
     */
    id: "relay-offline",
    title: "Relay offline",
    description:
      "The relay network is unreachable: the bar, the cached machine rows, and the one machine "
      + "still reachable directly.",
    render() {
      const { store, controller } = createScenarioContext();
      activateServer(store);
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT] });
      seedSession(store, claudeSession("session-here", "C:/work/cadre", {
        machineId: "machine-studio", name: "Wire the offline bar",
      }));
      seedSession(store, claudeSession("session-there", "C:/work/cadre", {
        machineId: "machine-laptop", name: "Reviewed on the laptop",
      }));
      /*
        The daemon on this box is bound to this relay, so the fan-out still reaches
        `machine-studio` - which is what makes its row the one with a working `+`. Without this
        every row would be cached and the shot would show only what is broken.
      */
      store.getState().setDaemonBindings([
        { relayUrl: RELAY_USER.relayUrl, machineId: "machine-studio" },
      ]);
      /*
        The relay goes away, and that one call is the whole of it.

        This used to be three: `markContextStale`, then the reachability flip, then a `patchContext`
        that hand-wrote `seededMachines` to exclude this box — because otherwise every row came out
        cached and the shot showed only what was broken. That hand-correction was the tell: it was
        posing a state neither production writer could produce, and the e2e resting on it was
        asserting against a fixture rather than against the app. `setRelayReachability` marks the
        rows now, and the reconciler's `reviveLoopbackRow` takes this machine back out — so the
        scenario states the *cause* and lets the product decide what the sidebar looks like.
      */
      store.getState().setRelayReachability("offline", RELAY_USER.serverId);
      store.getState().patchContext(RELAY_USER.serverId, (ctx) => {
        // Dated to something a reader can see is old, since a scenario has no outage to have lived
        // through. The rows themselves are marked by the flip above.
        ctx.snapshotTakenAt = Date.now() - 40 * 60_000;
      });
      /*
        And the reconciler's own conclusion, through the action it uses rather than a copy of it: a
        scenario has no pool, so nothing here dials, but the *state* a successful loopback dial
        leaves behind is what this shot is about.
      */
      store.getState().markMachineReached(RELAY_USER.serverId, "machine-studio");
      /*
        The switcher is part of this shot now, and not for decoration: the "cached" mark and the
        machine's liveness moved onto it when the machine row was retired, so a frame with only the
        bar and the list shows an outage with the two facts about it missing.
      */
      return renderComponent(
        store,
        controller,
        <>
          <RelayOfflineBar />
          <MachineSwitcher />
          <WorkspaceNav />
          <ChatList onOpenSession={() => undefined} />
        </>,
      );
    },
  },
  {
    id: "relay-offline-shell",
    title: "Offline relay below window chrome",
    description: "The offline banner in the full desktop shell, below the window controls.",
    render() {
      const { store, controller } = createScenarioContext();
      activateServer(store);
      store.getState().setRelayReachability("offline", RELAY_USER.serverId);
      return renderApp(store, controller);
    },
  },
  {
    id: "workspace-machine-switch",
    title: "Workspace and machine switch",
    description: "The local hostname stays visible while switching back to a slow daemon.",
    render() {
      const { store, controller } = createScenarioContext();
      store.getState().setMachines([{ ...LOCAL_MACHINE, name: "DESKTOP-TEST", online: false }], "local");
      activateServer(store);
      seedMachines(store, [{ ...MACHINES[0], name: "Relay Studio" }]);
      seedSession(store, claudeSession("session-old-binding", "/work/old", { machineId: "cms-old-binding" }));
      const scopedController = {
        ...controller,
        async switchContext(scope: Parameters<Controller["switchContext"]>[0]) {
          store.getState().setActiveScope(scope);
          store.getState().setConnection("connecting");
        },
      };
      if (new URLSearchParams(window.location.search).get("workspace") !== "relay") {
        void scopedController.switchContext({ contextId: "local" });
      }
      return (
        <PlatformProvider value={{ ...scenarioPlatform(), hasLocalDaemon: true }}>
          {renderApp(store, scopedController)}
        </PlatformProvider>
      );
    },
  },
  {
    /**
     * **A cached conversation, opened.**
     *
     * The pane a reader lands on when they click a machine the relay can no longer reach: the
     * transcript as it was, and the composer refusing with the reason in place of the field. The
     * point of the shot is that the transcript is *there* — a read-only pane with nothing in it
     * would be a worse answer than a stale one, since the conversation is what the reader came back
     * for.
     */
    id: "relay-offline-conversation",
    title: "Relay offline conversation",
    description: "A conversation on an unreachable machine: read-only, with the reason where the composer was.",
    render() {
      const { store, controller } = createScenarioContext();
      activateServer(store);
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      const sessionId = seedActiveTranscript(store, "session-cached");
      // Onto the machine only the relay could reach, which is what makes it read-only.
      store.getState().patchContext(RELAY_USER.serverId, (ctx) => {
        const held = ctx.sessions.get(sessionId);
        if (held !== undefined) ctx.sessions.set(sessionId, { ...held, machineId: "machine-laptop" });
        ctx.snapshotTakenAt = Date.now() - 40 * 60_000;
      });
      // The flip is what marks the rows; nothing here hand-writes the seeded set. See `relay-offline`.
      store.getState().setRelayReachability("offline", RELAY_USER.serverId);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "multi-human-presence",
    title: "Multi-Human Presence",
    description: "Presence viewers, role controls, and turn-lock state (with the turn-lock experiment on).",
    render() {
      const { store, controller } = createScenarioContext();
      // The turn-lock row is an experiment, off by default (Settings › Experiments, #752). This
      // scenario is about that row, so it is switched on.
      store.setState({ turnLockExperiment: true });
      const sessionId = seedActiveTranscript(store, "session-presence");
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "Scenario User", role: "owner", verified: true },
        { userId: "user-bea", name: "Bea", role: "collaborator", verified: true },
        { userId: "user-cal", name: "Cal", role: "observer", verified: true },
      ]);
      // Relative to now, not a fixed 2026 stamp: the indicator renders a *countdown*, and a fixed
      // date in the past reads "expired" - which is honest and shows nothing about a live lease. 9.5
      // minutes so the coarse text ("10m left") is stable for the whole run rather than rolling over
      // mid-assertion.
      seedTurn(
        store,
        sessionId,
        { userId: "user-bea", name: "Bea" },
        new Date(Date.now() + 9.5 * 60_000).toISOString(),
      );
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "presence-avatars",
    title: "Presence avatars",
    description:
      "The faces as the buddy title strip gets them: pictures where people have one, an initial "
      + "where they do not, and the count past three - on a 40px row, which is the height that "
      + "decides whether this fits.",
    render() {
      const { store, controller } = createScenarioContext();
      // A relay context with a bearer, because that is what the picture path actually needs: without
      // both, `useAvatarUrl` short-circuits and every one of these would be an initial - which is
      // the exact blind spot this scenario exists to cover.
      activateServer(store);
      store.getState().patchContext(RELAY_USER.serverId, (ctx) => {
        if (ctx.identity) ctx.identity.accessToken = "scenario-token";
      });
      const sessionId = "session-faces";
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "Scenario User", role: "owner", verified: true, avatar: "v1" },
        { userId: "user-bea", name: "Bea", role: "collaborator", verified: true, avatar: "v1" },
        // No token, on purpose: the two treatments have to be legible side by side, and a page where
        // everybody has a picture proves nothing about the fallback that most rosters are made of.
        { userId: "user-cal", name: "Cal", role: "observer", verified: true },
        { userId: "user-dee", name: "Dee", role: "collaborator", verified: true, avatar: "v1" },
      ]);
      return renderComponent(
        store,
        controller,
        // The 40px strip `SessionModeBadge` warns about, reproduced rather than described: in buddy
        // mode `titleBarSlot` portals the header into the editor group's action row, and anything
        // that overflows this height is clipped there rather than pushing it taller.
        <div className="flex h-10 w-[420px] items-center gap-2 border-b border-border bg-card px-3">
          <span className="truncate text-xs text-muted-foreground">session-faces</span>
          <span className="ml-auto">
            <PresenceAvatars sessionId={sessionId} fetchImpl={drawnFaceFetch()} />
          </span>
        </div>,
      );
    },
  },
  {
    id: "multi-human-chat",
    title: "Multi-Human Chat",
    description: "Two people and an agent in one session: own turns right, the other human's left.",
    render() {
      // Light on purpose: every other transcript scenario defaults to dark, and the three bubble
      // treatments have to be told apart under both palettes.
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      // On a relay: other people only exist there. In a local context every human turn is the
      // reader's ("You"), which would make this a picture of one person talking to themselves.
      activateServer(store);
      const sessionId = "session-two-humans";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 9 }),
        { active: true },
      );
      seedTranscript(store, sessionId, multiHumanTranscriptSample());
      seedPresence(store, sessionId, [
        { userId: "gui-scenario", name: "Scenario User", role: "owner", verified: true },
        { userId: "user-bea", name: "Bea", role: "collaborator", verified: true },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "multi-human-chat-dark",
    title: "Multi-Human Chat (dark)",
    description: "The two-human conversation under the dark theme tokens.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      // On a relay: other people only exist there. In a local context every human turn is the
      // reader's ("You"), which would make this a picture of one person talking to themselves.
      activateServer(store);
      const sessionId = "session-two-humans-dark";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 9 }),
        { active: true },
      );
      seedTranscript(store, sessionId, multiHumanTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "occupied-session",
    /*
      The roster badge this used to show came from `SessionSidebar`, which no shipping surface
      mounted - and the shipping chat list carries "no badge of any kind" by an explicit decision
      (`ChatList`), so there is nothing to re-home it to. What a reader of a mirror actually gets is
      all in the pane: the ordinary composer, locked, under **one line** that names the process and
      is itself the control. Clicking it opens the dialog that says what taking over will and will
      not do. The block this replaced stood where the composer should be and said the pid twice; the
      view bar used to repeat it again and no longer says anything about an occupied session.
    */
    title: "Occupied session",
    description:
      "A session running elsewhere: two lines name the process and explain how to continue, "
      + "with Retry, Take over and Fork chat beside them.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-occupied");
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, transcriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "occupied-session-stopping",
    title: "Occupied session - stopping the process",
    description:
      "A take-over is waiting on the process outside CADRE to stop: the locked composer spins, and no "
      + "second stop can be sent for this session until the first is answered.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-occupied-stopping");
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, transcriptSample());
      store.getState().setTakeoverStop(session.sessionId, { pending: { clientMsgId: "scenario-1", kill: false } });
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "occupied-session-force-stop",
    title: "Occupied session - graceful stop failed",
    description:
      "The process would not stop when asked (on Windows it cannot be asked at all), so the line offers "
      + "a forced stop; clicking it opens a warning before anything is killed.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-occupied-force-stop");
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, transcriptSample());
      store.getState().setTakeoverStop(session.sessionId, {
        forceable: "take-over refused: CADRE cannot ask pid 4821 to stop gracefully on Windows",
      });
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    /**
     * The occupied session mid-round: a mirror carries no `state_update`, so its newest round has no
     * lifecycle edge. It used to fold to its last tool call under a frozen "cooked for" — the reader
     * watching their own terminal session in CADRE saw one step at a time and a stopwatch that never
     * moved. Now the round is live: every step shown, the clock ticking, nothing called cancelled.
     * The transcript ends on a call with no result, and has several steps, so a fold would be visible.
     */
    id: "occupied-session-live-round",
    title: "Occupied session - round in flight",
    description:
      "A terminal-driven conversation mid-round: with no lifecycle edge to read, the newest round is "
      + "treated as live — all of its work expanded, the clock counting — rather than folded to its "
      + "last step under a frozen duration.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-occupied-live", { lastSeq: 6 });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, [
        { kind: "user_message", data: { text: "Run the whole suite and fix whatever it finds." }, ts: minutesAgo(3) },
        { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "pnpm test" } }, ts: minutesAgo(3) },
        { kind: "tool_result", data: { toolCallId: "t-1", output: "3 failed, 3355 passed" }, ts: minutesAgo(2) },
        { kind: "assistant_text", data: { text: "Three failures, all in `board.test.ts`. Reading them." }, ts: minutesAgo(2) },
        { kind: "tool_call", data: { toolCallId: "t-2", name: "Read", input: { file_path: "packages/client/src/components/transcript/board.test.ts" } }, ts: minutesAgo(2) },
        { kind: "tool_result", data: { toolCallId: "t-2", output: "…" }, ts: minutesAgo(1) },
        { kind: "tool_call", data: { toolCallId: "t-3", name: "Edit", input: { file_path: "packages/client/src/components/transcript/board.ts" } }, ts: minutesAgo(1) },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "session-ui-polish-offline",
    title: "Session - occupied Codex mirror during a relay outage",
    description: "Already-loaded native model and approval policy remain visible while unreachable.",
    render() {
      const { store, controller } = createScenarioContext();
      activateServer(store);
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      const session = occupiedSession("session-ui-polish-offline", {
        vendor: "codex", machineId: "machine-laptop", name: "Completed Codex turn",
        occupant: { kind: "process", pid: 4822, processName: "codex 0.160.0" }, lastSeq: 5,
      });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, [
        { kind: "user_message", data: { text: "Rebuild the client." }, ts: minutesAgo(3) },
        { kind: "status", data: { phase: "session_metadata", model: "gpt-5.6-sol", approvalPolicy: "on-request" }, ts: minutesAgo(3) },
        { kind: "tool_call", data: { toolCallId: "build", name: "Bash", input: { command: "pnpm build" } }, ts: minutesAgo(2) },
        { kind: "tool_result", data: { toolCallId: "build", output: "Build completed." }, ts: minutesAgo(1) },
        { kind: "assistant_text", data: { text: "Rebuilt." }, ts: minutesAgo(1) },
        { kind: "status", data: { phase: "task_complete" }, ts: minutesAgo(1) },
      ]);
      store.getState().setRelayReachability("offline", RELAY_USER.serverId);
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "session-partial-reply",
    title: "Session - replay starts mid-reply",
    description: "The loaded tail has no prompt yet, but its work has a history dot.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-partial-reply", {
        vendor: "codex", name: "Current session", lastSeq: 2,
        occupant: { kind: "process", pid: 4822, processName: "codex 0.160.1" },
      });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, [
        { kind: "tool_call", data: { toolCallId: "build", name: "Bash", input: { command: "pnpm build" } }, ts: minutesAgo(2) },
        { kind: "tool_result", data: { toolCallId: "build", output: "Build completed." }, ts: minutesAgo(1) },
        { kind: "assistant_text", data: { text: "The rebuilt client is running." }, ts: minutesAgo(1) },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "session-process-version",
    title: "Session - named external process with version",
    description: "A named executable retains its version beside the process ID.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-process-version", {
        vendor: "codex", name: "Client rebuild and start",
        occupant: { kind: "process", pid: 4822, processName: new URLSearchParams(window.location.search).has("long-process")
          ? `codex-${"development".repeat(12)} 0.160.0` : "codex 0.160.0" },
      });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, [
        { kind: "user_message", data: { text: "Rebuild and restart the client." }, ts: minutesAgo(3) },
        { kind: "status", data: { phase: "session_metadata", model: "gpt-6.1-sol", approvalPolicy: "never" }, ts: minutesAgo(3) },
        { kind: "assistant_text", data: { text: "Rebuilt and restarted." }, ts: minutesAgo(1) },
        { kind: "status", data: { phase: "task_complete" }, ts: minutesAgo(1) },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "session-ui-polish",
    title: "Session - completed mirror with expanded summary and read-only metadata",
    description: "One finished round, its history dot, a markdown summary, and the external program's metadata.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-ui-polish", {
        name: "Client rebuild and start",
        occupant: { kind: "process", pid: 4821, processName: "2.1.280" }, lastSeq: 8,
      });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, [
        { kind: "status", data: { phase: "session_metadata", permissionMode: "bypassPermissions" }, ts: minutesAgo(3) },
        { kind: "user_message", data: { text: "Rebuild and start the client." }, ts: minutesAgo(3) },
        { kind: "status", data: { phase: "session_metadata", model: "claude-opus-5" }, ts: minutesAgo(3) },
        { kind: "tool_call", data: { toolCallId: "rebuild", name: "Bash", input: { command: "pnpm build" } }, ts: minutesAgo(3) },
        { kind: "tool_result", data: { toolCallId: "rebuild", output: "Build completed." }, ts: minutesAgo(2) },
        { kind: "assistant_text", data: { text: "The client is rebuilt and running." }, ts: minutesAgo(1) },
        { kind: "status", data: { phase: "turn_duration" }, ts: minutesAgo(1) },
        { kind: "status", data: { phase: "away_summary", detail: "## Session summary\n\nThe **client rebuild** is complete.\n\n- Built the desktop client\n- Started the updated application\n\nAll checks passed." }, ts: minutesAgo(1) },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "occupied-session-observer",
    /*
      The same conversation read by somebody who may not seize it - the state issue #251 was about,
      and the one nothing rendered. `occupied-session` seeds no presence, so its reader takes the
      pane's `collaborator` default and both take-over controls appear; there was no scenario in which
      the role branch was on screen at all, which is why the pane offering an observer a button the
      daemon refuses went unseen for as long as it did.

      What to look at: the layer over the locked composer states the occupancy and then the *role*,
      and is a note rather than a button - there is nothing to click and no dialog to reach. The
      view bar says nothing: it used to repeat the strip, and no longer does for any reader.
    */
    title: "Occupied session - observer",
    description:
      "A process outside CADRE is running this conversation, read by an observer: the pane names the "
      + "process and says the role, and offers no take-over the daemon would refuse.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-occupied-observer");
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, transcriptSample());
      // `gui-scenario` is the reader (`createScenarioContext`), so this is *their* role and not a
      // bystander's - which is the whole difference between this scenario and `multi-human-presence`.
      seedPresence(store, session.sessionId, [
        { userId: "gui-scenario", name: "Scenario User", role: "observer", verified: true },
        { userId: "user-bea", name: "Bea", role: "owner", verified: true },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "dead-session",
    title: "Dead session",
    description:
      "Nothing is executing this conversation. It is not read-only and there is no take-over to "
      + "press: the composer is live, and typing awakens it in place at the same id.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = deadSession("session-dead");
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, transcriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    /*
      **The state the report was about, and the one `dead-session` above could not show.** That
      fixture is `state: "dead"` with `status: "running"` — a transcript the daemon is still watching
      grow — and its composer has always been live. This is the same conversation five minutes later:
      `check_idle` flips a mirror to `ended` once nobody has typed in it (`DEFAULT_IDLE`), and the
      pane used to read `status`, so every human-started session older than five minutes said "This
      session is no longer running, so it accepts no more input." while the daemon stood ready to
      resume it on the next message.

      What to look at: the composer is live, and the strip above it says what sending will do —
      because a resume starts a process, and the reader is entitled to know that before the click
      rather than from an agent appearing.
    */
    id: "stopped-session",
    title: "Stopped session - resumable",
    description:
      "Nothing is running this conversation and its transcript has gone quiet, which used to be a "
      + "dead end. The composer is live and the note says what sending does: the same conversation "
      + "continues, nothing forks, nothing is lost.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = deadSession("session-stopped", { status: "ended", name: "Rework the archive reader" });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, transcriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    /*
      The other half, and the reason the fix is not "make every composer live": one conversation
      really cannot be continued, and it has to say so *with the alternative*. CADRE's ACP driver
      never calls `session/load` (`cadre-acp/src/interop.rs`'s `LOAD_SESSION`), so `session/new` is
      its only way into a conversation and a stopped one cannot be re-entered.

      **Seeded as a session CADRE started (`tracked: true`)** on purpose. The discovered case is
      refused by the daemon by name, so it would at least end in a message; this one passes the
      take-over gate and would come back as a fresh conversation with none of the history, silently
      -- so it is the one worth having a picture of.

      What to look at: the sentence names a **new** session in the same folder, which is a different
      thing from a resume. Nothing here implies continuity, because there is none to offer.
    */
    id: "unadoptable-session",
    title: "Stopped session - nothing to resume",
    description:
      "A stopped Gemini conversation. It is driven over ACP and CADRE's driver can only begin a new "
      + "conversation, so there is no resume to offer - and the composer says what to do instead of "
      + "refusing without a reason.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = deadSession("session-gemini-dead", {
        status: "ended",
        vendor: "gemini",
        tracked: true,
        name: "Sketch the migration",
      });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, mirrorTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "codex-no-terminal",
    title: "Dead session - a vendor with no terminal",
    description:
      "CADRE ships no Codex PTY adapter, so this conversation cannot be run in a terminal on any "
      + "machine. The switch is absent and the pane says why, instead of offering a Terminal tab "
      + "that waits forever on a rebind the daemon will refuse (liveness design §7).",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const session = deadSession("session-codex-dead", { vendor: "codex", name: "Port the CLI smoke test" });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, transcriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "mirror-local-turns",
    title: "Occupied - typed at this machine",
    description:
      "Read from this machine's own terminal: the human turns carry no "
      + "author (the transcript file records none), and they are the reader's - right, unlabelled.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      // One advertised machine in the local context, so `selectLocalMachineId` resolves to it -
      // the same derivation `src/main.tsx` uses for the workbench.
      seedMachines(store, [MACHINES[0]]);
      const session = occupiedSession("session-occupied-local");
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, mirrorTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "mirror-remote-turns",
    title: "Occupied - typed on another machine",
    description:
      "The same unattributed transcript, read from a machine the reader is not sitting at. The "
      + "turns carry no author, so the heading is the machine's owner - the only person who can "
      + "reach that host's keyboard. It used to say \"Another person\", which claimed a stranger "
      + "from a flag that only meant \"not established as yours\".",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      // Local context first: this is the machine the GUI runs on. The relay context below then
      // carries a session on a *different* machine, which is exactly the production shape.
      seedMachines(store, [MACHINES[0]]);
      activateServer(store);
      seedMachines(store, MACHINES);
      const session = occupiedSession("session-occupied-remote", {
        machineId: "machine-laptop",
        vendor: "codex",
        cwd: "D:/work/cadre",
      });
      seedSession(store, session, { active: true });
      seedTranscript(store, session.sessionId, mirrorTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={session.sessionId} />);
    },
  },
  {
    id: "long-prompt",
    title: "Long prompt",
    description:
      "A long typed prompt with a twenty-line preview, beside a short turn and an unclamped agent reply.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = "session-long-prompt";
      seedMachines(store, [MACHINES[0]]);
      seedSession(
        store,
        claudeSession(sessionId, "C:/work/cadre", { machineId: "machine-studio", lastSeq: 4 }),
        { active: true },
      );
      seedTranscript(store, sessionId, longPromptTranscriptSample());
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "machine-permissions",
    title: "Machine permissions",
    description: "The owner-side role grid and people list, with an inherited, a raised and a denied row.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      activateServer(store);
      seedMachines(store, MACHINES);
      return renderComponent(
        store,
        controller,
        <div className="h-full max-w-xl p-4">
          <PermissionsSection machineId="machine-studio" machineName="Studio" fetchImpl={shareFetch} />
        </div>,
      );
    },
  },
  {
    id: "theme-light",
    title: "Theme Light",
    description: "Transcript scenario under the light theme tokens.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = seedActiveTranscript(store, "session-theme-light");
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "theme-dark",
    title: "Theme Dark",
    description: "Transcript scenario under the dark theme tokens.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store, "session-theme-dark");
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "settings-appearance",
    title: "Settings - Appearance",
    description: "Settings modal open on Appearance (theme, mode, fonts, export).",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(store, controller, <SettingsModal open initialSection="appearance" onClose={() => {}} />);
    },
  },
  {
    id: "settings-appearance-reply-language",
    title: "Settings - Appearance, agent reply language pinned",
    description: "Appearance with the agent reply language set to Simplified Chinese (#1383): restated with every message, in Claude and Codex chats alike.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      store.getState().setReplyLanguage("zh-CN");
      return renderComponent(store, controller, <SettingsModal open initialSection="appearance" onClose={() => {}} />);
    },
  },
  {
    id: "settings-notifications",
    title: "Settings - Notifications",
    description: "Settings modal open on Notifications: never, in the background (the default), or always.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(store, controller, <SettingsModal open initialSection="notifications" onClose={() => {}} />);
    },
  },
  {
    id: "settings-appearance-dark",
    title: "Settings - Appearance (dark)",
    description: "Settings modal under the dark theme - guards against stray non-themed borders.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      return renderComponent(store, controller, <SettingsModal open initialSection="appearance" onClose={() => {}} />);
    },
  },
  {
    id: "settings-connection",
    title: "Settings - Connection",
    description: "Settings modal open on Connection with relay-only toggle and transport.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      activateServer(store);
      store.getState().setTransportMode({ mode: "relay", relayOnly: true });
      return renderComponent(store, controller, <SettingsModal open initialSection="connection" onClose={() => {}} />);
    },
  },
  {
    id: "settings-connection-machine-name",
    title: "Machine settings - This machine > General, this machine's name",
    description:
      "This box's Machine settings dialog on General, as App settings' Machine settings… door opens "
      + "it (owner, 2026-10-20): the daemon-side default every workspace that has not renamed the box "
      + "follows, then the folders.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      store.getState().setTransportMode({ mode: "direct" });
      // Unset, so the field photographs its placeholder — the hostname the daemon reports for
      // itself, which is the value `cadre login --name` would default to.
      const scenarioController: Controller = {
        ...controller,
        async readMachineName() {
          return { name: null, hostname: "DESKTOP-4K7QH2", version: "v1" };
        },
      };
      return renderComponent(
        store,
        scenarioController,
        (openMachineSettingsDialog({ machineId: LOCAL_MACHINE.machineId, machineName: LOCAL_MACHINE.name, section: "general" }), <MachineSettingsDialog />),
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  {
    id: "settings-this-machine-providers",
    title: "Machine settings - This machine > Providers > Claude",
    description:
      "One agent's Providers page for this box, in the Machine settings dialog (App settings opens it "
      + "for this machine): the rail nests Claude, Codex and Gemini under Providers.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      store.getState().setTransportMode({ mode: "direct" });
      const scenarioController: Controller = {
        ...controller,
        // The same stub the machine page's providers shot uses: the read is a daemon command and a
        // scenario has no daemon.
        readMachineProviders: async () => ({
          providers: MACHINE_PROVIDERS,
          models: MACHINE_MODELS_HARVESTED,
          harvest: MACHINE_HARVEST_FAILED,
          modelVersions: MACHINE_MODEL_VERSIONS,
          providerVersions: MACHINE_PROVIDER_VERSIONS,
          modelDefaults: MACHINE_MODEL_DEFAULTS,
        }),
      };
      return renderComponent(
        store,
        scenarioController,
        (openMachineSettingsDialog({ machineId: LOCAL_MACHINE.machineId, machineName: LOCAL_MACHINE.name, section: "providers", vendor: "claude" }), <MachineSettingsDialog />),
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  ...(["machine-settings-computer-use-missing", "machine-settings-computer-use-needs-access", "machine-settings-computer-use-ready"] as const).map((id) => ({
    id,
    title: {
      "machine-settings-computer-use-missing": "Machine settings - Computer use, no driver yet",
      "machine-settings-computer-use-needs-access": "Machine settings - Computer use, installed, waiting for access",
      "machine-settings-computer-use-ready": "Machine settings - Computer use, ready",
    }[id],
    description:
      "Whether this machine's agents may see its screen and use its mouse and keyboard, through the "
      + "open-source cua-driver: a download only on a click, the owner's switch, and macOS's two grants.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      store.getState().setTransportMode({ mode: "direct" });
      const driver = { path: "/Applications/CuaDriver.app/Contents/MacOS/cua-driver", version: "0.38.0" };
      const missing = id === "machine-settings-computer-use-missing";
      const ready = id === "machine-settings-computer-use-ready";
      let snapshot: Awaited<ReturnType<Controller["readMachineComputerUse"]>> = {
        resolution: {
          driver: missing ? null : driver,
          error: missing ? "not installed" : null,
          managedVersion: "0.38.0",
          installPath: "/Applications/CuaDriver.app",
          unsupported: null,
          permissions: missing ? null : ready
            ? { accessibility: "granted", screenRecording: "granted" }
            : { accessibility: "unknown", screenRecording: "unknown" },
        },
        enabled: true,
        installing: false,
        active: ready,
      };
      const scenarioController: Controller = {
        ...controller,
        async readMachineName() {
          return { name: null, hostname: "studio-mac", version: "v1" };
        },
        async readMachineComputerUse() {
          return snapshot;
        },
        async writeMachineComputerUse(_machine, enabled) {
          snapshot = { ...snapshot, enabled, active: enabled && snapshot.active };
          return snapshot;
        },
        async installMachineComputerUse() {
          snapshot = { ...snapshot, resolution: { ...snapshot.resolution, driver, error: null,
            permissions: { accessibility: "unknown", screenRecording: "unknown" } } };
          return snapshot;
        },
        async grantMachineComputerUse() {
          snapshot = { ...snapshot, active: true, resolution: { ...snapshot.resolution,
            permissions: { accessibility: "granted", screenRecording: "granted" } } };
          return snapshot;
        },
      };
      return renderComponent(
        store,
        scenarioController,
        (openMachineSettingsDialog({ machineId: LOCAL_MACHINE.machineId, machineName: LOCAL_MACHINE.name, section: "computerUse" }), <MachineSettingsDialog />),
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  })),
  {
    id: "settings-connection-node-runtime",
    title: "Machine settings - This machine > Node.js, a system runtime",
    description:
      "Which Node.js the local daemon runs plugin services with. Here the daemon found one on PATH, so "
      + "the section names it, offers the path field for a different one, and the download as a spare.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      store.getState().setTransportMode({ mode: "direct" });
      const system = { path: "C:\\Program Files\\nodejs\\node.exe", version: "22.12.0", source: "system" as const };
      let runtime: Awaited<ReturnType<Controller["readMachineNode"]>> = {
        resolution: { node: system, configured: null, system, systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22 },
        version: "v1", installing: false,
      };
      const scenarioController: Controller = {
        ...controller,
        async readMachineName() {
          return { name: null, hostname: "DESKTOP-4K7QH2", version: "v1" };
        },
        async readMachineNode() {
          return runtime;
        },
        async writeMachineNode(_machine, path) {
          runtime = { ...runtime, version: "v2", resolution: { ...runtime.resolution, node: system,
            configured: path === null ? null : { path, version: path === system.path ? system.version : null, error: path === system.path ? null : "Node executable was not found at this path." },
          } };
          return runtime;
        },
        async installMachineNode() {
          const managed = { path: "C:\\Users\\you\\.cadre\\node\\node-v22.12.0-win-x64\\node.exe", version: "22.12.0", source: "managed" as const };
          runtime = { ...runtime, version: "v3", resolution: { ...runtime.resolution, managed,
            node: { ...managed, source: "configured" }, configured: { path: managed.path, version: managed.version, error: null },
          } };
          return runtime;
        },
      };
      return renderComponent(
        store,
        scenarioController,
        (openMachineSettingsDialog({ machineId: LOCAL_MACHINE.machineId, machineName: LOCAL_MACHINE.name, section: "node" }), <MachineSettingsDialog />),
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  {
    id: "settings-connection-node-missing",
    title: "Machine settings - This machine > Node.js, none found",
    description:
      "The daemon found no acceptable Node: a configured path that is too old is named with why, PATH "
      + "had nothing, and the download is the fix on offer.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      store.getState().setTransportMode({ mode: "direct" });
      const scenarioController: Controller = {
        ...controller,
        async readMachineName() {
          return { name: null, hostname: "DESKTOP-4K7QH2", version: "v1" };
        },
        async readMachineNode() {
          return {
            resolution: {
              node: null,
              configured: { path: "/home/me/.nvm/versions/node/v18.20.4/bin/node", version: null, error: "is Node v18.20.4; v22 or newer is needed" },
              system: null,
              systemError: "no `node` on PATH",
              managed: null,
              managedVersion: "22.12.0",
              minimumMajor: 22,
            },
            version: "v1",
            installing: false,
          };
        },
      };
      return renderComponent(
        store,
        scenarioController,
        (openMachineSettingsDialog({ machineId: LOCAL_MACHINE.machineId, machineName: LOCAL_MACHINE.name, section: "node" }), <MachineSettingsDialog />),
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  {
    id: "settings-node-bundled",
    title: "Machine settings - This machine > Node.js, the bundled one chosen",
    description:
      "The selection that needs no protocol change (design 2026-09-06 §D6): with a system Node also "
      + "present, Bundled is reached by pointing the configured path at the downloaded binary, "
      + "because the daemon resolves configured before system before managed. All three rows are "
      + "shown, each saying what it would supply.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      store.getState().setTransportMode({ mode: "direct" });
      const managedPath = "C:\\Users\\you\\.cadre\\node\\node-v22.12.0-win-x64\\node.exe";
      const scenarioController: Controller = {
        ...controller,
        async readMachineName() {
          return { name: null, hostname: "DESKTOP-4K7QH2", version: "v1" };
        },
        async readMachineNode() {
          const managed = { path: managedPath, version: "22.12.0", source: "managed" as const };
          return {
            resolution: {
              // Running the managed one *because* it is the configured one -- which is what the
              // round trip through `machine.node.write` looks like from the other side.
              node: { ...managed, source: "configured" as const },
              configured: { path: managedPath, version: "22.12.0", error: null },
              system: { path: "C:\\Program Files\\nodejs\\node.exe", version: "22.12.0", source: "system" as const },
              systemError: null,
              managed,
              managedVersion: "22.12.0",
              minimumMajor: 22,
            },
            version: "v1",
            installing: false,
          };
        },
      };
      return renderComponent(
        store,
        scenarioController,
        (openMachineSettingsDialog({ machineId: LOCAL_MACHINE.machineId, machineName: LOCAL_MACHINE.name, section: "node" }), <MachineSettingsDialog />),
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  /**
   * The privacy switch **before**: a live P2P connection with relay-only off, so peers can see this
   * machine's address - and the line under the switch says exactly that rather than leaving the
   * reader to infer it from a chip in the title bar.
   */
  {
    id: "settings-relay-only-exposed",
    title: "Settings - Connection (address visible)",
    description: "Relay-only off on a live P2P connection: the status line states that peers can see the address.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      activateServer(store, { ...RELAY_USER, relayOnly: false });
      store.getState().setTransportMode({ mode: "p2p" });
      return renderComponent(store, controller, <SettingsModal open initialSection="connection" onClose={() => {}} />);
    },
  },
  /**
   * The privacy switch **after** it is flipped on during that same live connection: the consent,
   * before anything happens. Enabling has to take effect now - the policy is fixed when a peer
   * connection is built - so this is where the user is told the connection will be replaced and what
   * that costs, with the open terminal panel counted rather than described in general terms.
   */
  {
    id: "settings-relay-only-reconnect",
    title: "Settings - Connection (reconnect to hide address)",
    description: "Turning relay-only on during a live P2P connection asks before replacing it, and says what is lost.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      activateServer(store, { ...RELAY_USER, relayOnly: false });
      store.getState().setTransportMode({ mode: "p2p" });
      return renderComponent(
        store,
        controller,
        <AutoClickByLabel label="relay-only (hide IP from peers)">
          <SettingsModal open initialSection="connection" onClose={() => {}} />
        </AutoClickByLabel>,
      );
    },
  },
  /**
   * The one divergence that leaves the user **less** protected than they asked to be: the setting is
   * on and the live connection is not honouring it. Reachable when privacy was switched on while a
   * dial was already in flight (that transport had captured the old policy), or when the reconnect
   * that should have applied it did not finish. Warn-coloured, and carrying the remedy - a warning
   * with no action is only a quieter version of the defect this control exists to close.
   */
  {
    id: "settings-relay-only-not-applied",
    title: "Settings - Connection (privacy not applied)",
    description: "Relay-only is on but the live transport is P2P: the mismatch is stated in warn, with a reconnect beside it.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      activateServer(store, { ...RELAY_USER, relayOnly: true });
      store.getState().setTransportMode({ mode: "p2p" });
      return renderComponent(store, controller, <SettingsModal open initialSection="connection" onClose={() => {}} />);
    },
  },
  {
    id: "settings-keybindings",
    title: "Settings - Keybindings",
    description: "Settings modal open on Keybindings with rebind rows.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(store, controller, <SettingsModal open initialSection="keybindings" onClose={() => {}} />);
    },
  },
  {
    id: "settings-experiments",
    title: "Settings - Experiments",
    description:
      "Settings modal open on Experiments (#752): remote workspaces and the turn lock, each labelled "
      + "Experimental and off as a fresh desktop has them.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light", localOnly: true });
      return renderComponent(store, controller, <SettingsModal open initialSection="experiments" onClose={() => {}} />);
    },
  },
  {
    id: "settings-about",
    title: "Settings - About",
    description:
      "Settings modal open on About: app name, version, connection summary, the non-affiliation "
      + "disclaimer, the hosted relay's terms and privacy links (#753), and the third-party notices toggle.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return renderComponent(store, controller, <SettingsModal open initialSection="about" onClose={() => {}} />);
    },
  },
  {
    id: "settings-about-notices",
    title: "Settings - About, third-party notices open",
    description:
      "About with the bundled THIRD_PARTY_NOTICES expanded in place (#740): the same file the "
      + "installer ships as a resource, scrollable inside the panel.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return (
        <AutoClickText text="Show third-party notices">
          {renderComponent(store, controller, <SettingsModal open initialSection="about" onClose={() => {}} />)}
        </AutoClickText>
      );
    },
  },
  {
    id: "whats-new-since",
    title: "What's new - after an update",
    description:
      "The first launch of a newer build: the notes of every version since the last one seen, from "
      + "the bundled CHANGELOG.md, with a button to the full history.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return renderComponent(store, controller, <WhatsNewSinceFixture />);
    },
  },
  {
    id: "whats-new-full",
    title: "What's new - from Settings > About",
    description: "Settings › About with the changelog opened from its What's new button.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return (
        <AutoClickText text="What's new">
          {renderComponent(store, controller, <SettingsModal open initialSection="about" onClose={() => {}} />)}
        </AutoClickText>
      );
    },
  },
  {
    id: "org-sidebar",
    title: "Org Sidebar",
    description: "Org tree with workspaces, projects, checkouts, and ungrouped sessions.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      store.getState().setOrgTree({
        workspaces: [{
          workspaceId: "workspace-core",
          name: "Core",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [
            {
              projectId: "org-project-cadre",
              workspaceId: "workspace-core",
              name: "Cadre",
              createdAt: "2026-06-25T00:00:00.000Z",
              checkouts: [
                {
                  checkoutId: "checkout-cadre-studio",
                  projectId: "org-project-cadre",
                  machineId: "machine-studio",
                  path: "C:/work/cadre",
                  daemonProjectId: "daemon-cadre",
                  createdAt: "2026-06-25T00:00:00.000Z",
                },
                {
                  checkoutId: "checkout-cadre-laptop",
                  projectId: "org-project-cadre",
                  machineId: "machine-laptop",
                  path: "D:/work/cadre",
                  daemonProjectId: "daemon-cadre-laptop",
                  createdAt: "2026-06-25T00:00:00.000Z",
                },
              ],
            },
            {
              projectId: "org-project-relay",
              workspaceId: "workspace-core",
              name: "Relay",
              createdAt: "2026-06-25T00:00:00.000Z",
              checkouts: [
                {
                  checkoutId: "checkout-relay-studio",
                  projectId: "org-project-relay",
                  machineId: "machine-studio",
                  path: "C:/work/cadre/packages/relay",
                  daemonProjectId: "daemon-relay",
                  createdAt: "2026-06-25T00:00:00.000Z",
                },
              ],
            },
          ],
        }],
      });
      store.getState().setActiveScope({ ...store.getState().active, workspaceId: "workspace-core" });
      store.getState().applyEvent({
        type: "project.list.result",
        projects: [
          {
            projectId: "daemon-cadre",
            machineId: "machine-studio",
            name: "cadre",
            path: "C:/work/cadre",
            vcs: {
              kind: "git",
              refKind: "branch",
              capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
            },
            defaultRef: "main",
            health: "ok",
          },
          {
            projectId: "daemon-cadre-laptop",
            machineId: "machine-laptop",
            name: "cadre",
            path: "D:/work/cadre",
            vcs: {
              kind: "git",
              refKind: "branch",
              capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: false, fileStatus: true, stage: true, needsConnection: false },
            },
            defaultRef: "main",
            health: "ok",
          },
          {
            projectId: "daemon-relay",
            machineId: "machine-studio",
            name: "relay",
            path: "C:/work/cadre/packages/relay",
            vcs: {
              kind: "none",
              refKind: "none",
              capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
            },
            health: "ok",
          },
        ],
      });
      store.getState().applyEvent({
        type: "worktree.list.result",
        projectId: "daemon-cadre",
        worktrees: [
          { worktreeId: "org-wt-main", projectId: "daemon-cadre", ref: "main", path: "C:/work/cadre", isPrimary: true, status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-06-25T09:00:00.000Z" },
          { worktreeId: "org-wt-u6", projectId: "daemon-cadre", ref: "feat/u6", path: "C:/work/cadre-u6", isPrimary: false, status: { state: "dirty", changedFiles: 4 }, lastActivityAt: "2026-06-25T11:00:00.000Z" },
        ],
      });
      seedSession(store, claudeSession("session-org-u6", "C:/work/cadre-u6", {
        machineId: "machine-studio",
        projectId: "daemon-cadre",
        worktreeId: "org-wt-u6",
        name: "Implement org sidebar",
      }), { active: true });
      seedSession(store, claudeSession("session-org-relay", "C:/work/cadre/packages/relay", {
        machineId: "machine-studio",
        projectId: "daemon-relay",
        vendor: "codex",
        name: "Relay cleanup",
      }));
      seedSession(store, claudeSession("session-org-ungrouped", "C:/scratch", {
        machineId: "machine-laptop",
        projectId: undefined,
        vendor: "codex",
        name: "Scratch task",
      }));
      return renderApp(store, controller);
    },
  },
  {
    /**
     * Two servers joined and connected, one on screen. The second one's workspace ("Side") is
     * seeded on purpose and must **not** appear in the rail: the rail lists the active server's
     * roster, and another server's workspaces are not places you can go from here. The corner
     * below is where that server is, and switching to it is what swaps the stack.
     */
    id: "workspace-rail",
    title: "Workspace Rail",
    description: "The active server's workspaces, with a second server's deliberately absent.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      activateServer(store, RELAY_USER);
      store.getState().setOrgTree({
        workspaces: [{
          workspaceId: "workspace-acme",
          name: "Acme",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [{
            projectId: "org-project-acme",
            workspaceId: "workspace-acme",
            name: "Acme App",
            createdAt: "2026-06-25T00:00:00.000Z",
            checkouts: [{
              checkoutId: "checkout-acme-studio",
              projectId: "org-project-acme",
              machineId: "machine-studio",
              path: "C:/work/acme",
              daemonProjectId: "daemon-acme",
              createdAt: "2026-06-25T00:00:00.000Z",
            }],
          }],
        }],
      }, RELAY_USER.serverId);
      activateServer(store, SIDE_RELAY_USER);
      store.getState().setOrgTree({
        workspaces: [{
          workspaceId: "workspace-side",
          name: "Side",
          role: "member",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [{
            projectId: "org-project-side",
            workspaceId: "workspace-side",
            name: "Side Project",
            createdAt: "2026-06-25T00:00:00.000Z",
            checkouts: [{
              checkoutId: "checkout-side-laptop",
              projectId: "org-project-side",
              machineId: "machine-laptop",
              path: "D:/work/side",
              daemonProjectId: "daemon-side",
              createdAt: "2026-06-25T00:00:00.000Z",
            }],
          }],
        }],
      }, SIDE_RELAY_USER.serverId);
      store.getState().pinWorkspace({ serverId: RELAY_USER.serverId, workspaceId: "workspace-acme" });
      store.getState().pinWorkspace({ serverId: SIDE_RELAY_USER.serverId, workspaceId: "workspace-side" });
      store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-acme" });
      const scenarioController: Controller = {
        ...controller,
        async switchContext(scope) {
          store.getState().setActiveScope(scope);
          store.getState().setConnection("connected", undefined, scope.contextId);
        },
      };
      return renderApp(store, scenarioController);
    },
  },
  {
    /**
     * The same two servers, with the window on **Local** - the state that used to blank the corner
     * to `@` and empty the workspace stack entirely, so stepping onto this machine read as being
     * signed out.
     *
     * What the shot has to show: `Local` carrying the active marker, `Acme` present above it and
     * *not* marked, and the corner still showing the account's initial. The second server's "Side"
     * is still absent for the reason it is absent in `workspace-rail` - one server on screen at a
     * time.
     */
    id: "workspace-rail-local",
    title: "Workspace Rail (on Local)",
    description: "Local active, with the account and its workspaces still on screen.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachines(store, [MACHINES[0], MACHINES[1]]);
      activateServer(store, RELAY_USER);
      store.getState().setOrgTree({
        workspaces: [{
          workspaceId: "workspace-acme",
          name: "Acme",
          role: "owner",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [],
        }],
      }, RELAY_USER.serverId);
      activateServer(store, SIDE_RELAY_USER);
      store.getState().setOrgTree({
        workspaces: [{
          workspaceId: "workspace-side",
          name: "Side",
          role: "member",
          createdAt: "2026-06-25T00:00:00.000Z",
          projects: [],
        }],
      }, SIDE_RELAY_USER.serverId);
      // On Acme first, then onto this machine - which is what makes Acme the server the rail keeps
      // showing rather than merely the first one joined.
      store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-acme" });
      store.getState().setActiveScope({ contextId: "local" });
      const scenarioController: Controller = {
        ...controller,
        async switchContext(scope) {
          store.getState().setActiveScope(scope);
          store.getState().setConnection("connected", undefined, scope.contextId);
        },
      };
      return renderApp(store, scenarioController);
    },
  },
  {
    /**
     * Two workspaces on one server, two projects in each, for driving the selection memory.
     *
     * Every project is named distinctly so a chat list showing the *wrong* workspace's project is
     * visible rather than merely plausible, and the second project in each workspace is the one to
     * choose - picking the first would be indistinguishable from the `entries[0]` fallback a clean
     * workspace lands on.
     *
     * `switchContext` sets the scope and marks the context connected, without the teardown and
     * redial production does. That is the *point*: what is being driven here is which selection the
     * store hands back, and a scenario that dropped the roster would be testing the reconnect.
     */
    id: "scope-memory",
    title: "Scope Selection Memory",
    description: "Two workspaces, two projects each, for switching between and coming back to.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachines(store, [MACHINES[0]]);
      activateServer(store, RELAY_USER);
      const orgProject = (workspaceId: string, projectId: string, name: string, path: string) => ({
        projectId,
        workspaceId,
        name,
        createdAt: "2026-08-20T00:00:00.000Z",
        checkouts: [{
          checkoutId: `checkout-${projectId}`,
          projectId,
          machineId: "machine-studio",
          path,
          daemonProjectId: `daemon-${projectId}`,
          createdAt: "2026-08-20T00:00:00.000Z",
        }],
      });
      store.getState().setOrgTree({
        workspaces: [
          {
            workspaceId: "workspace-north",
            name: "North",
            role: "owner",
            createdAt: "2026-08-20T00:00:00.000Z",
            projects: [
              orgProject("workspace-north", "org-north-atlas", "Atlas", "C:/work/atlas"),
              orgProject("workspace-north", "org-north-beacon", "Beacon", "C:/work/beacon"),
            ],
          },
          {
            workspaceId: "workspace-south",
            name: "South",
            role: "owner",
            createdAt: "2026-08-20T00:00:00.000Z",
            projects: [
              orgProject("workspace-south", "org-south-cinder", "Cinder", "C:/work/cinder"),
              orgProject("workspace-south", "org-south-drift", "Drift", "C:/work/drift"),
            ],
          },
        ],
      }, RELAY_USER.serverId);
      store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: "workspace-north" });
      /*
        One conversation per project, which this scenario did not need until the inversion and now
        cannot do without.

        "Which project is this workspace in" used to be a value you set on a control, so a fixture
        with four empty projects could exercise the memory. The project is derived from the focused
        session now, so *being* in a project means having opened a conversation in it -- and a
        workspace with no sessions is one the reader can never be anywhere in. Seeding them is
        restoring the fixture's ability to pose its own question, not widening its subject.
      */
      for (const [projectId, path, title] of [
        ["daemon-org-north-atlas", "C:/work/atlas", "Atlas groundwork"],
        ["daemon-org-north-beacon", "C:/work/beacon", "Beacon groundwork"],
        ["daemon-org-south-cinder", "C:/work/cinder", "Cinder groundwork"],
        ["daemon-org-south-drift", "C:/work/drift", "Drift groundwork"],
      ] as const) {
        seedSession(store, claudeSession(`session-${projectId}`, path, {
          machineId: "machine-studio", projectId, name: title,
        }));
      }
      const scenarioController: Controller = {
        ...controller,
        async switchContext(scope) {
          store.getState().setActiveScope(scope);
          store.getState().setConnection("connected", undefined, scope.contextId);
        },
      };
      return renderApp(store, scenarioController);
    },
  },
  {
    /**
     * More workspaces than the rail is tall. The interesting part of the rail's layout is what
     * happens here: the workspace column scrolls, and `+` has to stay out of it - anchored under the
     * viewport's last visible workspace and above the server/settings footer - or "always last in
     * the stack" becomes "somewhere in the middle of a scroll region", which is what it used to be.
     *
     * Twenty on *one* server, which is the only way the rail can overflow now that it lists one
     * server at a time: what used to fill it was every server's pins at once.
     */
    id: "workspace-rail-overflow",
    title: "Workspace Rail (overflowing)",
    description: "Twenty workspaces on one server, so the column scrolls under a fixed `+` and footer.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachines(store, [MACHINES[0]]);
      activateServer(store, RELAY_USER);
      const workspaces = Array.from({ length: 20 }, (_, index) => ({
        workspaceId: `workspace-many-${index}`,
        name: `Team ${index + 1}`,
        role: "owner" as const,
        createdAt: "2026-06-25T00:00:00.000Z",
        projects: [],
      }));
      // No pins: the roster is what the rail lists, and pinning all twenty would only obscure that
      // by making the shot pass either way.
      store.getState().setOrgTree({ workspaces }, RELAY_USER.serverId);
      store.getState().setActiveScope({ contextId: RELAY_USER.serverId, workspaceId: workspaces[0].workspaceId });
      return renderApp(store, controller);
    },
  },
  {
    id: "server-switcher",
    title: "Server Switcher",
    description: "The rail's corner open on three servers, two of them on the same relay.",
    render() {
      return serverSwitcherScenario("light");
    },
  },
  {
    id: "server-switcher-dark",
    title: "Server Switcher (dark)",
    description: "The same switcher under the dark theme, where a menu's own surface tokens show.",
    render() {
      return serverSwitcherScenario("dark");
    },
  },
  {
    id: "no-servers-corner",
    title: "Server corner - nothing joined",
    description: "A first run's corner, open: no servers yet, and the way onto one offered anyway.",
    render() {
      return noServersScenario("light");
    },
  },
  {
    id: "no-servers-corner-dark",
    title: "Server corner - nothing joined (dark)",
    description: "The same empty corner under the dark theme.",
    render() {
      return noServersScenario("dark");
    },
  },
  {
    id: "join-server-dialog",
    title: "Join a Server",
    description: "The dialog the corner opens: the public server, or an invite link pasted in.",
    render() {
      return joinServerScenario("light");
    },
  },
  {
    id: "join-server-dialog-dark",
    title: "Join a Server (dark)",
    description: "The same join dialog under the dark theme.",
    render() {
      return joinServerScenario("dark");
    },
  },
  {
    /**
     * Not a state to photograph but a machine to walk: a first run with a relay behind it that
     * answers, so the whole join can be *done* rather than posed. See `virtualServerScenario`.
     */
    id: "virtual-server",
    title: "Join a virtual server",
    description: "A first run wired to a relay that does not exist: join it, and the rail fills.",
    render() {
      return virtualServerScenario("light");
    },
  },
  {
    id: "virtual-server-dark",
    title: "Join a virtual server (dark)",
    description: "The same walkable join under the dark theme.",
    render() {
      return virtualServerScenario("dark");
    },
  },
  {
    id: "account-revoked",
    title: "An account whose device was revoked elsewhere",
    description:
      "#203 §F: the active relay answers this device's key with 403 `device revoked`. The real app "
      + "and the real machine-list registry run against the virtual relay. Before, this booted into "
      + "\"Relay network disconnected\" and a \"machine list could not be loaded\" card reading "
      + "`relay auth failed: 401`, retried every minute. Now it is one notice that names the account "
      + "and says to sign in again.",
    render() {
      return refusedAccountScenario("device revoked");
    },
  },
  {
    id: "account-suspended",
    title: "An account the relay's operator suspended",
    description: "The other terminal refusal (#747): the same path, the operator's remedy instead of a sign-in.",
    render() {
      return refusedAccountScenario("account suspended");
    },
  },
  // --- sign-in and workspaces ---------------------------------------------------------------
  //
  // `AddWorkspaceDialog` had no scenario, which is why the redesign that replaced it had no
  // visual baseline to diff against. These cover the states that are awkward to reach by hand:
  // an empty first run, each way a relay probe can fail, the proof of work mid-solve, and the
  // two dead ends registration can legitimately produce. The nodes live in
  // ./signin-scenarios.tsx so this file does not grow another 300 lines.
  ...Object.entries(signInScenarioNodes).map(([id, node]) => ({
    id,
    title: signInScenarioTitles[id] ?? id,
    description: signInScenarioDescriptions[id] ?? "",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(store, controller, <div className="mx-auto max-w-xl p-6">{node}</div>);
    },
  })),
  {
    id: "workspace-dialog-empty",
    title: "Workspace Dialog - first run",
    description: "No server joined: one line saying where workspaces live, and the way to one.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return renderComponent(store, controller, <WorkspaceDialog onClose={() => {}} />);
    },
  },
  {
    id: "workspace-dialog",
    title: "Workspace Dialog",
    description: "Create or join a workspace on the active server, which the header names.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedWorkspaceDialog(store);
      return renderComponent(store, controller, <WorkspaceDialog onClose={() => {}} />);
    },
  },
  {
    /**
     * The rail with nothing to connect to, which is where the pins earn their keep.
     *
     * There was no scenario for this and it is exactly the state that broke: with no roster the rail
     * falls back to pins, those pins were two ids each, and `initials()` of a cuid is its first two
     * letters - so every workspace on a relay drew the same "CM" circle, titled with an id. The pin
     * carries the name the roster last reported, so this shoots as three distinguishable bubbles.
     */
    id: "workspace-rail-offline",
    title: "Workspace Rail - server unreachable",
    description: "No roster to read, so the rail names its workspaces from the pins rather than by id.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const server: JoinedServer = {
        serverId: "https://relay.test#u-1",
        relayUrl: "https://relay.test",
        userId: "u-1",
        publicKey: "pub-1",
        secretKey: "sec-1",
        displayName: "Ada Lovelace",
        deviceId: "d1",
      };
      store.getState().addServer(server);
      store.getState().ensureContextForServer(server);
      // Named pins and no `setOrgTree`: a window reopened while the relay is down, which is the
      // only state in which the rail reads a pin at all.
      store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "cmszip71p00040l9qizxxab82", name: "Acme Corp" });
      store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "cmszn9jwn000akzv2xlytdvv5", name: "Side Project" });
      store.getState().pinWorkspace({ serverId: server.serverId, workspaceId: "cmt8d1g150001hrlxkvx7wxqa", name: "test2" });
      store.getState().setActiveScope({ contextId: server.serverId, workspaceId: "cmt8d1g150001hrlxkvx7wxqa" });
      return renderComponent(store, controller, <div className="flex h-full"><WorkspaceRail onOpenSettings={() => {}} /></div>);
    },
  },
  {
    id: "workbench-shell",
    title: "Workbench - shell",
    description: "The real workbench: rail, project switcher, sidebar part with both CADRE panes and the file explorer, and a session tab in the editor part.",
    render() {
      return workbenchScenario({ themeMode: "light" });
    },
  },
  {
    id: "buddy-alaya-lab",
    title: "Alaya Lab theme",
    description: "The Alaya Lab palette and Geologica type across the real desktop workbench.",
    render() {
      return workbenchScenario({ themeId: "alaya-lab", themeMode: "dark", layoutMode: "buddy", fonts: { ...DEFAULT_FONTS, display: "Geologica", body: "Geologica" } });
    },
  },
  ...(["workbench", "buddy"] as const).map((layoutMode) => ({
    /**
     * A long chat in the **real shell**, with the stream hook: what `transcript-send-and-follow`
     * sends into and streams into, in the layout a person actually uses.
     */
    id: `chat-follow-${layoutMode}`,
    title: `Chat follows its end (${layoutMode})`,
    description: "A chat long enough to scroll, in the real shell, that a spec can stream into.",
    render() { return workbenchScenario({ themeMode: "light", layoutMode, streamHook: true }); },
  })),
  {
    id: "provider-fork-workbench",
    title: "Provider fork draft",
    description: "Provider selection opens a live placeholder; the destination session is created only on Send.",
    render() { return workbenchScenario({ themeMode: "light", providerHandover: true }); },
  },
  {
    id: "provider-fork-buddy",
    title: "Provider fork draft in buddy mode",
    description: "A virtual provider fork remains the active chat editor in buddy mode.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", providerHandover: true }); },
  },
  ...(["workbench", "buddy"] as const).map((layoutMode) => ({
    id: `occupied-provider-fork-${layoutMode}`,
    title: `Occupied provider fork in ${layoutMode}`,
    description: "Mirrored session settings stay disabled; settings cover the composer.",
    render() { return workbenchScenario({ themeMode: "light", layoutMode, providerHandover: true, occupiedMirror: true }); },
  })),
  {
    id: "provider-suspended",
    title: "Provider switched - suspended source",
    description: "The source composer is locked until the user explicitly resumes it.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = seedActiveTranscript(store);
      const source = store.getState().sessions.get(sessionId)!;
      store.getState().applyEvent({ type: "session.lifecycle", sessionId, change: "created",
        summary: { ...source, tracked: true, state: "dead", status: "ended",
          suspension: { reason: "provider-switched", requestId: "switch-1", targetVendor: "codex",
            targetSessionId: "s-target", at: source.startedAt } } });
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "provider-fork-draft-narrow",
    title: "Provider fork in a narrow pane",
    description: "The inherited history and destination composer at narrow editor widths.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store);
      store.getState().setForkDraft("fork:narrow", { contextId: store.getState().active.contextId,
        source: store.getState().sessions.get(sessionId)!, vendor: "codex", text: "",
        events: [...(store.getState().transcripts.get(sessionId) ?? [])],
        seed: { text: "Frozen context", turns: 1, omittedTurns: 0, truncated: false, sourceVendor: "claude" } });
      return renderPane(store, controller, <ForkDraftPanel id="fork:narrow" />);
    },
  },
  {
    id: "workbench-session-sidebar-wide",
    title: "Workbench - session column dragged wider",
    description: "The session column dragged out to 440px: the list, its rows and the switcher above take the width, and the editor gives it up.",
    render() {
      return workbenchScenario({ themeMode: "light", sessionSidebar: { width: 440 } });
    },
  },
  {
    id: "workbench-session-sidebar-hidden",
    title: "Workbench - session column hidden",
    description: "The session column hidden from the rail (or Cmd/Ctrl+B): the rail stays, its toggle now offers to show the list, and the editor takes the whole width.",
    render() {
      return workbenchScenario({ themeMode: "light", sessionSidebar: { hidden: true } });
    },
  },
  {
    id: "workbench-rail-auto-hide",
    title: "Workbench - rail auto-hidden",
    description: "The workspace rail set to auto-hide: it takes no width, and the pointer at the window's left edge slides it in over the chat list.",
    render() {
      return workbenchScenario({ themeMode: "light", railAutoHide: true });
    },
  },
  {
    id: "workbench-rail-and-list-hidden",
    title: "Workbench - rail and chat list both collapsed",
    description: "Focus mode: the rail auto-hidden and the chat list hidden, so the chat-list toggle leads the editor strip.",
    render() {
      return workbenchScenario({ themeMode: "light", railAutoHide: true, sessionSidebar: { hidden: true } });
    },
  },
  {
    id: "buddy-rail-auto-hide",
    title: "Buddy - rail auto-hidden",
    description: "Buddy mode with the rail auto-hidden: the chat list is the leftmost column.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", railAutoHide: true });
    },
  },
  {
    /**
     * A conversation named with a whole pasted prompt, in buddy mode, where its name is the title in
     * the strip: the title truncates and the drag gap after it keeps its 56px (frameless design,
     * 2026-10-27, §5).
     */
    id: "buddy-long-title",
    title: "Buddy - a title longer than the strip",
    description: "Buddy mode with a 1,920-character session name: the title truncates, and the stretch after it that drags the window keeps its width.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pastedPromptTitle: true });
    },
  },
  {
    id: "workbench-shell-dark",
    title: "Workbench - shell (dark)",
    description: "The same shell under the dark theme, so unstyled parts and missing tokens are visible.",
    render() {
      return workbenchScenario({ themeMode: "dark" });
    },
  },
  {
    /**
     * A chat title wider than the pane. The row gives way at the title and nowhere else: the status
     * dot holds the left edge, and the relative time and the action menu are `shrink-0` and stay
     * pinned to the right, because a control you cannot see is a control you cannot use.
     *
     * Shot in the workbench rather than in `sidebarFrame()` deliberately - the bug only existed in
     * VS Code's row-direction `.view-pane-content`, and a fixed-width column cannot reproduce it.
     */
    id: "workbench-long-chat-title",
    title: "Workbench - a chat title wider than the pane",
    description:
      "A session whose name far exceeds the sidebar: the title ellipsizes and the time, status dot "
      + "and rename control keep their places instead of being pushed off the pane.",
    render() {
      return workbenchScenario({ themeMode: "dark", longChatTitle: true });
    },
  },
  {
    id: "workbench-multi-root",
    title: "Workbench - project roots",
    description:
      "The selected project's two worktrees as labelled Explorer siblings - cadre (main), "
      + "cadre (feat/sidebar) - and nothing else: a session is also running in a directory no "
      + "project claims, and that directory is a switcher entry rather than a third root.",
    render() {
      return workbenchScenario({ themeMode: "light", secondRoot: true });
    },
  },
  {
    id: "workbench-loose-session",
    title: "Workbench - unregistered directory selected",
    description:
      "The same store with the loose session in front: the tree holds that one directory, and the "
      + "project's worktrees are the ones now off screen.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        secondRoot: true,
        activeSession: "session-sidecar",
      });
    },
  },
  /**
   * Buddy mode, both of its states, and the mode it must not have changed.
   *
   * The third is the control: same fixture, same two sessions and same file, with
   * the layout left to VS Code. A reader comparing them sees the whole feature - one
   * group of three tabs against a session that owns the window with its references
   * beside it - and a regression in either direction shows up as the two pictures
   * converging.
   */
  {
    id: "buddy-session-only",
    title: "Buddy - session full width",
    description:
      "Buddy mode with nothing open but the conversation: one group, no split, the session "
      + "taking the whole editor part (I1 + I3).",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy" });
    },
  },
  {
    /**
     * A worktree session in buddy mode, so the header in the title strip carries Merge / Discard /
     * Open review. `e2e/session-header-overflow.spec.ts` narrows the window and watches them fold
     * into the "…" menu (#998): the strip is 40px and cannot wrap.
     */
    id: "buddy-worktree-session",
    title: "Buddy - a worktree session",
    description:
      "Buddy mode with a session in the feat/sidebar worktree in front: its header, hoisted into "
      + "the title strip, carries the worktree actions. Narrow the window and they fold into the "
      + "\"…\" menu.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        secondRoot: true,
        activeSession: "session-worktree",
      });
    },
  },
  {
    /**
     * The session alone, with a roster to show, so `e2e/mcp-column.spec.ts` can press the strip and
     * watch the column appear in a right group that did not exist — I2's "exists iff a reference is
     * open", exercised by a reference that is not a file.
     */
    id: "buddy-mcp-strip",
    title: "Buddy - the MCP plug, column closed",
    description:
      "Buddy mode with only the conversation open and an MCP roster reported: the plug inside the "
      + "composer carries the status and opens the MCP column.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", mcpRoster: true });
    },
  },
  {
    id: "buddy-mcp-column",
    title: "Buddy - the MCP column open",
    description:
      "The strip has been pressed: the MCP column sits in the right group as a tab named MCP, the "
      + "session holds the left group alone, and the list reads problems first. On claude each row's "
      + "control offers a reconnect, because claude reports its roster once and only a restart can "
      + "change it.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", mcpRoster: true, pressMcpStrip: true });
    },
  },
  {
    /**
     * The same column on the vendor that *can* be asked again, which is the only difference between
     * the two shots and the whole of what `vendorCanRequeryMcp` decides. Worth its own scenario
     * because the control changes what it promises: "Refresh" here, "Reconnect" beside it.
     */
    id: "buddy-mcp-column-codex",
    title: "Buddy - the MCP column, a codex session",
    description:
      "The MCP column over a codex session: each row's control re-queries the roster, because codex "
      + "answers mcpServerStatus/list on demand. The claude shot beside this one offers a restart "
      + "instead — the same control, the only thing the vendor makes possible.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        mcpRoster: true,
        pressMcpStrip: true,
        mcpVendor: "codex",
      });
    },
  },
  {
    id: "buddy-split",
    title: "Buddy - a file beside the session",
    description:
      "The same session with a file opened while working in it: the session holds the left group "
      + "alone and the file sits in the right one (I1 + I2). A second session is open too, and is "
      + "not a second tab - the left group holds exactly one editor.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", openFile: true, secondSession: true });
    },
  },
  {
    /**
     * A path in the conversation, with nothing open beside it — the state a click has to get *out*
     * of. `e2e/file-links.spec.ts` presses the link and watches the right group appear with the
     * file in it, which is the one claim this feature makes that no unit test can settle: buddy
     * mode's placement is real, the path resolved against the session's cwd, and the `cadre://`
     * provider served the read.
     */
    id: "buddy-file-link",
    title: "Buddy - a file path in the conversation",
    description:
      "One group, holding the session, and an agent message naming a file. Clicking the path opens "
      + "it in a right group that did not exist a moment earlier.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", fileLinkTranscript: true });
    },
  },
  {
    /**
     * An image path in a Chinese reply, with nothing open beside it (#1378). `e2e/chat-cjk-links.spec.ts`
     * presses `walk_loop.gif` and expects the image preview to open in the right group - a picture,
     * not a text editor saying the file is binary.
     */
    id: "buddy-image-link",
    title: "Buddy - an image path in a Chinese reply",
    description:
      "The Chinese reply from session-cjk-links in buddy mode. Clicking the .gif path opens the image "
      + "preview in a right group.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", cjkLinkTranscript: true });
    },
  },
  {
    id: "buddy-presence",
    title: "Buddy - who else is in this session",
    description:
      "The faces where the point of the change is: buddy mode portals the session header into the "
      + "editor group's own action row, so the roster lands immediately left of that group's Split "
      + "Editor and overflow buttons rather than costing a row of the chat pane.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openFile: true,
        // No second session on purpose: with one, the left group settles on *that* one and the
        // faces are seeded on a session nothing is showing. The point here is the header row, not
        // the tab arithmetic `buddy-split` already photographs.
        presence: true,
      });
    },
  },
  {
    id: "buddy-split-dark",
    title: "Buddy - a file beside the session (dark)",
    description: "The split under the dark tokens, where the panel gaps and the group border have to read.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", openFile: true, secondSession: true });
    },
  },
  {
    id: "buddy-preview-empty",
    title: "Buddy - Split Editor opens the file previewer",
    description:
      "VS Code's own Split Editor pressed with nothing but a chat open. The button belongs to the "
      + "view-common override and carries a `when` we cannot flip, so it stays on screen - what "
      + "changes is what it does: it used to add a third column and have it taken away a frame "
      + "later, then to refuse, and now it opens the previewer. The empty state is an editor and "
      + "not an empty group, which is what lets I2 make the column for it (`previewColumn.ts`).",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        pressSplitEditor: true,
      });
    },
  },
  {
    id: "buddy-subagents-strip",
    title: "Buddy - a chat with subagents, listed in its Summary card",
    description:
      "A chat whose agent fanned out: a Claude `Agent` child still running, a Codex `spawn_agent` child "
      + "closed. The Summary card behind the header's list icon lists both, and each row opens its child. "
      + "Neither is a sidebar row - they are reached from here and from the previewer.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", subagents: true });
    },
  },
  {
    /*
      **The same section in the real workbench layout**, which is the pairing worth having: the
      `session-*` pair above renders the card alone and wide, and this one shows the plugin section
      in the app a person actually uses.
      It also exercises `gitPanelEnabled` on the *workbench* path -- the wiring there is separate
      from the session path's, and a flag only one of them honours is a fixture that rots.
    */
    id: "plugin-git-panel-workbench",
    title: "Plugin - the git panel in the workbench",
    description:
      "The git panel plugin's Summary-card section in the real workbench layout, drawing the host's "
      + "real plugin.data.* answers. It is the card's only Git section: the built-in copy that used "
      + "to draw beside it (#1103) is gone.",
    render() {
      // `pluginEnabled` is the roster gate itself: every `*Enabled` flag below is read inside it, so
      // a scenario that named one without it would render no sections and say nothing about why.
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pluginEnabled: true, vcs: true, gitPanelEnabled: true });
    },
  },
  {
    id: "plugin-git-panel-workbench-codex",
    title: "Plugin - the git panel in a Codex workbench session",
    description: "The real Git plugin, bridge, and Review tab bound to a Codex session, including native command evidence for its PR.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pluginEnabled: true, vcs: true, gitPanelEnabled: true, sessionVendor: "codex" });
    },
  },
  {
    /*
      **The Perforce section**, the git panel's sibling for a depot: the real frame and bridge, its
      service answered in the page. The chat is bound to a changelist holding two locked binaries,
      and the client's other changelists are rows that rebind it.
    */
    id: "plugin-perforce-workbench",
    title: "Plugin - the Perforce section in the workbench",
    description:
      "The Perforce plugin's Summary-card section for a chat bound to a changelist: the stream and "
      + "client, the files open in that changelist (two binaries locked exclusively), and the "
      + "client's other changelists, each of which binds this chat when clicked.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", pluginEnabled: true, perforceEnabled: true });
    },
  },
  {
    id: "buddy-git-commit-review",
    title: "Buddy - a commit's diff in the Review tab",
    description:
      "A chat with one of its commits open in the Review tab beside it: the commit's own files and "
      + "patch, through the same renderer the agent's edits use. Opened the way the Git plugin's "
      + "bridge opens one (`openReviewDiff`).",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", vcs: true, openGitDiff: "commit" });
    },
  },
  {
    id: "buddy-git-change-review",
    title: "Buddy - one file's uncommitted changes in the Review tab",
    description:
      "The same chat with one file's uncommitted changes open in the Review tab, opened the way the "
      + "Git plugin's bridge opens one.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", vcs: true, openGitDiff: "worktree" });
    },
  },
  /*
    **The git panel plugin, rendered with real data** (#1116, #1103).

    The plugin is the first consumer of the panel and data API, and it shipped without anyone ever
    seeing it draw: no scenario rendered a section that reads `plugin.data.*`, so nothing caught it
    reading an `{ok, value}` envelope the host does not send -- it drew *"Could not read this
    session's git information"* for reads that had succeeded, which is what the owner saw.

    These two scenarios are that harness. They render the **real** bundled package -- the manifest
    the daemon loads, the frame `build-plugin-packages.mjs` builds -- through the **real** bridge,
    over the **real** `pluginDataRegistration`, onto the same fake checkout the built-in git
    sections draw from (`answerVcs`). Nothing here is a stand-in for the plugin: a fixture that
    faked the frame would have proved nothing about the seam that broke.

    Wide and card-pinned, because the Summary card only
    shows itself above its breakpoint -- and a narrow window would photograph the chat and not the
    thing under review.
  */
  ...([
    ["plugin-git-panel", "the section drawing this chat's commits and the branch behind them", { sessionCommits: 2, gh: "ok", vendor: "claude" }],
    ["plugin-git-panel-partial", "a bounded search explained by a heading tooltip", { sessionCommits: 2, partialCommits: true, gh: "ok", vendor: "claude" }],
    ["plugin-git-panel-cache", "the last results while a Git read is still pending", { sessionCommits: 2, gh: "ok", vendor: "claude", slowSummaryReopen: true }],
    ["plugin-git-panel-no-commits", "a chat that has not committed: said in words, never claimed", { sessionCommits: 0, gh: "ok", vendor: "claude" }],
    ["plugin-git-panel-codex", "a Codex chat with native command evidence", { sessionCommits: 2, gh: "ok", vendor: "codex" }],
  ] as const).map(([id, what, options]): Scenario => ({
    id,
    title: `Plugin - the git panel, ${what}`,
    description:
      `The bundled cadre.git-panel plugin drawing its Summary-card section from the host's real ` +
      `plugin.data.* answers: ${what}. The frame is a sandboxed document in host-drawn chrome, and ` +
      `every value it draws crossed the plugin bridge -- which is the seam that was broken.`,
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, `session-${options.vendor}`, summaryCardTranscript(), { vendor: options.vendor, model: options.vendor === "codex" ? "gpt-5.4" : "claude-sonnet-4" });
      answerVcs(mock, sessionId, options);
      answerPluginHistory(mock, sessionId, options.vendor, "partialCommits" in options && options.partialCommits);
      // The plugin must be installed *and* enabled for its section to be offered: the roster marks
      // every bundled package `enabled: false` (the fresh-machine default), and the contribution is
      // only placed for an installed, enabled plugin at the session level.
      enableGitPanel(store);
      installPluginGitData(store, controller);
      return renderComponent(store, controller, <PlatformProvider value={scenarioPlatform()}><SessionPanel sessionId={sessionId} /></PlatformProvider>);
    },
  })),
  {
    /*
      **The upgrade #1157 is about.** The Summary card's git section is the Git plugin's alone since
      #1226, and an install seeded before Git was a default had no git at all. This one goes through
      the real paths rather than `enableGitPanel`: the app-wide installed set comes out of the
      settings loader from a document written before the change (theme and pet only, no
      `gitPanelDefaultVersion`), and the roster is what an upgraded daemon reports after
      `migrate_git_default` -- Git and GitHub on, every studio plugin off. Without the loader's
      one-time add, the card draws no Git section and the spec goes red.
    */
    id: "plugin-git-panel-upgraded-defaults",
    title: "Plugin - Git on by default after an upgrade",
    description:
      "An existing install whose plugins were chosen before Git was a default, on a daemon that has "
      + "turned Git on once: the Summary card has its Git section without anybody opening the Store.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", summaryCardTranscript(), { vendor: "claude", model: "claude-sonnet-4" });
      answerVcs(mock, sessionId, { sessionCommits: 2, gh: "ok" });
      answerPluginHistory(mock, sessionId, "claude");
      const roster: MachinePluginStateMsg[] = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({
        ...plugin,
        enabled: ["cadre.zero-theme", "cadre.desktop-pet", "cadre.git-panel", "cadre.github"].includes(plugin.manifest.id),
      }));
      store.getState().setMachinePlugins("machine-studio", roster);
      mirrorMachinePlugins("machine-studio", roster);
      const stored = settingsFromDocument(JSON.stringify({ installedPlugins: ["cadre.zero-theme", "cadre.desktop-pet"], zeroPluginsSplitVersion: 1 }));
      store.setState({ installedPlugins: stored.installedPlugins });
      installPluginGitData(store, controller);
      return renderComponent(store, controller, <PlatformProvider value={scenarioPlatform()}><SessionPanel sessionId={sessionId} /></PlatformProvider>);
    },
  },
  {
    id: "plugin-git-panel-forges",
    title: "Plugin - the git panel extended by GitHub and GitLab plugins",
    description:
      "Git owns the panel; the GitHub and GitLab plugins contribute review requests to its "
      + "`cadre.git-panel.reviewRequests` point through the host's broker. GitHub reports one PR "
      + "open now and opened by this chat; GitLab does not apply to this origin. The base daemon's "
      + "GitHub reader is not asked.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      const sessionId = seedActiveTranscript(store, "session-claude", summaryCardTranscript(), { vendor: "claude", model: "claude-sonnet-4" });
      answerVcs(mock, sessionId, { sessionCommits: 2, gh: "ok" });
      answerPluginHistory(mock, sessionId, "claude");
      // Counted so the spec can prove the base daemon's GitHub reader went unasked.
      const send = mock.send.bind(mock);
      (mock as unknown as { send: (command: Record<string, unknown>) => void }).send = (command) => {
        if (command.type === "vcs.remote") (window as unknown as { __cadreVcsRemoteReads?: number }).__cadreVcsRemoteReads = ((window as unknown as { __cadreVcsRemoteReads?: number }).__cadreVcsRemoteReads ?? 0) + 1;
        send(command as never);
      };
      enableGitPanel(store);
      for (const id of ["cadre.github", "cadre.gitlab"]) {
        const roster = (store.getState().machines.get("machine-studio")?.plugins ?? []).map((entry) => entry.manifest.id === id ? { ...entry, enabled: true } : entry);
        const missing = BUNDLED_PLUGIN_ROSTER.find((entry) => entry.manifest.id === id)!;
        const next = roster.some((entry) => entry.manifest.id === id) ? roster : [...roster, { ...missing, enabled: true }];
        store.getState().setMachinePlugins("machine-studio", next);
        mirrorMachinePlugins("machine-studio", next);
      }
      installPluginGitData(store, controller);
      const runtime = requirePluginHostRuntime();
      const url = "https://github.com/AlayaGear/gear-cadre/pull/1061";
      setPluginHostRuntime({
        ...runtime,
        // The host's broker, over the real roster; each contributor's service answers as the daemon's
        // forge routers would. Recorded so the spec can prove the base daemon's reader went unasked.
        openRegistration: (request: PluginBridgeCallRequest) => pluginExtensionRegistration(request, {
          roster: machinePlugins,
          call: async (identity) => {
            ((window as unknown as { __cadreForgeCalls?: string[] }).__cadreForgeCalls ??= []).push(identity.pluginId);
            return identity.pluginId === "cadre.github"
              ? { ok: true, value: { applies: true, forge: "github", kind: "pullRequest", requests: [{ number: 1061, kind: "pullRequest", title: "Summary card: goals, subagents and git", url, project: "AlayaGear/gear-cadre", instance: "github.com", state: "open", provenance: { observedOnRemote: true, createdBySession: true } }], sessionComplete: true } }
              : { ok: true, value: { applies: false, forge: "gitlab" } };
          },
        }),
      });
      return renderComponent(store, controller, <PlatformProvider value={scenarioPlatform()}><SessionPanel sessionId={sessionId} /></PlatformProvider>);
    },
  },
  {
    id: "buddy-subagent-open",
    title: "Buddy - a subagent open beside its parent",
    description:
      "The running subagent opened from the strip: it lands in the right group as a reference with "
      + "its own transcript, read-only - a note names the parent where the composer would be - and "
      + "the parent keeps the left group and the sidebar highlight (I1 is untouched because the child "
      + "is not a session editor).",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", subagents: true, openSubagent: true });
    },
  },
  ...(["dark", "light"] as const).map((mode) => ({
    id: `buddy-review-last-turn-${mode}`,
    title: `Buddy - the Review tab on the last turn (${mode})`,
    description:
      "A chat whose last turn edited four files, with its Review tab open in the right group: the scope "
      + "menu on the last turn with its totals, then each file's unified diff - real line numbers where "
      + "the adapter forwarded Claude's patch, none where only strings were reported, the new test file "
      + "all green, and long unchanged runs folded behind \"N unmodified lines\".",
    render() {
      return workbenchScenario({ themeMode: mode, layoutMode: "buddy", edits: true, openReview: true });
    },
  })),
  ...(["dark", "light"] as const).map((mode) => ({
    id: `buddy-turn-edits-card-${mode}`,
    title: `Buddy - the edited-files card at the end of a turn (${mode})`,
    description:
      "A chat whose last two turns edited files: each ends with an \"Edited N files\" card - totals, one "
      + "row per file with its own counts, a Review button that opens that turn's diff in the right "
      + "panel, and Collapse files.",
    render() {
      return workbenchScenario({ themeMode: mode, layoutMode: "buddy", edits: true });
    },
  })),
  ...(["dark", "light"] as const).map((mode) => ({
    id: `buddy-turn-edits-scoped-${mode}`,
    title: `Buddy - the edited-files card when a turn reached beyond its folder (${mode})`,
    description:
      "Two turns whose files are not all the session's own. The first worked in the project's sibling "
      + "worktree: its rows drop the worktree's path and hovering the title reveals the checkout badge. The "
      + "temp script and the home-directory edit sit under an unfolded \"2 files outside the workspace\" "
      + "row, the temp one marked. The second changed one file in two checkouts, so its rows are grouped "
      + "under each checkout's icon rather than reading as one file twice.",
    render() {
      return workbenchScenario({ themeMode: mode, layoutMode: "buddy", scopedEdits: true, pluginEnabled: true, gitPanelEnabled: true, vcs: true });
    },
  })),
  ...(["dark", "light"] as const).map((mode) => ({
    id: `buddy-tool-inline-diff-${mode}`,
    title: `Buddy - an edit call's inline diff (${mode})`,
    description:
      "The last turn's work opened and the first edit call's row expanded: its card draws the edit as a "
      + "compact diff in place of the raw Edit JSON, and the header carries the call's counts and an "
      + "Open diff button.",
    render() {
      return workbenchScenario({ themeMode: mode, layoutMode: "buddy", edits: true, openToolDiff: { title: "backoff.rs" } });
    },
  })),
  {
    /*
      The same surfaces for a **Codex** session, in the shapes the rollout normalizer emits for a
      current Codex: an edit made inside a code-mode `exec` cell, persisted as a `FileChange` item.
      Before `codex_tail/items.rs` this turn drew "Used exec" and no card at all.
    */
    id: "buddy-codex-turn-edits",
    title: "Buddy - a Codex turn's edits: the read, the inline diff and the edited-files card",
    description:
      "A Codex chat whose turn read a file (drawn as a read, from Codex's own parse of `sed -n`) and "
      + "patched two files inside a code-mode cell: the patch row expanded to its diff, and the round "
      + "ending in the same \"Edited 2 files\" card a Claude turn gets.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", codexEdits: true, openToolDiff: { title: "Edited" } });
    },
  },
  {
    id: "buddy-tool-open-diff",
    title: "Buddy - an edit call's diff opened in the right panel",
    description:
      "The same edit call's Open diff pressed: the Review tab opens beside the chat scoped to that one "
      + "call, labelled One tool call.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", edits: true, openToolDiff: { title: "backoff.rs", openDiff: true } });
    },
  },
  {
    id: "buddy-review-at-file",
    title: "Buddy - the Review tab opened at one file",
    description:
      "The same Review, asked for one file the way a row of the turn card asks: scrolled to the edit "
      + "Claude reported only as strings, which has no line numbers because none were reported, and the "
      + "`MultiEdit` below it.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        layoutMode: "buddy",
        edits: true,
        openReview: { path: `${EDITOR_CWD}/packages/client/src/components/RelayOfflineBar.tsx` },
      });
    },
  },
  {
    id: "buddy-review-scope-menu",
    title: "Buddy - the Review tab's scope menu",
    description:
      "The Changes menu, with transcript turns, working tree scopes, commits and branch comparison.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", edits: true, vcs: true, openReview: { openScopeMenu: true } });
    },
  },
  {
    id: "buddy-subagents-turn-list",
    title: "Buddy - the subagents a turn ran, listed after it (light)",
    description:
      "One turn that delegated five times: a Claude child still running, a Codex child closed, one that "
      + "completed, one that failed and one the human cancelled. After the answer, a collapsible "
      + "\"Subagents (5)\" list names each with its status and running time and an Open that puts its "
      + "transcript in the right group. The delegation's own tool row carries the same Open (#1035).",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", subagents: true, subagentOutcomes: true });
    },
  },
  {
    id: "buddy-subagent-running-open",
    title: "Buddy - a running subagent open beside its parent, with Stop (light)",
    description:
      "The running Claude child opened from its row. The adapter's live report says it can be stopped "
      + "and backgrounded, so its header offers Stop and \"Send to background\" beside its status and "
      + "running time; an observer of the parent would see neither.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", subagents: true, subagentOutcomes: true, openSubagent: "agent-a1d1f8561a527f516" });
    },
  },
  ...([
    ["light", "agent-a1d1f8561a527f516", "claude"],
    ["dark", "agent-a1d1f8561a527f516", "claude"],
    ["light", "019ed048-1212-75e2-b6b0-7417d7c26b7f", "codex"],
  ] as const).map(([mode, child, vendor]) => ({
    id: `buddy-subagent-ask-parent-${vendor}-${mode}`,
    title: `Buddy - a ${vendor === "claude" ? "Claude" : "Codex"} subagent asks its parent to message it (${mode})`,
    description:
      "#999: the subagent tab's \"Ask the parent\" pressed. The parent chat's composer now holds a "
      + "draft addressed to that subagent by name and id, naming the vendor's own tool ("
      + (vendor === "claude" ? "SendMessage" : "send_input")
      + "), focused and unsent - the reader finishes it and presses Send.",
    render() {
      return workbenchScenario({
        themeMode: mode, layoutMode: "buddy", subagents: true, subagentOutcomes: true,
        openSubagent: child, pressAskParent: true,
      });
    },
  })),
  {
    id: "buddy-subagent-running-open-dark",
    title: "Buddy - a running subagent open beside its parent, with Stop (dark)",
    description:
      "The running Claude child opened from its row. The adapter's live report says it can be stopped "
      + "and backgrounded, so its header offers Stop and \"Send to background\" beside its status and "
      + "running time; an observer of the parent would see neither.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", subagents: true, subagentOutcomes: true, openSubagent: "agent-a1d1f8561a527f516" });
    },
  },
  {
    id: "buddy-waiting-agents",
    title: "Buddy - waiting for background agents (light)",
    description:
      "A chat that launched three agents into the background, two of them still running. Below the "
      + "answer, the CLI's own line: \"Waiting for 2 background agents to finish\", opening to each "
      + "agent's status, running time, tokens and a Stop, with a row per agent (#1082).",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", backgroundAgents: true });
    },
  },
  {
    id: "buddy-waiting-agents-open",
    title: "Buddy - waiting for background agents, expanded (light)",
    description: "The same turn with the row opened, listing every background agent it started.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", backgroundAgents: true, pressWaitingRow: true });
    },
  },
  {
    id: "buddy-waiting-agents-dark",
    title: "Buddy - waiting for background agents (dark)",
    description:
      "A chat that launched three agents into the background, two of them still running. Below the "
      + "answer, the CLI's own line: \"Waiting for 2 background agents to finish\", opening to each "
      + "agent's status, running time, tokens and a Stop, with a row per agent (#1082).",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", backgroundAgents: true });
    },
  },
  {
    id: "buddy-waiting-agents-open-dark",
    title: "Buddy - waiting for background agents, expanded (dark)",
    description: "The same turn with the row opened, listing every background agent it started.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", backgroundAgents: true, pressWaitingRow: true });
    },
  },
  {
    id: "buddy-subagent-done-open",
    title: "Buddy - a finished subagent open beside its parent (light)",
    description:
      "The completed child opened from the list: its tab's header says whose subagent it is (a link "
      + "back to the parent), its type and task, how it ended and how long it took, with a refresh; "
      + "below it the child's own brief, tool calls and answer, read-only.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", subagents: true, subagentOutcomes: true, openSubagent: `agent-${SUBAGENT_DONE_ID}` });
    },
  },
  {
    id: "buddy-subagents-turn-list-dark",
    title: "Buddy - the subagents a turn ran, listed after it (dark)",
    description:
      "One turn that delegated five times: a Claude child still running, a Codex child closed, one that "
      + "completed, one that failed and one the human cancelled. After the answer, a collapsible "
      + "\"Subagents (5)\" list names each with its status and running time and an Open that puts its "
      + "transcript in the right group. The delegation's own tool row carries the same Open (#1035).",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", subagents: true, subagentOutcomes: true });
    },
  },
  {
    id: "buddy-subagent-done-open-dark",
    title: "Buddy - a finished subagent open beside its parent (dark)",
    description:
      "The completed child opened from the list: its tab's header says whose subagent it is (a link "
      + "back to the parent), its type and task, how it ended and how long it took, with a refresh; "
      + "below it the child's own brief, tool calls and answer, read-only.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", subagents: true, subagentOutcomes: true, openSubagent: `agent-${SUBAGENT_DONE_ID}` });
    },
  },
  {
    id: "buddy-shells-strip",
    title: "Buddy - a chat with background shells, in its Summary card",
    description:
      "A chat whose agent ran two `Bash` calls in the background: one still running, one finished with "
      + "exit code 0. The Summary card lists both as rows you can open. Codex has no counterpart, so this "
      + "is Claude's only.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", shells: true });
    },
  },
  {
    id: "buddy-shell-open",
    title: "Buddy - a background shell's output open beside its parent",
    description:
      "The running shell opened from the strip: it lands in the right group as a reference showing the "
      + "command's live output (two windows from the mock daemon), read-only - a note names the parent "
      + "where a composer would be - and the parent keeps the left group.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", shells: true, openShell: true });
    },
  },
  {
    id: "buddy-subagents-preview",
    title: "Buddy - the previewer lists every subagent",
    description:
      "Split Editor pressed on a chat whose agent fanned out: the empty previewer lists every child, "
      + "running and finished, newest first - the one place a finished delegation is still listed.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "buddy", subagents: true, pressSplitEditor: true });
    },
  },
  {
    id: "buddy-preview-empty-dark",
    title: "Buddy - the file previewer (dark)",
    description:
      "The same empty previewer under the dark tokens, where the muted copy and the group border "
      + "between the two columns both have to stay readable.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        layoutMode: "buddy",
        pressSplitEditor: true,
      });
    },
  },
  {
    id: "buddy-plugin-pane-chat-anchored",
    title: "Buddy - Asset Studio opened for a chat, not a project",
    description:
      "A chat running in a directory nobody registered as a project: with no project checkout on the "
      + "machine for the Store to prefer, Asset Studio opens anchored to the *chat*, at the chat's own "
      + "directory. That is the anchor that ends with its chat, so it is the state "
      + "`plugin-restore.spec.ts`'s chat-ended case needs -- the tab says the chat is gone rather than "
      + "vanishing with it.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        pluginEnabled: true,
        noProject: true,
      });
    },
  },
  {
    id: "buddy-plugin-pane",
    title: "Buddy - Asset Studio's editor tab beside a file",
    description:
      "Asset Studio enabled on the session's machine, with a file already open in the right group. "
      + "Opening Asset Studio from the Plugin Store opens a second tab in the *same* group "
      + "(I2) rather than a third column, coexisting with the file the way the previewer does.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openFile: true,
        pluginEnabled: true,
      });
    },
  },
  {
    id: "panel-sections",
    title: "Plugin panel section and panel view",
    description:
      "A client-owned fixture package with one Summary-card section and one right-panel view. The "
      + "section is a sandboxed frame inside host-drawn chrome -- the host owns the seam, the title "
      + "row, the icon and the collapse -- and the view opens as a real workbench tab. Both read "
      + "the host's resolved design tokens and its locale off the bridge.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        pluginEnabled: true,
        panelFixtureEnabled: true,
      });
    },
  },
  {
    id: "panel-view-native",
    title: "Plugin panel view declaring a native frame",
    description:
      "The panel fixture with its view declaring `frame: \"native\"`, as a roster from a daemon "
      + "older than #1121 may still say. A native frame is retained across tab switches, which is an "
      + "editor's allowance; a panel view must not get it, so this view is torn down like any iframe "
      + "the moment another tab takes its place.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        pluginEnabled: true,
        panelFixtureEnabled: true,
        panelFixtureNativeView: true,
      });
    },
  },
  {
    id: "panel-sections-dark",
    title: "Plugin panel section and panel view (dark)",
    description:
      "The same fixture under the dark tokens. The e2e spec pairs this scenario with a zh-CN browser "
      + "locale (`test.use`), which is the pair the theme and locale contract exists for: a frame can "
      + "read neither off the host document.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        layoutMode: "buddy",
        pluginEnabled: true,
        panelFixtureEnabled: true,
      });
    },
  },
  {
    id: "buddy-plugin-pane-remote",
    title: "Buddy - Asset Studio for a session on a remote machine",
    description:
      "The same as buddy-plugin-pane, over a relay: the session's machine is a remote one the relay lists, "
      + "there is no local machine at all, Asset Studio is enabled *there*, and opening it from the Plugin "
      + "Store lands in the right group exactly as it does for a local session -- every call addressed to "
      + "that machine. The Store is about the machine the session runs on, which is what #682 restored.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openFile: true,
        pluginEnabled: true,
        remoteMachine: true,
      });
    },
  },
  /*
    The `cadre.core` section. **One scenario, themed by the `mode` query**: the screenshot block
    renders it twice rather than the roster carrying a
    second id, so the two shots cannot drift apart in anything but the palette.

    A **wide** chat with the card pinned, neither a buddy workbench nor a fixture: the section's data
    is the session's own — its subagents and its plan — and `summaryCardTranscript` carries both. The
    built-in Subagents and Goals sections draw from the same script, which is the duplication a
    reader comparing the plugin against the built-in needs to see.
  */
  {
    id: "session-core-summary",
    title: "Session - the Summary card's Core section",
    description:
      "The `cadre.core` display plugin's section, rendering the harness's own surfaces from the real "
      + "`plugin.data.*` family: the session's subagents (three delegations, one still running) and "
      + "its plan (two of five entries through, the current one highlighted and the finished ones "
      + "struck through). The section is a sandboxed frame in host-drawn chrome, and it carries none "
      + "of its own palette or strings — `followHostTheme` writes the host's tokens onto the frame's "
      + "document and the host pushes its locale, which is what lets one frame render correctly in "
      + "both themes and both languages.",
    render() {
      const { store, controller, mock } = createScenarioContext();
      // The data family over this store, before the frame opens: `installPluginDataFixture` is the
      // harness `#1103` named as missing, and this section is its first real consumer.
      installPluginDataFixture(store);
      const [sessionId] = seedSummaryChats(store, false, mock);
      // `cadre.core` **enabled** on the session's machine, which is half of what a data read needs:
      // the family is refused to a plugin the machine has not enabled, exactly as in the app. Seeded
      // after `seedSummaryChats`, because that is what puts the session and its machine row in the
      // store for the enable bit to be about.
      const roster = BUNDLED_PLUGIN_ROSTER.map((plugin) => ({ ...plugin, enabled: plugin.manifest.id === "cadre.core" }));
      seedPluginRoster(store, "machine-studio", roster, { supportsProjectContext: true, supportedLevels: ["machine", "project", "session"] });
      mirrorMachinePlugins("machine-studio", roster);
      return renderComponent(
        store,
        controller,
        <ScenarioOpenSummary>
          <div className="h-screen w-[760px] border-r border-divider">
            <SessionPanel sessionId={sessionId} />
          </div>
        </ScenarioOpenSummary>,
      );
    },
  },
  {
    id: "buddy-desktop-pet",
    title: "Buddy - the Desktop Pet floating over the workbench",
    description:
      "The Desktop Pet plugin enabled on the session's machine: its widget contribution floats in a sandboxed "
      + "frame over the bottom-right corner, reading the active session's activity over the bridge. The "
      + "header's plugins menu lists it as a checkbox that hides and shows it.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        pluginEnabled: true,
        petEnabled: true,
      });
    },
  },
  {
    id: "buddy-zero-theme",
    title: "Buddy - the Zero theme, light",
    description:
      "The Zero theme plugin enabled on the session's machine and chosen as the window's theme: warm paper, "
      + "ink text, one blue, and a 2px border with a hard offset shadow on every button, field, menu and card. "
      + "Disabling the plugin drops the window back to the first built-in without touching the saved choice.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        themeId: "cadre-zero-theme-zero",
        fonts: ZERO_FONTS,
        layoutMode: "buddy",
        pluginEnabled: true,
        zeroThemeEnabled: true,
      });
    },
  },
  {
    id: "buddy-zero-theme-dark",
    title: "Buddy - the Zero theme, dark",
    description: "The Zero theme's authored dark variant: ink background, paper text and a paper offset shadow, the same blue lifted for contrast.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        themeId: "cadre-zero-theme-zero",
        fonts: ZERO_FONTS,
        layoutMode: "buddy",
        pluginEnabled: true,
        zeroThemeEnabled: true,
      });
    },
  },
  {
    id: "buddy-plugin-pane-open",
    title: "Buddy - Asset Studio open in the right editor group",
    description: "The same plugin scenario after the header's plugins menu opens Asset Studio beside a file.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openFile: true,
        pluginEnabled: true,
        openPlugin: true,
      });
    },
  },
  {
    id: "buddy-3d-previewer",
    title: "Buddy - cadre.3d-previewer enabled",
    description: "cadre.3d-previewer is enabled for the session's machine and offered in the plugins menu beside an open file.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        layoutMode: "buddy",
        openFile: true,
        pluginEnabled: true,
        pbrEnabled: true,
      });
    },
  },
  {
    id:"buddy-blender-save-cards",title:"Blender save cards in their original chat",description:"Product host cards with explicit export and put-back over a frontend service double; native save custody is checked separately.",
    render(){return workbenchScenario({themeMode:"dark",layoutMode:"buddy",pluginEnabled:true,pbrEnabled:true,gameAssetsEnabled:true,blenderSaveCardsEnabled:true});},
  },
  {
    id: "buddy-model-actions", title: "3D model actions", description: "Existing 3D renderer with explicit action mapping and retained model versions. File-service replies are scenario doubles.",
    render() { return workbenchScenario({themeMode:"dark",layoutMode:"buddy",pluginEnabled:true,pbrEnabled:true,modelActionsEnabled:true,gameAssetsEnabled:true,openPlugin:"cadre.3d-previewer"}); },
  },
  {
    id: "buddy-3d-previewer-open",
    title: "Buddy - cadre.3d-previewer animation gallery",
    description: "Three original animated models: an orbital engine, neon robot, and prismatic mechanical flower, with clip selection and playback controls.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        layoutMode: "buddy",
        openFile: true,
        pluginEnabled: true,
        pbrEnabled: true,
        openPlugin: "cadre.3d-previewer",
      });
    },
  },
  {
    id: "buddy-godot-play-project",
    title: "Godot Play without a chat",
    description: "Local project plugins open from the sidebar, independently of conversations.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true,
      godotPlayEnabled: true, noSession: true, extraPluginProject: true }); },
  },
  {
    id: "buddy-gear-zero-help",
    title: "Zero room assistance lobby",
    description: "Real machine-scoped plugin with explicit cloud and import doubles.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true, gearZeroHelpEnabled: true, noSession: true, openPlugin: "cadre.gear-zero-help" }); },
  },
  ...(["dark", "light"] as const).map(themeMode => ({
    id: `buddy-gear-zero-assets-${themeMode}`, title: `Gear Zero Assets ${themeMode}`, description: "Real library frame, bridge and animated renderer with explicit cloud/file doubles.",
    render() { return workbenchScenario({themeMode,layoutMode:"buddy",pluginEnabled:true,gearZeroAssetsEnabled:true,noSession:true,openPlugin:"cadre.gear-zero-assets"}); },
  })),
  {
    id: "buddy-gear-zero-assets-machine", title: "Gear Zero Assets without a project", description: "Browse without a target project; imports are unavailable.",
    render() { return workbenchScenario({themeMode:"dark",layoutMode:"buddy",pluginEnabled:true,gearZeroAssetsEnabled:true,noSession:true,noProject:true,openPlugin:"cadre.gear-zero-assets"}); },
  },
  {
    id: "buddy-gear-zero-delivery", title: "Gear Zero 接单交付", description: "Independent delivery frame with explicit daemon double.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true, gearZeroHelpEnabled: true, noSession: true, openPlugin: "gear-zero-delivery" }); },
  },
  ...([false, true] as const).map(unsupported => ({
    id: unsupported ? "buddy-game-preview-unsupported" : "buddy-game-preview",
    title: unsupported ? "Game Preview unavailable" : "Game Preview",
    description: "The packaged Game Preview frame with a native fixture.",
    render() {
      return workbenchScenario({ themeMode: unsupported ? "light" : "dark", layoutMode: "buddy", pluginEnabled: true,
        noSession: true, gamePreviewEnabled: true, gamePreviewUnsupported: unsupported, openPlugin: "cadre.game-preview" });
    },
  })),
  {
    id: "buddy-spot-evidence",
    title: "Spot evidence",
    description: "Capture, annotate, save and reopen fixture pixels. Host review and storage use the product code.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true,
        spotEvidenceEnabled: true, gamePreviewEnabled: true, pbrEnabled: true, openPlugin: "cadre.game-preview" });
    },
  },
  ...([false, true] as const).map(project => ({
    id: project ? "buddy-phone-check-report" : "buddy-phone-check",
    title: project ? "Phone Check project report" : "Phone Check",
    description: "The packaged Phone Check frame with a fixture report.",
    render() {
      return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true,
        noSession: project, phoneCheckEnabled: true, openPlugin: "cadre.phone-check" });
    },
  })),
  {
    id: "buddy-game-export", title: "Game Export review", description: "Product frame and bridge with explicit daemon fixture; local static ZIP review only.",
    render() { return workbenchScenario({ themeMode: new URLSearchParams(location.search).get("theme") === "light" ? "light" : "dark", layoutMode: "buddy", pluginEnabled: true, gameExportEnabled: true, noSession: true, openPlugin: "cadre.game-export" }); },
  },
  {
    id: "buddy-gear-zero-sync",
    title: "Gear Zero Sync - private staged version",
    description: "Real plugin frame and bridge with a daemon double. Actual uploads are tested only in staging.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true, gearZeroSyncEnabled: true, noSession: true, openPlugin: "cadre.gear-zero-sync" }); },
  },
  {
    id: "buddy-godot-play",
    title: "Buddy - Godot Play ready in the desktop workbench",
    description: "The real sandboxed Godot Play controls with explicit daemon and native test doubles. Native rendering is verified separately in Tauri.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true, godotPlayEnabled: true, openPlugin: "cadre.godot-play" }); },
  },
  {
    id: "buddy-godot-play-unsupported",
    title: "Buddy - Godot Play requires a local Mac desktop",
    description: "The same product frame explains the unsupported browser or remote connection and disables running.",
    render() { return workbenchScenario({ themeMode: "dark", layoutMode: "buddy", pluginEnabled: true, godotPlayEnabled: true, godotPlayUnsupported: true, openPlugin: "cadre.godot-play" }); },
  },
  {
    id: "buddy-ui-studio-pane",
    title: "Buddy - UI Studio enabled beside Asset Studio",
    description:
      "Both editor plugins enabled on the session's machine, with a file open in the right group. The plugins "
      + "menu lists two editor items; nothing is open yet.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openFile: true,
        pluginEnabled: true,
        uiStudioEnabled: true,
      });
    },
  },
  {
    id: "buddy-ui-studio-pane-open",
    title: "Buddy - UI Studio open in the right editor group",
    description:
      "The upstream UI Studio client running in its sandboxed frame against the in-page fixture: one discovered "
      + "project, its recommended pages and an empty asset library, beside the file that was already open.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openFile: true,
        pluginEnabled: true,
        uiStudioEnabled: true,
        openPlugin: "cadre.ui-studio",
      });
    },
  },
  {
    id: "buddy-preview-picker",
    title: "Buddy - choosing a file for the previewer",
    description:
      "**Choose a file...** pressed in the empty previewer. There is no file tree in this app, so "
      + "this picker is the only way to open a file from the GUI - it browses the *active chat's* "
      + "machine, starting in that chat's working directory, and what it selects is registered as "
      + "a workspace root before it is opened (the `cadre://` provider refuses anything outside "
      + "one).",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        pressSplitEditor: true,
        chooseFile: true,
      });
    },
  },
  {
    id: "workspace-nav",
    title: "The workspace nav, with a page open beside the chat list",
    description:
      "**Settings** pressed in the nav between the workspace title and the conversations. The point "
      + "of the shot is what did *not* move: the chat list is still there and still readable, so a "
      + "page is somewhere you go rather than a mode that covers the app - which is what the modal "
      + "it replaced could not offer. The open row carries `aria-current`, and pressing it again "
      + "puts the conversation back. This is the local (direct-daemon) shell, which is also why the "
      + "page's rail holds Connection, Machines and Members and no General or Invite: there is no "
      + "workspace here to rename or invite anyone to.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        workspacePage: "settings",
      });
    },
  },
  {
    id: "workspace-nav-members",
    title: "The settings page's Members section, with the one Settings row marked",
    description:
      "**Settings** pressed in the nav, then the rail's last row, **Members**. Members is not a page "
      + "of its own any more, and it is not a nav row either: the page is one place, the sidebar has "
      + "one row for it, and the roster is a rail click down. So the *Settings* row is the one "
      + "marked, not a *Members* row - which no longer exists - and the rail beside the roster says "
      + "which section is showing. In this local shell the roster says there is nobody to list.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        workspacePage: "members",
      });
    },
  },
  {
    id: "buddy-search-empty",
    title: "Buddy - global search, before a query",
    description:
      "**Search** pressed in the workspace nav, opening as a page in the editor area with the "
      + "chat list beside it untouched. Nothing is folded: the syntax card is readable on arrival, "
      + "which is the one thing a user who has never searched here needs and the state with no "
      + "history to offer instead. In the 288px sidebar this cost the conversations all but two "
      + "rows, which is why it is not there any more.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openSearch: true,
      });
    },
  },
  {
    id: "buddy-search-results",
    title: "Buddy - global search across two machines",
    description:
      "`from:me deploy` answered by the Studio Workstation and the Travel Laptop at once. The two "
      + "things to read here are that the cards name *which machine* each conversation is on - a "
      + "hit from the wrong host is otherwise invisible - and that the offline Lab Box is absent "
      + "rather than reported as a gap: a machine known to be asleep is not a coverage hole, it is "
      + "a machine the sidebar already says is off. The results scroll with the page rather than "
      + "inside a capped box - the chat list is in the other column now and is owed no floor.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        layoutMode: "buddy",
        openSearch: true,
        searchQuery: "from:me deploy",
      });
    },
  },
  {
    id: "buddy-search-partial",
    title: "Buddy - global search when a machine does not answer",
    description:
      "The same query with the laptop refusing. This is the state the whole feature is built "
      + "around: three hits from one machine look exactly like three hits from every machine, and "
      + "a user reads a short list as *it is not there* and stops looking. So the banner names the "
      + "machine that went dark rather than counting it, and says what was actually scanned.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openSearch: true,
        searchQuery: "deploy",
        searchPartial: true,
      });
    },
  },
  {
    id: "buddy-markdown-no-side-by-side",
    title: "Buddy - markdown offers no side by side",
    description:
      "Side by side asked for while buddy mode is enforcing. Buddy mode allows at most two groups "
      + "and puts every non-session editor in the right one (I2), so a third column for the preview "
      + "cannot survive - it would flash into existence and vanish. So the pane withholds the "
      + "control: the switch shows Source and Preview only, and the title bar drops its "
      + "Open Preview to the Side action.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        openMarkdown: true,
        markdownSideBySide: true,
      });
    },
  },
  {
    id: "workbench-mode-tabs",
    title: "Workbench - two sessions and a file, one group",
    description:
      "The control for the buddy pair: the same fixture in workbench mode, where two sessions and "
      + "a file are three tabs in one group and nothing rearranges them.",
    render() {
      return workbenchScenario({ themeMode: "light", openFile: true, secondSession: true });
    },
  },
  {
    /**
     * The same three tabs as `workbench-mode-tabs`, with the session named by a 1,920-character
     * pasted prompt. The tab stops at `--tab-max-width` and ellipsizes, so the second session and
     * the file stay in the strip and the long tab keeps its close button (#985).
     */
    id: "workbench-long-tab-title",
    title: "Workbench - a session tab with a very long title",
    description:
      "A session named with a whole pasted prompt, beside a second session and a file: its tab is "
      + "capped at the tab maximum width with an ellipsis instead of pushing the other tabs out of view.",
    render() {
      return workbenchScenario({ themeMode: "light", openFile: true, secondSession: true, pastedPromptTitle: true });
    },
  },
  {
    id: "editor-file",
    title: "Editor - file open",
    description: "A file open in the editor part, with TextMate highlighting and the CADRE theme.",
    render() {
      return workbenchScenario({ themeMode: "light", openFile: true });
    },
  },
  {
    id: "editor-dirty-tab",
    title: "Editor - unsaved changes",
    description: "An edited buffer showing VS Code's unsaved marker on the tab.",
    render() {
      return workbenchScenario({ themeMode: "light", openFile: true, dirty: true });
    },
  },
  {
    id: "editor-theme-dark",
    title: "Editor - dark theme",
    description: "The same file under the dark theme tokens, proving editor colours follow CADRE.",
    render() {
      return workbenchScenario({ themeMode: "dark", openFile: true });
    },
  },
  {
    id: "editor-markdown",
    title: "Editor - markdown rendered",
    description:
      "A .md file open in the rendered view, which is what opening one from the Explorer gives "
      + "you: headings, lists, a fenced block, a GFM table, a quote - and an embedded HTML tag "
      + "shown as literal text rather than rendered.",
    render() {
      return workbenchScenario({ themeMode: "light", openMarkdown: true });
    },
  },
  {
    id: "editor-markdown-source",
    title: "Editor - markdown source",
    description:
      "The same file after pressing Source in the preview header: the tab is replaced in place by "
      + "the ordinary text editor, with the file's markdown grammar highlighting it.",
    render() {
      return workbenchScenario({ themeMode: "light", openMarkdown: true, markdownSource: true });
    },
  },
  {
    id: "editor-markdown-dark",
    title: "Editor - markdown rendered, dark theme",
    description: "The rendered .md under the dark tokens - the theme the code blocks and table borders have to survive.",
    render() {
      return workbenchScenario({ themeMode: "dark", openMarkdown: true });
    },
  },
  {
    id: "editor-markdown-side-by-side",
    title: "Editor - markdown side by side",
    description:
      "The real text editor and the rendered preview in adjacent editor groups, scrolled to the "
      + "same place by the sync: source left, preview right, as VS Code arranges them. What the "
      + "shot has to show is *alignment* - the same heading at the top of both panes.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        openMarkdown: true,
        markdownSideBySide: true,
        // Deep enough that both panes are genuinely scrolled, and on a heading, so agreement
        // between the two sides is legible in a still image rather than a matter of pixels.
        markdownScrollLine: 30,
      });
    },
  },
  {
    id: "editor-markdown-side-by-side-dark",
    title: "Editor - markdown side by side, dark theme",
    description: "Side by side under the dark tokens: two panes, two surfaces, one scroll position.",
    render() {
      return workbenchScenario({
        themeMode: "dark",
        openMarkdown: true,
        markdownSideBySide: true,
        markdownScrollLine: 30,
      });
    },
  },
  {
    id: "markdown-document",
    title: "Markdown document - maths, highlighting and images",
    description:
      "The content half of markdown parity, in one document: KaTeX inline and display maths, a "
      + "TypeScript fence coloured by VS Code's own tokenizer and theme, an SVG and a PNG read "
      + "from the document's own directory, and a remote image still behind its click.",
    render() {
      return markdownDocumentScenario("light");
    },
  },
  {
    id: "markdown-document-dark",
    title: "Markdown document - dark theme",
    description:
      "The same document under the dark tokens. Token colours come from the workbench theme rather "
      + "than from this renderer, so the two themes are the only way to see that they follow it.",
    render() {
      return markdownDocumentScenario("dark");
    },
  },
  {
    id: "remote-file-picker",
    title: "Remote file picker",
    description: "List and grid selection through the file manager plugin.",
    render() { return pathPickerScenario("/home/u", "file", true); },
  },
  {
    id: "session-files",
    title: "Session files",
    description: "The Files plugin browses the session's working directory beside the conversation.",
    render() { return workbenchScenario({ layoutMode: "buddy", pluginEnabled: true, remoteFilesEnabled: true }); },
  },
  {
    id: "path-picker",
    title: "Path picker - directory browse",
    description: "Daemon-backed picker driven by a fake-FS responder; covers loading, navigation, dotfile toggle, and errors.",
    render() {
      return pathPickerScenario("/home/u");
    },
  },
  {
    id: "path-picker-file",
    title: "Path picker - choosing a file",
    description: "The same tree in file mode: folders are inert, files are the selectable rows.",
    render() {
      return pathPickerScenario("/home/u", "file");
    },
  },
  {
    id: "path-picker-failed",
    title: "Path picker - a listing that failed",
    description:
      "A browse the daemon refused. The message names the path that failed and the one still on "
      + "screen: the previous listing stays, so a bare exception under it read as 'these entries are broken'.",
    render() {
      return pathPickerScenario("/home/u/forbidden");
    },
  },
  {
    id: "local-boot",
    title: "Local Boot (no relay server)",
    description: "First run with no relay server: one local daemon, one synthesized machine, no login gate.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderApp(store, controller);
    },
  },
  {
    id: "local-only",
    title: "Local Only (remote workspaces off)",
    description: "The desktop default for the local-only release: the rail is Local and Settings, with no way onto a server.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light", localOnly: true });
      seedLocalMode(store);
      return renderApp(store, controller);
    },
  },
  {
    id: "local-daemon-unreachable",
    title: "Local Daemon Unreachable",
    description: "Nothing answered at daemonUrl: the no-daemon panel with the cadre up hint and Retry.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      store.getState().setConnection("error");
      const scenarioController: Controller = {
        ...controller,
        async connect() {
          window.__cadreConnectCalls = (window.__cadreConnectCalls ?? 0) + 1;
          store.getState().setConnection("connecting");
        },
      };
      return renderApp(store, scenarioController);
    },
  },
  {
    id: "local-daemon-failed",
    title: "Local Daemon Connect Failed",
    description: "The connect attempt failed with a stated reason: reason verbatim, no cadre up hint.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      store.getState().setConnection("error", "invalid url scheme");
      return renderApp(store, controller);
    },
  },
  {
    id: "local-sign-in-modal",
    title: "Local Workspace Dialog",
    description:
      "`+` pressed with no server joined: the workspace dialog says where workspaces live and "
      + "offers \"Join a server\", which is the only thing on it to press.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return <AutoClickByLabel label="add workspace">{renderApp(store, controller)}</AutoClickByLabel>;
    },
  },
  {
    id: "daemon-opens-settings",
    title: "Daemon Missing - the app starts one",
    description:
      "The launch a user actually meets with no daemon running (design 2026-09-06 D1). The app "
      + "starts one by itself and says so; it no longer opens Settings, which used to arrive over a "
      + "problem that was already solving itself. Nothing was clicked to get here.",
    render() {
      const { store, controller } = daemonPanelContext();
      const daemon = scenarioDaemon({ state: "stopped", url: DAEMON_URL, canStart: true }, {
        start: async () => {
          window.__cadreDaemonCalls = [...(window.__cadreDaemonCalls ?? []), "start"];
          /*
            Never resolves, which is what holds the shot: the panel this scenario is *of* exists
            only while a start is in flight, and a start that answered would take it away before
            anything could be photographed or asserted. The call itself is recorded above, so the
            "it started one by itself" claim is still checkable.
          */
          return new Promise<DaemonStatus>(() => {});
        },
      });
      // The dial is counted and swallowed, leaving the store in `error`: a real connect would move
      // it to `connecting` and take the overlay away mid-assertion.
      const scenarioController: Controller = {
        ...controller,
        async connect() {
          window.__cadreConnectCalls = (window.__cadreConnectCalls ?? 0) + 1;
        },
      };
      // The one scenario that opts in - see `withDaemon`. Every other page keeps its daemon exactly
      // as it was written.
      return renderApp(store, scenarioController, daemon, { autoStart: true });
    },
  },
  {
    id: "daemon-stopped",
    title: "Daemon Stopped (Start button)",
    description:
      "A daemon this app can start, with the app's own automatic start off - a `cadre up` the user "
      + "stopped, say. No `cadre up` hint: this app owns a daemon it can start, so the seam's Start "
      + "button and a route back into Settings are the whole answer. The workspace nav beside it is "
      + "inert, because every page it opens needs a daemon to answer.",
    render() {
      const { store, controller } = daemonPanelContext();
      // Start succeeds, so the interaction test can also prove the reconnect that follows it.
      const daemon = scenarioDaemon({ state: "stopped", url: DAEMON_URL, canStart: true }, {
        start: async () => {
          window.__cadreDaemonCalls = [...(window.__cadreDaemonCalls ?? []), "start"];
          return daemonRunning("app", true);
        },
      });
      /*
        No `close settings` wrapper any more. The app used to open Settings on a daemonless launch
        and this scenario dismissed it to reach the panel underneath; it starts a daemon instead
        (D1), so there is no dialog to dismiss and waiting for one hangs the page.
      */
      return renderApp(store, controller, daemon);
    },
  },
  {
    id: "daemon-starting",
    title: "Daemon Starting",
    description:
      "A start in flight. The failure panel yields to one headed 'Starting the engine' - the app "
      + "has already done the thing the failure panel would have invited, so reporting a failure "
      + "over it would be describing the previous moment.",
    render() {
      const { store, controller } = daemonPanelContext();
      const daemon = scenarioDaemon({ state: "stopped", url: DAEMON_URL, canStart: true }, {
        // A start that never settles, which is exactly what the in-flight state looks like.
        start: () => new Promise<DaemonStatus>(() => {}),
      });
      // Straight to the panel's Start button: there is no Settings dialog in front of it now, so
      // the label is unambiguous without dismissing anything first.
      return (
        <AutoClickByLabel label="start daemon">{renderApp(store, controller, daemon)}</AutoClickByLabel>
      );
    },
  },
  {
    id: "daemon-error-node-missing",
    title: "Daemon Error - Node missing",
    description: "A start refused because no Node 22+ was found: the engine's reason and hint, no Start button.",
    render() {
      const { store, controller } = daemonPanelContext();
      const daemon = scenarioDaemon({ state: "stopped", url: DAEMON_URL, canStart: true }, {
        start: async () => {
          throw daemonFailure({
            kind: "node-missing",
            message: "CADRE needs Node.js 22 or newer to run the local engine, and could not find it. Tried: C:\\Program Files\\nodejs\\node.exe, C:\\Users\\you\\AppData\\Local\\nvs\\node\\24.3.0\\x64\\node.exe",
            hint: "Install Node.js 22 or newer, or set CADRE_NODE to a specific node executable.",
          });
        },
      });
      // No `close settings` step: the app starts a daemon on a daemonless launch rather than
      // opening Settings (D1), so waiting for a dialog to dismiss hangs the page.
      return (
        <AutoClickByLabel label="start daemon">{renderApp(store, controller, daemon)}</AutoClickByLabel>
      );
    },
  },
  {
    id: "daemon-error-node-too-old",
    title: "Daemon Error - Node too old",
    description:
      "First launch on a machine whose only Node is below the gate. Nothing was clicked: the app's own probe refuses before it spawns anything, which is what stops an unsupported runtime from failing as an interpreter error nobody can act on.",
    render() {
      const { store, controller } = daemonPanelContext();
      // A *probe* failure, not a start failure: the app resolves Node before every engine call, so
      // this is what the window shows on open rather than something the user has to press for.
      const daemon = scenarioDaemon(daemonFailure({
        kind: "node-too-old",
        message: "Found Node v18.20.4 at C:\\Program Files\\nodejs\\node.exe — CADRE needs Node.js 22 or newer.",
        hint: "Upgrade to Node.js 22 or newer, or set CADRE_NODE to a newer node executable.",
      }));
      return renderApp(store, controller, daemon);
    },
  },
  {
    id: "daemon-error-port-in-use",
    title: "Daemon Error - port in use",
    description: "The port is held by something that is not a cadred: the offender named, Change port offered, never a start.",
    render() {
      const { store, controller } = daemonPanelContext();
      const daemon = scenarioDaemon(daemonFailure({
        kind: "port-in-use",
        message: "Port 7878 is in use by pid 4216 (node.exe), which is not a CADRE daemon.",
        hint: "Change the daemon port (`cadre up --port <n>`) or stop whatever holds it.",
      }));
      // Retry has two halves - re-probe and re-dial - and `scenarioDaemon` records only the
      // probe, so a Retry that had quietly stopped dialling would still look busy. This counts
      // the dial at the boundary the browser can observe: no daemon exists to connect to on a
      // scenario page, so "the app asked the controller to connect" is as far as an e2e test can
      // follow it, and it is the step that goes missing. Left un-dialled deliberately - the store
      // stays in `error`, so the panel under test stays on screen. Nothing else in this scenario
      // calls `connect`: `LocalDaemonProvider`'s `onRunning` only counts here, and a failed
      // daemon never reports running, so the screenshot of this fixture is unaffected.
      const scenarioController: Controller = {
        ...controller,
        async connect() {
          window.__cadreConnectCalls = (window.__cadreConnectCalls ?? 0) + 1;
        },
      };
      return renderApp(store, scenarioController, daemon);
    },
  },
  {
    id: "daemon-error-crash-on-start",
    title: "Daemon Error - crash on start",
    description: "The engine started and exited: the last log lines inline, plus the log folder and full tail.",
    render() {
      const { store, controller } = daemonPanelContext();
      const daemon = scenarioDaemon({ state: "stopped", url: DAEMON_URL, canStart: true }, {
        start: async () => {
          throw daemonFailure({
            kind: "crash-on-start",
            message: "The engine started and then exited (code 1).",
            hint: "Check the daemon log for the failure that follows the last start banner.",
            logTail: DAEMON_LOG_TAIL,
          });
        },
      });
      // No `close settings` step: the app starts a daemon on a daemonless launch rather than
      // opening Settings (D1), so waiting for a dialog to dismiss hangs the page.
      return (
        <AutoClickByLabel label="start daemon">{renderApp(store, controller, daemon)}</AutoClickByLabel>
      );
    },
  },
  {
    id: "daemon-adopted-foreground",
    title: "Daemon Adopted (started from a terminal)",
    description: "A contributor's cadre up, adopted: the origin copy says where it came from, and Stop is still offered (#347 withdrew adopt-never-kill).",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        <SettingsModal open initialSection="connection" onClose={() => {}} />,
        scenarioDaemon(daemonRunning("foreground", false)),
      );
    },
  },
  {
    id: "daemon-app-started",
    title: "Daemon Started By This App (Stop offered)",
    description: "The one case Stop is offered: a running daemon this app session started itself.",
    /**
     * **The app starts it here rather than finding it already started, because that is the only way
     * the right is real** (#340).
     *
     * The fixture used to answer the *poll* with `canStop: true`, which the engine cannot do: it
     * decides `canStop` from a `startedHere` set held in a one-shot process, so the right arrives
     * only on the result of the `daemon start` that spawned the daemon, and every later `daemon
     * status` says `false` for the very same boot (`adoptStopRights` is what re-asserts it). A
     * fixture that skips the start therefore skips the nonce with it - and the nonce is what the app
     * names to opt into the engine's gate (§7.5), so Stop was correctly refused for a daemon the
     * scenario only *claimed* this session owned. `useLocalDaemon.test.tsx` was corrected the same
     * way in #337; this fixture was not, which is why the e2e case went red rather than the unit one.
     */
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      let booted = false;
      const stopped: DaemonStatus = { state: "stopped", url: DAEMON_URL, canStart: true };
      const daemon = scenarioDaemon(stopped, {
        // The poll never grants the right, exactly as the engine never does.
        status: async () => {
          recordDaemonCall("status");
          return booted ? daemonRunning("app", false) : stopped;
        },
        start: async () => {
          recordDaemonCall("start");
          booted = true;
          return daemonRunning("app", true);
        },
        // Overridden only to make the stop stick: without it the next poll reports the daemon
        // running again, and "the panel says stopped" would be a claim about the poll's timing.
        stop: async () => {
          recordDaemonCall("stop");
          booted = false;
          return stopped;
        },
      });
      return (
        <AutoClickByLabel label="start daemon">
          {renderComponent(
            store,
            controller,
            <SettingsModal open initialSection="connection" onClose={() => {}} />,
            daemon,
          )}
        </AutoClickByLabel>
      );
    },
  },
  /**
   * The mirror switch as it is met: on, on a daemon this app started, with the sentence under it
   * describing what that daemon is doing rather than what the file says.
   */
  {
    id: "daemon-mirror-on",
    title: "Daemon Mirror Switch (on)",
    description: "The mirror toggle in Connection settings, on by default, above the Restart that would apply a change.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        <SettingsModal open initialSection="connection" onClose={() => {}} />,
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  /**
   * The same switch one click later, which is the state this design exists to render honestly: the
   * setting is saved and the running daemon has not read it. The line is warn-coloured, says the
   * daemon is *still mirroring*, says what happens to the rows it already adopted, and points at the
   * Restart button directly beneath it.
   */
  {
    id: "daemon-mirror-pending-restart",
    title: "Daemon Mirror Switch (saved, awaiting restart)",
    description: "Mirroring turned off while a daemon runs: the change is saved, the daemon is still mirroring, and Restart applies it.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        <AutoClickByLabel label="mirror sessions started outside CADRE">
          <SettingsModal open initialSection="connection" onClose={() => {}} />
        </AutoClickByLabel>,
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  {
    id: "daemon-version-skew",
    title: "Daemon Version Skew",
    description: "A daemon speaking an older protocol: the connection is kept and Restart is offered because the app started it.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        <SettingsModal open initialSection="connection" onClose={() => {}} />,
        scenarioDaemon(daemonRunning("app", true, "0.0.9")),
      );
    },
  },
  {
    id: "stale-engine-notice",
    title: "Stale Engine Notice",
    description: "The engine on this machine was built from an older commit than the app: the sidebar says so, names both revisions, and offers the Restart that fixes it (#451).",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        sidebarFrame(),
        scenarioDaemon(daemonBuiltAt(daemonRunning("app", true), STALE_ENGINE_BUILD)),
      );
    },
  },
  {
    /**
     * The sidebar's answer to a stopped engine, in a context where nothing else says so: the
     * relay workspace, where `DaemonUnavailable` never draws. Seeded connected so the rest of the
     * column looks healthy — which is exactly the picture that used to hide the fact.
     */
    id: "daemon-stopped-notice",
    title: "Daemon Stopped Notice (sidebar)",
    description:
      "The local engine is not running and the active workspace is a relay, so no overlay says so: "
      + "the notice stack does, beside where an outdated engine would be announced, with Start.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        sidebarFrame(),
        scenarioDaemon({ state: "stopped", url: DAEMON_URL, canStart: true }, {
          start: async () => {
            window.__cadreDaemonCalls = [...(window.__cadreDaemonCalls ?? []), "start"];
            return daemonRunning("app", true);
          },
        }),
      );
    },
  },
  {
    id: "daemon-failed-notice",
    title: "Daemon Failed Notice (sidebar)",
    description:
      "The same slot when the engine failed to start: the CLI's one-line reason, verbatim, and a "
      + "route to Settings where the kind, the hint and the log tail are.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "dark" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        sidebarFrame(),
        scenarioDaemon({
          state: "failed",
          url: DAEMON_URL,
          canStart: true,
          error: {
            kind: "port-in-use",
            message: "port 7878 is already held by pid 4242 (node.exe)",
            conflict: { pid: 4242, processName: "node.exe", port: 7878 },
          },
        }),
      );
    },
  },
  {
    id: "daemon-build-skew",
    title: "Daemon Build Skew (Settings)",
    description: "The same fact in Connection settings, where a reader goes to act on it: a `build` segment on the versions line, and an undismissible note above Restart.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      return renderComponent(
        store,
        controller,
        <SettingsModal open initialSection="connection" onClose={() => {}} />,
        scenarioDaemon(daemonBuiltAt(daemonRunning("app", true), STALE_ENGINE_BUILD)),
      );
    },
  },
  {
    id: "machine-sharing-off",
    title: "Machine Sharing Off",
    description: "The Sharing block with the switch off: what it costs, said above a grid that has stopped applying.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      activateServer(store);
      seedMachines(store, MACHINES);
      return renderComponent(
        store,
        controller,
        <div className="h-full max-w-xl p-4">
          <PermissionsSection machineId="machine-studio" machineName="Studio" fetchImpl={unsharedFetch} />
        </div>,
      );
    },
  },
  {
    id: "machine-sharing-marks",
    title: "Machine Sharing Marks",
    description: "Your own machines wear the sharing mark where somebody else's wears the permission glyph: one shared, one not, one not yours.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "dark" });
      seedMachineSharingMarks(store);
      return renderComponent(store, withoutRelayDial(controller), sidebarFrame());
    },
  },
  {
    id: "machine-access-icons",
    title: "Machine Access Icons",
    description: "The three per-machine access badges - can type, can only watch, no access - under three machine names.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "dark" });
      seedMachineAccessIcons(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "machine-no-access",
    title: "Machines You Cannot Use",
    description: "An online machine that is off limits, an offline one that also is, and a checkout on a machine the roster never named.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "dark" });
      seedNoAccessMachines(store);
      return renderComponent(store, withoutRelayDial(controller), sidebarFrame());
    },
  },
  {
    id: "machine-off-roster-session",
    title: "A Machine Only A Session Names",
    description: "A session in the project running on a machine the roster never supplied: named by its id, liveness left unstated.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "dark" });
      seedOffRosterSessionMachine(store);
      return renderComponent(store, withoutRelayDial(controller), sidebarFrame());
    },
  },
  {
    id: "sidebar-default",
    title: "Sidebar Default",
    description: "The workspace rail beside the sidebar's contents: project switcher and chat list by host.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-project-folded",
    title: "Sidebar - a project folded away",
    description:
      "The default sidebar with **cadre** folded by a click on its name. Its chats are gone, its "
      + "chevron points right, and the heading carries how many it is holding, so a folded project "
      + "still says whether it hides one conversation or forty. The fold is remembered "
      + "(`collapsedProjects`), like a machine's.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      // `project:` + the entry key, which for a local registered project is its `projectId`.
      store.getState().setProjectCollapsed("project:project-cadre", true);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    /**
     * The moment a daemon is still working out what a machine's conversations are about.
     *
     * Worth a shot rather than only an assertion because what is being judged is an *absence*: rows
     * are held back so that none of them is drawn named after its folder and renamed a second
     * later, and the question is whether what stands in reads as "busy" rather than as "broken" or
     * as "empty". The machine heading, its count and its controls all stay.
     */
    id: "sidebar-naming",
    title: "Sidebar - conversations still being read",
    description:
      "Every row on one machine held back while the daemon derives its titles, so none of them "
      + "flashes its folder name first.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      // Every row on both machines, which is what a daemon that has just started really has — and
      // it puts both halves of the rule in one shot. Studio still shows the conversation that is
      // *open*, because a row you are looking at must not vanish however correct the filter is;
      // Travel has nothing open and so stands the note up in place of its rows.
      //
      // Snapshotted before re-seeding, because `seedSession` writes back into the very map this
      // iterates.
      for (const summary of [...store.getState().sessions.values()]) {
        seedSession(store, { ...summary, titlePending: true });
      }
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-deep-history",
    title: "Sidebar - Months Of History",
    description:
      "320 conversations in one project, dated across four months. Discovery used to adopt only the "
      + "last 24 hours and list at most 200; this is the list that could not exist before, newest "
      + "first, nothing truncated - and, since #436, telling one row from the next.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedDeepHistory(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-all-time-default",
    title: "Sidebar — all history by default",
    description: "Old and recent sessions with no explicit time range selected.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSessionHorizon(store, false);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-session-horizon",
    title: "Sidebar - Sort And Horizon",
    description:
      "The two view controls in a machine's ... menu, and what they are for: Studio's eleven sessions "
      + "cut to the four answered in the last week, and a laptop the same cut empties saying so - with "
      + "one click back to all of it - rather than reading as a machine nobody has used.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSessionHorizon(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-codex-internal-title",
    title: "Sidebar - Codex Goal Title",
    description: "An old daemon's control-envelope title is repaired from the loaded task objective.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedTitleTiers(store);
      const raw = '<codex_internal_context source="goal">\nContinue working toward the active thread goal.\n<objective>rebuild local lively and fix the settings panel</objective>\nContinuation behavior: keep working.\n</codex_internal_context>';
      const stale = raw.replace(/\s+/g, " ").slice(0, 100);
      seedSession(store, claudeSession("title-control-codex", "C:/work/cadre", {
        vendor: "codex", machineId: "machine-studio", projectId: "project-cadre",
        name: stale, title: stale, startedAt: minutesAgo(1), lastSeq: 0,
      }));
      seedTranscript(store, "title-control-codex", [{ kind: "user_message", data: { text: raw } }]);
      return renderComponent(
        store,
        controller,
        <AutoFocusCard label="open session rebuild local lively and fix the settings panel">{sidebarFrame()}</AutoFocusCard>,
      );
    },
  },
  {
    id: "sidebar-title-tiers",
    title: "Sidebar - Where A Title Comes From",
    description:
      "The four answers to \"what is this conversation called\", one row each: a name a person typed, "
      + "the vendor's own title, the first thing the human said (including on Codex, which ships no "
      + "title of its own), and the folder when the transcript offered neither.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedTitleTiers(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    /**
     * The Done gesture as the list shows it (design §3.3/D6): a **sort**, not a group.
     *
     * The fixture is arranged so that both keys are visible in one shot. `chat-frames` was worked on
     * 18 minutes ago - second-newest on this host - and sits *below* a conversation last touched
     * three hours ago, which is the first key. The two filed rows are then ordered 18m before 2d
     * among themselves, which is the second key still being the old comparator rather than a variant
     * of it. Nothing is folded away and no row is missing: the whole list is still one list.
     *
     * `chat-failed` is filed while still carrying its error, on purpose. Only the title goes gray and
     * struck through - the red dot and the timestamp are untouched, because a session that ended in
     * error is still an error after somebody files it.
     */
    id: "sidebar-done-sessions",
    title: "Sidebar - filed conversations",
    description:
      "Two sessions marked done, sorted below the active ones. Only the title is gray and struck "
      + "through; the status dot and the age are facts filing does not change.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      // Re-broadcast the summary with the flag set, which is exactly how it reaches a viewer: the
      // daemon answers `session.setDone` by re-emitting the whole `SessionSummary`.
      for (const [sessionId, status] of [["chat-frames", "ended"], ["chat-failed", "error"]] as const) {
        const summary = store.getState().sessions.get(sessionId);
        if (summary !== undefined) seedSession(store, { ...summary, status, done: true });
      }
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "branch-message-actions",
    title: "Branch in new chat - the message action row",
    description:
      "A conversation with the icon row under both messages (#1027, #1079): Copy, and Branch in "
      + "new chat. Since #1079 both rows are always drawn, and a real tooltip names each button.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "message-actions-at-rest",
    title: "Message actions - compact response header and hover metadata",
    description:
      "Prompt actions and response metadata reveal on hover or focus without changing layout. "
      + "The response header identifies the provider, recorded model, effort and duration.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = seedActiveTranscript(store, "session-claude", [
        { kind: "status", data: { phase: "session_metadata", model: "claude-opus-4-6", reasoningEffort: "high" } },
        ...transcriptSample(),
        { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
      ]);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "message-actions-at-rest-dark",
    title: "Message actions - the same, dark (#1079)",
    description:
      "The always-drawn action rows on a dark palette, where a muted rest state has a different "
      + "contrast floor to clear than it does on the light one.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "message-actions-long-prompt",
    title: "Message actions - under a long, multi-line prompt (#1079)",
    description:
      "The row has to survive a prompt that fills the transcript. A wrapped, multi-line prompt is "
      + "the case where a hover-revealed row reflowed the most, and where a `title=` tooltip on the "
      + "last line of the bubble had the least room to be read.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      const sessionId = seedActiveTranscript(store, "session-claude", messageActionsTranscript(LONG_PROMPT));
      return renderComponent(store, controller, <SessionPanel sessionId={sessionId} />);
    },
  },
  {
    id: "message-actions-narrow",
    title: "Message actions - a narrow pane (#1079)",
    description:
      "The same long prompt in a 22rem pane, which is what a split editor hands this surface. The "
      + "action row wraps rather than widening the message, and the tooltip leaves the transcript's "
      + "overflow to be drawn by the portal - so it is readable rather than clipped by the gutter.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store, "session-claude", messageActionsTranscript(LONG_PROMPT));
      return renderComponent(
        store,
        controller,
        <div className="h-full border-x border-border" style={{ width: "22rem" }}>
          <SessionPanel sessionId={sessionId} />
        </div>,
      );
    },
  },
  {
    id: "branch-dialog",
    title: "Branch in new chat - the dialog, same provider",
    description:
      "The dialog the answer's Branch button opens (#1027): machine, provider, model and folder "
      + "default to the source's own, the line under them says the conversation will continue "
      + "natively, and there is room for a follow-up.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      const sessionId = seedActiveTranscript(store);
      return renderComponent(store, controller, <ScenarioOpenBranch sessionId={sessionId} />);
    },
  },
  {
    id: "branch-dialog-cross-provider",
    title: "Branch in new chat - carried to another provider",
    description:
      "The same dialog with Codex chosen for a Claude conversation (#1027): the line under the "
      + "controls now says the conversation is carried as a transcript and that long ones are "
      + "shortened, before anything is sent.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedMachines(store, [MACHINES[0]]);
      const source = claudeSession("branch-source", "C:/work/cadre", {
        machineId: "machine-studio",
        name: "Trim the archive manifest",
      });
      seedSession(store, source, { active: true });
      return renderComponent(
        store,
        controller,
        <BranchDialog
          source={source}
          at={{ space: "live", seq: 12, side: "assistant" }}
          initialVendor="codex"
          prefill="Now port the same change to the Go relay."
          open
          onOpenChange={() => {}}
        />,
      );
    },
  },
  {
    id: "session-header-branched",
    title: "Session header - a branched chat",
    description:
      "Headers of chats that were branched (#1027): \"Branched from <title>\" links back to the "
      + "source, the provider change rides along when there is one, and a branch whose carried "
      + "conversation had to be shortened says so.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedMachines(store, [MACHINES[0]]);
      const source = claudeSession("branch-source", "C:/work/cadre", {
        machineId: "machine-studio",
        name: "Trim the archive manifest",
      });
      seedSession(store, source);
      const branched = claudeSession("branch-native", "C:/work/cadre", {
        machineId: "machine-studio",
        name: "Trim the archive manifest (branch)",
        branchedFrom: {
          sessionId: "branch-source",
          machineId: "machine-studio",
          title: "Trim the archive manifest",
          vendor: "claude",
          method: "fork",
          turns: 4,
        },
      });
      return renderComponent(
        store,
        controller,
        <div className="flex flex-col gap-3 p-4">
          <div className="rounded border border-border bg-card">
            <SessionHeader session={branched} />
          </div>
          <div className="rounded border border-border bg-card">
            <SessionHeader
              session={{
                ...branched,
                sessionId: "branch-seeded",
                vendor: "codex",
                name: "Port the manifest trim to Codex",
                branchedFrom: { ...branched.branchedFrom!, method: "seeded", truncated: true },
              }}
            />
          </div>
        </div>,
      );
    },
  },
  {
    /**
     * The other half of the gesture: the control, in each of the three states it has.
     *
     * Three headers stacked rather than three scenarios, because what is worth looking at is the
     * *difference* - that the middle one offers the way back out and the bottom one is dimmed - and
     * that only reads side by side. `SessionHeader` on its own rather than a whole `SessionPanel`:
     * the transcript below it says nothing about this row, and a pane per state would be three
     * screens of chrome to compare four controls in.
     */
    id: "session-header-done",
    title: "Session header - the Done control",
    description:
      "Done on a finished conversation, the way back out on one already filed, and the blocked "
      + "state a running session gets - dimmed, still focusable, and carrying the reason.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedMachines(store, [MACHINES[0]]);
      const base = claudeSession("done-header", "C:/work/cadre", {
        machineId: "machine-studio",
        name: "Trim the archive manifest",
        status: "ended",
        state: "dead",
      });
      return renderComponent(
        store,
        controller,
        <div className="flex flex-col gap-3 p-4">
          <div className="rounded border border-border bg-card">
            <SessionHeader session={base} />
          </div>
          <div className="rounded border border-border bg-card">
            <SessionHeader session={{ ...base, sessionId: "done-header-filed", done: true }} />
          </div>
          <div className="rounded border border-border bg-card">
            <SessionHeader
              session={{ ...base, sessionId: "done-header-running", name: "Fix the transport race", status: "running", state: "alive" }}
            />
          </div>
        </div>,
      );
    },
  },
  {
    /**
     * The row's own menu, open.
     *
     * A scenario rather than only an e2e assertion because the thing worth looking at is a
     * *composition*: a floating panel over a 280px sidebar, three verbs of very different weight in
     * it, and one of them dead. Whether that reads - whether `Delete` is legibly unavailable rather
     * than merely faint, whether the panel hangs off the gutter it was opened from rather than off
     * the pane - is a pixel question, and pixel questions get a shot.
     *
     * Opened on a session re-seeded `state: "dead"`, which is the ordinary resting state of a
     * conversation somebody will come back to and therefore the one where `Archive` is live. Left
     * `alive` it would be dimmed too, and the shot would show two disabled items and prove nothing
     * about either.
     */
    id: "sidebar-session-menu",
    title: "Sidebar - a session's action menu",
    description:
      "The row's ... menu open: rename, archive (which is `session.setDone`), and delete drawn "
      + "disabled because no command backs it yet.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      const summary = store.getState().sessions.get("chat-race");
      if (summary !== undefined) seedSession(store, { ...summary, state: "dead" }, { active: true });
      return renderComponent(
        store,
        controller,
        <AutoOpenMenu label="more actions for Fix the transport race">{sidebarFrame()}</AutoOpenMenu>,
      );
    },
  },
  {
    id: "sidebar-project-unhealthy",
    title: "Sidebar Project Unhealthy",
    description:
      "A project whose VCS cannot be reached: marked in the switcher list and offering the reconnect "
      + "the retired Projects pane used to own.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      store.getState().applyEvent({
        type: "project.lifecycle",
        change: "health",
        project: { ...SIDEBAR_PROJECT, health: "unreachable" },
      });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-group-by-folder",
    title: "Sidebar Grouped By Folder",
    description: "The same machine read the other way: every checkout its own heading, including the worktree cut from cadre.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      // A session living in the *worktree* rather than in the project root, which is the only thing
      // that makes the two readings differ. Under `project` it folds into cadre; under `folder` it
      // earns a heading of its own.
      /*
        **No `projectId`**, and that is the whole point of the fixture rather than an omission.

        `byProject` honours a session's declared `projectId` before it looks at anything else, so a
        session that names its project folds under it whether or not the worktree listing ever
        arrived -- which makes a declared fixture green against the very defect this is here to
        catch. A *mirrored* session, picked up from a transcript on disk, carries no project at all
        and is the majority case on a working machine; the only thing that can file it under `cadre`
        is `projectIdForCwd` being handed the worktree listing.
      */
      seedSession(store, claudeSession("chat-worktree", WORKTREE_CWD, {
        machineId: "machine-studio", tracked: false,
        name: "Rework the pane splitter", startedAt: minutesAgo(6), lastSeq: 4,
      }));
      store.getState().setMachineSessionView("machine-studio", { sort: "activity", window: "7d", groupBy: "folder", pageSize: 10 });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  /*
    The worktrees page as a *user* reaches it: the real sidebar, the real project heading, and the menu
    that opens project settings.

    Three shots, because the page has three answers to give and each is a different sentence: the
    owner's list (four states of a checkout on it), the read-only list (an observer sees the same rows
    and none of the controls, plus the sentence saying why), and a folder that cannot isolate at all
    (which says so instead of drawing an empty list).
  */
  {
    id: "sidebar-project-worktrees",
    title: "Sidebar - a project's worktrees",
    description: "The project heading's menu opens project settings on the worktrees page: four checkouts, one of them missing.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedSidebar(store);
      // The entry the modal renders is the sidebar tree's, so the rows go on **its** project.
      seedWorktreeProject(store, "owner", { project: SIDEBAR_PROJECT });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-project-worktrees-readonly",
    title: "Sidebar - worktrees for a read-only role",
    description: "An observer may read the list and may change nothing on it.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedSidebar(store);
      seedWorktreeProject(store, "observer", { project: SIDEBAR_PROJECT });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-project-worktrees-norepo",
    title: "Sidebar - a project that cannot isolate",
    description: "A folder that is not a repository says so rather than showing an empty worktree list.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedSidebar(store);
      seedWorktreeProject(store, "owner", { isolation: "none", project: SIDEBAR_PROJECT });
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    /** #914: one repository, three checkouts, one heading -- not a folder per worktree. */
    id: "sidebar-local-worktrees",
    title: "Sidebar - worktree sessions under their repository",
    description:
      "Sessions in a repository's main checkout, an in-repo worktree and a worktree elsewhere on disk, "
      + "grouped under the one repository they belong to.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      seedLocalWorktrees(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    /** #914: a local project with two folders, after `api` was added to `cadre`. */
    id: "sidebar-local-project-folders",
    title: "Sidebar - a local project with two folders",
    description: "D:/scratch/api filed under cadre: its sessions join cadre's, and its own project is gone.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      store.getState().applyEvent({
        type: "project.list.result",
        projects: [SIDEBAR_PROJECT, { ...SIDEBAR_PROJECT, projectId: "project-api", name: "api", path: "D:/scratch/api", parentProjectId: "project-cadre" }],
      });
      return renderComponent(store, controller, <AutoOpenPopover label="the cadre project heading" selector={PROJECT_HEADING_CADRE} gesture="focus">{sidebarFrame()}</AutoOpenPopover>);
    },
  },
  {
    /** #914: the local workspace's "Add folder…" on a project, open. */
    id: "project-add-folder",
    title: "Add a folder to a local project",
    description: "Detected folders and other projects' folders on this machine, each one Add away from cadre.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      store.getState().applyEvent({ type: "project.list.result", projects: [SIDEBAR_PROJECT, NOTES_PROJECT] });
      seedLocalWorktrees(store);
      return renderComponent(store, controller, <>{sidebarFrame()}<AddFolderDialogFor entryKey="project-cadre" /></>);
    },
  },
  {
    id: "sidebar-project-card",
    title: "Sidebar Project Card",
    description: "The card on a project heading: its session count, every folder it owns, and the one action.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      /*
        **No `projectId`**, and that is the whole point of the fixture rather than an omission.

        `byProject` honours a session's declared `projectId` before it looks at anything else, so a
        session that names its project folds under it whether or not the worktree listing ever
        arrived -- which makes a declared fixture green against the very defect this is here to
        catch. A *mirrored* session, picked up from a transcript on disk, carries no project at all
        and is the majority case on a working machine; the only thing that can file it under `cadre`
        is `projectIdForCwd` being handed the worktree listing.
      */
      seedSession(store, claudeSession("chat-worktree", WORKTREE_CWD, {
        machineId: "machine-studio", tracked: false,
        name: "Rework the pane splitter", startedAt: minutesAgo(6), lastSeq: 4,
      }));
      return renderComponent(store, controller, <AutoOpenPopover label="the cadre project heading" selector={PROJECT_HEADING_CADRE} gesture="focus">{sidebarFrame()}</AutoOpenPopover>);
    },
  },
  {
    id: "sidebar-pinned-bands",
    title: "Sidebar Pinned Bands",
    description: "A pinned session hoisted above the groups, and still listed under the project it belongs to.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      store.getState().setSessionPinned("machine-studio", "chat-frames", true);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "workspace-archived-page",
    title: "Archived — where filed conversations went",
    description:
      "The page behind the chat list's `2 archived`: what this machine filed, newest first, drawn "
      + "as the chat list's own one-line rows. A click opens the conversation; Unarchive is the row's "
      + "hover action and menu item. Flat rather than grouped, because this is where you come to "
      + "find one thing rather than to navigate.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      for (const id of ["chat-untitled", "chat-frames"]) {
        store.getState().applyEvent({
          type: "session.lifecycle",
          sessionId: id,
          change: "ended",
          summary: { ...store.getState().sessions.get(id)!, done: true },
        });
      }
      /*
        The opener is the one piece of the open that is the workbench's, and a scenario has no
        workbench: the selection still moves (the row goes `aria-current`) and the attach is sent,
        which is what the e2e reads.
      */
      return renderComponent(store, controller, <ArchivedPage opener={{ openSession: () => Promise.resolve() }} />);
    },
  },
  {
    id: "sidebar-load-more",
    title: "Sidebar Load More",
    description:
      "A project with more chats than one batch: ten rows and an offer of the rest, with how many "
      + "the rest is.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      /*
        Enough to overflow a batch and no more. The point of the shot is the *offer* -- the row that
        says how much is left -- so a fixture with two hundred would only make the screenshot slower
        to produce without making the claim any clearer.
      */
      for (let i = 0; i < 18; i += 1) {
        seedSession(store, claudeSession(`chat-bulk-${i}`, "C:/work/cadre", {
          machineId: "machine-studio", projectId: "project-cadre", worktreeId: "wt-main",
          name: `Trace the retry budget, run ${i + 1}`, startedAt: minutesAgo(40 + i),
        }));
      }
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-archived",
    title: "Sidebar With An Archive",
    description: "Two conversations filed: they are out of the list, and the foot says where they went.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      // Filed *after* seeding, through the same flag the row's Archive sets, so the scenario poses
      // the state the product produces rather than one hand-written to look like it.
      for (const id of ["chat-untitled", "chat-frames"]) {
        store.getState().applyEvent({
          type: "session.lifecycle",
          sessionId: id,
          change: "ended",
          summary: { ...store.getState().sessions.get(id)!, done: true },
        });
      }
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-session-card",
    title: "Sidebar Session Card",
    description: "The card on a session row: what it is about, the machine it runs on, and its folder.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      return renderComponent(
        store,
        controller,
        <AutoFocusCard label="open session Fix the transport race">{sidebarFrame()}</AutoFocusCard>,
      );
    },
  },
  {
    id: "sidebar-session-card-long-title",
    title: "Sidebar Session Card, Very Long Title",
    description: "A session named with a whole pasted prompt (2,000 characters): the card clamps it to three lines instead of growing a wall of text (#976).",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      // Renamed through the same lifecycle upsert the daemon sends, so the row, the card and every
      // label derive the title exactly as they would for a real one.
      store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId: "chat-race",
        change: "created",
        summary: { ...store.getState().sessions.get("chat-race")!, name: LONG_SESSION_TITLE },
      });
      return renderComponent(
        store,
        controller,
        <AutoFocusCard label="open session Fix the transport race">{sidebarFrame()}</AutoFocusCard>,
      );
    },
  },
  {
    id: "sidebar-session-card-provenance",
    title: "Sidebar Session Card Provenance",
    description: "The session card's provenance lines (#977): what started the conversation, when it began, and when it last moved.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      // Re-announced with the provenance a CADRE spawn carries, through the lifecycle the daemon
      // sends, so the card reads the same summary a real one would.
      const race = store.getState().sessions.get("chat-race")!;
      store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId: "chat-race",
        change: "created",
        summary: { ...race, spawnSource: "cadre", spawnSourceDetail: "Ann", startedAt: minutesAgo(135), modifiedAt: minutesAgo(2) },
      });
      return renderComponent(
        store,
        controller,
        <AutoFocusCard label="open session Fix the transport race">{sidebarFrame()}</AutoFocusCard>,
      );
    },
  },
  {
    id: "sidebar-automated-hidden",
    title: "Sidebar With Agents' Runs Hidden",
    description: "Three sessions scripts and agents started (claude -p, codex exec) are out of the list by default; the foot says how many.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      seedAutomatedRuns(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-automated-shown",
    title: "Sidebar With Agents' Runs Shown",
    description: "The same machine with the setting on: the agents' runs are listed, and the foot offers to hide them again.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      seedAutomatedRuns(store);
      store.getState().setShowAutomatedSessions(true);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-automated-card",
    title: "Sidebar Card On An Agent's Run",
    description: "The card on a codex exec review, revealed: started from Codex CLI (exec), when, and when it last moved.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      seedAutomatedRuns(store);
      store.getState().setShowAutomatedSessions(true);
      return renderComponent(
        store,
        controller,
        <AutoFocusCard label="open session Review the sidebar diff">{sidebarFrame()}</AutoFocusCard>,
      );
    },
  },
  {
    id: "sidebar-machine-menu",
    title: "Sidebar Machine Menu",
    description: "The machine switcher open: the roster with its liveness, and this machine's grouping, sort and horizon.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      return renderComponent(store, controller, <AutoOpenMenu label="Switch machine">{sidebarFrame()}</AutoOpenMenu>);
    },
  },
  {
    id: "sidebar-unregistered-project",
    title: "Sidebar Unregistered Project",
    description: "Scoped to a directory nobody registered - the case a user with no projects lives in.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedSidebar(store);
      store.getState().setActiveProjectKey("cwd:d:/scratch/api");
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-org-project",
    title: "Sidebar Org Project",
    description: "One org project checked out on two machines: a single switcher entry, sessions under both hosts.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgSpannedProject(store);
      const owner = { userId: RELAY_USER.userId, displayName: "Studio Owner", role: "owner" as const, createdAt: "" };
      const colleague = { userId: "user-colleague", displayName: "Travel Teammate", role: "member" as const, createdAt: "" };
      let members: import("@cadre/protocol").WorkspaceMemberInfo[] = [owner];
      return renderComponent(store, {
        ...controller,
        listWorkspaceMembers: async () => [owner, colleague],
        listProjectMembers: async () => members,
        setProjectMemberRole: async (_, userId, role) => {
          members = members.filter((member) => member.userId !== userId);
          if (role !== undefined) members.push({ ...colleague, userId, role });
        },
        transferProjectOwnership: async () => { members = [{ ...colleague, role: "owner" }]; },
      }, sidebarFrame());
    },
  },
  {
    id: "sidebar-relay-project-stale-id",
    title: "Relay project with stale chat project IDs",
    description: "Only chats whose working directories match a checkout on their machine are shown.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgSpannedProject(store);
      const org = store.getState().org!;
      store.getState().setOrgTree({
        ...org,
        workspaces: org.workspaces.map((workspace) => ({
          ...workspace,
          projects: workspace.projects.map((project) => project.projectId !== "org-project-cadre" ? project : {
            ...project,
            checkouts: project.checkouts.map((checkout) => checkout.machineId === "machine-studio"
              ? { ...checkout, daemonProjectId: null } : checkout),
          }),
        })),
      }, RELAY_USER.serverId);
      seedSession(store, claudeSession("stale-outside", "C:/work/private", {
        machineId: "machine-studio", projectId: "former-project", name: "Unattached chat", startedAt: minutesAgo(3),
      }));
      seedSession(store, claudeSession("stale-inside", "C:/work/cadre/packages/client", {
        machineId: "machine-studio", projectId: "former-project", name: "Recovered checkout chat",
        state: "occupied", startedAt: minutesAgo(180), modifiedAt: minutesAgo(180), lastSeq: -1,
      }));
      store.getState().applySessionEvents([
        { type: "session.event", sessionId: "stale-inside", seq: 0, ts: minutesAgo(5.25),
          vendorTimestamp: true, event: { kind: "assistant_text", data: { text: "Recorded activity" } } },
        { type: "session.event", sessionId: "stale-inside", seq: 1, ts: minutesAgo(0),
          event: { kind: "assistant_text", data: { text: "Unstamped backfill" } } },
      ]);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  {
    id: "sidebar-org-machine-menu",
    title: "Sidebar Org Machine Menu",
    description: "The machine switcher in a relay workspace: every machine of the workspace, one of them selected.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgSpannedProject(store);
      return renderComponent(store, controller, <AutoOpenMenu label="Switch machine">{sidebarFrame()}</AutoOpenMenu>);
    },
  },
  {
    id: "sidebar-org-virtual-project",
    title: "Sidebar Org Project With No Checkout",
    description:
      "A relay project is a name, so a freshly created one is checked out nowhere - and this is the "
      + "shot that it is still usable. Every machine in the workspace is listed under it, each with its "
      + "own `+`; the project row has none, because a project has no machine to aim a spawn at. Before "
      + "this the list was empty and the single project-level `+` was disabled, which made a new "
      + "project a dead end.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgVirtualProject(store);
      return renderComponent(store, controller, sidebarFrame());
    },
  },
  /**
   * #51's whole point, in the state a new member actually lands in: a workspace with **no machines**,
   * offering a separate setup callout. Before this the sidebar simply said nothing was here, and the
   * route to a machine was three CLI commands the GUI never mentioned. The first GUI version put the
   * call to action in a fake machine row, which made it look like an offline machine.
   */
  {
    id: "sidebar-this-machine",
    title: "Sidebar - add this machine",
    description:
      "A joined workspace with an empty roster: a setup callout offers to add the local machine. "
      + "It is outside the ONLINE/OFFLINE roster because an unregistered box has no liveness yet.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgUnenrolledWorkspace(store);
      return renderComponent(
        store,
        withoutRelayDial(controller),
        sidebarFrame(),
        // `[]` rather than absent: a daemon that has answered and carries no uplink for this relay. An
        // absent list is "unknown" and deliberately produces no row.
        scenarioDaemon(daemonRunning("app", true, PROTOCOL_VERSION, [])),
      );
    },
  },
  /**
   * One click later: enrolled, and straight into the spawn dialog.
   *
   * This is the scenario the rework is visible in. It used to photograph a banner - *"This machine was
   * added. It joins the workspace when the local daemon restarts"*, with `[Restart now]` beside it -
   * because `cadred` read its bindings once at boot and this window could not prove a stop would not
   * kill somebody's running agent. The daemon reconciles `bindings/` while it runs, so the click ends
   * where it was always meant to and there is no banner left to shoot.
   */
  {
    id: "sidebar-this-machine-added",
    title: "Sidebar - This machine, just added",
    description:
      "After the click: enrolled, with a draft chat waiting under the id the relay just gave this box. "
      + "It used to be a spawn dialog; creating a chat is a composer now (design 2026-08-21 §3.6), so "
      + "what the click leaves behind is a row rather than a modal. No restart banner either way, "
      + "because the running daemon picks the binding up on its own.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgUnenrolledWorkspace(store);
      return renderComponent(
        store,
        withoutRelayDial(controller),
        <AutoClickByLabel label="add this machine to the workspace">{sidebarFrame()}</AutoClickByLabel>,
        scenarioDaemon(daemonRunning("app", true, PROTOCOL_VERSION, []), {
          /*
            The roster refresh, which the relay performs in production and which nothing here would
            otherwise stand in for. It matters more than it used to: the pending row's own state used
            to carry a dialog, and what the click produces now is a *row under the enrolled machine* -
            so without the machine in the roster there is no section for that row to appear in, and
            the scenario would photograph the click having apparently done nothing.
          */
          machineAdd: async (input) => {
            recordDaemonCall("machineAdd");
            store.getState().setMachines(
              [machine(SCENARIO_ENROLLED_MACHINE_ID, "this-machine", true, ["claude", "codex"], "windows")],
              RELAY_USER.serverId,
            );
            return {
              machineId: SCENARIO_ENROLLED_MACHINE_ID,
              workspaceId: input.workspaceId ?? "workspace-core",
              bindingId: SCENARIO_ENROLLED_BINDING_ID,
              name: input.name ?? "this-machine",
              membership: { userId: "user-scenario", role: "member" as const },
              bindingWritten: true,
            };
          },
        }),
      );
    },
  },
  /**
   * The refusal an ordinary member meets, in the CLI's own words.
   *
   * Minting a workspace auth key is an owner/admin act, so a member's click cannot enrol them - and the
   * sentence that says so is the actionable part, because it tells them to ask for a key rather than to
   * retry the button. The row stays, and stays clickable.
   */
  {
    id: "sidebar-this-machine-refused",
    title: "Sidebar - This machine, refused",
    description:
      "A member clicking Add: the relay refuses to mint a key for them, and the CLI's own sentence is "
      + "what the sidebar shows.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      seedOrgUnenrolledWorkspace(store);
      return renderComponent(
        store,
        withoutRelayDial(controller),
        <AutoClickByLabel label="add this machine to the workspace">{sidebarFrame()}</AutoClickByLabel>,
        scenarioDaemon(daemonRunning("app", true, PROTOCOL_VERSION, []), {
          // Plain text, not the `{ error }` JSON a `daemon <verb> --json` failure carries: the host
          // command rejects with the CLI's stderr sentence, which is what the user reads.
          machineAdd: async () => {
            recordDaemonCall("machineAdd");
            throw new Error("only a workspace owner or admin can add a machine to this workspace");
          },
        }),
      );
    },
  },
  /*
    The three faces of the local workspace's home page (design 2026-09-06 §4).

    Rendered as the page rather than through the whole app, for the reason `MachineSettingsPage`'s
    own scenarios give: the shell would need a running daemon and a live provider read to reach any
    of these states, and what is being photographed is the page. `AppShell` opening it is covered by
    a unit test and by the e2e walk instead.
  */
  {
    id: "local-home-engine",
    title: "Local Home - the engine is down",
    description:
      "The local work hub offers one entry to the full-app tutorial while the engine is disconnected.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "stopped",
        capabilities: [],
      });
    },
  },
  {
    id: "quick-setup-engine",
    title: "Quick setup - Engine",
    description: "Full-app setup while the local engine is stopped.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return homeScenario(store, controller, { daemonState: "stopped", capabilities: [], tutorial: "full" });
    },
  },
  {
    id: "quick-setup-runtime",
    title: "Quick setup - Runtime",
    description: "One runtime task, with a missing Node.js executable.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return homeScenario(store, controller, { daemonState: "running", capabilities: ["claude"], node: "missing", tutorial: "node" });
    },
  },
  {
    id: "quick-setup-agent",
    title: "Quick setup - Agents",
    description: "The selected installed agent needs account or provider configuration.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "dark" });
      store.getState().setQuickSetup({ version: 1, state: "deferred", lastPage: "agent", vendor: "codex" });
      return homeScenario(store, controller, { daemonState: "running", capabilities: ["claude", "codex"], providers: [scenarioProvider("claude", false), { ...scenarioProvider("codex", true), probe: { state: "pass", route: "cli", checkedAt: "2026-10-10T00:00:00Z" } }], tutorial: "full" });
    },
  },
  {
    id: "quick-setup-import",
    title: "Quick setup - Import sessions",
    description: "Select local session folders independently of agent sign-in.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      return homeScenario(store, controller, { daemonState: "running", capabilities: [], sessions: START_PAGE_SESSIONS("local"), tutorial: "import" });
    },
  },
  {
    id: "quick-setup-complete",
    title: "Quick setup - Complete",
    description: "Existing resources are recognized; review and enter the workspace.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      store.getState().setQuickSetup({ version: 1, state: "completed", lastPage: "import", vendor: "codex" });
      return homeScenario(store, controller, { daemonState: "running", capabilities: ["codex"], providers: [scenarioProvider("codex", true)], projects: 2, tutorial: "full" });
    },
  },
  {
    id: "quick-setup-first-run",
    title: "Quick setup - First desktop launch",
    description: "The full app automatically opens the tutorial over its empty local Home.",
    render() {
      return workbenchScenario({ noSession: true, noProject: true, localInstall: "fresh", freshQuickSetup: true, themeMode: "light", providers: [scenarioProvider("claude", true)], setupDaemon: scenarioDaemon(daemonRunning("app", true)) });
    },
  },
  {
    id: "quick-setup-auto-register",
    title: "Quick setup - Auto register detected folders",
    description: "A first launch on a machine whose sessions ran in folders no project holds. Auto register is on, as it ships; turning it off on the import step leaves the local workspace empty.",
    render() {
      return workbenchScenario({ noSession: true, noProject: true, localInstall: "fresh", freshQuickSetup: true, autoRegisterFolders: true, mirroredSessions: START_PAGE_SESSIONS("machine-studio"), themeMode: "light", providers: [scenarioProvider("claude", true)], setupDaemon: scenarioDaemon(daemonRunning("app", true)) });
    },
  },
  {
    id: "quick-setup-recovery-with-work",
    title: "Quick setup - recovered work keeps normal engine settings",
    description: "Pending first-run setup yields to a restored chat without suppressing engine recovery.",
    render() {
      return workbenchScenario({ freshQuickSetup: true, connection: "error", activeSession: "session-editor", setupDaemon: scenarioDaemon({ state: "stopped", url: DAEMON_URL, canStart: false }) });
    },
  },
  {
    id: "local-home-node",
    title: "Local Home - no Node.js on this machine",
    description:
      "The engine is up and nothing on PATH is a usable Node. Claude is installed but signed out, "
      + "and its step waits: Node comes first, because the Claude host runs on it. One control - "
      + "the download - with the daemon's own sentence about what it found.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude"],
        providers: [scenarioProvider("claude", false)],
        node: "missing",
      });
    },
  },
  {
    id: "local-home-agent",
    title: "Local Home - an agent to sign in",
    description:
      "The engine is up and Claude is installed but signed out, while Codex is not installed at "
      + "all. The two failures get different answers: a command to copy, and an install page.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude"],
        unavailable: [{ vendor: "codex", reason: "codex: not found on PATH" }],
        providers: [scenarioProvider("claude", false)],
      });
    },
  },
  {
    id: "local-home-checking-agents",
    title: "Local Home - waiting for provider settings",
    description: "Installed Claude and Codex are still being checked; a missing Antigravity CLI is not an installation recommendation.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude", "codex"],
        unavailable: [{ vendor: "gemini", reason: "Antigravity CLI was not found on PATH" }],
        providersPending: true,
        projects: 1,
      });
    },
  },
  {
    id: "local-home-agent-read-failed",
    title: "Local Home - provider settings unavailable",
    description: "A failed provider read has a retry action without accusing an installed agent of being unconfigured.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["codex"],
        providersReadFails: true,
        projects: 1,
      });
    },
  },
  {
    id: "local-home-ready",
    title: "Local Home - the hub",
    description:
      "Everything set up, which is what a local workspace shows between chats: New chat, a line "
      + "reporting what is ready, and the routes into this machine's settings.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude", "codex"],
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
        projects: 2,
      });
    },
  },
  {
    id: "local-home-environment-check",
    title: "Local Home - the environment check finds problems",
    description:
      "#1380, with the reporter's own machine: Claude launches through npm's claude.cmd shim and its "
      + "test turn fails against an ANTHROPIC_BASE_URL nothing answers on; Codex's config.toml does not "
      + "parse. Errors first, each with one fix that routes or re-tests; an uninstalled Gemini is not mentioned.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      const claude = scenarioProvider("claude", true) as MachineProvider & Record<string, unknown>;
      const codex = scenarioProvider("codex", true) as MachineProvider & Record<string, unknown>;
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude", "codex"],
        unavailable: [{ vendor: "gemini", reason: "gemini was not found on PATH" }],
        providers: [
          {
            ...claude,
            executable: { path: "C:\\Users\\dev\\AppData\\Roaming\\npm\\claude.cmd", version: "2.1.304", state: "ok", method: "auto", configVersion: "scenario" },
            settingsFile: { paths: ["C:\\Users\\dev\\.claude\\settings.json"], baseUrl: "http://127.0.0.1:8080", hasToken: true },
            probe: { state: "fail", route: "settings-file", checkedAt: "2026-10-21T09:00:00Z", error: "API Error: Connection error. (connect ECONNREFUSED 127.0.0.1:8080)" },
          } as MachineProvider,
          {
            ...codex,
            executable: { path: "C:\\Program Files\\Codex\\codex.exe", version: "0.173.0", state: "ok", method: "auto", configVersion: "scenario" },
            reference: { path: "C:\\Users\\dev\\.codex\\config.toml", entries: [], detail: "this file is not valid TOML" },
          } as MachineProvider,
        ],
        projects: 2,
      });
    },
  },
  {
    id: "local-home-machine-environment",
    title: "Local Home - what the machine found about its own setup",
    description:
      "#1380 items 2-5, as reported: unityMCP points at 127.0.0.1:8080 with nothing listening, Codex's "
      + "config.toml carries features.rmcp_client (which Codex ignores) and a notify program that is gone, "
      + "ANTHROPIC_BASE_URL names a dead address, and 59 Codex catalogue models are not served by the proxy. "
      + "Each vendor-file fix opens a confirmation; the models are hidden in CADRE's own pickers.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      const config = "C:\\Users\\dev\\.codex\\config.toml";
      const unserved = Array.from({ length: 59 }, (_, index) => `gpt-legacy-${index + 1}`);
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude", "codex"],
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
        projects: 2,
        environment: [
          {
            id: "endpoint-unreachable:machine:ANTHROPIC_BASE_URL", kind: "endpoint-unreachable", subject: "ANTHROPIC_BASE_URL",
            target: "http://192.0.2.20:18789", detail: "192.0.2.20:18789 did not answer within 2s",
          },
          {
            id: "mcp-unreachable:codex:unityMCP", kind: "mcp-unreachable", vendor: "codex", subject: "unityMCP",
            target: "http://127.0.0.1:8080/mcp", file: config, detail: "127.0.0.1:8080 refused the connection; nothing is listening there",
            edit: { action: "disable-mcp", target: "codex-config", path: ["mcp_servers", "unityMCP"], file: config, key: "mcp_servers.unityMCP.enabled", after: "false" },
          },
          {
            id: "notify-missing:codex:notify", kind: "notify-missing", vendor: "codex", subject: "notify",
            target: "C:\\Tools\\codex-notify.exe", file: config, detail: "`C:\\Tools\\codex-notify.exe` is not on this machine",
            edit: { action: "remove-key", target: "codex-config", path: ["notify"], file: config, key: "notify", before: "[\"C:\\\\Tools\\\\codex-notify.exe\"]" },
          },
          {
            id: "config-unknown-key:codex:features.rmcp_client", kind: "config-unknown-key", vendor: "codex", subject: "features.rmcp_client",
            file: config, detail: "the installed Codex ignores `features.rmcp_client`",
            edit: { action: "remove-key", target: "codex-config", path: ["features", "rmcp_client"], file: config, key: "features.rmcp_client", before: "true" },
          },
          {
            id: "model-not-served:codex:http://192.0.2.20:18789", kind: "model-not-served", vendor: "codex", subject: "http://192.0.2.20:18789/v1/models",
            target: "http://192.0.2.20:18789/v1/models", models: unserved,
          },
        ],
      });
    },
  },
  {
    id: "local-home-godot-missing",
    title: "Local Home - UI Studio is on and no Godot was found",
    description:
      "#1384: UI Studio is enabled, its Godot path is empty, and the daemon's search (WinGet, Scoop, "
      + "Steam, PATH, ...) found nothing. The check warns, naming the plugin, and opens the Plugin Store.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude"],
        providers: [scenarioProvider("claude", true)],
        projects: 2,
        godotDetected: [],
      });
    },
  },
  /*
    #944: a local workspace no longer makes a project of every folder a session ran in. These two
    are the page with sessions on the machine and no project holding their folders: at the folder
    step of a fresh install, and in the hub of a machine that has projects and more to import.
  */
  {
    id: "local-home-import",
    title: "Local Home - import the local sessions",
    description:
      "A fresh install with Claude and Codex conversations already on disk. The folder step offers "
      + "Choose a folder, and a link to the Import projects page where the folders are chosen.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light", localInstall: "fresh" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude", "codex"],
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
        sessions: START_PAGE_SESSIONS("local"),
      });
    },
  },
  {
    id: "local-home-ready-import",
    title: "Local Home - the hub, with sessions to import",
    description:
      "Set up, with two projects, and conversations in two more folders no project holds. The hub's "
      + "Projects section offers the Auto register switch, Create project and a link to Import projects.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light", localInstall: "fresh" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude", "codex"],
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
        projects: 2,
        sessions: START_PAGE_SESSIONS("local"),
      });
    },
  },
  {
    id: "import-projects-page",
    title: "Import projects - local workspace",
    description:
      "The page Home's Import projects opens: the setup's import step, with Auto register off, so the "
      + "detected folders are a checklist, every one ticked, and one press imports them all.",
    render() {
      const view = workbenchScenario({
        themeMode: "light",
        noSession: true,
        noProject: true,
        localInstall: "fresh",
        autoRegisterFolders: false,
        mirroredSessions: START_PAGE_SESSIONS("machine-studio"),
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
      });
      openImportProjects();
      return view;
    },
  },
  /*
    #1382: "Import all local sessions" took 31 folders with it on a real machine -- System32, CADRE's
    install folder, temp folders, deleted ones, Codex's dated scratch folders -- and the home
    directory, refused, came back as "A version-control action failed". The machine now judges each
    folder first: the home directory is not offered (and says why), and the rest are labelled.
  */
  {
    id: "import-projects-vetted",
    title: "Import projects - folders the machine cautions about",
    description:
      "The Import projects page on a machine whose sessions also ran in the home directory, System32, "
      + "CADRE's install folder, a temp folder, a Codex scratch folder and a deleted folder. The home "
      + "directory is listed under Not offered with the reason; the others are labelled.",
    render() {
      const view = workbenchScenario({
        themeMode: "light",
        noSession: true,
        noProject: true,
        localInstall: "fresh",
        autoRegisterFolders: false,
        mirroredSessions: VETTED_SESSIONS("machine-studio"),
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
      });
      seedVettedFolders();
      openImportProjects();
      return view;
    },
  },
  {
    id: "quick-setup-import-vetted",
    title: "Quick setup - import step, cautioned folders unticked",
    description:
      "The setup's import step on the same machine: the ordinary folders start ticked, the cautioned "
      + "ones start unticked with their reason, and the home directory is not offered.",
    render() {
      const { store, controller } = createScenarioContext({ themeMode: "light" });
      seedVettedFolders();
      return homeScenario(store, controller, { daemonState: "running", capabilities: [], sessions: VETTED_SESSIONS("local"), tutorial: "import" });
    },
  },
  {
    id: "start-page-local-fresh",
    title: "Start page - local workspace, fresh install",
    description:
      "The whole window on a fresh install whose machine already has conversations on disk. The "
      + "sidebar lists no project, because none is inferred any more, and the empty editor is the "
      + "machine's home page.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        noSession: true,
        noProject: true,
        localInstall: "fresh",
        mirroredSessions: START_PAGE_SESSIONS("machine-studio"),
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
      });
    },
  },
  {
    /*
      The same machine on an install that predates #944, which keeps listing the folders it showed
      before (`localKeptFolders`). They are drawn as projects, one heading each, so the sidebar must
      not also say "No projects yet" above them -- which it did while the hint was keyed on "nothing
      is registered" rather than "nothing is listed".
    */
    id: "start-page-local-upgraded",
    title: "Start page - local workspace, upgraded install",
    description:
      "The whole window on an install that predates #944, with conversations on disk and no project "
      + "registered. The folders it already listed stay listed as projects, and the sidebar does not "
      + "claim there are none.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        noSession: true,
        noProject: true,
        mirroredSessions: START_PAGE_SESSIONS("machine-studio"),
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
      });
    },
  },
  {
    id: "start-page-relay-file-open",
    title: "Start page - shared workspace, a file open",
    description:
      "A shared workspace with no chat open and a file open in the editor. The file is what shows: "
      + "the start page is for an empty editor, and it must not cover one that is not.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        remoteMachine: true,
        noSession: true,
        openFile: true,
        orgTree: {
          workspaces: [{ workspaceId: "workspace-core", name: "Core", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
        },
      });
    },
  },
  {
    id: "start-page-relay",
    title: "Start page - shared workspace",
    description:
      "A shared workspace with nothing open. The empty editor is the start page: Create project and "
      + "Search all chats, and no local import.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        remoteMachine: true,
        noSession: true,
        noProject: true,
        orgTree: {
          workspaces: [{ workspaceId: "workspace-core", name: "Core", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
        },
      });
    },
  },
  {
    id: "session-close-local",
    title: "Close an open chat - local workspace",
    description:
      "A conversation open in the local workspace, in the default buddy layout. The header ends in a "
      + "Close button (#975): it closes the view and returns the editor to the machine's home page, "
      + "while the agent keeps running and the chat stays in the sidebar.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        providers: [scenarioProvider("claude", true), scenarioProvider("codex", true)],
      });
    },
  },
  {
    id: "session-close-relay",
    title: "Close an open chat - shared workspace",
    description:
      "The same Close button on a conversation in a shared workspace. Closing it returns the editor "
      + "to the workspace's Start page rather than to a local machine's page.",
    render() {
      return workbenchScenario({
        themeMode: "light",
        layoutMode: "buddy",
        remoteMachine: true,
        orgTree: {
          workspaces: [{ workspaceId: "workspace-core", name: "Core", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] }],
        },
      });
    },
  },
  {
    id: "session-close-tabs",
    title: "Close an open chat - two chat tabs",
    description:
      "Workbench layout with two conversations in tabs. Closing the focused one shows the other tab, "
      + "not the start page: the start page is only for an editor with nothing left in it.",
    render() {
      return workbenchScenario({ themeMode: "light", layoutMode: "workbench", secondSession: true });
    },
  },
  {
    id: "local-home-broken-agent",
    title: "Local Home - an agent that cannot answer",
    description:
      "Everything is configured and Claude's own files name an account, but a real test message "
      + "came back 401. The hub is still on screen -- a failed test warns, it does not block -- and "
      + "the banner carries the vendor's own error, a route into Providers, and a forced retry.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude"],
        providers: [
          {
            ...scenarioProvider("claude", true),
            probe: {
              state: "fail",
              route: "cli",
              checkedAt: "2026-09-09T09:00:00.000Z",
              error: "401 Unauthorized: OAuth token expired",
            },
          } as MachineProvider,
        ],
        projects: 2,
      });
    },
  },
  {
    id: "local-home-nothing-configured",
    title: "Local Home - no agent at all",
    description:
      "The other half of the same banner: nothing is signed in anywhere, so it says so in different "
      + "words and points at the step that fixes it rather than naming an error nobody has yet.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      return homeScenario(store, controller, {
        daemonState: "running",
        capabilities: ["claude"],
        providers: [scenarioProvider("claude", false)],
      });
    },
  },
  {
    id: "local-relay-ui-absent",
    title: "Settings - This machine > Engine, in local mode",
    description:
      "The page a caller asking for `connection` still lands on (design 2026-09-06 §3): the daemon "
      + "URL, this machine's name and the running daemon, with no relay-only toggle because there is "
      + "no server to apply it to. No display-name field: it set an identity nobody reads.",
    render() {
      const { store, controller } = createScenarioContext({ connection: "connected", themeMode: "light" });
      seedLocalMode(store);
      const scenarioController: Controller = {
        ...controller,
        async readMachineName() {
          return { name: null, hostname: "DESKTOP-4K7QH2", version: "v1" };
        },
      };
      /*
        With a daemon, unlike before. The machine-name field and the whole running-daemon block are
        gated on one being reachable, so a scenario without one photographed a page holding a URL and
        a status line - which was most of this page's content before Node.js left, and is a third of
        it now.
      */
      return renderComponent(
        store,
        scenarioController,
        /*
          The Machine settings dialog beside it, closed: the rail's "Machine settings…" door opens
          that dialog (owner, 2026-10-20), and without it here the door would open nothing.
        */
        <>
          <SettingsModal open initialSection="connection" onClose={() => {}} />
          <MachineSettingsDialog />
        </>,
        scenarioDaemon(daemonRunning("app", true)),
      );
    },
  },
  {
    id: "workbench-dirty-files",
    title: "Workbench - dirty worktree files",
    description:
      "The per-file VCS status the daemon already reports, on the editor tab: the worktree's own "
      + "sample.ts open and badged M, with the label coloured. The tab is the surface now that the "
      + "sidebar's file tree is gone - the primary checkout's copy of the same path is clean.",
    render() {
      return workbenchScenario({ themeMode: "light", secondRoot: true, dirtyFiles: true, openDirtyFile: true });
    },
  },
  {
    id: "workbench-dirty-files-dark",
    title: "Workbench - dirty worktree files (dark)",
    description: "The same badge under the dark theme, where a colour id that does not resolve is obvious.",
    render() {
      return workbenchScenario({ themeMode: "dark", secondRoot: true, dirtyFiles: true, openDirtyFile: true });
    },
  },
  {
    id: "workbench-start-failed",
    title: "Workbench - the editor could not start",
    description:
      "What a fatal `initWorkbench` now looks like: the connection bar and the rail over two empty "
      + "part boxes - and, instead of one console line nobody can reach, the reason with a Retry and "
      + "a Reload. The workbench is genuinely not started here; the empty parts are real.",
    // The one scenario that must not boot the workbench: see `Scenario.startsWorkbench`.
    startsWorkbench: false,
    render() {
      const element = workbenchScenario({ themeMode: "light" });
      reportWorkbenchProblem(
        "The editor could not start",
        new Error("Failed to fetch dynamically imported module: /src/workbench/services.ts"),
        { sticky: true, offerReload: true, retry: () => {} },
      );
      return element;
    },
  },
  {
    id: "chats-machine-counting",
    title: "Chats - a machine still counting its sessions",
    description:
      "Two machines, one answer. `Studio Workstation` has replied to `session.list`, so its row shows "
      + "a number; `Travel Laptop` has not, so the same slot holds a spinner. The distinction is the "
      + "point: an empty reply and no reply at all arrive as identical frames, so a `0` on the second "
      + "row would be a claim nobody has made. The offline `Offline Lab Box` shows a number rather "
      + "than a spinner - nothing is outstanding for a machine that cannot answer until it returns.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, MACHINES);
      for (const summary of bulkRoster(3)) seedSession(store, summary);
      // One outstanding question, which is the whole scenario. A seeded store has none by
      // construction (see `SessionState.awaitingSessionList`), so the loading state has to be asked
      // for explicitly - which is exactly the asymmetry that keeps every other scenario quiet.
      store.getState().awaitSessionList(MACHINES[1].machineId);
      seedSession(store, claudeSession("session-laptop-1", "C:/work/cadre", {
        machineId: MACHINES[1].machineId,
        name: "Started before the list landed",
        modifiedAt: minutesAgo(4),
      }));
      return renderComponent(store, controller, <ChatList onOpenSession={() => undefined} />);
    },
  },
  {
    id: "chats-bulk-roster",
    title: "Chats - a roster the size of a real machine",
    description:
      "Every conversation on a machine with a long history, seeded before the list mounts. This is "
      + "the one-render cost of the list: no titles arriving, no updates, just N rows painted once.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const size = bulkRosterSize();
      for (const summary of bulkRoster(size)) seedSession(store, summary);
      /*
        **Every row drawn, because the cost of a row is what this measures.**

        The sidebar batches at ten by default, which would make both of this test's sample sizes
        paint the same ten rows -- the difference between them is where the per-row cost comes from,
        so batching does not weaken the measurement, it deletes it. A fixture that stresses the list
        has to ask for the whole list, and `pageSize` is a range rather than the menu's three values
        so that it can.
      */
      store.getState().setMachineSessionView(MACHINES[0].machineId, {
        ...DEFAULT_MACHINE_SESSION_VIEW,
        pageSize: MAX_MACHINE_SESSION_PAGE_SIZE,
      });
      return renderComponent(
        store,
        controller,
        <>
          <PaintClock label="bulkMs" />
          <ChatList onOpenSession={() => undefined} />
        </>,
      );
    },
  },
  {
    id: "chats-bulk-roster-title-storm",
    title: "Chats - titles landing one message at a time",
    description:
      "The same roster, then one `session.lifecycle` per conversation carrying its derived title - "
      + "which is how they really arrive, behind the roster and one wire frame each. Reports the "
      + "total in `window.__cadreStormMs`.",
    render() {
      const { store, controller } = createScenarioContext();
      seedMachines(store, [MACHINES[0]]);
      const size = bulkRosterSize();
      for (const summary of bulkRoster(size)) seedSession(store, summary);
      /*
        **Every row drawn, because the cost of a row is what this measures.**

        The sidebar batches at ten by default, which would make both of this test's sample sizes
        paint the same ten rows -- the difference between them is where the per-row cost comes from,
        so batching does not weaken the measurement, it deletes it. A fixture that stresses the list
        has to ask for the whole list, and `pageSize` is a range rather than the menu's three values
        so that it can.
      */
      store.getState().setMachineSessionView(MACHINES[0].machineId, {
        ...DEFAULT_MACHINE_SESSION_VIEW,
        pageSize: MAX_MACHINE_SESSION_PAGE_SIZE,
      });
      return renderComponent(
        store,
        controller,
        <>
          <TitleStorm store={store} count={size} burst={burstSize()} />
          <ChatList onOpenSession={() => undefined} />
        </>,
      );
    },
  },
  /*
    The phone shell (src/mobile/): the sidebar fixture behind a ChatGPT-style layout. The drawer is
    closed in every one of these; `e2e/mobile-shell.spec.ts` opens it and shoots it open.
  */
  {
    id: "mobile-shell-session",
    title: "Mobile - a chat filling the screen",
    description: "The phone shell with the sidebar fixture's active chat open and the drawer closed.",
    render() {
      const { store, controller } = createScenarioContext();
      seedSidebar(store);
      store.getState().setActiveMachineId("machine-studio");
      seedTranscript(store, "chat-race", [
        { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Why does the transport race on reconnect?" }, ts: minutesAgo(2) },
        { kind: "assistant_text", data: { text: "The old socket's close handler runs after the new socket opens, so it clears the fresh connection. Guarding it on the socket identity fixes it." }, ts: minutesAgo(1) },
      ]);
      return renderComponent(store, controller, <MobileShell />);
    },
  },
  {
    id: "mobile-shell-empty",
    title: "Mobile - nothing open",
    description: "The phone shell before any chat is chosen.",
    render() {
      const { store, controller } = createScenarioContext();
      seedSidebar(store);
      store.getState().setActiveMachineId("machine-studio");
      store.getState().setActiveSession(undefined);
      return renderComponent(store, controller, <MobileShell />);
    },
  },
  {
    id: "mobile-shell-draft",
    title: "Mobile - a new chat",
    description: "The phone shell holding the selected machine's draft.",
    render() {
      const { store, controller } = createScenarioContext();
      seedSidebar(store);
      store.getState().setActiveMachineId("machine-studio");
      store.getState().setDraft("machine-studio", {});
      store.getState().setActiveDraft("machine-studio");
      return renderComponent(store, controller, <MobileShell />);
    },
  },
  {
    id: "mobile-shell-signed-in",
    title: "Mobile - signed in to a server",
    description: "The phone shell on a joined server, so the drawer's workspace list offers Sign out.",
    render() {
      const { store, controller } = createScenarioContext();
      seedSidebar(store);
      seedWorkspaceDialog(store);
      return renderComponent(store, controller, <MobileShell />);
    },
  },
];

export const SCENARIO_IDS = SCENARIOS.map((scenario) => scenario.id);

/**
 * One joined server, active, for the workspace dialog.
 *
 * It used to seed three across two relays, because the dialog listed them in a left pane and the
 * same-relay pair was the case a relay-keyed list collapsed into one row. That pane is gone: the
 * dialog acts on the server you are already on and only *names* it, so what a scenario has to set up
 * is an active context - a second membership here would be invisible and would only suggest the
 * dialog still chooses between them.
 *
 * A second one is joined all the same, and left inactive on purpose: the header must name
 * `relay.test`, never `other.test`, and a fixture with one server cannot tell those apart.
 */
function seedWorkspaceDialog(store: StoreApi<SessionState>): void {
  const state = store.getState();
  const active: JoinedServer = {
    serverId: "https://relay.test#u-1",
    relayUrl: "https://relay.test",
    userId: "u-1",
    publicKey: "pub-1",
    secretKey: "sec-1",
    displayName: "Ada Lovelace",
    deviceId: "d1",
  };
  state.addServer(active);
  state.ensureContextForServer(active);
  state.addServer({
    serverId: "https://other.test#u-2",
    relayUrl: "https://other.test",
    userId: "u-2",
    publicKey: "pub-2",
    secretKey: "sec-2",
    displayName: "Second relay",
    deviceId: "d2",
  });
  state.pinWorkspace({ serverId: active.serverId, workspaceId: "ws-alpha" });
  state.setActiveScope({ contextId: active.serverId });
}
