import { pluginLevelOf, type MachinePluginStateMsg } from "@cadre/protocol";
import { gitPanelPreview, isGitPanelLoading } from "./gitPanelPreview.js";
import { samePluginScope, validPluginScope, type PluginScope } from "./pluginContext.js";
/**
 * The generic plugin editor tab -- one per connection, machine and session/project scope -- and its resource
 * identity.
 */

import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import { isWorkbenchStarted } from "./host.js";
import { attachPluginBridge, randomPluginInstanceId, type PluginBridgeHost, type PluginConfirmRequest } from "./pluginBridge.js";
import { confirmPluginAction, pluginEffectLabelKey } from "../plugins/pluginConfirm.js";
import { PLUGIN_VIEW_INPUT_MAX } from "../plugins/pluginBridgeOpen.js";
import { watchPluginFrameTheme } from "./pluginTokens.js";
import { pluginEditorMatches, type PluginEditorRef } from "./pluginEditorInput.js";
import { bundledPluginManifest, declaresDataPermission, pluginFrameEntry, pluginFrameSandbox, type PluginFrameEntry } from "./pluginFrames.js";
import { pluginFrameLoaderState, whenPluginFrameLoaderResolved } from "./pluginFrameLoader.js";
import { readPluginAssetText } from "./pluginAssets.js";
import { machinePlugin, onMachinePluginsChanged, pluginContributionStatus, type PluginContributionStatus } from "./pluginRegistry.js";
import { pluginHostRuntime } from "../plugins/hostRuntime.js";
import { migratedContributionId, migratedPluginId } from "../plugins/builtinPluginIds.js";
import { pluginSaveDirty, onPluginSaveChanged, confirmPluginClose, guardPluginNavigation } from "./pluginSaves.js";
import { pluginTabState, samePluginTabState, type PluginTabState } from "./pluginRestore.js";
import { registerBundledNativeFrame } from "#bundled-plugins/nativeFrame";
import type { BundledNativeFrame } from "../plugins/bundled/api.js";
import { createPortalSlot } from "./portals.js";
import { PluginTabPlaceholder } from "../components/PluginTabPlaceholder.js";
import { SessionFiles, sessionFilesHosted } from "../components/SessionFiles.js";
import type { PluginPanelDocumentMsg } from "@cadre/protocol/plugin-panel";

export const PLUGIN_PANE_SCHEME = "cadre-plugin";
export const PLUGIN_EDITOR_TYPE_ID = "cadre.pluginEditor";

/** The plugin and bound session or checkout a `cadre-plugin:` resource names. */
export interface PluginPaneRef extends PluginScope {
  machineId?: string;
  scopeLabel?: string;
  pluginId: string;
  contributionId: string;
}

/**
 * `cadre-plugin:/<plugin-id>/<contribution-id>/<encoded-session-id>` -- "encoded" describing the
 * **wire form**, not a manual step this function performs. `URI.from` is what does the encoding
 * (exactly as `panes.tsx`'s `sessionResource` documents: "a path segment is preserved verbatim, and
 * percent-encoded where it has to be"), and it has to be the one that does: `URI.parse` decodes a
 * percent-escape the moment it reads one (`URI.parse("cadre-plugin:/a/b/a%2Fb").path === "/a/b/a/b"`,
 * measured against this package's own build), so a caller that percent-encodes by hand before
 * handing a string to `URI.parse` only produces a string that decodes right back into the
 * ambiguous form it was trying to avoid.
 */
export function pluginPaneResource(ref: PluginPaneRef): URI {
  return URI.from({
    scheme: PLUGIN_PANE_SCHEME,
    path: `/${ref.pluginId}/${ref.contributionId}/${ref.sessionId ?? ""}`,
    query: ref.contextId || ref.workspacePath || ref.machineId
      ? JSON.stringify({ contextId: ref.contextId, machineId: ref.machineId, workspacePath: ref.workspacePath }) : undefined,
  });
}

/**
 * The inverse of {@link pluginPaneResource}, strict about shape the same way
 * `panes.tsx`'s `sessionRefFromResource` is: authorities, fragments and unknown query fields are refused
 * rather than ignored, because `globMatchesResource`-style matching only ever compares `scheme:path` and a
 * laxer reader here would let two different resource strings alias one tab.
 */
export function pluginPaneRefFromResource(resource: URI): PluginPaneRef | undefined {
  if (resource.scheme !== PLUGIN_PANE_SCHEME) return undefined;
  if (resource.authority || resource.fragment) return undefined;
  let scope: PluginScope & { machineId?: string } = {};
  if (resource.query) {
    try {
      const raw = JSON.parse(resource.query);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)
        || Object.keys(raw).some((key) => !["machineId", "workspacePath", "contextId"].includes(key))
        || Object.values(raw).some((value) => typeof value !== "string" || !value)) return undefined;
      scope = raw;
    } catch { return undefined; }
  }
  if (!resource.path.startsWith("/")) return undefined;
  const rest = resource.path.slice(1);
  const firstSlash = rest.indexOf("/");
  if (firstSlash <= 0) return undefined;
  const pluginId = rest.slice(0, firstSlash);
  const afterPlugin = rest.slice(firstSlash + 1);
  const secondSlash = afterPlugin.indexOf("/");
  if (secondSlash <= 0) return undefined;
  const contributionId = afterPlugin.slice(0, secondSlash);
  const sessionId = afterPlugin.slice(secondSlash + 1);
  const ref = { pluginId, contributionId, ...(sessionId ? { sessionId } : {}), ...scope };
  return validPluginScope(ref) ? ref : undefined;
}

interface Disposable {
  dispose(): void;
}

/** The persisted tab, versioned so a payload this build cannot read is declined rather than guessed. */
export function serializePluginEditor(ref: PluginEditorRef): string {
  const { pluginId, contributionId, machineId, workspacePath, sessionId, contextId, title, scopeLabel, input } = ref;
  return JSON.stringify({ v: 1, ref: { pluginId, contributionId, machineId, workspacePath, sessionId, contextId, title, scopeLabel, input } });
}

/** `undefined` unless the payload is version 1, names its ids, and its anchors form a valid chain. */
export function deserializePluginEditor(raw: string): PluginEditorRef | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || (parsed as { v?: unknown }).v !== 1) return undefined;
  const ref = (parsed as { ref?: unknown }).ref;
  if (typeof ref !== "object" || ref === null) return undefined;
  const r = ref as Record<string, unknown>;
  const str = (key: string): string | undefined => (typeof r[key] === "string" && (r[key] as string).length > 0 ? (r[key] as string) : undefined);
  const storedPluginId = str("pluginId"), storedContributionId = str("contributionId"), machineId = str("machineId"), title = str("title");
  if (!storedPluginId || !storedContributionId || !machineId || !title) return undefined;
  // A tab written before the `cadre.*` rename carries flat ids; restored inputs bypass openPlugin,
  // so this is the one place they are renamed -- before the Gear Zero checks below read them.
  const pluginId = migratedPluginId(storedPluginId);
  const contributionId = migratedContributionId(storedPluginId, storedContributionId);
  // An optional link that is present but empty is refused, not dropped: dropping `sessionId: ""`
  // would quietly turn a chat's tab into its project's.
  for (const key of ["workspacePath", "sessionId", "contextId", "scopeLabel"]) {
    if (r[key] !== undefined && (typeof r[key] !== "string" || (r[key] as string).length === 0)) return undefined;
  }
  const out: PluginEditorRef = { pluginId, contributionId, machineId, title };
  if (str("workspacePath")) out.workspacePath = str("workspacePath");
  if (str("sessionId")) out.sessionId = str("sessionId");
  if (str("contextId")) out.contextId = str("contextId");
  if (str("scopeLabel")) out.scopeLabel = str("scopeLabel");
  // A view input is opaque, so the only questions are its type and its bound -- the same bound the
  // bridge put on it, since a stored layout is just a later reading of what the bridge accepted. An
  // empty string is a legitimate input ("the default view, explicitly") and is kept.
  if (r.input !== undefined) {
    if (typeof r.input !== "string" || r.input.length > PLUGIN_VIEW_INPUT_MAX) return undefined;
    out.input = r.input;
  }
  if (!validPluginScope(out)) return undefined;
  if (pluginId === "cadre.gear-zero-sync" && contributionId === "cadre.gear-zero-sync.help") {
    // Restored inputs bypass openPlugin; the retired lobby now belongs to the machine-scoped Help package.
    return { pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", machineId,
      contextId: out.contextId, title: "Gear Zero Assistant" };
  }
  if (pluginId === "cadre.gear-zero-sync" || pluginId === "cadre.gear-zero-help" || pluginId === "cadre.gear-zero-assets") {
    const contribution = bundledPluginManifest(pluginId)?.contributions.find(c => c.id === contributionId);
    if (contribution?.kind === "editor") out.title = contribution.title;
  }
  return out;
}

