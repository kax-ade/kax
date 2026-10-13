import { choosePluginAgentTarget } from "./agentTarget.js";
import { isWritable, machineAccessState } from "../components/MachinePermissionIcon.js";
import { normalize } from "../fs/sandbox.js";
import { pluginLevelOf, takeoverRefusal, type PluginAnchors, type SessionSummary } from "@cadre/protocol";
/**
 * The production {@link PluginHostRuntime}: what `main.tsx` installs into the seam at boot.
 */

import type { DownloadTokenMsg } from "./assetStudioContract.js";
import type { Engine } from "../engine/engine.js";
import type { FileSystem } from "../fs/types.js";
import { selectLocalMachineId, selectViewerUserId } from "../store/context.js";
import type { SessionState } from "../store/store.js";
import { registerAssetStudioBridge } from "./assetStudioBridge.js";
import { registerThreeDPreviewerBridge } from "./threeDPreviewerBridge.js";
import { registerUiStudioBridge } from "./uiStudioBridge.js";
import { registerGodotPlayBridge } from "./godotPlayBridge.js";
import { registerGearZeroSyncBridge } from "./gearZeroSyncBridge.js";
import { registerGearZeroAssetsBridge } from "./gearZeroAssetsBridge.js";
import { createStagingAttachmentAdapter, placeable, type AttachmentStagingDeps } from "../components/transcript/attachmentAdapter.js";
import {
  AssetStudioTransfers,
  type AssetStudioDownloadResult,
  type AssetStudioUploadRequest,
} from "./assetStudioTransfers.js";
import { setPluginHostRuntime, type PluginAnchorState, type PluginHostRuntime } from "./hostRuntime.js";
import { pluginDataRegistration, type PluginDataDeps } from "./pluginDataBridge.js";
import { pluginBridgeOpenRegistration, type PluginOpenDeps } from "./pluginBridgeOpen.js";
import { confirmPluginAction, pluginEffectLabelKey } from "./pluginConfirm.js";
import type { PluginBridgeCallRequest, PluginBridgeMethodRegistration } from "../workbench/pluginBridge.js";
import { createEnginePluginAssetSource } from "./pluginAssetClient.js";
import { isPluginInstalled } from "../workbench/pluginScope.js";
import { machinePlugin, machinePlugins } from "../workbench/pluginRegistry.js";
import { pluginExtensionRegistration, type PluginExtensionDeps } from "./pluginExtensions.js";
import { installPluginWidgetStorage, readPluginWidgetPrefs } from "../workbench/pluginWidgets.js";
import { PluginClient, type PluginIdentity } from "./pluginClient.js";
import { setPluginAssetSource } from "../workbench/pluginAssets.js";

/**
 * The slice of the store {@link pluginSessionWritable} reads, and the whole of it.
 *
 * A `Pick` of the real `SessionState` rather than a shape of this file's own: the fields are the
 * ones `selectViewerUserId` already requires plus the presence roster, and re-declaring them here
 * would be a second opinion about their types the moment either changes.
 */
export type PluginWriteState = Pick<
  SessionState,
  "active" | "contexts" | "servers" | "userId" | "presence" | "sessions"
> & Partial<Pick<SessionState, "machines" | "machineAccess" | "relayScoped" | "machineAccessStatus" | "installedPlugins" | "pluginWidgets" | "setPluginWidgets" | "pluginConfirmationsOff">>;

/** The absolute workspace owned by this exact machine/session pair, if it is still live. */
export function pluginSessionWorkspace(
  state: PluginWriteState,
  machineId: string,
  sessionId: string,
): string | undefined {
  const session = state.sessions.get(sessionId);
  if (session?.machineId !== machineId || session.cwd.trim().length === 0) return undefined;
  return session.cwd;
}

/**
 * **May this viewer mutate this session, as of this state?**
 *
 * The same rule the conversation beside the pane applies to itself (`SessionPanel`'s `isObserver`,
 * `useIsSessionObserver` for the Done button): refused only when the session's presence roster
 * names this viewer **as an observer**. No roster yet, or a roster without this viewer's row, reads
 * as collaborator -- exactly as it does for the composer, so the pane never refuses what the chat
 * next to it allows. This is a courtesy check for a clear message, not the gate: the daemon
 * resolves the requester's real share role on every call (`asset_studio/authz.rs`) and answers a
 * read-only role with its own refusal, so guessing open here costs nothing but a round trip, while
 * guessing closed -- as an earlier version did whenever the roster had not arrived over a relay --
 * showed the machine's own owner "this machine is read-only for you".
 */
export function pluginSessionWritable(state: PluginWriteState, sessionId: string): boolean {
  const viewerId = selectViewerUserId(state);
  const row = state.presence.get(sessionId)?.find((viewer) => viewer.userId === viewerId);
  return (row?.role ?? "collaborator") !== "observer";
}