/**
 * Everything one pane needs to decide whether it may load.
 *
 * **No `canWrite`.** It used to be here, captured when the tab opened, and both of its values were
 * wrong at some point in a tab's life: a tab opened before its roster had a role to capture (so it
 * defaulted to `false` and stayed there), and a captured `true` outlived a downgrade to `observer`. The question
 * is now asked per call, through the runtime seam -- see this module's header.
 */
export interface PluginFrameTarget extends PluginPaneRef {
  /**
   * The machine whose package holds this frame's document when the frame itself has no machine
   * anchor -- an `app`-level widget, which is bound to no machine but whose `frame/<name>.html` is
   * still a file somewhere. Never sent to the frame, and never a gate: whether an `app` contribution
   * is offered is the app-wide installed set's answer alone (`pluginTabState`).
   */
  rosterMachineId?: string;
  /** Human-readable frame title for accessibility; it is not bridge identity. */
  title?: string;
  /**
   * A `panelView`'s opaque view input, handed to the frame in its `init` beside -- never inside --
   * the identity. Not bridge identity either: see `PluginEditorRef.input`.
   */
  input?: string;
}

/** The machine whose roster gates this frame, and whose package holds its document. */
function frameGate(target: { machineId?: string; rosterMachineId?: string }): string | undefined {
  return target.rosterMachineId ?? target.machineId;
}

/**
 * The manifest that describes this frame's plugin: the machine's roster entry, else this build's
 * bundled copy (an `app` frame with no machine, or a roster not yet read).
 */
function frameManifest(target: { machineId?: string; rosterMachineId?: string; pluginId: string }) {
  const gate = frameGate(target);
  return (gate ? machinePlugin(gate, target.pluginId)?.manifest : undefined) ?? bundledPluginManifest(target.pluginId);
}

/**
 * Whether this frame may load, as the roster of its gating machine says. A frame with no gate at
 * all -- an `app` frame with nothing to consult -- is admitted when this build's own copy of the
 * manifest declares the contribution: there is no machine whose roster could say otherwise. The
 * app-wide installed set is a separate fact and is not read here; see `pluginTabState`.
 */
function frameStatus(target: { machineId?: string; rosterMachineId?: string; pluginId: string; contributionId: string }): PluginContributionStatus {
  const gate = frameGate(target);
  if (gate !== undefined) return pluginContributionStatus(gate, target.pluginId, target.contributionId);
  return bundledPluginManifest(target.pluginId)?.contributions.some((c) => c.id === target.contributionId) ? "enabled" : "disabled";
}

/**
 * How a tab's document is hosted: `native` only for an **editor** whose manifest says so, a plain
 * iframe for everything else.
 *
 * `native` decides the frame's *lifetime*, not only its look: {@link PluginEditorPane} keeps a
 * native frame retained across tab switches -- hidden, its `MessagePort` and bridge session still
 * live -- and tears it down only when its tab closes. That allowance exists for Godot Play's
 * host-managed native view (`plugins/godotPlayNative.ts`), which must stay connected while the
 * reader looks at another tab, and it is an editor's. Every other tab's frame is torn down when
 * another tab takes its place in the group or it closes, as `PluginSectionFrame` does on a collapse.
 *
 * Exported for its test only.
 */
export function frameKindOf(target: { machineId?: string; rosterMachineId?: string; pluginId: string; contributionId: string }): "iframe" | "native" {
  const contribution = frameManifest(target)?.contributions.find((c) => c.id === target.contributionId);
  /*
    **Keyed on `kind`, not on whether the field is present (`#1121`).** This used to be
    `"frame" in contribution`, which let a `panelView` declaring `native` take the retained path: a
    tab the reader switched away from kept a live channel to its plugin. `frame` is gone from both
    panel arms of the schema now, but the check does not rely on that: a roster is the daemon's word
    and an older daemon still reports `frame` on a view, so the kind is what decides.
  */
  return contribution?.kind === "editor" && contribution.frame === "native" ? "native" : "iframe";
}

/**
 * **May this viewer mutate this target right now?** Read live, on every mutating bridge call.
 */
function canWriteNow(target: PluginFrameTarget): boolean {
  return frameStatus(target) === "enabled"
    && (pluginHostRuntime()?.canWrite(target.machineId, target.sessionId, target.workspacePath, target.contextId) ?? false);
}

/**
 * The display name of the plugin a call came from, for the confirmation to name.
 *
 * The roster's own title, falling back to the id: a person reading "Gear Zero Sync wants to send
 * this into the chat" needs the name they installed, not a namespaced id, and a manifest that has
 * not arrived yet is a reason to say the id rather than nothing. The id is always shown beside it
 * (`PluginConfirmDialog`), so the fallback is not the only identification on screen.
 */
function pluginDisplayName(pluginId: string, machineId: string | undefined): string {
  if (machineId === undefined) return pluginId;
  const manifest = machinePlugin(machineId, pluginId)?.manifest;
  return manifest?.name ?? pluginId;
}

/**
 * The confirmation the host draws before a gated plugin action runs (D4).
 *
 * Two things happen here and **both are required**, which is why they are in one function rather
 * than two call sites: the user-level bypass is consulted, and every other case goes to the host's
 * own dialog. Returning `true` without asking is the bypass; returning `false` is a refusal, and the
 * dispatcher treats it like any other.
 *
 * The bypass is read **live** from the store on every call, exactly as `canWrite` is: a setting that
 * was turned on after a pane opened must take effect for the next action, and one that was turned
 * off must stop the next action being silently allowed.
 *
 * `signal` is aborted when the frame goes away — a reload, a pane close, the plugin being disabled —
 * which settles an open question as "no" rather than leaving the dispatching call parked.
 */
export function confirmPluginCall(request: PluginConfirmRequest, signal: AbortSignal): Promise<boolean> | boolean {
  // A `"gesture"` call is asked whatever the bypass says: its whole point is showing the destination.
  if (request.effect !== "gesture" && pluginHostRuntime()?.pluginConfirmationsOff?.() === true) return true;
  return confirmPluginAction(request, {
    pluginName: pluginDisplayName(request.pluginId, request.machineId),
    effectLabel: pluginEffectLabelKey(request.method),
  }, signal);
}

/** Everything a frame must name to close **itself**, and nothing that would let it close another. */
export interface PluginCloseRequest extends PluginFrameTarget {
  instanceId: string;
}

/**
 * Live plugin frames that may be closed on their own request, keyed by instance id.
 */
const closeRegistry = new Map<string, { target: PluginCloseRequest; close: () => void }>();

/**
 * Publish `close` as the way to close the tab `target` names. Returns a disposer.
 *
 * Replacing an entry for the same instance id is *not* expected -- ids are minted per frame -- but
 * is harmless and last-write-wins. The disposer removes only its own registration, so a teardown
 * running out of order cannot unregister a frame that replaced it.
 */
export function registerPluginInstanceClose(target: PluginCloseRequest, close: () => void): () => void {
  const entry = { target, close };
  closeRegistry.set(target.instanceId, entry);
  return () => {
    if (closeRegistry.get(target.instanceId) === entry) closeRegistry.delete(target.instanceId);
  };
}

/**
 * Close the tab `request` names, and answer whether there was one.
 *
 * Every field must match the registration, not just the key. See {@link closeRegistry}.
 */
export function requestPluginInstanceClose(request: PluginCloseRequest): boolean {
  const entry = closeRegistry.get(request.instanceId);
  if (entry === undefined) return false;
  const target = entry.target;
  if (
    target.pluginId !== request.pluginId
    || target.contributionId !== request.contributionId
    || !samePluginScope(target, request)
    || target.machineId !== request.machineId
  ) {
    return false;
  }
  entry.close();
  return true;
}

/** Test hook: forget every registration, so one case cannot close another's tab. */
export function resetPluginCloseRegistry(): void {
  closeRegistry.clear();
}

/**
 * How many times, within {@link PLUGIN_FRAME_REBUILD_WINDOW_MS}, a pane rebuilds a frame whose
 * document reloaded under it before it stops and leaves the revoked frame where it is.
 *
 * A reload the pane did not ask for is one of two things: the DOM re-parented the iframe -- VS
 * Code's gridview does that on every group collapse and layout toggle, and a `srcdoc` frame reloads
 * each time -- or the document navigated itself. The bridge revokes either way (`attachPluginBridge`
 * cannot tell them apart), and the pane answers by building a fresh frame, which is safe in both
 * cases: a new element loads the trusted `srcdoc` this code sets and nothing else, so a hostile
 * document gains nothing by having been replaced. What it *could* gain is a loop -- reload, rebuild,
 * reload -- and this budget is what denies it that. Five in ten seconds is more layout changes than a
 * person makes and fewer than a script does.
 */
export const PLUGIN_FRAME_REBUILD_BUDGET = 5;
export const PLUGIN_FRAME_REBUILD_WINDOW_MS = 10_000;

/** What a pane shows in place of a frame that cannot be built yet, or ever. See `pluginRestore.ts`. */
export interface PluginPlaceholder {
  show(state: Exclude<PluginTabState, { kind: "live" }>, target: PluginFrameTarget): void;
  hide(): void;
}

export interface PluginFrameControllerOptions {
  /** Absent: a host that wants nothing drawn while the frame is not there (the widget layer). */
  placeholder?: PluginPlaceholder;
  panel?: {
    render(document: PluginPanelDocumentMsg | undefined, onAction?: (id: string) => void): void;
    resize?(height: number | undefined): void;
  };
}

/**
 * The load/teardown half of a plugin editor pane, kept out of the async body below so it can be
 * tested at all -- the same split `pluginEditorInput.ts`'s header describes, applied to the part
 * that owns an iframe. Nothing here imports the VS Code service graph; it needs a DOM element, the
 * roster, the anchors seam, and a way to say "this tab must go".
 *
 * Whether a frame may exist is `pluginTabState`'s verdict over the facts gathered here: the
 * roster of the gating machine, whether that roster names a document for the contribution, and --
 * through the runtime seam -- whether the machine and the chat the tab is bound to are here. `live`
 * builds the frame; anything else tears it down and hands the state to the placeholder, so a tab
 * whose anchor is missing says so instead of showing nothing, and is never closed by the host
 * (spec §6, D3).
 *
 * Building the frame is two reads and a handshake: the **loader** document this build ships
 * (`pluginFrameLoader.ts`, fetched once at boot) becomes the iframe's `srcdoc`; the contribution's
 * own document is read from its machine's package (`pluginAssets.ts`, the manifest's `entry`) and
 * handed to the bridge, which posts it to the loader once the frame has loaded and grants the port
 * only after the loader reports it ran (`attachPluginBridge`). The manifest names a file the daemon
 * validated; nothing it says becomes a URL here.
 */
export class PluginFrameController {
  private host: HTMLElement | undefined;
  private target: PluginFrameTarget | undefined;
  private iframe: HTMLIFrameElement | undefined;
  private bridge: PluginBridgeHost | undefined;
  private nativeFrame: BundledNativeFrame | undefined;
  private visible = true;
  private notice: HTMLElement | undefined;
  private unregisterClose: (() => void) | undefined;
  private unsubscribe: (() => void) | undefined;
  private unsubscribeAnchors: (() => void) | undefined;
  /**
   * The document watcher that pushes a theme or locale change to the live frame. One per controller
   * rather than one per frame: it is a subscription on `<html>`, and the controller owns at most one
   * live frame at a time (`teardownFrame` runs before every rebuild).
   */
  private unsubscribeAppearance: (() => void) | undefined;
  /** The last state handed to the placeholder, so a store tick that changes nothing redraws nothing. */
  private shown: PluginTabState | undefined;
  private disposed = false;
  /** Set while a `whenPluginFrameLoaderResolved()` wait is outstanding, so `reconcile` does not
   * attach a second waiter for every roster write that arrives before the first one settles. */
  private awaitingLoader = false;
  /** Set while the contribution's document is being read from its machine, for the same reason. */
  private loadingDocument = false;
  /**
   * The contribution's document as read for the current target -- `html` undefined when the machine
   * could not serve it -- kept across a frame teardown so a rebuild after a revoked reload
   * (`replaceRevokedFrame`) is synchronous, as it was when the document was a URL. Dropped with the
   * target; at the next build, re-read if the roster reports another version by then (a running frame
   * is never rebuilt for a roster write, which would revoke the port it holds).
   */
  private document: { target: PluginFrameTarget; version: string; html: string | undefined } | undefined;
  /** When each recent rebuild happened -- the sliding window {@link PLUGIN_FRAME_REBUILD_BUDGET} is spent against. */
  private rebuilds: number[] = [];
  private previewTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * @param closeTab Called when the frame itself asked for its tab to be closed. The host never
   *   closes a tab on its own account any more: a roster that says no, a machine that left, a chat
   *   that ended all become a placeholder the reader closes, or not.
   */
  constructor(
    private readonly closeTab: (target: PluginFrameTarget) => void,
    private readonly options: PluginFrameControllerOptions = {},
  ) {}

  /** The element the frame is appended to. Reconciles, because the target may already be enabled. */
  attachTo(host: HTMLElement): void {
    if (this.disposed) return;
    this.host = host;
    this.reconcile();
  }

  /** Point this pane at a (plugin, contribution, session, machine) tab, replacing any previous one. */
  setTarget(target: PluginFrameTarget): void {
    if (this.disposed) return;
    // A pane widget is reused across inputs, so the previous tab's frame and bridge must not
    // survive into the next one even when both are enabled: the identity the bridge validates
    // against would otherwise be the old tab's.
    this.teardownFrame();
    this.target = target;
    // The previous target's read, if one is still out, settles into nothing (`readDocument`).
    this.loadingDocument = false;
    this.document = undefined;
    this.shown = undefined;
    this.unsubscribe ??= onMachinePluginsChanged((machineId) => {
      if (this.target !== undefined && machineId === frameGate(this.target)) this.reconcile();
    });
    this.unsubscribeAnchors ??= pluginHostRuntime()?.onAnchorStateChanged?.(() => this.reconcile());
    /*
      A running frame is not restyled by a theme switch and is not re-opened by one, and it has no
      way to notice either change for itself -- it is an opaque origin that cannot see this
      document. So the controller, which owns the port, watches the two things that can change under
      a frame and pushes them: the resolved tokens, and the host language. Subscribed here rather
      than per frame so a rebuild does not have to re-establish it.
    */
    this.unsubscribeAppearance ??= watchPluginFrameTheme((change) => {
      if (change === "theme") this.bridge?.pushTokens();
      else this.bridge?.pushLocale();
    });
    this.reconcile();
  }