/** The anchors a writability question is asked about, with the connection they were resolved through. */
export type PluginWriteScope = PluginAnchors & { contextId?: string };

/**
 * The directory a plugin instance works in, by its scope level. A `session` instance's directory
 * is the session's own cwd, read live -- the session decides, never a path the instance carried. A
 * `project` instance keeps its original directory; selecting another project never retargets it.
 * `machine` and `app` instances have none.
 */
export function pluginWorkspace(state: PluginWriteState, scope: PluginWriteScope): string | undefined {
  if (scope.contextId !== undefined && scope.contextId !== state.active.contextId) return undefined;
  switch (pluginLevelOf(scope)) {
    case "session":
      return pluginSessionWorkspace(state, scope.machineId!, scope.sessionId!);
    case "project": {
      const machine = state.machines?.get(scope.machineId!);
      return machine && machine.online !== false ? scope.workspacePath : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * Whether a scope's machine and chat are here, as of this state. Another connection's anchors are
 * `unknown`: the store holds only the active connection's rows. A dead chat whose vendor allows a
 * takeover is still `present` -- the tab may follow it into the resumed session; one whose vendor
 * refuses is as ended as an ended one.
 *
 * # Why this reads `state` and the vendor, and not `status` (#1157)
 *
 * It read `status` until this, and that was the same defect `SessionPanel`'s `composerReason` was
 * fixed for -- see the note there. `status` is the liveness of a **binding**: for a *mirrored*
 * (human-started) conversation the daemon flips it to `ended` after five minutes with no growth
 * (`cadre-daemon-support`'s `DEFAULT_IDLE`), which is the resting state of any chat someone has
 * stopped typing into. Reading it here made an open, on-screen chat report itself as ended, and a
 * plugin section bound to that chat rendered "The chat this tab belonged to has ended." on a chat
 * nobody had ended -- the report against the git panel.
 *
 * So the axis is `state` (what is executing it *now*), plus the one thing that makes a dead chat
 * genuinely over: a vendor CADRE cannot adopt, which cannot be continued by anyone. `alive` is a
 * process of ours mid-turn; `dead` is a chat typing would restart in place at the same id.
 */
export function pluginAnchorState(state: PluginWriteState, scope: PluginWriteScope): PluginAnchorState {
  const foreign = scope.contextId !== undefined && scope.contextId !== state.active.contextId;
  const machineRow = scope.machineId === undefined || foreign ? undefined : state.machines?.get(scope.machineId);
  const machine = scope.machineId === undefined ? "none" : machineRow === undefined ? "unknown" : machineRow.online === false ? "offline" : "online";
  const session = state.sessions.get(scope.sessionId ?? "");
  const sessionState = scope.sessionId === undefined ? "none"
    : foreign || session === undefined || session.machineId !== scope.machineId ? "unknown"
    : session.state === "dead" && takeoverRefusal(session.vendor) !== undefined ? "ended"
    : "present";
  return { machine, session: sessionState };
}

/**
 * **May this viewer mutate this scope, as of this state?** By level: an `app` instance writes to
 * nothing on a machine, so the answer is yes; a `session` instance follows the session's presence
 * roster; a `project` or `machine` instance follows the viewer's share role on the machine. A
 * broken chain writes nothing.
 */
export function pluginTargetWritable(state: PluginWriteState, scope: PluginWriteScope): boolean {
  if (scope.contextId !== undefined && scope.contextId !== state.active.contextId) return false;
  const machineWritable = () => isWritable(machineAccessState(state.machineAccess?.get(scope.machineId!), state.relayScoped ?? false,
    state.machineAccessStatus ?? "pending"));
  switch (pluginLevelOf(scope)) {
    case "app": return true;
    case "session": return pluginSessionWritable(state, scope.sessionId!);
    case "project": return pluginWorkspace(state, scope) !== undefined && machineWritable();
    case "machine": return machineWritable();
    default: return false;
  }
}

/** AI destinations must own the same checkout, rather than merely sharing a project name. */
function acceptsPluginInput(session: SessionSummary): boolean {
  return session.mode !== "pty" && session.parentSessionId === undefined
    && (session.state === "alive" || (session.state === "dead" && takeoverRefusal(session.vendor) === undefined));
}

export function pluginAgentSessions(state: PluginWriteState, identity: PluginIdentity) {
  if (!identity.workspacePath || !pluginTargetWritable(state, identity)) return [];
  const path = (value: string) => {
    const normalized = normalize(value);
    return state.machines?.get(identity.machineId)?.pathStyle === "windows" ? normalized.toLowerCase() : normalized;
  };
  return [...state.sessions.values()].filter((session) => session.machineId === identity.machineId
    && path(session.cwd) === path(identity.workspacePath!) && pluginSessionWritable(state, session.sessionId)
    && acceptsPluginInput(session));
}

/**
 * How long a forwarded plugin call waits for the daemon's answer.
 *
 * Three deadlines sit on one Asset Studio call, and they only work if they nest. The daemon gives
 * the service 120 s (`supervisor.rs::REQUEST_TIMEOUT_MS`) and then answers with its own, specific
 * refusal; the frame waits 130 s (`browser.tsx::CALL_TIMEOUT_MS`, "slightly above the daemon's own
 * ... so its answer wins the race"). This one sits between them: above the daemon's, so the answer
 * the user sees is the daemon's rather than a generic timeout for work that then completes anyway --
 * an export encoding a large sheet, an `importPath` of a big image, and everything queued behind
 * either on the daemon's one service lock -- and below the frame's, so the frame still hears from
 * the host rather than from its own clock. `PluginClient`'s 30 s default is for a call that has no
 * service behind it; a call that does gets this.
 */
export const PLUGIN_HOST_CALL_TIMEOUT_MS = 125_000;

/**
 * What a gated machine write answers when nobody allowed it.
 *
 * An error rather than a silent no-op: the gated methods *return* the staged path, so a quiet
 * `undefined` would reach the caller as "staging produced nothing" -- indistinguishable from a disk
 * failure, and the kind of ambiguity that has a plugin retrying a write nobody agreed to.
 */
export const PLUGIN_WRITE_DENIED_MESSAGE = "the person did not allow this write";

/** The `localStorage` key widget preferences lived under before they joined the GUI document. */
export const LEGACY_WIDGET_PREFS_KEY = "cadre.pluginWidgets";

/**
 * Widget preferences live in `Settings.pluginWidgets` now (spec §5). Installs the workbench's
 * persistence seam over the store, and adopts the old `localStorage` document exactly once: when the
 * store holds nothing and the key is present, its entries move over and the key goes, so a viewer
 * keeps where they had parked the pet and never sees two copies disagree.
 */
export function installWidgetPrefs(store: { getState(): Pick<PluginWriteState, "pluginWidgets" | "setPluginWidgets"> }): () => void {
  try {
    const legacy = globalThis.localStorage?.getItem(LEGACY_WIDGET_PREFS_KEY);
    if (legacy !== null && legacy !== undefined) {
      if (Object.keys(store.getState().pluginWidgets ?? {}).length === 0) {
        const adopted = readPluginWidgetPrefs(JSON.parse(legacy));
        if (Object.keys(adopted).length > 0) store.getState().setPluginWidgets?.(adopted);
      }
      globalThis.localStorage?.removeItem(LEGACY_WIDGET_PREFS_KEY);
    }
  } catch {
    // An unreadable legacy document is dropped; the store's own copy stands.
  }
  return installPluginWidgetStorage({
    read: () => store.getState().pluginWidgets,
    write: (next) => store.getState().setPluginWidgets?.(next),
  });
}

/** What {@link installPluginHost} needs from the boot path, and nothing more. */
export interface PluginHostDeps {
  chooseGodotDirectory?: PluginHostRuntime["chooseGodotDirectory"];
  chooseSyncFolder?: PluginHostRuntime["chooseSyncFolder"];
  helpProjectRoots?: PluginHostRuntime["helpProjectRoots"];
  openHelpProject?: PluginHostRuntime["openHelpProject"];
  openHelpLobby?: PluginHostRuntime["openHelpLobby"];
  engine: Engine;
  /**
   * Read through on every `canWrite` and never captured, which is why this is the store itself
   * rather than a state. Narrowed to `getState` and to {@link PluginWriteState}: the real
   * `StoreApi<SessionState>` satisfies it. The subscription cancels sends when access is lost.
   */
  store: { getState(): PluginWriteState; subscribe?(listener: (state: PluginWriteState) => void): () => void };
  /**
   * The controller's own `sendInput`: what `host.sendAgent` types into the session.
   *
   * The last argument is the attribution a plugin's turn carries — see
   * `SessionInput.pluginOrigin`. It is optional so the composer's own call sites (and every test)
   * keep their existing shape, and it is passed only by the two paths that type on a plugin's
   * behalf.
   */
  sendInput(sessionId: string, text: string, pluginOrigin?: { pluginId: string; contributionId?: string; name?: string }): void;
  /** The same per-machine filesystem seam the Explorer uses. */
  fileSystemFor(machineId: string): FileSystem | undefined;
  /** Reuse the composer's filesystem staging path for a plugin's PNG attachment. */
  makeDir?: AttachmentStagingDeps["makeDir"];
  writeFile?: AttachmentStagingDeps["writeFile"];
  /**
   * The controller's own git and transcript readers, for the `plugin.data.*` family.
   *
   * Forwarded rather than reimplemented: `readVcsSummary` and its siblings resolve the machine from
   * the *session's own store row*, so a plugin's read is routed by the same code path the git panel
   * uses. A second implementation here would be a second place for `#1007`'s routing bug to live.
   */
  data?: Omit<PluginDataDeps, "getState" | "isPluginInstalled">;
  /**
   * The workbench's own "open a git diff in the session's Review tab", for
   * `cadre-plugin-bridge.open`.
   *
   * Forwarded rather than reimplemented, for `data`'s reason: the built-in git sections open a
   * commit or a changed file through the same `setReviewTarget` + `openReviewEditor` pair, so a
   * plugin's row and a built-in row land on the same tab showing the same thing. A second
   * implementation here would be a second surface for the two to disagree on.
   */
  open?: PluginOpenDeps;
}

/** The live objects an installed host owns, handed back so a test can assert against them. */
export interface InstalledPluginHost {
  readonly client: PluginClient;
  readonly transfers: AssetStudioTransfers;
  readonly runtime: PluginHostRuntime;
  /**
   * The `plugin.data.*` family, for the pane to hand to {@link attachPluginBridge}.
   *
   * Returned as a value rather than registered globally because it answers for every plugin: it is
   * not keyed by any `(pluginId, contributionId, method)` triple, so it has no registry entry to
   * install. See `plugins/pluginDataBridge.ts`.
   */
  readonly dataRegistration: (request: PluginBridgeCallRequest) => PluginBridgeMethodRegistration | undefined;
  /**
   * The host's own `open` family, for the pane to hand to {@link attachPluginBridge}.
   *
   * Returned as a value for {@link dataRegistration}'s reason, and kept **separate** from it because
   * the bridge consults the two at different arms — this one before the service forward. See
   * `plugins/pluginBridgeOpen.ts`.
   */
  readonly openRegistration: (request: PluginBridgeCallRequest) => PluginBridgeMethodRegistration | undefined;
  /**
   * Un-install all three seams (the runtime, the asset source and the widget-preference storage),
   * unregister every plugin's methods and dispose both clients.
   *
   * In that order, and the order is the point: the seams go first, so a bridge call that races the
   * teardown finds no runtime and refuses, rather than reaching a disposed client and being told
   * about it. Idempotent.
   */
  dispose(): void;
}

/**
 * The daemon-forwarding half of the data family when the host was built without one.
 *
 * A method with no reader **throws** rather than answering `undefined`: the family's members are
 * named, so a build that cannot serve one is a build whose wiring is incomplete, and a silent
 * `undefined` would reach a plugin as "there is nothing here" — the one answer a data method must
 * never invent.
 */
const EMPTY_DATA_READERS: Omit<PluginDataDeps, "getState" | "isPluginInstalled"> = {
  readVcsSummary: () => Promise.reject(new Error("vcs reads are not wired in this build")),
  readVcsDiff: () => Promise.reject(new Error("vcs reads are not wired in this build")),
  readVcsRemote: () => Promise.reject(new Error("vcs reads are not wired in this build")),
};

/**
 * The opener for a host built without one, on {@link EMPTY_DATA_READERS}' terms: a call **throws**
 * rather than resolving.
 *
 * An open that resolved without opening anything would be indistinguishable, at the frame, from one
 * that worked — the plugin would report a click it had honoured and the reader would see nothing
 * happen, which is the failure this whole method exists to avoid. Throwing reaches the frame as the
 * same generic refusal any failed call gets.
 */
const EMPTY_OPENERS: PluginOpenDeps = {
  openReviewDiff: () => Promise.reject(new Error("opening a review is not wired in this build")),
};

/**
 * Build the production runtime, install it, and register Asset Studio's and UI Studio's methods
 * against the bridge.
 *
 * Exactly one of everything, per the module header. Every delegation below is a forward with the
 * validated identity attached and nothing else added: the bridge decided *whether* the call happens
 * and `assetStudioBridge.ts` decided *what* it means, so a second opinion here would be a third
 * place for the three to drift apart.
 */
export function installPluginHost({ engine, store, sendInput, fileSystemFor, makeDir, writeFile, data, open, chooseGodotDirectory, chooseSyncFolder, helpProjectRoots, openHelpProject, openHelpLobby }: PluginHostDeps): InstalledPluginHost {
  const client = new PluginClient(engine);
  const transfers = new AssetStudioTransfers(
    engine,
    client,
    (identity) => pluginWorkspace(store.getState(), identity),
  );

  const lifetime = new AbortController();
  async function sending(identity: PluginIdentity, operation: (signal: AbortSignal) => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || lifetime.signal.aborted || engine.status() !== "connected") return false;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    lifetime.signal.addEventListener("abort", cancel, { once: true });
    const off = engine.onStatusChange?.((status) => { if (status !== "connected") cancel(); });
    const offState = store.subscribe?.((state) => { if (!pluginTargetWritable(state, identity)
      || state.machines?.get(identity.machineId)?.online === false) cancel(); });
    const timer = setTimeout(cancel, PLUGIN_HOST_CALL_TIMEOUT_MS);
    try { return await operation(abort.signal); }
    finally {
      clearTimeout(timer); off?.(); offState?.();
      signal?.removeEventListener("abort", cancel);
      lifetime.signal.removeEventListener("abort", cancel);
    }
  }
  /**
   * The refusal a gated write reports when nobody allowed it.
   *
   * A thrown error rather than a silent no-op: the two callers are methods whose *result* is the
   * staged path, so answering `undefined` would reach the caller as "staging produced nothing" and
   * be indistinguishable from a disk problem. The bridge collapses it to its generic failure at the
   * port, which is the same thing the frame would learn from any other refusal.
   */
  async function confirmWrite(identity: PluginIdentity, signal: AbortSignal | undefined): Promise<boolean> {
    /*
      **Asked, with or without a chat.** A frame opened on a project has no session by construction
      (`openPlugin` truncates to the contribution's `min`, and Asset Studio's is `project`), so an
      earlier version that refused every sessionless write outright refused Save in exactly the place
      the studio is opened from -- and refused it before the bypass below was consulted, so the
      Settings toggle could not rescue it either.

      The sentence does not need a chat: `effectWriteFile` is "Write files on ‹machine›", which
      names the machine and nothing else, and the dialog already drops "Allow for this chat" when
      there is no chat to scope a standing grant to. So a sessionless write is still a gesture in
      host-owned UI, which is all D4 requires; it simply cannot be granted for longer than one call.
    */
    return await confirmSend(identity, identity.sessionId, { text: "", method: "host.bytes.put" }, signal);
  }

  /**
   * Raise the host's confirmation for a send, and answer whether a person allowed it.
   *
   * Honours the user-level bypass, which is read live: with it on, this is `true` without a dialog
   * and the send proceeds exactly as it did before the rule existed. That is the whole of what the
   * setting means, and the install copy says so.
   *
   * The sentence names the plugin and the chat, and shows the text verbatim -- `payloadOf`'s job in
   * `PluginConfirmDialog.tsx`, which renders it as text because it came from the frame.
   */
/** A per-call token for the confirm surface's own bookkeeping. Minted here, never by the frame. */
function hostConfirmNonce(): string {
  return `send-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

  async function confirmSend(
    identity: PluginIdentity,
    /** `undefined` only for a machine write from a frame with no chat -- see {@link confirmWrite}. */
    sessionId: string | undefined,
    /**
     * What the confirmation shows. `text` is the payload; `method` and `attachment` are the two
     * fields that make the sentence describe the operation *actually* about to happen rather than a
     * neighbouring one — see {@link sendImage}.
     */
    disclosure: { text: string; method: string; attachment?: { fileName: string; bytes: number } },
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (store.getState().pluginConfirmationsOff === true) return true;
    // The name a person installed, from the machine's roster; the id when no roster has landed.
    // `machinePlugin` is the same lookup the pane uses, so both surfaces name the plugin alike.
    const pluginName = identity.machineId === undefined
      ? identity.pluginId
      : machinePlugin(identity.machineId, identity.pluginId)?.manifest.name ?? identity.pluginId;
    return await confirmPluginAction({
      nonce: hostConfirmNonce(),
      pluginId: identity.pluginId,
      contributionId: identity.contributionId,
      instanceId: identity.instanceId ?? "",
      machineId: identity.machineId,
      sessionId,
      method: disclosure.method,
      params: { text: disclosure.text, ...(disclosure.attachment === undefined ? {} : { attachment: disclosure.attachment }) },
      effect: "confirm",
    }, { pluginName, effectLabel: pluginEffectLabelKey(disclosure.method) }, signal);
  }

  function canSend(identity: PluginIdentity, sessionId: string): boolean {
    const state = store.getState();
    const session = state.sessions.get(sessionId);
    return engine.status() === "connected" && pluginTargetWritable(state, identity)
      && session?.machineId === identity.machineId && acceptsPluginInput(session)
      && state.machines?.get(identity.machineId)?.online !== false && pluginSessionWritable(state, sessionId)
      && (!identity.workspacePath || pluginAgentSessions(state, identity).some((s) => s.sessionId === sessionId));
  }
  async function targetSession(identity: PluginIdentity, text: string, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted || !pluginTargetWritable(store.getState(), identity)) return undefined;
    if (identity.sessionId) return canSend(identity, identity.sessionId) ? identity.sessionId : undefined;
    // A `machine` or `app` instance has no directory, so there is no chat that owns its checkout to
    // offer: refused outright rather than opening a picker with nothing in it.
    if (!identity.workspacePath) return undefined;
    const sessionId = await choosePluginAgentTarget(identity, text, signal);
    if (signal?.aborted || !pluginAgentSessions(store.getState(), identity).some((s) => s.sessionId === sessionId)) return undefined;
    return sessionId;
  }
  /**
   * **A plugin's turn, with its attribution, and the only way one leaves this module.**
   *
   * The owner's decision on §11.3 is that a turn a plugin sends is attributable everywhere it lands,
   * and the only thing that can carry that is the client that dispatched it: a plugin acts over the
   * signed-in person's own socket, so at the daemon the command is indistinguishable from that person
   * typing. So the origin is built here -- from the bridge's own validated identity, never from
   * anything a frame sent -- and threaded to the controller, which puts it on `session.input`.
   *
   * **A funnel rather than a `pluginOrigin` argument at each call site, and the difference is not
   * stylistic.** The origin is not a decision a caller makes about a send; it is a property of the
   * send *having come from a plugin at all*, which is exactly the thing a `PluginIdentity` is. As an
   * argument it is a thing a caller can forget, and one did: `sendImage` staged its bytes and then
   * typed the prompt through `sendInput` with **two** arguments, so every image turn entered the
   * transcript as the person's own -- the defect this function exists to make unrepeatable. Both
   * senders below call it, and a third would have nothing to pass and nothing to omit.
   *
   * The name is the one a person recognises, read from the machine's roster and only when there is
   * one: no roster, or a manifest with no display name, leaves the turn attributed by id alone
   * rather than attributed to an invented name.
   */
  function sendPluginTurn(sessionId: string, text: string, identity: PluginIdentity): void {
    sendInput(sessionId, text, {
      pluginId: identity.pluginId,
      contributionId: identity.contributionId,
      ...(identity.machineId === undefined
        ? {}
        : (() => {
            const name = machinePlugin(identity.machineId, identity.pluginId)?.manifest.name;
            return name === undefined ? {} : { name };
          })()),
    });
  }
  /**
   * The host's own `plugin.data.*` family, as the bridge wants it: one function from a request to a
   * registration, or `undefined` for a method this build does not answer (which leaves the ordinary
   * service forward and its refusal in place).
   *
   * Built here rather than registered, because the family is not keyed by any plugin's identity --
   * it answers for every plugin, including one that ships no client code at all. `getState` is read
   * live on every call for the same reason `canWrite` is: a snapshot captured at boot would answer
   * every later question with the roster as it was.
   */
  const dataRegistration = (request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined =>
    pluginDataRegistration(request, {
      getState: () => store.getState() as unknown as ReturnType<PluginDataDeps["getState"]>,
      ...(data ?? EMPTY_DATA_READERS),
      isPluginInstalled: (pluginId) => isPluginInstalled(store.getState().installedPlugins, pluginId),
    });

  /**
   * The host's own `open` family, as the bridge wants it: one function from a request to a
   * registration, or `undefined` for a method this build does not answer.
   *
   * Built here rather than registered, for {@link dataRegistration}'s reason — it answers for every
   * plugin, so it has no `(pluginId, contributionId, method)` triple to install under. Kept a
   * **separate** function rather than folded into `dataRegistration` because the two sit at
   * different arms: this one must be consulted before the service forward.
   */
  const extensions: PluginExtensionDeps = {
    roster: machinePlugins,
    call: async (identity, method, params, timeoutMs) => {
      if (identity.machineId === undefined) throw new Error("an extension call needs a machine");
      return await client.call({ ...identity, machineId: identity.machineId }, method, params, timeoutMs);
    },
  };
  // The host's own families that must sit before the service forward: `open`, then the extension
  // broker. Both answer for every plugin, so neither has a (plugin, contribution, method) triple to
  // be registered under.
  const openRegistration = (request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined =>
    pluginBridgeOpenRegistration(request, open ?? EMPTY_OPENERS) ?? pluginExtensionRegistration(request, extensions);

  const runtime: PluginHostRuntime = {
    chooseGodotDirectory, chooseSyncFolder, helpProjectRoots, openHelpProject, openHelpLobby,
    currentContextId: () => store.getState().active.contextId,
    // Read through to `store.getState()` on **every** call, never captured: that is the whole
    // reason `canWrite` is a function on the seam. A role change arrives as a `presence` event, and
    // a snapshot taken when a tab opened would go on answering with the role it opened under.
    canWrite(machineId, sessionId, workspacePath, contextId): boolean {
      return pluginTargetWritable(store.getState(), { machineId, sessionId, workspacePath, contextId });
    },
    anchorState: (anchors) => pluginAnchorState(store.getState(), anchors),
    isPluginInstalled: (pluginId) => isPluginInstalled(store.getState().installedPlugins, pluginId),
    // The `plugin.data.*` family, and the bypass it is read beside. Both are functions of live state
    // for the same reason `canWrite` is: a setting toggled after a pane opened must take effect on
    // the next action, in either direction.
    pluginConfirmationsOff: () => store.getState().pluginConfirmationsOff === true,
    dataRegistration,
    openRegistration,
    // Any store change may move a machine or a chat; the pane compares the derived state and acts
    // only when it changed, so a listener per open tab is cheap.
    onAnchorStateChanged: (listener) => store.subscribe?.(listener) ?? (() => {}),
    async call(identity: PluginIdentity, method: string, params?: unknown): Promise<unknown> {
      return await client.call(identity, method, params, identity.pluginId === "cadre.gear-zero-assets" ? 315_000 : PLUGIN_HOST_CALL_TIMEOUT_MS);
    },
    /*
      **The machine-write half of the delegation rule, gated here for `sendInput`'s reason.**

      `stage` and `upload` are the two runtime members that put bytes on a machine's disk: they are
      what `host.bytes.put`'s `stage` kind and Asset Studio's `upload` ultimately reach, and every
      other path to `transfers.stage` goes through one of them. A gate at the registrations would be
      a gate per caller, and the fourth caller would not have one.

      A host that writes a file *for* a plugin is doing something the person did not watch, which is
      the whole of what this rule is about; that the file lands under `.cadre/` rather than beside
      the sources is what decides how alarming it is, not whether it was seen.
    */
    stage: async (identity, bytes, signal) => {
      if (!await confirmWrite(identity, signal)) throw new Error(PLUGIN_WRITE_DENIED_MESSAGE);
      return await transfers.stage(identity, bytes, signal);
    },
    async upload(identity: PluginIdentity, request: AssetStudioUploadRequest, bytes: Uint8Array): Promise<unknown> {
      // `upload` takes no caller's signal, so this one is the host's alone -- aborted by the
      // teardown of the whole host, which is the only lifetime it has to respect.
      if (!await confirmWrite(identity, lifetime.signal)) throw new Error(PLUGIN_WRITE_DENIED_MESSAGE);
      return await transfers.upload(identity, request, bytes);
    },
    async download(identity: PluginIdentity, token: DownloadTokenMsg): Promise<AssetStudioDownloadResult> {
      return await transfers.download(identity, token);
    },
    async sendInput(identity: PluginIdentity, text: string, signal?: AbortSignal): Promise<boolean> {
      return sending(identity, async (live) => {
        const sessionId = await targetSession(identity, text, live);
        if (!sessionId || live.aborted || !canSend(identity, sessionId)) return false;
        /*
          **The delegation gate, and it is here rather than in each caller.**

          `requiresWrite` answers "may this viewer mutate this machine"; this answers the different
          question the design calls the delegation rule: has the *person* seen what is about to
          happen. A session-bound frame reaches this with no picker and no gesture of any kind --
          `targetSession` returns its own bound session because its identity already is one -- so
          without this, a widget mounted a week ago types into a running agent on the strength of
          having been opened once.

          At the seam and not at the registrations, because there are three callers today
          (`host.sendAgent` from Asset Studio and UI Studio, `scene.improve` from the 3D previewer,
          plus `sendImage`) and a gate per caller is a gate the fourth caller forgets. Everything
          below this line is the same code path for all of them.
        */
        if (!await confirmSend(identity, sessionId, { text, method: "host.sendAgent" }, live)) return false;
        // Re-checked after the wait, exactly as the bridge re-reads its own authorization: the
        // person can answer a dialog while the session they are answering about goes away.
        if (live.aborted || !canSend(identity, sessionId)) return false;
        // `sendPluginTurn` builds the attribution from the bridge's own identity -- never from
        // anything the frame sent -- so what the transcript names is the plugin the call really came
        // from, and the same value the confirmation just showed the person.
        sendPluginTurn(sessionId, text, identity);
        return true;
      }, signal);
    },
    ...(makeDir && writeFile ? {
      async sendImage(identity: PluginIdentity, text: string, image: { fileName: string; bytes: Uint8Array }, signal?: AbortSignal): Promise<boolean> {
        // The same gate as `sendInput`, and for a strictly larger effect: this one writes bytes to
        // the machine's disk *and* types into the session.
        return sending(identity, async (live) => {
          const sessionId = await targetSession(identity, text, live);
          if (!sessionId || !pluginSessionWritable(store.getState(), sessionId)) return false;
          const cwd = pluginSessionWorkspace(store.getState(), identity.machineId, sessionId);
          if (!cwd || !placeable(cwd)) return false;
          /*
            Confirmed **before** the staging write, and described as what it is.

            Two things this disclosure has to carry, and the first is the one an earlier version got
            wrong: the method's own key and the attachment itself, not just the text. Approving "send
            this text" while a *different* payload rides along as an image is consent for a sentence
            and a grant to an unrelated byte stream — the file name and size are what make the
            sentence describe the operation a person is actually allowing.

            The second: this method's first effect is bytes on the machine's disk, so the ask must
            come before `adapter.add`. A confirmation that arrives after the write is asking about
            something that has already happened.
          */
          if (!await confirmSend(identity, sessionId, {
            text,
            method: "host.sendImage",
            attachment: { fileName: image.fileName, bytes: image.bytes.byteLength },
          }, live)) return false;
          // The same re-read the bridge makes after its own wait: a person can answer this while the
          // session moves or this viewer loses write access, and the staging write below must not
          // happen on the strength of authority that has since gone.
          if (live.aborted || !pluginSessionWritable(store.getState(), sessionId)) return false;
          if (pluginSessionWorkspace(store.getState(), identity.machineId, sessionId) !== cwd) return false;
          const adapter = createStagingAttachmentAdapter({ machineId: identity.machineId, cwd, makeDir, writeFile });
          const pending = await adapter.add({ file: new File([new Uint8Array(image.bytes)], image.fileName, { type: "image/png" }) });
          // The library permits streamed attachment adapters; this one always returns a promise.
          if (Symbol.asyncIterator in pending) throw new Error("Unexpected streaming attachment adapter.");
          const complete = await adapter.send(pending);
          // A disconnect, role change or session move while staging must not send a path into a
          // different workspace, nor enqueue a prompt after this viewer became an observer.
          if (live.aborted || !canSend(identity, sessionId)
            || pluginSessionWorkspace(store.getState(), identity.machineId, sessionId) !== cwd
            || !pluginSessionWritable(store.getState(), sessionId)) return false;
          const paths = complete.content.flatMap((part) => part.type === "text" ? [part.text] : []);
          /*
            **Through the same funnel as the text path**, which is the whole of what was wrong here:
            this line called `sendInput` with two arguments, so the image turn carried no
            `pluginOrigin` and read in every viewer's transcript as a turn the person typed. The
            attribution is not a property of the text path; it is a property of a turn that reached
            this module from a plugin's frame, and an image is such a turn.
          */
          sendPluginTurn(sessionId, `${text}\n\n${paths.join("\n")}`, identity);
          return true;
        }, signal);
      },
    } : {}),
  };

  const uninstall = setPluginHostRuntime(runtime);
  // The other two seams this host fills. A package's frame document and icon, read from the machine
  // that holds it through the same engine (`workbench/pluginAssets.ts`) --
  const uninstallAssets = setPluginAssetSource(createEnginePluginAssetSource(engine));
  // -- and where each widget sits, which lives in the GUI document rather than a localStorage key.
  const uninstallWidgets = installWidgetPrefs(store);
  // Every bundled plugin registers against the one seam, keyed by plugin and contribution.
  const unregisterStudio = registerAssetStudioBridge();
  const unregisterUiStudio = registerUiStudioBridge();
  const unregisterPbr = registerThreeDPreviewerBridge({
    workspaceFor: (machineId, sessionId, workspacePath, contextId) => pluginWorkspace(store.getState(), { machineId, sessionId, workspacePath, contextId }),
    fileSystemFor,
  });
  const unregisterGodotPlay = registerGodotPlayBridge({
    workspaceFor(identity) { return pluginWorkspace(store.getState(), identity); },
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && pluginWorkspace(state, identity) !== undefined;
    },
  });
  const unregister = () => {
    unregisterGearZeroAssets();
    unregisterGearZeroSync();
    unregisterStudio();
    unregisterUiStudio();
    unregisterPbr();
    unregisterGodotPlay();
  };
  const unregisterGearZeroSync = registerGearZeroSyncBridge({
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && (identity.contextId === undefined || identity.contextId === state.active.contextId)
        && (identity.pluginId === "cadre.gear-zero-help" && identity.contributionId === "cadre.gear-zero-help.editor" || pluginWorkspace(state, identity) !== undefined);
    },
  });
  const unregisterGearZeroAssets = registerGearZeroAssetsBridge({
    isLocal(identity) {
      const state = store.getState();
      return state.active.contextId === "local" && selectLocalMachineId(state) === identity.machineId
        && (identity.contextId === undefined || identity.contextId === "local");
    },
    workspaceFor(identity) { return pluginWorkspace(store.getState(), identity); },
    async refreshFiles(identity, path) {
      const { notifyImportedFile } = await import("../workbench/services.js");
      await notifyImportedFile(identity.machineId, path);
    },
  });
  let disposed = false;

  return {
    client,
    transfers,
    runtime,
    dataRegistration,
    openRegistration,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      lifetime.abort();
      uninstall();
      uninstallAssets();
      uninstallWidgets();
      unregister();
      // `transfers` before `client`: disposing the transfers fails its open transfers *through* the
      // calls they were opened under, and those calls are the client's. The other order would fail
      // them twice, and the second failure would be the one a caller saw.
      transfers.dispose();
      client.dispose();
    },
  };
}