  /** Refresh a retained tab whose input changed while its watcher was detached. */
  refreshRetainedTarget(target: PluginFrameTarget): void {
    if (this.target !== undefined && this.target.input !== target.input) {
      this.setTarget(target);
    }
  }

  /** No tab is showing: drop the frame, the bridge, the placeholder and the subscriptions. */
  clear(): void {
    this.teardownFrame();
    this.hidePlaceholder();
    this.target = undefined;
    this.loadingDocument = false;
    this.document = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.unsubscribeAnchors?.();
    this.unsubscribeAnchors = undefined;
    this.unsubscribeAppearance?.();
    this.unsubscribeAppearance = undefined;
  }

  private hidePlaceholder(): void {
    if (this.shown !== undefined && this.shown.kind !== "live") this.options.placeholder?.hide();
    this.shown = undefined;
  }

  /** Permanent. Every later edge -- a roster write, a late `attachTo` -- is a no-op. */
  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  /** The live sandboxed frame, or `undefined` while pending, rejected or empty. */
  get frame(): HTMLIFrameElement | undefined {
    return this.iframe;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.nativeFrame?.setVisible(visible);
  }

  /** The gating machine's roster entry for this frame's plugin, or `undefined` while unread. */
  private rosterEntry(target: PluginFrameTarget) {
    const gate = frameGate(target);
    return gate === undefined ? undefined : machinePlugin(gate, target.pluginId);
  }

  /**
   * The roster entry, else a stand-in built from this build's own copy of the manifest.
   *
   * The fallback is what lets an `app`-level contribution answer "is there a document for this?"
   * with no daemon in reach at all -- the same fallback `frameManifest` makes, for the same reason.
   * It cannot mislead a `machine`-level tab or deeper: those are only asked once `roster` has
   * answered, and a roster that answered has an entry of its own.
   */
  private manifestEntry(target: PluginFrameTarget): MachinePluginStateMsg | undefined {
    const entry = this.rosterEntry(target);
    if (entry !== undefined) return entry;
    const manifest = bundledPluginManifest(target.pluginId);
    return manifest === undefined ? undefined : { manifest, enabled: true };
  }

  /** The verdict for the current target, from the roster, its frame entry and the anchors seam. */
  private stateOf(target: PluginFrameTarget): PluginTabState {
    const runtime = pluginHostRuntime();
    const foreign = target.contextId !== undefined && target.contextId !== runtime?.currentContextId?.();
    // A seam that cannot answer (tests, the widget layer's early boot) is read as "here": the roster
    // alone decides, which is exactly what it did before the seam existed.
    const anchors = foreign ? { machine: "unknown" as const, session: "unknown" as const }
      : runtime?.anchorState?.(target) ?? { machine: target.machineId === undefined ? "none" as const : "online" as const, session: target.sessionId === undefined ? "none" as const : "present" as const };
    return pluginTabState({
      level: pluginLevelOf(target) ?? "session",
      hasDocument: pluginFrameEntry(this.manifestEntry(target), target.contributionId) !== undefined,
      installed: runtime?.isPluginInstalled?.(target.pluginId) ?? true,
      roster: frameStatus(target),
      ...anchors,
    });
  }

  private reconcile(): void {
    if (this.disposed) return;
    const target = this.target;
    if (!target) return;
    let state = this.stateOf(target);
    /*
      The loader document, fetched once at boot (`pluginFrameLoader.ts`) and never guessed at in the
      meantime: a packaged build must not create this frame at any URL of its own --
      `tauri://localhost` -- while still waiting for the document, because that is precisely the
      origin the `srcdoc` design exists to keep this frame off. Folded into the verdict so the tab
      is never blank: `"pending"` is one more thing to wait for, and `"blocked"` is a build with no
      loader to show any document in -- terminal like a missing document, but the app's defect, not
      the package's, and named as such (`no-loader`).
    */
    const loader = state.kind === "live" ? pluginFrameLoaderState() : undefined;
    /** What a frame is built from once everything is here; `html` undefined is a read that failed. */
    let build: { frame: PluginFrameEntry; loaderSrcdoc: string; html: string | undefined; version: string } | undefined;
    if (loader?.kind === "blocked") state = { kind: "gone", reason: "no-loader" };
    else if (loader?.kind === "pending") {
      state = { kind: "waiting", reason: "document-pending" };
      if (!this.awaitingLoader) {
        this.awaitingLoader = true;
        void whenPluginFrameLoaderResolved().then(() => {
          this.awaitingLoader = false;
          this.reconcile();
        });
      }
    } else if (loader?.kind === "ready" && !this.iframe) {
      /*
        The package's own document, read from its machine. The same waiting state as the loader's,
        for the same reason: the tab is never blank while something it needs is still on the wire.
        `live` implies a frame document is named (`pluginTabState` says `gone(no-document)`
        otherwise); read again here for the entry itself and the version, and take the entry from
        the roster as it stands now -- permissions and all -- not from the read.

        The **roster** entry, not `manifestEntry`'s fallback: bytes come from a machine's package,
        so a plugin whose roster this build has only its own copy of has nowhere to read them from
        and stays on `live` with no frame until one answers. The fallback exists to keep an
        `app`-level tab out of `gone`, not to invent a document.
      */
      const plugin = this.rosterEntry(target);
      const frame = pluginFrameEntry(plugin, target.contributionId);
      if (plugin !== undefined && frame !== undefined) {
        const version = plugin.manifest.version;
        if (this.document?.target === target && this.document.version === version) {
          build = { frame, loaderSrcdoc: loader.srcdoc, html: this.document.html, version };
        } else {
          state = { kind: "waiting", reason: "document-pending" };
          this.readDocument(target, version, frame.entry);
        }
      }
    }
    if (state.kind !== "live") {
      // No frame while the tab cannot load, whatever it was showing: a machine that left takes its
      // frame's authority with it, and the placeholder says what is being waited for. The document
      // read for it goes too: a re-entry into `live` reads afresh (a cache hit when nothing changed),
      // so a failure that landed while the tab was away is never replayed on its return.
      this.document = undefined;
      this.teardownFrame();
      if (this.shown === undefined || !samePluginTabState(this.shown, state)) this.options.placeholder?.show(state, target);
      this.shown = state;
      return;
    }
    if (this.shown === undefined || this.shown.kind !== "live") {
      this.options.placeholder?.hide();
      this.shown = state;
    }
    if (!this.host || this.iframe || build === undefined) return;
    if (build.html === undefined) {
      /*
        A failed read is shown once and then forgotten: the stash is dropped here, so the very next
        `reconcile` -- a roster write, the machine coming back, the loader settling -- issues a fresh
        read rather than replaying this notice. `pluginAssets.ts` evicts a failure from its cache for
        the same reason; a stash that outlived the failure would undo that.
      */
      this.document = undefined;
      // No timer schedules the retry: `reconcile` runs on the machine's next roster write (the shape a
      // machine coming back takes), on an anchor change, and on a fresh `setTarget`. The sentence
      // says exactly that, so a reader is not left waiting for a retry that has no trigger.
      this.showNotice("This plugin's editor could not be loaded from its machine. It is retried when the machine reports its plugins again; to try now, close and reopen the tab.");
      return;
    }
    // The loader as `srcdoc` -- never a URL on this window's own origin, which Tauri's IPC would
    // treat as local -- and the package's document for the bridge to hand it.
    this.createFrame(target, build.frame, build.loaderSrcdoc, build.html, build.version);
  }

  /**
   * Read the contribution's document from the gating machine, once per outstanding read, and
   * reconcile with the answer stashed -- success or failure alike (a failure is stashed only until
   * `reconcile` has shown it once; see there). Only `reconcile` decides that a frame is built: the
   * roster, the machine and the loader may all have changed while the read was out, so the answer
   * is a fact for the next verdict, not a frame.
   */
  private readDocument(target: PluginFrameTarget, version: string, entry: string): void {
    if (this.loadingDocument) return;
    this.loadingDocument = true;
    const settle = (html: string | undefined): void => {
      // A read the pane has moved on from settles nothing: `setTarget`'s teardown already cleared
      // the flag for the new target's own read, which must not be marked done by this one.
      if (this.disposed || this.target !== target) return;
      this.loadingDocument = false;
      this.document = { target, version, html };
      this.reconcile();
    };
    void readPluginAssetText(frameGate(target)!, target.pluginId, version, entry).then(settle, () => settle(undefined));
  }

  /**
   * Cover the pane with `text`, in place of a frame that cannot be shown or over one that cannot be
   * trusted: the document could not be read, the loader refused or timed out on it, or a reload is
   * waiting on recovery. One at a time; `teardownFrame` removes it.
   */
  private showNotice(text: string): void {
    if (this.disposed || !this.host || this.notice) return;
    this.options.panel?.render(undefined);
    this.options.panel?.resize?.(undefined);
    const notice = document.createElement("div");
    notice.setAttribute("role", "alert");
    notice.style.cssText = "position:absolute;inset:0;overflow-y:auto;overflow-wrap:anywhere;padding:1.5rem;background:var(--background);color:var(--foreground);font:0.875rem/1.5 var(--font-body, system-ui);z-index:1";
    notice.textContent = text;
    this.host.style.position = "relative";
    this.host.appendChild(notice);
    this.notice = notice;
  }

  private createFrame(target: PluginFrameTarget, frame: PluginFrameEntry, loaderSrcdoc: string, html: string, version: string): void {
    // A notice left by a failed read or a blocked load is stale the moment a frame is built.
    this.notice?.remove();
    this.notice = undefined;
    const preview = this.options.panel === undefined ? undefined : gitPanelPreview(pluginHostRuntime(), target, version);
    let cached = preview?.get();
    let loadingDocument: PluginPanelDocumentMsg | undefined;
    if (cached !== undefined) {
      this.options.panel?.render(cached.document);
      this.previewTimer = setTimeout(() => {
        this.previewTimer = undefined;
        if (this.iframe !== iframe) return;
        cached = undefined;
        this.options.panel?.render(loadingDocument);
      }, Math.max(0, cached.expires - performance.now()));
    }
    const iframe = document.createElement("iframe");
    // `allow-scripts`, plus `allow-downloads` only where the plugin's manifest declares that
    // permission (see `pluginFrameSandbox`) -- never `allow-same-origin`, which is what makes this
    // an opaque origin with no access to this page's DOM, storage or Tauri globals. Set as an
    // attribute rather than the `sandbox` IDL property for the same reason every value here is a
    // plain string: there is no ambiguity about how it serialises.
    iframe.setAttribute("sandbox", pluginFrameSandbox(frame.permissions));
    iframe.title = target.title ?? target.pluginId;
    iframe.style.width = "100%";
    iframe.style.height = "100%";
    iframe.style.border = "0";
    const identity = {
      pluginId: target.pluginId,
      contributionId: target.contributionId,
      // Per frame. Only its first document receives a `MessageChannel`; a later load revokes it
      // and receives no replacement (see `attachPluginBridge`) -- the pane builds a *new* frame
      // with a new id instead (`replaceRevokedFrame`). The id identifies the open tab, which is
      // what `PluginCall.instanceId` is for.
      instanceId: randomPluginInstanceId(),
      machineId: target.machineId,
      sessionId: target.sessionId,
      workspacePath: target.workspacePath,
      contextId: target.contextId,
    };
    /*
      Attached **before** the srcdoc is set and before the element is in the document, so the `load`
      listener exists by the time any load can fire. With `srcdoc` the ordering is academic (a load
      event is always a task later), but it is not something to leave to scheduling, and setting the
      document before insertion is also what stops the browser committing an `about:blank` document
      first and firing a load for it.

      The bridge is handed the package's document: on the loader's `load` it posts it across, and
      grants the port only once the loader reports the document ran. A loader that reports an error
      or says nothing in time blocks the frame -- the notice says so; nothing was granted.
    */
    this.nativeFrame = registerBundledNativeFrame(iframe, this.host!, identity);
    this.nativeFrame?.setVisible(this.visible);
    this.bridge = attachPluginBridge(iframe, identity, () => canWriteNow(target), {
      document: html,
      input: target.input,
      onPanelRender: this.options.panel === undefined ? undefined : (document) => {
        if (this.iframe !== iframe) return;
        if (cached !== undefined && document !== undefined && isGitPanelLoading(document)) {
          loadingDocument = document;
          return;
        }
        clearTimeout(this.previewTimer);
        this.previewTimer = undefined;
        cached = undefined;
        if (document === undefined) {
          preview?.clear();
        } else if (preview !== undefined && !isGitPanelLoading(document)) {
          preview.set(document);
        }
        this.options.panel?.render(document, (id) => {
          if (this.iframe === iframe) this.bridge?.pushPanelAction?.(id);
        });
      },
      onPanelResize: this.options.panel?.resize === undefined ? undefined : (height) => {
        if (this.iframe !== iframe) return;
        this.options.panel?.resize?.(height);
      },
      onBlocked: (reason) => {
        if (this.iframe !== iframe) return;
        this.showNotice(`This plugin's editor could not start: ${reason}. Close and reopen the tab to try again.`);
      },
      onRevoked: () => this.replaceRevokedFrame(iframe),
      isCurrent: () => target.contextId === undefined || target.contextId === pluginHostRuntime()?.currentContextId?.(),
      onReloadBlocked: () => {
        if (this.iframe !== iframe) return;
        this.showNotice("The editor is waiting to recover changes from its previous frame. Keep this tab open to finish recovery. If it does not recover, close and reopen it to use the last saved draft.");
      },
    },
    // The delegation rule's two halves, both host-owned: the data family answers `plugin.data.*`
    // for a plugin with no client code, and the confirm surface draws the gesture a gated method
    // needs. Neither is reachable from the frame except by asking.
    (request, signal) => confirmPluginCall(request, signal),
    (request) => pluginHostRuntime()?.dataRegistration?.(request),
    // The host's own open family, at its own arm: `cadre-plugin-bridge.open` must be answered here
    // for every plugin, because the alternative is the service forward — a plugin's own `service`
    // answering a name the host owns. See `plugins/pluginBridgeOpen.ts`.
    (request) => pluginHostRuntime()?.openRegistration?.(request),
    /*
      The declared-permission gate on the data family (#1113).

      `frameManifest` is the resolution the pane already makes for everything else about this frame —
      the gating roster's entry, else this build's own copy — and it is called **per call**, not
      captured, so a roster write lands on the next call exactly as the bridge's own `canWrite` does.
      Reusing it keeps one answer to "which manifest describes this frame" instead of two that could
      disagree.

      **What the bundled fallback can and cannot do, stated because the obvious reading is wrong.**
      It is not a second chance for a machine-bound frame: such a frame is built only from a *roster*
      entry (`reconcile` reads `rosterEntry`, never `manifestEntry`), and the moment that entry goes
      the verdict stops being `live` and `teardownFrame` disposes this bridge — so the session that
      would ask the question is gone before the roster can be missed. What reaches the fallback is an
      `app`-level frame, which no roster gates by design, and a test harness driving the pane with no
      daemon behind it. Neither can turn it into an admission: `pluginDataRegistration` answers
      nothing without a `machineId`, so an admitted app frame reaches the family's own refusal
      anyway. What the fallback decides, then, is only *which* refusal an app frame gets — and the
      answer it gives for a manifest it does not hold is a refusal, never a silent yes.
    */
    () => declaresDataPermission(frameManifest(target)?.permissions));
    /*
      Published now, alongside the bridge, and withdrawn with it in `teardownFrame`. The pairing is
      the point: the frame's ability to close its own tab lasts exactly as long as the port it would
      ask over, so a frame that has been replaced (a reload rebuilds both) or torn down cannot close
      the tab that took its place. See `registerPluginInstanceClose`.
    */
    this.unregisterClose = registerPluginInstanceClose({ ...target, instanceId: identity.instanceId }, () => {
      this.closeTab(target);
    });
    iframe.srcdoc = loaderSrcdoc;
    this.host?.appendChild(iframe);
    this.iframe = iframe;
  }

  /**
   * The bridge revoked `iframe` because its document loaded a second time. Build a fresh frame in
   * its place, within {@link PLUGIN_FRAME_REBUILD_BUDGET}; past it, leave the revoked element alone.
   *
   * The identity check comes first: a `load` on an element this pane already tore down or replaced
   * -- `clear`, `setTarget`, or an earlier rebuild -- is not this pane's business any more, and
   * acting on it would rebuild a frame for a tab that may no longer be showing.
   */
  private replaceRevokedFrame(iframe: HTMLIFrameElement): void {
    if (this.disposed || this.iframe !== iframe) return;
    this.options.panel?.render(undefined);
    this.options.panel?.resize?.(undefined);
    const now = Date.now();
    this.rebuilds = this.rebuilds.filter((at) => now - at < PLUGIN_FRAME_REBUILD_WINDOW_MS);
    if (this.rebuilds.length >= PLUGIN_FRAME_REBUILD_BUDGET) return;
    this.rebuilds.push(now);
    this.teardownFrame();
    // Through the same gate every other frame passes: the roster and the loader decide, again. The
    // document read for this target is kept, so the rebuild is as immediate as the reload was.
    this.reconcile();
  }

  private teardownFrame(): void {
    clearTimeout(this.previewTimer);
    this.previewTimer = undefined;
    this.options.panel?.render(undefined);
    this.options.panel?.resize?.(undefined);
    this.nativeFrame?.dispose();
    this.nativeFrame = undefined;
    this.notice?.remove();
    this.notice = undefined;
    // Not `loadingDocument`: a read belongs to the target, not to the frame, and `reconcile` tears
    // the (absent) frame down on the very tick it starts one. `setTarget` and `clear` reset it.
    // The close registration goes first: after this line no frame can ask to close this tab, which
    // is what makes a stale instance id a lookup miss rather than a race against the teardown.
    this.unregisterClose?.();
    this.unregisterClose = undefined;
    const iframe = this.iframe;
    this.iframe = undefined;
    this.bridge?.dispose();
    this.bridge = undefined;
    iframe?.remove();
  }
}

export interface PluginEditorApi extends Disposable {
  /**
   * Open this (plugin, contribution, session) tab, or focus it if it is already open.
   *
   * Takes no permission argument. The caller used to pass one and it is gone on purpose: a
   * permission handed over at open time is a permission read once, and this tab outlives that
   * reading -- a role change during its life must take effect without the user closing and
   * reopening it. The bridge asks the runtime seam per
   * call instead. See this module's header.
   */
  open(ref: PluginPaneRef & { input?: string }, machineId: string, title: string): Promise<void>;
}

const INERT: PluginEditorApi = { open: async () => {}, dispose() {} };

let registration: Promise<PluginEditorApi> | undefined;

/**
 * Register the plugin editor pane (deliberately without a serializer -- see inside), and start
 * listening for a plugin turning off.
 *
 * Called from `initSessionPanes()` so the pane type exists before anything can ask for it, and
 * directly by `SessionHeader`'s menu, which is safe because of the memo -- the same shape
 * `registerPreviewPane` uses for the same two callers.
 */
export function registerPluginEditor(): Promise<PluginEditorApi> {
  if (!isWorkbenchStarted()) return Promise.resolve(INERT);
  registration ??= (async (): Promise<PluginEditorApi> => {
    const { EditorPane, SimpleEditorInput, registerEditorPane, registerEditorSerializer, ConfirmResult } = await import(
      "@codingame/monaco-vscode-views-service-override"
    );
    const { getService, IEditorService, IEditorGroupsService } = await import("@codingame/monaco-vscode-api");
    const { IDialogService } = await import("@codingame/monaco-vscode-api/services");

    class PluginEditorInput extends SimpleEditorInput {
      static readonly ID = PLUGIN_EDITOR_TYPE_ID;
      readonly pluginId: string;
      readonly contributionId: string;
      readonly sessionId?: string;
      readonly workspacePath?: string;
      readonly contextId?: string;
      readonly machineId: string;
      /** The whole ref, as the serializer persists it. Replaced only by {@link setPluginInput}. */
      private current: PluginEditorRef;
      private readonly inputListeners = new Set<() => void>();
      get ref(): PluginEditorRef {
        return this.current;
      }

      /**
       * Re-point this tab at another view input -- what a second `cadre-plugin-bridge.open` for the
       * same view and anchors does, since the input is not part of the tab's identity. The pane
       * showing this tab rebuilds its frame so the new `init` carries the new input; a no-op when
       * nothing changed, so refocusing a tab does not reload its frame.
       */
      setPluginInput(input: string | undefined): void {
        if (this.current.input === input) return;
        const { input: _previous, ...rest } = this.current;
        this.current = input === undefined ? rest : { ...rest, input };
        for (const listener of [...this.inputListeners]) listener();
      }

      onDidChangePluginInput(listener: () => void): Disposable {
        this.inputListeners.add(listener);
        return { dispose: () => { this.inputListeners.delete(listener); } };
      }

      constructor(ref: PluginEditorRef) {
        super(pluginPaneResource(ref));
        this.current = ref;
        this.pluginId = ref.pluginId;
        this.contributionId = ref.contributionId;
        this.sessionId = ref.sessionId;
        this.workspacePath = ref.workspacePath;
        this.contextId = ref.contextId;
        this.machineId = ref.machineId;
        this.setName(ref.title);
        // A project tab names its checkout; a session tab belongs to the chat beside it and says nothing.
        if (pluginLevelOf(ref) === "project") this.setDescription(ref.scopeLabel ?? `${ref.machineId} · ${ref.workspacePath}`);
        const refresh = () => this.setDirty(pluginSaveDirty(this));
        this._register({ dispose: onPluginSaveChanged(refresh) });
        refresh();
        this.closeHandler = {
          showConfirm: () => this.isDirty(),
          confirm: async () => {
            // Disabling a plugin revokes its authority immediately, regardless of a pending draft.
            if ((this.contextId === undefined || this.contextId === pluginHostRuntime()?.currentContextId?.())
              && pluginContributionStatus(this.machineId, this.pluginId, this.contributionId) === "disabled") return ConfirmResult.DONT_SAVE;
            const canClose = await confirmPluginClose(this, async () => {
              const dialog = await getService(IDialogService);
              const result = await dialog.confirm({
                type: "warning",
                message: "This draft has not been saved.",
                detail: "Keep editing to retry saving or export a copy. Closing without saving may lose your latest changes. A browser download cannot confirm that a file was saved.",
                primaryButton: "Close without saving", cancelButton: "Keep editing",
              });
              return result.confirmed;
            });
            return canClose ? ConfirmResult.DONT_SAVE : ConfirmResult.CANCEL;
          },
        };
      }

      get typeId(): string {
        return PluginEditorInput.ID;
      }

      override matches(other: unknown): boolean {
        if (other === this) return true;
        return other instanceof PluginEditorInput && pluginEditorMatches(this, other);
      }
    }

    function frameTarget(input: PluginEditorInput): PluginFrameTarget {
      return { ...input.ref, title: input.getName() };
    }

    /**
     * The placeholder for one frame host: a sibling the frame host's parent column holds, shown while
     * the controller has no frame and hidden the moment it builds one. React through a portal, so the
     * component reads the store like any other -- and `title` is read from the input each time, so a
     * rename lands.
     */
    function mountPlaceholder(column: HTMLElement, titleOf: () => string): PluginPlaceholder & { dispose(): void } {
      // Over the frame host rather than beside it: the frame host keeps its room while empty, so a
      // sibling would get half the column. The column is positioned for exactly this.
      const host = document.createElement("div");
      host.style.cssText = "position:absolute;inset:0;display:none;background:var(--background)";
      host.setAttribute("data-cadre-plugin-placeholder-host", "");
      if (getComputedStyle(column).position === "static") column.style.position = "relative";
      column.appendChild(host);
      // A slot, not a bare `addPortal`: showing one commits synchronously and can reconcile the
      // controller again mid-call, which must not leave a second "Loading…" over a live frame.
      const slot = createPortalSlot(host);
      return {
        show(state, target) {
          const node = <PluginTabPlaceholder state={state} target={target} title={titleOf()} onClose={() => { void closePluginTab(target); }} />;
          if (slot.show(node)) host.style.display = "flex";
        },
        hide() {
          host.style.display = "none";
          slot.hide();
        },
        dispose() { this.hide(); host.remove(); },
      };
    }

    class PluginEditorPane extends EditorPane {
      private host: HTMLElement | undefined;
      private nativeParent: HTMLElement | undefined;
      /**
       * Editors whose manifest says `frame: "native"`, each kept in its own retained container: a
       * native view must stay DOM-connected to keep its MessagePort and lease alive, so these are
       * hidden and shown rather than rebuilt when the tab changes, and disposed when the tab closes
       * (`onDidCloseEditor`, `onWillDispose`). Only an `editor` lands here -- see `frameKindOf`.
       */
      private readonly nativeFrames = new Map<PluginEditorInput, { container: HTMLElement; frames: PluginFrameController; close: Disposable }>();
      private activeNative: PluginEditorInput | undefined;
      private editorVisible = true;
      private contextLabel: HTMLElement | undefined;
      private placeholder: (PluginPlaceholder & { dispose(): void }) | undefined;
      /** The showing tab's view-input subscription; see `setInput`. */
      private inputWatch: Disposable | undefined;
      private filesSlot: ReturnType<typeof createPortalSlot> | undefined;
      /**
       * Owns the iframe, the bridge and this pane's roster subscription -- everything that decides
       * *whether* this tab may load, as opposed to where it sits. Constructed per pane widget and
       * disposed with it, so the registry holds no reference to a pane VS Code has thrown away. The
       * placeholder is handed over lazily: the pane's DOM does not exist until `createEditor`.
       */
      private readonly frames = new PluginFrameController((target) => {
        void closePluginTab(target);
      }, { placeholder: { show: (state, target) => this.placeholder?.show(state, target), hide: () => this.placeholder?.hide() } });

      constructor(group: ConstructorParameters<typeof EditorPane>[1]) {
        super(PLUGIN_EDITOR_TYPE_ID, group);
        this._register(group.onDidCloseEditor(event => {
          if (event.editor instanceof PluginEditorInput) this.disposeNative(event.editor);
        }));
        const stopWatchingRoster = onMachinePluginsChanged(() => this.releaseUnretainable());
        this._register({ dispose: stopWatchingRoster });
      }

      protected createEditor(parent: HTMLElement): void {
        const column = document.createElement("div");
        column.style.cssText = "height:100%;display:flex;flex-direction:column;overflow:hidden";
        const contextLabel = document.createElement("div");
        contextLabel.className = "shrink-0 truncate border-b border-border px-3 py-1 font-mono text-xs text-muted-foreground";
        contextLabel.setAttribute("data-cadre-plugin-context", "");
        contextLabel.hidden = true;
        const host = document.createElement("div");
        host.style.flex = "1";
        host.style.minHeight = "0";
        host.style.width = "100%";
        host.style.overflow = "hidden";
        host.setAttribute("data-cadre-plugin-pane", "");
        column.append(contextLabel, host);
        parent.appendChild(column);
        this.contextLabel = contextLabel;
        this.host = host;
        this.filesSlot = createPortalSlot(host);
        this.placeholder = mountPlaceholder(column, () => this.input?.getName() ?? "");
        this.frames.attachTo(host);
        // EditorPanes removes its .editor-instance on a switch to a file editor. A native frame
        // must remain connected to keep its MessagePort and lease alive, so retain it beside that
        // removable container, inside the same editor group's stable content area.
        this.nativeParent = parent.parentElement!;
      }

      override async setInput(
        input: Parameters<InstanceType<typeof EditorPane>["setInput"]>[0],
        options: Parameters<InstanceType<typeof EditorPane>["setInput"]>[1],
        context: Parameters<InstanceType<typeof EditorPane>["setInput"]>[2],
        token: Parameters<InstanceType<typeof EditorPane>["setInput"]>[3],
      ): Promise<void> {
        await super.setInput(input, options, context, token);
        if (token.isCancellationRequested || this.input !== input) return;
        this.filesSlot?.hide();
        if (!(input instanceof PluginEditorInput)) return;
        for (const retained of this.nativeFrames.values()) {
          retained.frames.setVisible(false);
          retained.container.style.display = "none";
        }
        this.activeNative = undefined;
        if (this.contextLabel) {
          this.contextLabel.hidden = pluginLevelOf(input) !== "project";
          this.contextLabel.textContent = input.getDescription() ?? "";
          this.contextLabel.title = input.getDescription() ?? "";
        }
        const target = frameTarget(input);
        /*
          A frame's `init` is its only channel for the view input, so a re-pointed tab gets a fresh
          frame: `setTarget` tears the old one (and its port) down and builds one whose `init` carries
          the new input. Watched for the tab on screen only; a tab that is not showing reads the new
          input when it next is.
        */
        this.inputWatch?.dispose();
        this.inputWatch = undefined;
        if (sessionFilesHosted(target)) {
          this.frames.clear();
          this.placeholder?.hide();
          this.filesSlot?.show(<SessionFiles target={target} />);
          return;
        }
        this.inputWatch = input.onDidChangePluginInput(() => {
          if (this.input !== input) return;
          const next = frameTarget(input);
          const retained = this.nativeFrames.get(input);
          if (retained) retained.frames.setTarget(next);
          else this.frames.setTarget(next);
        });
        if (frameKindOf(input) === "native") {
          this.frames.clear();
          // Claimed before anything below can run a roster listener, so a write that lands while
          // the frame is being built finds this tab showing and rebuilds it as an ordinary one.
          this.activeNative = input;
          let retained = this.nativeFrames.get(input);
          if (!retained) {
            const container = document.createElement("div");
            container.style.cssText = "position:absolute;inset:0;overflow:hidden;display:none;flex-direction:column";
            // Keep the project label in the retained column so it cannot sit beneath the game.
            container.appendChild(this.contextLabel!.cloneNode(true));
            const pane = document.createElement("div");
            pane.style.cssText = "flex:1;min-height:0;overflow:hidden";
            pane.setAttribute("data-cadre-plugin-pane", "");
            container.appendChild(pane);
            if (getComputedStyle(this.nativeParent!).position === "static") this.nativeParent!.style.position = "relative";
            this.nativeParent!.appendChild(container);
            const placeholder = mountPlaceholder(container, () => input.getName());
            const frames = new PluginFrameController(target => { void closePluginTab(target); }, { placeholder });
            frames.setVisible(false);
            frames.attachTo(pane);
            const close = input.onWillDispose(() => this.disposeNative(input));
            retained = { container, frames, close: { dispose() { close.dispose(); placeholder.dispose(); } } };
            this.nativeFrames.set(input, retained);
            frames.setTarget(target);
          } else {
            retained.frames.refreshRetainedTarget(target);
          }
          // Released while it was being built (`releaseUnretainable`), which has already put an
          // ordinary frame and the right label in its place.
          if (this.nativeFrames.get(input) !== retained || this.activeNative !== input) return;
          this.contextLabel!.hidden = true;
          retained.container.style.display = this.editorVisible ? "flex" : "none";
          retained.frames.setVisible(this.editorVisible);
          return;
        }
        // A tab retained while it *was* a native editor is not one now: its hidden frame goes, so
        // it cannot outlive the decision that granted it (#1121).
        this.disposeNative(input);
        this.frames.setTarget(target);
      }

      /**
       * A roster write can turn a retained tab into one that may not be retained: an update that
       * made the contribution a `panelView`, or the bundled manifest the first open was read from
       * being replaced by a roster that disagrees. Each such frame is torn down now rather than at
       * its tab's close (#1121), and the one on screen is rebuilt as an ordinary frame.
       */
      private releaseUnretainable(): void {
        for (const input of [...this.nativeFrames.keys()]) {
          if (frameKindOf(input) === "native") continue;
          const showing = this.activeNative === input;
          this.disposeNative(input);
          if (!showing) continue;
          if (this.contextLabel) this.contextLabel.hidden = pluginLevelOf(input) !== "project";
          this.frames.setTarget(frameTarget(input));
        }
      }

      override clearInput(): void {
        this.filesSlot?.hide();
        this.inputWatch?.dispose();
        this.inputWatch = undefined;
        this.frames.clear();
        for (const retained of this.nativeFrames.values()) {
          retained.frames.setVisible(false);
          retained.container.style.display = "none";
        }
        this.activeNative = undefined;
        if (this.contextLabel) { this.contextLabel.hidden = true; this.contextLabel.textContent = ""; }
        super.clearInput();
      }

      protected override setEditorVisible(visible: boolean): void {
        super.setEditorVisible(visible);
        this.editorVisible = visible;
        this.frames?.setVisible(visible);
        const retained = this.activeNative && this.nativeFrames.get(this.activeNative);
        if (retained) {
          retained.frames.setVisible(visible);
          retained.container.style.display = visible ? "flex" : "none";
        }
      }

      private disposeNative(input: PluginEditorInput): void {
        const retained = this.nativeFrames.get(input);
        if (!retained) return;
        this.nativeFrames.delete(input);
        retained.close.dispose();
        retained.frames.dispose();
        retained.container.remove();
        if (this.activeNative === input) this.activeNative = undefined;
      }

      override layout(dimension: { width: number; height: number }): void {
        if (!this.host) return;
        this.host.style.width = `${dimension.width}px`;
        this.host.style.height = `${dimension.height}px`;
      }

      override dispose(): void {
        this.filesSlot?.hide();
        for (const input of this.nativeFrames.keys()) this.disposeNative(input);
        this.inputWatch?.dispose();
        this.frames.dispose();
        this.placeholder?.dispose();
        super.dispose();
      }
    }

    /*
      A serializer, as every other pane has. An earlier build registered none on purpose, because a
      cold-restored plugin tab "opened as an empty pane until the plugin roster and the frame
      document arrived". That was the defect, and the placeholder is its fix: a restored tab now says
      what it waits for, and goes live the moment it can. The tab's own group and column come back
      from the layout memento like any file's -- which is what restoring means.
    */
    const registrations: Disposable[] = [
      registerEditorPane(PLUGIN_EDITOR_TYPE_ID, "Plugin", PluginEditorPane, [PluginEditorInput]),
      registerEditorSerializer(
        PLUGIN_EDITOR_TYPE_ID,
        class {
          canSerialize(): boolean {
            return true;
          }
          serialize(editor: unknown): string {
            return serializePluginEditor((editor as PluginEditorInput).ref);
          }
          /** Restores whatever it can read; the pane's placeholder explains a tab whose anchor is not here. */
          deserialize(_instantiationService: unknown, raw: string) {
            const ref = deserializePluginEditor(raw);
            return ref ? new PluginEditorInput(ref) : undefined;
          }
        } as unknown as Parameters<typeof registerEditorSerializer>[1],
      ),
    ];

    const editorService = await getService(IEditorService);
    const groupsService = await getService(IEditorGroupsService);
    await groupsService.mainPart.whenRestored;

    const navigationGuards = new Map<(typeof groupsService.groups)[number], () => void>();
    const guardGroup = (group: (typeof groupsService.groups)[number]) => {
      if (!navigationGuards.has(group)) navigationGuards.set(group, guardPluginNavigation(group,
        (input) => input instanceof PluginEditorInput ? input : undefined));
    };
    for (const group of groupsService.groups) guardGroup(group);
    registrations.push(
      groupsService.onDidAddGroup(guardGroup),
      groupsService.onDidRemoveGroup((group) => { navigationGuards.get(group)?.(); navigationGuards.delete(group); }),
      { dispose: () => { for (const dispose of navigationGuards.values()) dispose(); navigationGuards.clear(); } },
    );

    function findInput(ref: PluginPaneRef): PluginEditorInput | undefined {
      for (const group of groupsService.groups) {
        for (const editor of group.editors) {
          if (editor instanceof PluginEditorInput && pluginEditorMatches(editor, ref)) return editor;
        }
      }
      return undefined;
    }

    /** Close one specific tab -- what a pane's own controller asks for when its target is refused. */
    async function closePluginTab(target: PluginPaneRef): Promise<void> {
      for (const group of groupsService.groups) {
        const matching = group.editors.filter(
          (editor: unknown) =>
            editor instanceof PluginEditorInput
            && editor.machineId === target.machineId
            && pluginEditorMatches(editor, target),
        );
        if (matching.length > 0) await group.closeEditors(matching);
      }
    }

    return {
      async open(ref, machineId, title) {
        ref = { ...ref, machineId, contextId: ref.contextId ?? pluginHostRuntime()?.currentContextId?.() };
        if (!validPluginScope(ref)) throw new Error("A plugin needs a well-formed scope: a chat or a directory must name its machine.");
        if (ref.contextId !== undefined && ref.contextId !== pluginHostRuntime()?.currentContextId?.()) return;
        // A known no is refused before a tab exists at all, rather than opened and then closed a
        // tick later by the controller. `unknown` still opens: the roster is the authority on
        // whether it may *load*, and the pane withholds the frame on its own until it answers.
        if (pluginContributionStatus(machineId, ref.pluginId, ref.contributionId) === "disabled") return;
        const existing = findInput(ref);
        // An open with a view input re-points the tab already showing this view at these anchors;
        // one without (every host entry point) leaves whatever the tab is showing alone.
        if (existing !== undefined && ref.input !== undefined) existing.setPluginInput(ref.input);
        const input = existing ?? new PluginEditorInput({ ...ref, machineId, title });
        // No group is named: `directBuddyOpens` routes a reference (this input carries no
        // `sessionId` property VS Code's buddy adapter reads as one -- see `buddyLayout.workbench
        // .ts`'s `describe()` -- so it is a "reference" by the same default every file and preview
        // pane already gets) into the right column, making it if it does not exist. See
        // `previewPane.tsx`'s `open` for the same reasoning.
        await editorService.openEditor(input as never, { pinned: true } as never);
      },
      dispose() {
        for (const entry of registrations) entry.dispose();
        registration = undefined;
      },
    };
  })().catch((err: unknown) => {
    registration = undefined;
    throw err;
  });
  return registration;
}

/** Test hook: forget the memoised registration, so a fresh workbench can register again. */
export function resetPluginEditorRegistration(): void {
  registration = undefined;
}
