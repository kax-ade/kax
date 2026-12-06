import { samePluginScope, validPluginScope } from "./pluginContext.js";
import { machinePlugin } from "./pluginRegistry.js";
import { PLUGIN_FRAME_DOCUMENT_MESSAGE, PLUGIN_FRAME_HEIGHT_MESSAGE, PLUGIN_FRAME_LOADED_MESSAGE } from "../plugins/frameLoader.js";
import { readPluginFrameTokens, type PluginFrameTokens } from "./pluginTokens.js";
import { requirePluginHostRuntime } from "../plugins/hostRuntime.js";
import { PluginPanelDocument, PluginPanelResize, PLUGIN_PANEL_RENDER, PLUGIN_PANEL_RESIZE, PLUGIN_PANEL_ACTION, type PluginPanelDocumentMsg } from "@cadre/protocol/plugin-panel";
/**
 * The generic host-side half of a plugin editor's message bridge.
 *
 * A call names a method, and the method is looked up in two places, in order. First the registry
 * of handlers client TypeScript installed for that (plugin, contribution, method) -- the built-in
 * plugins' bridges live there. Failing that, if the machine's roster says the plugin declares a
 * `service`, the call is **forwarded** to the daemon as a `plugin.call` under the identity this
 * session validated, and the daemon's method whitelist decides whether the service answers it. A
 * third-party package with a service and a frame therefore ships no host code at all: its frame
 * speaks the same wire shape a built-in's does, and every check below -- envelope size, identity,
 * freshness, replay, the JSON-only result bound -- applies to the forward exactly as it applies to
 * a registered handler. See {@link forwardingRegistration}.
 */

export interface PluginBridgeIdentity {
  pluginId: string;
  contributionId: string;
  instanceId: string;
  /** Absent for an `app`-level frame, which is bound to no machine. */
  machineId?: string;
  sessionId?: string;
  workspacePath?: string;
  contextId?: string;
}

/**
 * What a handler is given besides its params: the things the bridge knows and it should not have to
 * re-derive, and the staged bytes it may consume.
 */
export interface PluginBridgeCallContext {
  /** A complete transferred input, only for methods that explicitly declare an input byte limit. */
  readonly bytes?: Uint8Array;
  /**
   * Whether this viewer may mutate, as of the instant this call was dispatched -- the same read
   * `requiresWrite` was gated on. Passed through so a handler that is *partly* mutating (one method
   * whose params decide) asks the same question the gate did rather than a second one that could
   * answer differently a tick later.
   */
  readonly canWrite: boolean;
  /**
   * Take the bytes staged under `blobId`, or `undefined` if there are none, they are incomplete, or
   * they have already been taken.
   *
   * **Single use, and it empties the buffer.** A staged blob is the one piece of unbounded-ish state
   * a frame can make the host hold, so consuming it is what frees it; a handler that takes it and
   * throws has still freed it, because the alternative is a retry loop that stages 20 MiB per
   * attempt. See {@link PLUGIN_BRIDGE_MAX_STAGED_BLOBS}.
   */
  takeBlob(blobId: string): Uint8Array | undefined;
  /**
   * Run `cleanup` when this session is disposed -- a pane closing, a frame reloading, a plugin
   * being turned off -- and return a disposer that unregisters it early.
   */
  registerCleanup(cleanup: () => void): () => void;
}

/** What a registered method receives. Never trust `identity` beyond what the bridge validated. */
export type PluginBridgeMethodHandler = (
  params: unknown,
  identity: PluginBridgeIdentity,
  context: PluginBridgeCallContext,
) => Promise<unknown> | unknown;

/**
 * A frame bound to a machine -- every scope level but `app`. What a bridge that forwards to the
 * daemon, reads a machine's files or writes to a chat needs from its identity.
 */
export type PluginMachineBridgeIdentity = PluginBridgeIdentity & { machineId: string };

export type PluginMachineBridgeMethodHandler = (
  params: unknown,
  identity: PluginMachineBridgeIdentity,
  context: PluginBridgeCallContext,
) => Promise<unknown> | unknown;

/**
 * What a method does to the world, for the delegation rule (D4).
 *
 * `"read"` is the default and the common case. `"confirm"` marks a method the host must **not** run
 * on the strength of the frame's word: it renders its own confirmation — in the host document, with
 * the plugin's name and the exact effect — and calls the handler only once a person has answered.
 *
 * The rule this exists for is delegation, not privilege. A plugin runs with the signed-in user's own
 * permissions, so the risk is not that it can do something the user cannot; it is that it can do
 * something the user never saw. Anything that types into a session, writes to the machine or sends
 * data off it therefore needs a gesture in UI the plugin cannot draw, spoof or suppress.
 *
 * `"gesture"` is `"confirm"` with both exemptions taken away: it is asked on **every** call, a
 * standing "allow for this chat" never answers it, and the user-level "let plugins act without
 * asking" setting does not skip it. It exists for an effect whose whole risk is *where* it goes —
 * handing a destination to the user's browser (`cadre-plugin-bridge.openExternal`, #1103) — so a
 * person has to see that destination each time. A grant remembered from an earlier call would be a
 * grant about a destination nobody read.
 *
 * Required on every `plugin.data.*` registration, because an unclassified data method would be the
 * hole the rule leaks through — see `pluginDataEffect`.
 */
export type PluginEffectClass = "read" | "confirm" | "gesture";

/**
 * What the host is asked to confirm, before a `"confirm"`-class method runs.
 *
 * Everything the surface needs to name the actor and the effect, and nothing that would let it
 * decide the answer: the identity is the bridge's own (so the surface names the plugin the call
 * really came from), and `params` is passed through for display only — the host never parses it to
 * decide anything, exactly as the frame's own `input` is round-tripped unread elsewhere.
 */
export interface PluginConfirmRequest {
  /**
   * A per-call token, so a surface can key its own bookkeeping on the question rather than on the
   * method: two calls of one method can be open at different times and a dialog must not confuse
   * them. Minted by the bridge, never by the frame.
   */
  readonly nonce: string;
  readonly pluginId: string;
  readonly contributionId: string;
  readonly instanceId: string;
  readonly machineId?: string;
  readonly sessionId?: string;
  readonly method: string;
  readonly params: unknown;
  readonly effect: PluginEffectClass;
}

/**
 * The host's confirmation surface, as the bridge sees it.
 *
 * Returns the answer, and the answer may be a promise -- the same `boolean | Promise<boolean>` shape
 * `PluginHostRuntime.sendInput` already has, and for the same reason: the question is drawn by a
 * React component several renders up, so the answer arrives long after the call that raised it.
 *
 * The `signal` is the half that makes this a *gate* rather than a formality. The bridge aborts it
 * whenever the authority behind the call goes away -- the frame is torn down, it reloads, the plugin
 * is disabled -- so a question nobody can answer any more resolves rather than parking the dispatch.
 * Without it the handler would still run after the wait, because the post-await check below only
 * suppresses the *response*, and a suppressed response is not a prevented effect.
 */
export type PluginConfirmSurface = (request: PluginConfirmRequest, signal: AbortSignal) => boolean | Promise<boolean>;

export interface PluginBridgeMethodRegistration {
  handler: PluginBridgeMethodHandler;
  /** Opt in to atomic binary input; still capped by the bridge's 32 MiB ceiling. */
  inputBytesLimit?: number;
  /** Drain an already-posted local snapshot on reload. Never valid for a mutating/nonbinary method. */
  retainOnReload?: boolean;
  /** Refused for a viewer who can only read the machine. Absent means every viewer may call it. */
  requiresWrite?: boolean;
  /**
   * The class of effect this method has. Absent means `"read"` for a method registered by a plugin's
   * own bridge, and is **refused** for a `plugin.data.*` method, which must say. See
   * {@link PluginEffectClass}.
   */
  effect?: PluginEffectClass;
  /** Host custody observer from confirmation through handler settlement. Revocation permanently aborts the
   * prompt, even if access later returns. The observer is disposed on every call outcome. */
  observeConfirmation?: (identity: PluginBridgeIdentity, revoke: () => void) => () => void;
  /**
   * Validate and normalise `params` **before** any confirmation is raised, and hand the result to
   * both the confirmation and the handler in place of what the frame sent.
   *
   * A dispatch step rather than a handler's first line, for two reasons. A call the host would refuse
   * anyway is refused without a dialog, so nobody is asked to approve something that cannot happen.
   * And the value a person is shown is **the same value** the handler then acts on: a handler that
   * re-read `params` after the answer could act on a different reading of the frame's string than
   * the one that was confirmed.
   *
   * Throw a {@link PluginBridgeRefusal} to refuse with its host-written sentence; anything else
   * thrown is refused with {@link PLUGIN_BRIDGE_GENERIC_FAILURE}.
   */
  prepare?: (params: unknown, identity: PluginBridgeIdentity) => unknown;
}

/**
 * A refusal whose message the host wrote, and which may therefore cross to the frame verbatim.
 *
 * Everything else a handler or a `prepare` step throws is collapsed to
 * {@link PLUGIN_BRIDGE_GENERIC_FAILURE}, because an arbitrary error's text may carry a path or a
 * token. A sentence that is a host constant carries neither, and a plugin author needs to be told
 * *which* rule a call broke to fix it. Only throw one with a constant message.
 */
export class PluginBridgeRefusal extends Error {}

/** One call the iframe side sends down the transferred port. */
export interface PluginBridgeCallRequest {
  type: "cadre-plugin-bridge.call";
  /** Transferred separately from the bounded JSON metadata. Requires explicit method opt-in. */
  bytes?: ArrayBuffer;
  /** Single-use: a repeat is refused rather than re-dispatched. See {@link PluginBridgeSession}. */
  nonce: string;
  /** `Date.now()` at the moment the iframe sent this, checked against {@link PLUGIN_BRIDGE_REQUEST_TTL_MS}. */
  ts: number;
  pluginId: string;
  contributionId: string;
  instanceId: string;
  machineId?: string;
  sessionId?: string;
  workspacePath?: string;
  contextId?: string;
  method: string;
  params?: unknown;
}

interface PluginBridgeCallOutcomeBase {
  nonce: string;
  pluginId: string;
  contributionId: string;
  instanceId: string;
  machineId?: string;
  sessionId?: string;
  workspacePath?: string;
  contextId?: string;
}

export interface PluginBridgeCallResult extends PluginBridgeCallOutcomeBase {
  type: "cadre-plugin-bridge.result";
  result: unknown;
  /**
   * Buffers to **move** rather than copy when this outcome is posted, and never part of the message
   * itself -- {@link postPluginBridgeOutcome} strips the key before it posts.
   *
   * Present only for a {@link PluginBridgeBinaryResult}. A structured clone of a 20 MiB image is
   * 20 MiB of this page's heap spent for nothing: the host has no further use for the buffer the
   * instant it hands it over, which is exactly what a transfer says.
   */
  transfer?: readonly ArrayBuffer[];
}

export interface PluginBridgeCallError extends PluginBridgeCallOutcomeBase {
  type: "cadre-plugin-bridge.error";
  message: string;
}

/** The handshake the host sends after each of the iframe's `load` events, carrying `port2`. */
export interface PluginBridgeInit {
  /** Resolved host UI language, separate from the frame identity and its permissions. */
  locale?: string;
  /**
   * The resolved design tokens, so a frame can style itself with the host's real palette instead of
   * a copy of it. Read off the host document at frame-creation time (`pluginTokens.ts`); re-sent on
   * a theme change with {@link PLUGIN_BRIDGE_TOKENS_MESSAGE}, because a theme switch does not
   * restyle a running frame and nothing re-opens it.
   */
  tokens?: PluginFrameTokens;
  /**
   * A `panelView`'s opaque view input, as the plugin last asked for it with
   * `cadre-plugin-bridge.open` (spec §3.1). Present only when the tab has one.
   *
   * **Beside the identity, not part of it.** Nothing the bridge checks reads this field: calls are
   * matched against `pluginId` … `contextId` below, and a frame cannot use its input to claim a
   * different machine, folder or chat. It is the plugin's own string, round-tripped unread.
   */
  input?: string;
  type: "cadre-plugin-bridge.init";
  pluginId: string;
  contributionId: string;
  instanceId: string;
  machineId?: string;
  sessionId?: string;
  workspacePath?: string;
  contextId?: string;
}

/**
 * Host → frame: the design tokens have changed, and the frame should re-style itself.
 *
 * A separate message rather than a second `init`, because `init` is the grant: it is posted once per
 * frame alongside the transferred `port2`, and a frame that received a second one would have to
 * decide which of two ports it was being handed. This carries no capability at all -- it is the same
 * read `init` already carried -- so it is posted on the port the frame already holds.
 *
 * The message is `cadre-plugin-bridge.tokens`, symmetric with the document/loaded pair the loader
 * speaks and with the locale message below. Its payload is {@link PluginBridgeTokens}.
 */
export const PLUGIN_BRIDGE_TOKENS_MESSAGE = "cadre-plugin-bridge.tokens";

export interface PluginBridgeTokens {
  type: typeof PLUGIN_BRIDGE_TOKENS_MESSAGE;
  /** The whole resolved set, re-read at the moment of the change. */
  tokens: PluginFrameTokens;
}

/**
 * Host → frame: the host UI language changed, and the frame should re-render its own strings.
 *
 * The locale used to be a single field on `init` with nothing that ever pushed a change, so the
 * frame's own doc comment said "reopen the pane after changing the host language"
 * (`plugins/frame-runtime/index.ts`). This is that message. As with {@link PLUGIN_BRIDGE_TOKENS_MESSAGE}
 * the frame still translates from its own bundled catalogs -- this carries a BCP 47 tag, never
 * strings, for the same reason `PluginSettingField.labels` is data rather than code.
 */
export const PLUGIN_BRIDGE_LOCALE_MESSAGE = "cadre-plugin-bridge.locale.changed";

export interface PluginBridgeLocale {
  type: typeof PLUGIN_BRIDGE_LOCALE_MESSAGE;
  /** BCP 47, the same value `init` carries. */
  locale: string;
}

/**
 * One chunk of bulk bytes on its way *in* from the frame, with its `ArrayBuffer` **transferred**
 * rather than copied.
 */
export interface PluginBridgeBlobFrame {
  type: "cadre-plugin-bridge.blob";
  nonce: string;
  ts: number;
  pluginId: string;
  contributionId: string;
  instanceId: string;
  machineId?: string;
  sessionId?: string;
  workspacePath?: string;
  contextId?: string;
  /** Correlates this frame with the others of its blob, and with the call that consumes them. */
  blobId: string;
  seq: number;
  final: boolean;
  /** Transferred, so a 20 MiB import costs one move rather than a structured-clone copy. */
  chunk: ArrayBuffer;
}

/**
 * What the host says back per accepted blob frame: how much it now holds, and whether the blob is
 * complete.
 *
 * Acknowledged **per frame** rather than only at `final`, because the frame side has to know when
 * to stop: an unacknowledged sender either pushes its whole file into a buffer that may already
 * have refused it (spending the memory twice), or waits on a single ack at the end and cannot tell
 * a slow host from a refusal. The `received` total is also the only way the frame side can detect
 * that host and frame disagree about what arrived.
 */
export interface PluginBridgeBlobAck extends PluginBridgeCallOutcomeBase {
  type: "cadre-plugin-bridge.blob.ack";
  blobId: string;
  seq: number;
  received: number;
  complete: boolean;
}

/**
 * Caps one message's serialised size -- the **whole envelope**, not just `params`, so a megabyte
 * cannot be smuggled past the bound by putting it in `method` or `nonce` instead; and a handler's
 * result is measured against the same number before it is posted back. A generic transport bound,
 * not a domain one -- Phase C's own methods may draw it tighter; this is the floor every call is
 * measured against regardless of which method it names.
 */
export const PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES = 64 * 1024;

/**
 * What a refused confirmation becomes on the wire.
 *
 * Deliberately its own constant rather than collapsed into {@link PLUGIN_BRIDGE_GENERIC_FAILURE}:
 * the frame is told only that its call did not produce an answer, as with every other refusal, but a
 * test and a log can tell "the person said no" from "the host could not complete this" — and those
 * are the two outcomes a plugin author most needs to distinguish while building against the API.
 */
export const PLUGIN_BRIDGE_CONFIRM_DENIED = "this call needs a confirmation in CADRE's own interface";

/**
 * The namespace a host-owned data method lives in.
 *
 * A method under this prefix is answered by the host from its own state or forwarded to a daemon on
 * the identity's connection — never by the plugin's own service, which is what an unregistered
 * method otherwise reaches (`forwardingRegistration`). Keeping the family named is what lets the
 * dispatch refuse an unclassified member rather than default it: see `pluginDataEffect`.
 */
export const PLUGIN_DATA_PREFIX = "plugin.data.";

/**
 * The namespace the bridge's own **host-owned** methods live in, reserved for the same reason
 * {@link PLUGIN_DATA_PREFIX} is and with a sharper consequence.
 *
 * A name under this prefix belongs to the host: `cadre-plugin-bridge.open` is answered by whichever
 * arm serves it, and by **nothing a plugin registered**. The reservation is what makes that true
 * even when no arm answers — the alternative is `forwardingRegistration`, which routes an
 * unregistered call to the *calling plugin's own* `service`. For a data method that is merely
 * wrong; here it would let a package answer a request to open a host surface on the host's behalf.
 *
 * `cadre-plugin-bridge.end` — the pagehide fence — already lives under this prefix and is checked
 * before either arm, so the namespace is not new. This is the first name in it that is *dispatchable*
 * rather than a fence, which is why the reservation has to be explicit.
 */
export const PLUGIN_BRIDGE_PREFIX = "cadre-plugin-bridge.";

/**
 * What a data-family call by a plugin that declared no `data:*` permission becomes (#1113).
 *
 * **A refusal that names the declaration, and it is actionable in a way the others are not.** The
 * envelope checks already name their reason (`"identity mismatch"`, `"request expired"`), so this is
 * not the only self-explaining refusal here — but it is the only one that tells a plugin author
 * something they can *change*. Every other reason is about the host's state, the caller's timing or
 * the caller's framing; this one is about the package's own manifest, which is the one thing the
 * person reading it controls. It can be specific for the same reason: it carries nothing the frame
 * did not send, where the refusals that go through {@link PLUGIN_BRIDGE_GENERIC_FAILURE} are opaque
 * because a handler's text could carry a token or a path. The frame is sandboxed and the install
 * screen is a surface its author cannot see, so the sentence here is the only place the missing
 * declaration can be named at the moment it matters.
 */
export const PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED =
  "this plugin declares no data permission: add one of \"data:sessions\" or \"data:git\" to its manifest to use plugin.data.*";

/**
 * The effect class of every `plugin.data.*` method this build knows, and **the whole of them**.
 *
 * A table rather than a field on each registration, because the class is a property of the *method*
 * and not of who happened to register it: the data family is host-owned and its members are the same
 * whichever plugin calls one. That is also what makes the refusal below total — a name that is not
 * here is a name this build does not answer, so there is no path by which a plugin reaches an
 * unclassified method and has it default to a read.
 *
 * Every member today is `"read"`. The family deliberately offers no method whose *purpose* is to
 * send data anywhere, and none that types into a session or writes to the machine — those need the
 * gesture, and the first of them (`sendInput`) is gated where it is performed.
 */
export const PLUGIN_DATA_EFFECTS: Readonly<Record<string, PluginEffectClass>> = {
  "plugin.data.machine": "read",
  "plugin.data.sessions.list": "read",
  "plugin.data.sessions.summary": "read",
  "plugin.data.sessions.events": "read",
  "plugin.data.sessions.plan": "read",
  "plugin.data.sessions.loop": "read",
  "plugin.data.sessions.rounds": "read",
  "plugin.data.sessions.subagents": "read",
  "plugin.data.presence": "read",
  "plugin.data.vcs.status": "read",
  "plugin.data.vcs.summary": "read",
  "plugin.data.vcs.diff": "read",
  "plugin.data.vcs.remote": "read",
};

/** The declared class of a data method, or `undefined` when this build does not know the name. */
export function pluginDataEffect(method: string): PluginEffectClass | undefined {
  return Object.prototype.hasOwnProperty.call(PLUGIN_DATA_EFFECTS, method) ? PLUGIN_DATA_EFFECTS[method] : undefined;
}

/** How long a request may sit between being timestamped and being handled before it is stale. */
export const PLUGIN_BRIDGE_REQUEST_TTL_MS = 30_000;

/**
 * How far *ahead* of this host's clock a timestamp may sit and still be honoured. Without this a
 * request stamped in the year 3000 would never age out: `now - ts` stays negative, so the TTL
 * check alone can never expire it and the nonce guarding it would have to be remembered forever.
 */
export const PLUGIN_BRIDGE_MAX_CLOCK_SKEW_MS = 5_000;

/**
 * The hard ceiling on nonces held for the live window. It is a **fail-closed** bound: at the cap
 * the bridge refuses further calls until entries age out, rather than evicting a nonce that is
 * still inside its validity window -- evicting one is precisely the outcome a replay attacker
 * would churn calls to force. Reaching it takes >4096 *accepted* calls inside
 * {@link PLUGIN_BRIDGE_REQUEST_TTL_MS}, orders of magnitude past any real editor's rate.
 */
export const PLUGIN_BRIDGE_MAX_LIVE_NONCES = 4096;

/**
 * The one string every handler-derived failure reports. A handler's own message may carry a
 * provider token, a filesystem path or a stack frame, and this crosses into a sandboxed iframe --
 * so nothing about *why* the call failed is forwarded, not even whether it threw at all rather
 * than returning something the bridge could not post.
 */
export const PLUGIN_BRIDGE_GENERIC_FAILURE = "the plugin bridge could not complete this request";

/**
 * The most one blob frame may carry.
 *
 * The same 256 KiB `ASSET_TRANSFER_CHUNK_BYTES` uses on the network side, deliberately: the host
 * re-emits these bytes as binary frames of exactly that size, so a frame-side chunk of any other
 * size would only be re-split here. It is also the bound that keeps the staging buffer's growth
 * observable -- one refusable step per 256 KiB, rather than one 20 MiB decision.
 */
export const PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES = 256 * 1024;

/**
 * The most one staged blob may total.
 *
 * A **generic transport floor**, the same kind of number {@link PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES}
 * is: a domain method may draw it tighter and Asset Studio's `upload` does (`ASSET_MAX_IMAGE_BYTES`
 * is 20 MiB, checked again by `AssetStudioTransfers.upload` before a byte reaches the wire). This
 * is what the bridge itself refuses to hold regardless of which method the bytes were staged for,
 * and it is stated in this file rather than imported from the plugin's own schema because a generic
 * bound that moves when one plugin's ceiling moves is not a generic bound.
 */
export const PLUGIN_BRIDGE_MAX_BLOB_BYTES = 32 * 1024 * 1024;

/**
 * How many blobs one frame may have staged at once.
 *
 * Two rather than one, because a user who picks a second file while the first is still uploading
 * has done nothing wrong; and two rather than many, because each is worth up to
 * {@link PLUGIN_BRIDGE_MAX_BLOB_BYTES} of this page's heap. Fail-closed at the cap: the frame that
 * would open a third blob is refused, and nothing already staged is evicted to make room -- the
 * same reasoning {@link PLUGIN_BRIDGE_MAX_LIVE_NONCES} states about nonces.
 */
export const PLUGIN_BRIDGE_MAX_STAGED_BLOBS = 2;

/**
 * How long a staged blob is held with no frame and no call consuming it.
 *
 * Longer than {@link PLUGIN_BRIDGE_REQUEST_TTL_MS} on purpose, and matching the daemon's own
 * `ASSET_STUDIO_TRANSFER_TTL_MS`: a request's TTL bounds one message's flight, while this bounds a
 * *user's* pause between picking a file and confirming the import. Pruned lazily, on the next frame
 * or call that looks at the map -- there is no timer, because a session with nothing staged should
 * cost nothing and a session that is gone must not be woken up to tidy itself.
 */
export const PLUGIN_BRIDGE_BLOB_TTL_MS = 60_000;

/**
 * The tag on a handler result that carries bytes. A string nothing else in this file uses, so a
 * plain JSON result whose shape happens to resemble one cannot be mistaken for it.
 */
export const PLUGIN_BRIDGE_BINARY_RESULT = "cadre-plugin-bridge.binary-result";

/**
 * What a handler returns when its answer is a file rather than a value: the bytes, and the small
 * JSON that describes them.
 */
export interface PluginBridgeBinaryResult {
  readonly type: typeof PLUGIN_BRIDGE_BINARY_RESULT;
  readonly bytes: Uint8Array;
  readonly metadata: Readonly<Record<string, unknown>>;
}

/**
 * What the **frame** receives for one: the metadata's fields, and `bytes` as a transferred
 * `ArrayBuffer` it owns outright.
 */
export interface PluginBridgeBinaryPayload {
  readonly bytes: ArrayBuffer;
  readonly [key: string]: unknown;
}

/** Build a {@link PluginBridgeBinaryResult}. Neither bound is checked here -- see `handle`. */
export function pluginBridgeBinaryResult(
  bytes: Uint8Array,
  metadata: Readonly<Record<string, unknown>> = {},
): PluginBridgeBinaryResult {
  return { type: PLUGIN_BRIDGE_BINARY_RESULT, bytes, metadata };
}

/**
 * Is this handler result a binary one?
 *
 * `bytes` must be a real `Uint8Array` and `metadata` a plain, non-array object: a duck-typed value
 * with a `byteLength` could report a length it does not have, and the bound below is only worth
 * anything if what is measured is what is copied.
 */
export function isPluginBridgeBinaryResult(value: unknown): value is PluginBridgeBinaryResult {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === PLUGIN_BRIDGE_BINARY_RESULT
    && v.bytes instanceof Uint8Array
    && typeof v.metadata === "object" && v.metadata !== null && !Array.isArray(v.metadata)
  );
}

/**
 * Validate one {@link PluginBridgeBinaryResult} and turn it into what is posted, or `undefined` if
 * it fails any bound -- in which case the caller refuses the whole call.
 */
function binaryResultPayload(result: PluginBridgeBinaryResult): PluginBridgeBinaryPayload | undefined {
  if (Object.prototype.hasOwnProperty.call(result.metadata, "bytes")) return undefined;
  const metadataBytes = jsonByteLength(result.metadata);
  if (metadataBytes === undefined || metadataBytes > PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) return undefined;
  const length = result.bytes.byteLength;
  if (length === 0 || length > PLUGIN_BRIDGE_MAX_BLOB_BYTES) return undefined;
  const copy = new Uint8Array(length);
  copy.set(result.bytes);
  return { ...result.metadata, bytes: copy.buffer };
}

/**
 * Post one outcome down the port, moving whatever it asked to have moved.
 *
 * The one place `transfer` is honoured, and the one place it is stripped: it is a host-side
 * instruction about *how* to post, not a field of the message, and a frame that received it would
 * see a detached buffer listed twice.
 */
export function postPluginBridgeOutcome(
  port: Pick<MessagePort, "postMessage">,
  outcome: PluginBridgeCallResult | PluginBridgeCallError | PluginBridgeBlobAck,
): void {
  if (outcome.type === "cadre-plugin-bridge.result" && outcome.transfer !== undefined) {
    const { transfer, ...message } = outcome;
    port.postMessage(message, [...transfer]);
    return;
  }
  port.postMessage(outcome);
}

/** Refusals a blob frame can get that a call cannot. Fixed strings, like every other refusal here. */
export const PLUGIN_BRIDGE_BLOB_CHUNK_TOO_LARGE = "blob chunk too large";
export const PLUGIN_BRIDGE_BLOB_TOO_LARGE = "blob too large";
export const PLUGIN_BRIDGE_BLOB_MALFORMED = "blob frame out of order";
export const PLUGIN_BRIDGE_BLOB_TOO_MANY = "too many blobs staged";

const textEncoder = new TextEncoder();

/**
 * The fields both message kinds carry, and the only ones {@link PluginBridgeSession.guard} reads.
 *
 * A structural type rather than a base interface the two extend, because it exists to *narrow* what
 * the shared checks can see: a guard handed a whole `PluginBridgeCallRequest` could branch on
 * `method`, and one handed a whole blob frame could branch on `seq` -- and a shared check that
 * behaves differently per kind is not a shared check.
 */
interface PluginBridgeEnvelope {
  nonce: string;
  ts: number;
  pluginId: string;
  contributionId: string;
  instanceId: string;
  machineId?: string;
  sessionId?: string;
  workspacePath?: string;
  contextId?: string;
}

/** One blob mid-arrival. See `PluginBridgeSession`'s `blobs`. */
interface StagedBlob {
  chunks: Uint8Array[];
  received: number;
  nextSeq: number;
  /** The frame marked `final` has arrived, so this may be consumed and may take no more. */
  complete: boolean;
  expiresAt: number;
}

/**
 * One allocation, one pass -- the same shape `assetStudioTransfers.ts`'s `joinExactly` uses and for
 * the same reason: a 20 MiB import reassembled by per-chunk concatenation copies its way through
 * hundreds of megabytes and holds two of itself at the last step.
 */
function joinBlob(blob: StagedBlob): Uint8Array {
  const bytes = new Uint8Array(blob.received);
  let offset = 0;
  for (const chunk of blob.chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Serialised byte length, or `undefined` for anything JSON cannot represent -- a cycle, a `BigInt`,
 * a bare function. JSON length is a proxy for the structured clone that actually crosses the port,
 * not an exact count of it; it is the same proxy on both directions of the bridge, and an
 * unmeasurable value is refused rather than waved through.
 */
function jsonByteLength(value: unknown): number | undefined {
  try {
    const json = JSON.stringify(value ?? null);
    if (typeof json !== "string") return undefined;
    return textEncoder.encode(json).length;
  } catch {
    return undefined;
  }
}

function isCallRequest(raw: unknown): raw is PluginBridgeCallRequest {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return (
    r.type === "cadre-plugin-bridge.call"
    && typeof r.nonce === "string" && r.nonce.length > 0
    && typeof r.ts === "number"
    && typeof r.pluginId === "string" && r.pluginId.length > 0
    && typeof r.contributionId === "string" && r.contributionId.length > 0
    && typeof r.instanceId === "string" && r.instanceId.length > 0
    // `machineId` is optional (an `app` frame has none); `validPluginScope` holds the chain rule.
    && (r.machineId === undefined || typeof r.machineId === "string")
    && validPluginScope(r)
    && typeof r.method === "string" && r.method.length > 0
  );
}

/**
 * The blob frame's shape check. Every identity field, `nonce` and `ts` exactly as a call's, plus
 * the three that are its own -- and `chunk` must be a real `ArrayBuffer`, not a typed-array view or
 * a duck-typed object with a `byteLength`: a view could alias a buffer far larger than the length
 * it reports, and the whole point of the bound below is that what is measured is what is held.
 */
function isBlobFrame(raw: unknown): raw is PluginBridgeBlobFrame {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  return (
    r.type === "cadre-plugin-bridge.blob"
    && typeof r.nonce === "string" && r.nonce.length > 0
    && typeof r.ts === "number"
    && typeof r.pluginId === "string" && r.pluginId.length > 0
    && typeof r.contributionId === "string" && r.contributionId.length > 0
    && typeof r.instanceId === "string" && r.instanceId.length > 0
    // `machineId` is optional (an `app` frame has none); `validPluginScope` holds the chain rule.
    && (r.machineId === undefined || typeof r.machineId === "string")
    && validPluginScope(r)
    && typeof r.blobId === "string" && r.blobId.length > 0
    && typeof r.seq === "number" && Number.isInteger(r.seq) && r.seq >= 0
    && typeof r.final === "boolean"
    && r.chunk instanceof ArrayBuffer
  );
}

// Keyed by pluginId, contributionId and method together, so two plugins (or two contributions of
// one plugin) may each register a "generate" method with no collision. A NUL (`\u0000`) cannot
// appear in any of the three fields -- they are all bounded, printable protocol strings -- so this
// is a total, injective encoding rather than a delimiter that could be spoofed by a crafted id.
const methodRegistry = new Map<string, PluginBridgeMethodRegistration>();

function methodKey(pluginId: string, contributionId: string, method: string): string {
  return `${pluginId}\u0000${contributionId}\u0000${method}`;
}

/**
 * Register a handler for one (plugin, contribution, method) triple. The built-in plugins' bridges
 * install theirs here -- most at boot from `plugins/hostInstall.ts`, the desktop pet's from its
 * widget layer.
 *
 * A registration always wins over the service forward below: a call whose method is registered
 * runs the handler, and a call whose method is not is forwarded only when the plugin declares a
 * service -- otherwise it is refused with "no handler registered", never answered by a
 * placeholder that pretends to succeed.
 */
export function registerPluginBridgeMethod(
  pluginId: string,
  contributionId: string,
  method: string,
  registration: PluginBridgeMethodRegistration,
): () => void {
  const key = methodKey(pluginId, contributionId, method);
  methodRegistry.set(key, registration);
  return () => {
    if (methodRegistry.get(key) === registration) methodRegistry.delete(key);
  };
}

/**
 * {@link registerPluginBridgeMethod} for a method that needs a machine: the handler receives a
 * {@link PluginMachineBridgeIdentity}, and a call from a frame with no machine anchor (an `app`
 * frame) is refused here, before the handler, with the same shape any other refusal takes.
 */
export function registerMachinePluginBridgeMethod(
  pluginId: string,
  contributionId: string,
  method: string,
  registration: Omit<PluginBridgeMethodRegistration, "handler"> & { handler: PluginMachineBridgeMethodHandler },
): () => void {
  return registerPluginBridgeMethod(pluginId, contributionId, method, {
    ...registration,
    handler: (params, identity, context) => {
      if (identity.machineId === undefined) throw new Error(`${method} needs a plugin bound to a machine.`);
      return registration.handler(params, identity as PluginMachineBridgeIdentity, context);
    },
  });
}

function getPluginBridgeMethod(
  pluginId: string,
  contributionId: string,
  method: string,
): PluginBridgeMethodRegistration | undefined {
  return methodRegistry.get(methodKey(pluginId, contributionId, method));
}

/**
 * A plugin with no client code of its own: an unregistered method becomes a `plugin.call` to the
 * machine's daemon, which enforces the manifest's method whitelist. Only for a plugin whose roster
 * entry declares a service; JSON in, JSON out, within the envelope ceiling (spec 2026-09-08 §3.4).
 *
 * Deliberately a *bare* registration. No `inputBytesLimit`, so a request carrying `bytes` is
 * refused by the same check every JSON-only method gets -- binary transfer for third-party
 * services is not on this path. No `requiresWrite`: the write refusal is the daemon's (its
 * authorizer answers `read-only-role`), and the bridge has no manifest-side fact it could gate
 * on without duplicating that decision and risking a different answer. No `retainOnReload`, so a
 * reload revokes it with everything else.
 *
 * `undefined` -- and therefore the usual "no handler registered" refusal -- when the frame has no
 * machine, no roster has been read for its machine, the roster does not list the plugin, the
 * plugin is turned off, or it declares no service. The daemon would refuse a disabled plugin's
 * call itself, but a client that knows the plugin is off should not even ask on its behalf: the
 * pane disposes such a frame's session, and this is the check for the call that races the
 * disposal. A pending roster is refused rather than awaited: a frame that is
 * up before its machine's `machine.plugins.result` has landed retries, exactly as it would for
 * any other refusal, and the bridge holds no promise open on its behalf.
 */
function forwardingRegistration(request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined {
  if (request.machineId === undefined) return undefined;
  const plugin = machinePlugin(request.machineId, request.pluginId);
  if (!plugin?.enabled) return undefined;
  if (!plugin.manifest.contributions.some((contribution) => contribution.kind === "service")) return undefined;
  return {
    handler: (params, identity) => {
      // The guard has already matched `identity.machineId` against the request's, and the
      // request's was a string two lines up; this narrows the type, it does not re-decide.
      if (identity.machineId === undefined) throw new Error(`${request.method} needs a plugin bound to a machine.`);
      return requirePluginHostRuntime().call(identity as PluginMachineBridgeIdentity, request.method, params);
    },
  };
}

/**
 * Resolve `false` the moment `signal` aborts, and never otherwise.
 *
 * The other half of {@link PluginBridgeSession}'s confirm race: a promise that settles only on the
 * abort, so a surface that ignores the signal cannot keep the dispatch open.
 */
function abortSignalFalse(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(false), { once: true });
  });
}

function retainsLocalSnapshot(registration: PluginBridgeMethodRegistration): boolean {
  return registration.retainOnReload === true && !registration.requiresWrite
    && Number.isFinite(registration.inputBytesLimit) && (registration.inputBytesLimit ?? 0) > 0;
}

/** Test hook: drop every registered handler, so one case cannot leak into the next. */
export function resetPluginBridgeMethods(): void {
  methodRegistry.clear();
}

/**
 * One pane's validation and dispatch, independent of how a message actually arrived -- the part
 * that is pure and therefore testable without a real iframe or `MessageChannel`. {@link attachPluginBridge}
 * is the thin DOM glue that feeds it.
 */
export class PluginBridgeSession {
  private disposed = false;
  private reloading = false;
  /**
   * Every accepted nonce, mapped to the instant after which a replay of it could no longer pass
   * the freshness checks anyway. Pruning is by that expiry rather than by insertion count, so a
   * nonce is remembered for its *complete* validity window and no live entry is ever dropped to
   * make room for a newer one.
   */
  private readonly seenNonces = new Map<string, number>();
  /**
   * Bulk bytes this frame has staged and not yet consumed, by `blobId`.
   *
   * Owned by the **session**, which is what makes revocation free: a reload, a disable and a pane
   * close each dispose the session ({@link attachPluginBridge}), and disposing it drops every
   * buffer here -- so a document that is gone leaves no bytes behind, and the document that
   * replaced it starts with nothing staged and cannot consume what its predecessor staged.
   */
  private readonly blobs = new Map<string, StagedBlob>();
  /**
   * What handlers have asked to have undone when this session ends. See
   * {@link PluginBridgeCallContext.registerCleanup}.
   *
   * A `Set` rather than an array so an early unregister is `O(1)` and a double-register of the same
   * function is one entry, which is the honest reading of "undo this one thing".
   */
  private readonly cleanups = new Set<() => void>();
  /**
   * Every confirmation currently open, so this session can cancel them when it ends.
   *
   * A **set**, not a single slot, and the difference is a real defect rather than tidiness: two
   * calls can be awaiting answers at once (a frame dispatching a send while an earlier one is still
   * being read), and one slot would have the second overwrite the first — after which a teardown
   * would cancel only the newer one and leave the older handler to run against an authority that is
   * gone. That is exactly the outcome this exists to prevent.
   *
   * Owned by the session for the same reason {@link blobs} is: the frame being torn down is the
   * commonest way a confirmation ends.
   */
  private readonly confirmAborts = new Set<AbortController>();

  /**
   * @param canWrite Read **live**, on every mutating dispatch. See the module header for why this
   *   is a predicate rather than the boolean it used to be.
   * @param confirm Raises the host's own confirmation for a `"confirm"`-class method and resolves
   *   `true` when a person answered it. Absent means every `"confirm"` method is refused: a host
   *   that cannot draw the gesture must not quietly run the effect.
   */
  constructor(
    private readonly identity: PluginBridgeIdentity,
    private readonly canWrite: () => boolean,
    private readonly now: () => number = Date.now,
    private readonly confirm: PluginConfirmSurface | undefined = undefined,
    /**
     * The host's own data family, consulted between the registry and the service forward.
     *
     * A function rather than a registration because the family is keyed by nothing a plugin owns:
     * it answers for every plugin, so there is no `(pluginId, contributionId, method)` triple to
     * register it under. See `plugins/pluginDataBridge.ts`.
     */
    private readonly dataRegistration: ((request: PluginBridgeCallRequest) => PluginBridgeMethodRegistration | undefined) | undefined = undefined,
    /**
     * The host's own `open` family, consulted **after** the data family and **before** the service
     * forward.
     *
     * A function for {@link dataRegistration}'s reason, and the position is the load-bearing part:
     * the method must answer for every plugin, so an unregistered `cadre-plugin-bridge.open` has to
     * be caught here rather than falling to the forward — which routes a call to the *calling
     * plugin's own* service, and would let a package answer a name the host owns. See
     * `plugins/pluginBridgeOpen.ts`.
     */
    private readonly openRegistration: ((request: PluginBridgeCallRequest) => PluginBridgeMethodRegistration | undefined) | undefined = undefined,
    /**
     * Whether the **calling plugin's manifest** declares a `data:*` permission (#1113), read live at
     * dispatch like `canWrite`.
     *
     * A predicate and not a boolean for `canWrite`'s reason: a roster write can change a manifest's
     * declaration under a frame that is already open, and a value captured when the frame was built
     * would go on answering with the declaration it was built under. Read through the roster rather
     * than passed from the pane, so the answer is the same one `machinePlugin` would give anywhere
     * else — and so this session, which is deliberately manifest-blind (see the module header), needs
     * to know nothing about *how* the host learns it.
     *
     * **Absent is a refusal**, not an admission: a host that cannot answer the question must not
     * answer it "yes" on a plugin's behalf. That is the safe direction and it is why the test is
     * `!== true` at the gate rather than a truthiness check on an optional field.
     */
    private readonly dataPermissions: (() => boolean) | undefined = undefined,
    private readonly panelRegistration: ((request: PluginBridgeCallRequest) => PluginBridgeMethodRegistration | undefined) | undefined = undefined,
  ) {}

  /**
   * Invalidates this instance: every later call is silently ignored rather than answered, and
   * everything registered against it is undone.
   *
   * The cleanups are **taken before any of them runs**, so a cleanup that registers another (or
   * that re-enters this method) cannot make the loop run one twice; and each is wrapped, so one
   * that throws does not strand the rest. `disposed` is set first, which is what makes a
   * registration racing this one run inline rather than joining a set nothing will drain.
   */
  dispose(): void {
    this.disposed = true;
    this.seenNonces.clear();
    this.blobs.clear();
    // The open confirmation is cancelled **before** the cleanups run. A person cannot gesture on
    // behalf of a frame that is gone, so the honest resolution is a refusal -- and this is what
    // stops the handler running at all, rather than running and having its answer discarded.
    this.cancelConfirmations();
    this.runCleanups();
  }

  private cancelConfirmations(): void {
    for (const abort of this.confirmAborts) abort.abort();
    this.confirmAborts.clear();
  }

  /**
   * Raise the host's confirmation for one call and resolve once a person has answered it.
   *
   * `false` -- never a hang -- when there is no surface to draw on, when the session is already
   * disposed, or when the frame goes away while the question is open. A refusal is an ordinary
   * outcome here rather than an error, which is what lets the dispatch treat "no" and "cancelled"
   * alike.
   *
   * The identity on the request is the **bridge's**, so the surface names the plugin the call really
   * came from; `params` rides along for display only and decides nothing.
   */
  private async confirmCall(request: PluginBridgeCallRequest, params: unknown, effect: "confirm" | "gesture", custody?: AbortSignal): Promise<boolean> {
    if (this.confirm === undefined || this.disposed || this.reloading) return false;
    const abort = new AbortController();
    this.confirmAborts.add(abort);
    const revoke = () => abort.abort();
    custody?.addEventListener("abort", revoke, { once: true });
    try {
      if (custody?.aborted) return false;
      /*
        **Raced against the abort, not merely handed it.** The signal is offered to the surface so a
        well-behaved one can close its dialog, but the bridge does not *depend* on the surface
        noticing: a host component that unmounted without settling, or a surface written by somebody
        who did not read this contract, would otherwise park the dispatch for ever. The race is what
        makes "the frame is gone" and "the answer is no" the same fact at this layer, which is the
        only reading under which the rule cannot be walked around by ignoring a signal.
      */
      const granted = await Promise.race([
        Promise.resolve(this.confirm({
          nonce: randomPluginToken(),
          pluginId: this.identity.pluginId,
          contributionId: this.identity.contributionId,
          instanceId: this.identity.instanceId,
          machineId: this.identity.machineId,
          sessionId: this.identity.sessionId,
          method: request.method,
          params,
          effect,
        }, abort.signal)).catch(() => false),
        abortSignalFalse(abort.signal),
      ]);
      // A permission is granted by a person, not by a truthy value: anything but an explicit `true`
      // -- `undefined` from a surface that forgot to return, a stray string -- is a refusal.
      return granted === true && !abort.signal.aborted;
    } catch {
      // A surface that threw cannot have asked anybody, so the answer is no.
      return false;
    } finally {
      custody?.removeEventListener("abort", revoke);
      this.confirmAborts.delete(abort);
    }
  }

  /** Revoke every ordinary capability immediately; only opted-in complete local snapshots can drain. */
  beginReloadDrain(): boolean {
    if (this.disposed) return false;
    const prefix = methodKey(this.identity.pluginId, this.identity.contributionId, "");
    if (![...methodRegistry].some(([key, registration]) => key.startsWith(prefix) && retainsLocalSnapshot(registration))) return false;
    this.reloading = true;
    this.blobs.clear();
    this.cancelConfirmations();
    this.runCleanups();
    return true;
  }

  /** A terminal pagehide message shares the SAVE queue, so accepting it proves prior delivery. */
  acceptDocumentEnd(raw: unknown): boolean {
    if (this.disposed || !isCallRequest(raw) || raw.method !== "cadre-plugin-bridge.end" || raw.bytes !== undefined) return false;
    const size = jsonByteLength(raw);
    return size !== undefined && size <= PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES && !this.guard(raw);
  }

  private runCleanups(): void {
    const pending = [...this.cleanups];
    this.cleanups.clear();
    for (const cleanup of pending) {
      try {
        cleanup();
      } catch {
        // A cleanup is somebody else's `revokeObjectURL`; there is nothing to report and nowhere to
        // report it. Swallowed so the next one still runs.
      }
    }
  }

  /** How many cleanups this session is holding. For tests and teardown assertions, not the UI. */
  get cleanupCount(): number {
    return this.cleanups.size;
  }

  /** How many bytes this session is holding on the frame's behalf. Zero on every clean exit. */
  get stagedBytes(): number {
    let total = 0;
    for (const blob of this.blobs.values()) total += blob.received;
    return total;
  }

  /**
   * Validate and dispatch one call. `undefined` means "say nothing back" -- reserved for a shape
   * so malformed it cannot be attributed to any (plugin, contribution, instance) at all, so there
   * is no identity to address a reply to. Every refusal that *can* be attributed still gets a
   * `PluginBridgeCallError`, so the iframe side is never left awaiting a promise that will not
   * settle.
   */
  async handle(raw: unknown): Promise<PluginBridgeCallResult | PluginBridgeCallError | undefined> {
    if (this.disposed) return undefined;
    if (!isCallRequest(raw)) return undefined;
    const request = raw;

    // The whole envelope, not `params` alone: every field on the wire is attacker-chosen, so a
    // bound that only covered `params` would be walked around by a 10 MB `method` name.
    const requestBytes = jsonByteLength({ ...request, bytes: undefined });
    if (requestBytes === undefined || requestBytes > PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) {
      return this.boundedReject(request, requestBytes === undefined ? "request could not be measured" : "request too large");
    }
    const refusal = this.guard(request);
    if (refusal) return refusal;

    /*
      **The declared-permission gate on the data family (#1113), and it sits here — once, on the
      family, ahead of the lookup.**

      `this.dataPermissions` answers for the *calling* plugin, read live from the host's own roster
      exactly as `canWrite` is, so a manifest re-read from disk takes effect on the next call rather
      than on the next frame. A plugin declaring no `data:*` permission is refused every
      `plugin.data.*` method, which is the one case where the install screen's list was not merely
      incomplete but wrong: a plugin showing no data chip read every session and every checkout its
      scope reached.

      **Before the lookup, and that placement is the rule rather than a convenience.** The permission
      is a property of the *caller*, so the answer must not depend on which arm happens to be
      registered or on whether the host wired a family at all. After the lookup there would be two
      ways to get it wrong: a plugin's own registration would be a quieter route to the same data
      (the registry is consulted first), and a host that serves no family would refuse with "no
      handler registered" — a message about the host's wiring for a fact about the caller's manifest.
      One check on the method the frame named covers every arm and cannot be reasoned past.

      What it deliberately does **not** do is check *which* `data:*` was declared: a plugin
      declaring only `data:git` still reaches `plugin.data.sessions.*`. Enforcing that is the
      deferral the owner took (§5.3), and narrowing it here would be enforcement by the back door
      under a rule that is about the empty case. The residual is stated in the PR and in
      `docs/known-limitations.md`.

      **The refusal names the missing declaration**, and it can be specific for the same reason every
      other refusal here cannot: it carries nothing the frame did not send. It is also the one reason
      on this path a plugin author can *act* on — the others describe the host's state or the
      caller's framing, where this describes the package's own manifest. See
      {@link PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED}.
    */
    if (request.method.startsWith(PLUGIN_DATA_PREFIX) && this.dataPermissions?.() !== true) {
      return this.reject(request, PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED);
    }

    /*
      Four arms, in this order, and the order is load-bearing.

      The registry first, so a plugin's own handler always wins -- which is what lets a bundled
      plugin supersede a data method while the family is young. Then the host's own data family,
      which is what makes `plugin.data.*` answerable for a third-party package with no client code:
      the family is host-owned and has no plugin id to register under, so it lives here rather than
      in the registry. Then the host's own open family, which is host-owned for the same reason and
      must sit **before the forward** for a sharper one: the forward routes a call to the *calling
      plugin's own* service, so a name the host owns that reached it would be a plugin answering on
      the host's behalf. Then the service forward, which is the only arm a plugin can reach on its
      own behalf and is therefore last -- and which is **skipped entirely** for a reserved
      `cadre-plugin-bridge.*` name ({@link PLUGIN_BRIDGE_PREFIX}), so that namespace cannot be
      reached even by a build that wired no arm.

      None of the arms answering and the refusal names the method, which is not a leak: the frame
      chose the string. Note the identity handed to the handler below is `this.identity`, the one the
      guard matched the request against -- never the request's own fields.
    */
    const registration = this.panelRegistration?.(request)
      ?? getPluginBridgeMethod(request.pluginId, request.contributionId, request.method)
      ?? this.dataRegistration?.(request)
      ?? this.openRegistration?.(request)
      /*
        **A reserved name is never forwarded**, which is a property of the lookup rather than a check
        after it: `forwardingRegistration` is not consulted at all for `cadre-plugin-bridge.*`. That
        namespace is the host's, so a name in it that no arm answered is a host missing a wiring —
        never a plugin's own method — and the forward would hand it to the *calling plugin's own*
        service, letting a package answer a request to open a host surface. Refusing here is what
        makes the namespace mean something on a build that wired no arm, the way `plugin.data.*` is
        protected by the effect-class check below.

        `cadre-plugin-bridge.end` never reaches this: the router consumes it as a fence first.
      */
      ?? (request.method.startsWith(PLUGIN_BRIDGE_PREFIX) ? undefined : forwardingRegistration(request));
    if (!registration) return this.reject(request, `no handler registered for "${request.method}"`);
    if (this.reloading && (!retainsLocalSnapshot(registration) || request.bytes === undefined)) return undefined;
    if (request.bytes !== undefined && (!(request.bytes instanceof ArrayBuffer)
      || !registration.inputBytesLimit || request.bytes.byteLength === 0
      || request.bytes.byteLength > Math.min(registration.inputBytesLimit, PLUGIN_BRIDGE_MAX_BLOB_BYTES))) {
      return this.reject(request, "binary input is not permitted or exceeds the method limit");
    }
    /*
      Read here, at dispatch, and read once -- so the gate and the handler cannot disagree. This is
      the live authorization: `canWrite` reaches through `plugins/hostRuntime.ts` into the current
      presence roster, so an `observer` is refused even if this tab was opened as a collaborator,
      and a collaborator is served even if this tab was restored from a layout written before any
      role was known.
    */
    let canWrite = !this.reloading && this.canWrite();
    if (registration.requiresWrite && !canWrite) return this.reject(request, "this machine is read-only for you");
    /*
      The delegation rule's gate (D4), and it sits here for the same reason `canWrite` does: it is
      read once, at dispatch, from state the frame cannot reach, so the gate and the handler cannot
      disagree about what was permitted.

      A method whose class the host cannot name is **refused**, not defaulted. That is stricter than
      the plugin-registered methods, which are host-written code and may reasonably default to
      `"read"`; a `plugin.data.*` method is a third-party surface, and the one place an unclassified
      default would hand a plugin an ungestured effect.

      A `"confirm"` method does not run its handler here. `this.confirm` renders the host's own
      confirmation and resolves once a person answers it -- so a refusal is an ordinary outcome, and
      what the frame observes is the same generic failure any refused call produces.
    */
    /*
      **The stricter of the two wins, and the registration comes first.** A registered handler is the
      one that is actually about to run, so a handler that declares `effect: "confirm"` is confirmed
      even when the method name is a data-family one that would otherwise be a read — otherwise the
      registry arm's whole purpose (a bundled plugin superseding a family member) would come with a
      quiet downgrade of that member's gate. Reading the table second means a registration can only
      ever make a method *more* gated, never less.
    */
    const effect = registration.effect ?? pluginDataEffect(request.method);
    if (effect === undefined && request.method.startsWith(PLUGIN_DATA_PREFIX)) {
      return this.reject(request, `no effect class is declared for "${request.method}"`);
    }
    /*
      The registration's own validation, ahead of the gate — see
      `PluginBridgeMethodRegistration.prepare`. What it returns replaces the frame's `params` for the
      confirmation **and** the handler, so the two cannot disagree about what was asked.
    */
    let params = request.params;
    if (registration.prepare !== undefined) {
      try {
        params = registration.prepare(request.params, this.identity);
      } catch (error) {
        return this.reject(request, error instanceof PluginBridgeRefusal ? error.message : PLUGIN_BRIDGE_GENERIC_FAILURE);
      }
    }
    const custody = new AbortController();
    let stopObserving: (() => void) | undefined;
    try {
      let confirmed = false;
      if (effect === "confirm" || effect === "gesture") {
        stopObserving = registration.observeConfirmation?.(this.identity, () => custody.abort());
        const granted = await this.confirmCall(request, params, effect, custody.signal);
        if (!granted) return this.reject(request, PLUGIN_BRIDGE_CONFIRM_DENIED);
        confirmed = true;
        /*
          Re-read the authorization **after** the wait, which the gate above could not do because it
          runs synchronously before the handler. A person can walk away from a dialog while the
          machine's role changes underneath it, and the earlier read is exactly the one that goes
          stale -- the same argument `canWrite`'s own doc comment makes for reading live.
        */
        canWrite = !this.reloading && this.canWrite();
        if (registration.requiresWrite && !canWrite) return this.reject(request, "this machine is read-only for you");
      }
      /*
        **The gap between the answer and the handler, closed.** `confirmCall` deletes its abort
        controller in its `finally`, which runs a microtask before the awaiting continuation resumes
        here — so a frame disposed in that window would be past {@link dispose}'s sweep and would still
        reach the handler. A confirmation that outlived its authority must not run its effect, so this
        re-reads the two facts `dispose` sets rather than relying on having been cancelled.
      */
      if (confirmed && (this.disposed || this.reloading)) return undefined;
      if (custody.signal.aborted) return this.reject(request, PLUGIN_BRIDGE_CONFIRM_DENIED);

      let result: unknown;
      try {
        result = await registration.handler(params, this.identity, {
          canWrite,
          bytes: request.bytes === undefined ? undefined : new Uint8Array(request.bytes),
          takeBlob: (blobId) => this.takeBlob(blobId),
          registerCleanup: (cleanup) => this.registerCleanup(cleanup),
        });
      } catch (error) {
        // Never the error's own text, and never `String(err)`: a rejection may carry a provider
        // token, a filesystem path or a stack frame, and this crosses into a sandboxed iframe's
        // postMessage payload -- exactly the boundary provider secrets must not cross. The one
        // exception is a `PluginBridgeRefusal`, whose message is a host constant by contract.
        return this.reject(request, error instanceof PluginBridgeRefusal ? error.message : PLUGIN_BRIDGE_GENERIC_FAILURE);
      }

      // Disposed mid-flight (the pane closed, or the frame reloaded onto a fresh session): the
      // authority this call was answered under is gone, so the answer goes nowhere.
      if (this.disposed || this.reloading) return undefined;
      if (custody.signal.aborted) return this.reject(request, PLUGIN_BRIDGE_CONFIRM_DENIED);

      const outcome: PluginBridgeCallResult = {
        type: "cadre-plugin-bridge.result",
        nonce: request.nonce,
        pluginId: request.pluginId,
        contributionId: request.contributionId,
        instanceId: request.instanceId,
        machineId: request.machineId,
        sessionId: request.sessionId,
        workspacePath: request.workspacePath,
        contextId: request.contextId,
        result: undefined,
      };

      // The binary answer, held to its own two bounds -- see `binaryResultPayload`. A failure here is
      // the same generic refusal an over-size JSON result gets, for the same reason: the frame learns
      // that its call did not produce an answer, and nothing about why.
      if (isPluginBridgeBinaryResult(result)) {
        const payload = binaryResultPayload(result);
        if (payload === undefined) return this.reject(request, PLUGIN_BRIDGE_GENERIC_FAILURE);
        return { ...outcome, result: payload, transfer: [payload.bytes] };
      }

      // A result is measured before it is posted for the same reason a request is: a handler that
      // returns a whole asset library, or a cyclic object the port cannot carry, must fail as a
      // refusal rather than as an unbounded frame or a thrown `postMessage`. The failure is the same
      // generic string as a thrown handler, so the iframe cannot tell the two apart and learns
      // nothing about the host's state from which one it got.
      const resultBytes = jsonByteLength(result);
      if (resultBytes === undefined || resultBytes > PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) {
        return this.reject(request, PLUGIN_BRIDGE_GENERIC_FAILURE);
      }

      return { ...outcome, result };
    } finally { stopObserving?.(); }
  }

  /**
   * Validate and stage one blob frame.
   */
  handleBlob(raw: unknown): PluginBridgeBlobAck | PluginBridgeCallError | undefined {
    if (this.disposed || this.reloading) return undefined;
    if (!isBlobFrame(raw)) return undefined;
    const frame = raw;

    // The metadata only. `chunk` is an `ArrayBuffer`, which `JSON.stringify` renders as `{}` -- so
    // measuring the envelope would report ~200 bytes for a 256 KiB frame and prove nothing. The
    // bytes have their own bound, applied below; this one still has to hold, because `blobId` and
    // `nonce` are attacker-chosen strings of unbounded length.
    const metadataBytes = jsonByteLength({ ...frame, chunk: undefined });
    if (metadataBytes === undefined || metadataBytes > PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) {
      return this.boundedReject(frame, metadataBytes === undefined ? "request could not be measured" : "request too large");
    }
    const refusal = this.guard(frame);
    if (refusal) return refusal;

    if (frame.chunk.byteLength === 0 || frame.chunk.byteLength > PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES) {
      return this.reject(frame, PLUGIN_BRIDGE_BLOB_CHUNK_TOO_LARGE);
    }

    this.pruneBlobs();
    let blob = this.blobs.get(frame.blobId);
    if (!blob) {
      // A new blob, so the two bounds that are about *holding* rather than about this frame: how
      // many at once, and the first frame having to be `seq` 0. Fail-closed at the count cap --
      // nothing staged is evicted to make room. See PLUGIN_BRIDGE_MAX_STAGED_BLOBS.
      if (frame.seq !== 0) return this.reject(frame, PLUGIN_BRIDGE_BLOB_MALFORMED);
      if (this.blobs.size >= PLUGIN_BRIDGE_MAX_STAGED_BLOBS) return this.reject(frame, PLUGIN_BRIDGE_BLOB_TOO_MANY);
      blob = { chunks: [], received: 0, nextSeq: 0, complete: false, expiresAt: 0 };
      this.blobs.set(frame.blobId, blob);
    }
    /*
      Contiguous from zero, nothing after `final`, and the running total inside the bound -- the same
      three rules `assetStudioTransfers.ts` holds the network stream to, and for the same reason: a
      torn stream must fail rather than be assembled into a file that is short by one chunk. Any of
      them discards the whole blob, because a buffer that has already accepted a frame it should not
      have is not a buffer whose earlier frames can be trusted either.
    */
    if (blob.complete || frame.seq !== blob.nextSeq) {
      this.blobs.delete(frame.blobId);
      return this.reject(frame, PLUGIN_BRIDGE_BLOB_MALFORMED);
    }
    if (blob.received + frame.chunk.byteLength > PLUGIN_BRIDGE_MAX_BLOB_BYTES) {
      this.blobs.delete(frame.blobId);
      return this.reject(frame, PLUGIN_BRIDGE_BLOB_TOO_LARGE);
    }

    blob.chunks.push(new Uint8Array(frame.chunk));
    blob.received += frame.chunk.byteLength;
    blob.nextSeq += 1;
    blob.complete = frame.final;
    blob.expiresAt = this.now() + PLUGIN_BRIDGE_BLOB_TTL_MS;

    return {
      type: "cadre-plugin-bridge.blob.ack",
      nonce: frame.nonce,
      pluginId: frame.pluginId,
      contributionId: frame.contributionId,
      instanceId: frame.instanceId,
      machineId: frame.machineId,
      sessionId: frame.sessionId,
      workspacePath: frame.workspacePath,
      contextId: frame.contextId,
      blobId: frame.blobId,
      seq: frame.seq,
      received: blob.received,
      complete: blob.complete,
    };
  }

  /**
   * Every check both message kinds share, in the order a cheap one should precede an expensive one.
   *
   * One function rather than two copies, because these are the checks that keep a forged, stale or
   * replayed frame out -- and two copies of them is two chances for the blob path to drift into
   * being the lax one. The two entry points measure their different envelopes before reaching
   * this function; see {@link handleBlob} for why a blob's bytes are measured separately.
   */
  private guard(envelope: PluginBridgeEnvelope): PluginBridgeCallError | undefined {
    /*
      Exact identity match. A dedicated `MessageChannel` already means no *other* iframe can reach
      this port, but the script running inside *this* iframe still writes these fields itself --
      and dispatch below trusts them to pick a handler and a permission, so a forged value (this
      pane's own script claiming a different session, say) is refused rather than routed.
    */
    if (
      envelope.pluginId !== this.identity.pluginId
      || envelope.contributionId !== this.identity.contributionId
      || envelope.instanceId !== this.identity.instanceId
      || envelope.machineId !== this.identity.machineId
      || !samePluginScope(envelope, this.identity)
    ) {
      return this.reject(envelope, "identity mismatch");
    }

    /*
      A timestamp must be a *finite* number before either comparison against it means anything:
      `NaN` makes every `>` false, so an unchecked `NaN` sails through both the expiry and the skew
      test, and `Infinity` is a permanent free pass in one direction or the other. Both bounds are
      then two-sided -- too old is stale, too far ahead can never become stale.
    */
    const now = this.now();
    if (!Number.isFinite(envelope.ts)) return this.reject(envelope, "request timestamp is not a finite number");
    if (envelope.ts - now > PLUGIN_BRIDGE_MAX_CLOCK_SKEW_MS) {
      return this.reject(envelope, "request timestamp is in the future");
    }
    if (now - envelope.ts > PLUGIN_BRIDGE_REQUEST_TTL_MS) return this.reject(envelope, "request expired");

    if (this.seenNonces.has(envelope.nonce)) return this.reject(envelope, "replayed request");

    // Recorded only once every check above has passed, so a request refused on shape, identity,
    // size or expiry costs nothing against the bound -- only one that reaches dispatch consumes a
    // slot, and a flood of malformed frames cannot push a legitimate nonce out of the window.
    if (!this.recordNonce(envelope.nonce, now, envelope.ts)) {
      return this.reject(envelope, "too many requests in flight");
    }
    return undefined;
  }

  /** A refusal addressed to whatever the envelope claimed. Never carries a reason it was given. */
  private reject(envelope: PluginBridgeEnvelope, message: string): PluginBridgeCallError {
    return {
      type: "cadre-plugin-bridge.error",
      nonce: envelope.nonce,
      pluginId: envelope.pluginId,
      contributionId: envelope.contributionId,
      instanceId: envelope.instanceId,
      machineId: envelope.machineId,
      sessionId: envelope.sessionId,
      workspacePath: envelope.workspacePath,
      contextId: envelope.contextId,
      message,
    };
  }

  /**
   * Answer an oversized request only when the answer itself fits the bridge ceiling.
   *
   * Bulk in `params`, `method` or `blobId` is not echoed, so those requests still receive a useful
   * refusal. An identity field or nonce must be echoed for correlation; if that makes the refusal
   * oversized too, dropping it avoids turning one hostile request into an oversized response.
   */
  private boundedReject(envelope: PluginBridgeEnvelope, message: string): PluginBridgeCallError | undefined {
    const refusal = this.reject(envelope, message);
    const bytes = jsonByteLength(refusal);
    return bytes !== undefined && bytes <= PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES ? refusal : undefined;
  }

  /**
   * See {@link PluginBridgeCallContext.registerCleanup} for the contract this implements.
   */
  private registerCleanup(cleanup: () => void): () => void {
    if (this.disposed) {
      try {
        cleanup();
      } catch {
        // As in `dispose`: nothing to report, and the caller is about to be discarded anyway.
      }
      return () => {};
    }
    this.cleanups.add(cleanup);
    return () => {
      this.cleanups.delete(cleanup);
    };
  }

  /** See {@link PluginBridgeCallContext.takeBlob}: complete blobs only, once each. */
  private takeBlob(blobId: string): Uint8Array | undefined {
    this.pruneBlobs();
    const blob = this.blobs.get(blobId);
    if (!blob?.complete) return undefined;
    this.blobs.delete(blobId);
    return joinBlob(blob);
  }

  /** Drop whatever has sat unfinished past its TTL. Lazy on purpose -- see PLUGIN_BRIDGE_BLOB_TTL_MS. */
  private pruneBlobs(): void {
    const now = this.now();
    for (const [blobId, blob] of [...this.blobs]) {
      if (blob.expiresAt <= now) this.blobs.delete(blobId);
    }
  }

  /** `false` when the live window is full -- the caller must refuse rather than evict. */
  private recordNonce(nonce: string, now: number, ts: number): boolean {
    if (this.seenNonces.size >= PLUGIN_BRIDGE_MAX_LIVE_NONCES) {
      for (const [seen, expiresAt] of this.seenNonces) {
        if (expiresAt <= now) this.seenNonces.delete(seen);
      }
      if (this.seenNonces.size >= PLUGIN_BRIDGE_MAX_LIVE_NONCES) return false;
    }
    // `max(now, ts)` so a timestamp inside the tolerated skew still buys a full window: the last
    // instant a replay of this exact request could pass the checks above is `ts + TTL`.
    this.seenNonces.set(nonce, Math.max(now, ts) + PLUGIN_BRIDGE_REQUEST_TTL_MS);
    return true;
  }
}

export interface PluginBridgeHost {
  dispose(): void;
  pushPanelAction?(id: string): void;
  /**
   * Push the live frame the design tokens as they stand **now**, if it has a channel.
   *
   * Called by the pane when the theme changes, which is the one thing a running frame cannot notice
   * for itself: `applyTheme` rewrites custom properties on the host document, and a frame is an
   * opaque origin that sees none of them. A no-op before the grant and after a revoke, since there
   * is no port to post on -- `dispose` is not a failure mode to report, it is a frame that is not
   * there.
   */
  pushTokens(): void;
  /**
   * Push the live frame the host UI language as it stands now, if it has a channel. See
   * {@link PluginBridgeHost.pushTokens} for the no-op cases, which are the same.
   */
  pushLocale(): void;
}

/** Minimum and maximum host-enforced height for an HTML `panelSection` iframe (#1103). */
export const PLUGIN_SECTION_MIN_HEIGHT_PX = 64;
export const PLUGIN_SECTION_MAX_HEIGHT_PX = 600;

/** Clamp a reported HTML section height into the host's safe display range. */
export function clampPluginSectionHeight(height: number): number {
  return Math.min(PLUGIN_SECTION_MAX_HEIGHT_PX, Math.max(PLUGIN_SECTION_MIN_HEIGHT_PX, Math.ceil(height)));
}

export interface PluginBridgeHostOptions {
  isCurrent?: () => boolean;
  /** Only a panel-section host offers native presentation; other placements refuse it. */
  onPanelRender?: (document: PluginPanelDocumentMsg | undefined) => void;
  /** Only a panel-section host accepts iframe height reports; other placements refuse them (#1103). */
  onPanelResize?: (height: number | undefined) => void;
  /**
   * Told once, after a second `load` has revoked the channel and the frame's dataset reads
   * `"revoked"`. The bridge itself never grants the new document anything -- it cannot tell a
   * hostile self-navigation from the reload a `srcdoc` iframe performs whenever the DOM re-parents
   * it, which VS Code's gridview does on every group collapse and layout toggle. The *owner* of the
   * iframe can tell them apart well enough to act: it may discard this element and build a fresh
   * one, which is guaranteed to load the trusted document. See `PluginFrameController`.
   */
  onRevoked?: () => void;
  /** Missing terminal fence: show recovery guidance while continuing to accept queued snapshots. */
  onReloadBlocked?: () => void;
  /**
   * The package's frame document, when the iframe's own `srcdoc` is the **loader**
   * (`plugins/frameLoader.ts`) rather than the plugin's document. On the first `load` the bridge
   * posts this to the loader as a `document` message and grants the channel only once the loader
   * answers `loaded` without an error -- the plugin's entry has run and its `message` listener
   * exists by then, so the `init` that follows is the same `init` a frame sees today. Absent, the
   * first `load` is the plugin's document itself and the channel is granted at once.
   */
  document?: string;
  /**
   * Told once when the loader did not run the document -- it reported an error, or said nothing
   * within {@link PLUGIN_BRIDGE_LOADED_TIMEOUT_MS} -- with a fixed sentence for the pane to show.
   * Nothing was granted: the frame has no port and never will.
   */
  onBlocked?: (reason: string) => void;
  /** The view input to hand the frame in its `init`. See {@link PluginBridgeInit.input}. */
  input?: string;
}

/** A warning deadline, never evidence of a drained queue and never a reason to discard it. */
const PLUGIN_BRIDGE_RELOAD_WARNING_MS = 2000;

/**
 * How long the host waits for the loader's `loaded` after posting the document. Generous: the
 * loader runs every module script of a document that may be a megabyte of upstream client, and a
 * slow machine is not an attack. Past it the frame is blocked, never granted late.
 */
export const PLUGIN_BRIDGE_LOADED_TIMEOUT_MS = 10_000;

/**
 * The two sentences {@link PluginBridgeHostOptions.onBlocked} can say. Fixed, and the loader's own
 * error text is never forwarded, for the reason {@link PLUGIN_BRIDGE_GENERIC_FAILURE} gives: that
 * text is the plugin's, and a message crossing out of a sandboxed frame is not shown to the reader
 * as if it were the host's.
 */
export const PLUGIN_BRIDGE_DOCUMENT_FAILED = "the plugin's document failed to load";
export const PLUGIN_BRIDGE_DOCUMENT_TIMED_OUT = "the plugin's document did not load in time";

/**
 * Wire one {@link PluginBridgeSession} to one iframe: build the `MessageChannel` after its first
 * controlled document loads, transfer `port2` in exactly one `postMessage`, and route every
 * message that arrives on the `port1` this host kept through validation and dispatch.
 */
export function attachPluginBridge(
  iframe: HTMLIFrameElement,
  identity: PluginBridgeIdentity,
  canWrite: () => boolean,
  options: PluginBridgeHostOptions = {},
  /**
   * Raise the host's own confirmation for an `effect: "confirm"` method. Absent refuses every such
   * method, which is the safe direction: a host that cannot draw the gesture must not run the effect.
   */
  confirm?: PluginConfirmSurface,
  /** The host's own `plugin.data.*` family. Absent refuses every member of it by name. */
  dataRegistration?: (request: PluginBridgeCallRequest) => PluginBridgeMethodRegistration | undefined,
  /**
   * The host's own `open` family. Absent refuses every member of it by name — which is the safe
   * direction, but note the *unsafe* one it guards against: with no arm here an unregistered
   * `cadre-plugin-bridge.open` would fall through to the service forward and reach the calling
   * plugin's own service. See `plugins/pluginBridgeOpen.ts`.
   */
  openRegistration?: (request: PluginBridgeCallRequest) => PluginBridgeMethodRegistration | undefined,
  /**
   * Whether the calling plugin's manifest declares a `data:*` permission (#1113). Absent refuses the
   * whole family, on {@link PluginBridgeSession}'s rule that a host which cannot answer the question
   * must not answer it "yes".
   */
  dataPermissions?: () => boolean,
): PluginBridgeHost {
  let session: PluginBridgeSession | undefined;
  let port: MessagePort | undefined;
  let disposed = false;
  let admittedDocument = false;
  let revoked = false;
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  /** Undoes the wait for the loader's `loaded`: the window listener and its deadline. */
  let cancelLoadedWait: (() => void) | undefined;
  /** Undoes the window listener for loader auto-height messages on an HTML panel section. */
  let cancelHeightListen: (() => void) | undefined;

  const closeChannel = (): void => {
    // Native content is the channel's: once the frame can no longer answer its actions, the host must
    // stop drawing them, whichever way the channel ended (an `end` fence, revocation, disposal).
    if (session !== undefined) {
      options.onPanelRender?.(undefined);
      options.onPanelResize?.(undefined);
    }
    clearTimeout(reloadTimer);
    reloadTimer = undefined;
    cancelLoadedWait?.();
    cancelLoadedWait = undefined;
    cancelHeightListen?.();
    cancelHeightListen = undefined;
    session?.dispose();
    session = undefined;
    if (port) {
      port.onmessage = null;
      port.close();
      port = undefined;
    }
  };
  const finishReload = () => { closeChannel(); if (!disposed) options.onRevoked?.(); };

  iframe.dataset.cadrePluginDocument = "loading";
  const onLoad = (): void => {
    if (disposed) return;
    if (admittedDocument) {
      iframe.dataset.cadrePluginDocument = "revoked";
      if (!revoked) {
        revoked = true;
        // A posted MessagePort event can still be queued when DOM reparenting loads the iframe.
        // Drain only explicitly local binary snapshots, with no replies or fresh document grant.
        // Only its terminal pagehide message proves the queue drained. A timer cannot: layout
        // may block this task until a timer expires before the first port event can dispatch.
        if (session?.beginReloadDrain()) reloadTimer = setTimeout(() => {
          reloadTimer = undefined;
          if (!disposed) options.onReloadBlocked?.();
        }, PLUGIN_BRIDGE_RELOAD_WARNING_MS);
        else finishReload();
      }
      return;
    }
    closeChannel();
    admittedDocument = true;
    const contentWindow = iframe.contentWindow;
    if (!contentWindow) return;
    if (options.document === undefined) {
      grantChannel(contentWindow);
      return;
    }
    /*
      The loader is what just loaded, not the plugin's document. Hand it the document and grant
      nothing until it says the document ran: a port posted now would arrive before the plugin's
      entry has registered its listener, and be lost. `event.source` is the frame's own window --
      the same filter the loader applies to us -- so a sibling frame cannot answer for it, and the
      `loaded` is consumed once: a second, or one after a later `load` revoked the frame, is nobody's.
    */
    let settled = false;
    const onLoaded = (event: MessageEvent): void => {
      if (event.source !== contentWindow) return;
      const data = event.data as { type?: unknown; error?: unknown } | null;
      if (typeof data !== "object" || data === null || data.type !== PLUGIN_FRAME_LOADED_MESSAGE) return;
      cancelLoadedWait?.();
      cancelLoadedWait = undefined;
      if (settled || disposed) return;
      settled = true;
      if (typeof data.error === "string") {
        options.onBlocked?.(PLUGIN_BRIDGE_DOCUMENT_FAILED);
        return;
      }
      grantChannel(contentWindow);
    };
    const loadedTimer = setTimeout(() => {
      cancelLoadedWait?.();
      cancelLoadedWait = undefined;
      if (settled || disposed) return;
      settled = true;
      options.onBlocked?.(PLUGIN_BRIDGE_DOCUMENT_TIMED_OUT);
    }, PLUGIN_BRIDGE_LOADED_TIMEOUT_MS);
    cancelLoadedWait = () => {
      window.removeEventListener("message", onLoaded);
      clearTimeout(loadedTimer);
    };
    window.addEventListener("message", onLoaded);
    // The document is the package's own bytes, read from its machine; the loader checks it before
    // running anything (`planDocument`). `"*"` for the reason `init` below gives.
    contentWindow.postMessage({
      type: PLUGIN_FRAME_DOCUMENT_MESSAGE,
      html: options.document,
      ...(options.onPanelResize === undefined ? {} : { autoHeight: true }),
    }, "*");
  };

  /** The channel and the `init` that carries its port -- the grant, made exactly once per frame. */
  const grantChannel = (contentWindow: Window): void => {
    const channel = new MessageChannel();
    // Captured in locals as well as in the mutable slots: a handler still awaiting when a later
    // `load` swaps both must answer on -- and be checked against -- the pair it began under, and
    // must not post at all once that pair is no longer the live one.
    const panelRegistration = options.onPanelRender === undefined && options.onPanelResize === undefined
      ? undefined
      : (request: PluginBridgeCallRequest): PluginBridgeMethodRegistration | undefined => {
        if (request.method === PLUGIN_PANEL_RENDER && options.onPanelRender !== undefined) {
          return {
            effect: "read",
            handler: (params) => {
              const document = params === null ? undefined : PluginPanelDocument.parse(params);
              options.onPanelRender!(document);
              return { rendered: document !== undefined };
            },
          };
        }
        if (request.method === PLUGIN_PANEL_RESIZE && options.onPanelResize !== undefined) {
          return {
            effect: "read",
            handler: (params) => {
              const parsed = PluginPanelResize.parse(params);
              const height = clampPluginSectionHeight(parsed.height);
              // Explicit resize takes precedence over automatic loader observations for this frame.
              cancelHeightListen?.();
              cancelHeightListen = undefined;
              options.onPanelResize!(height);
              return { height };
            },
          };
        }
        return undefined;
      };
    const boundSession = new PluginBridgeSession(identity, canWrite, undefined, confirm, dataRegistration, openRegistration, dataPermissions, panelRegistration);
    const boundPort = channel.port1;
    session = boundSession;
    port = boundPort;
    if (options.onPanelResize !== undefined) {
      const onHeight = (event: MessageEvent): void => {
        if (event.source !== contentWindow || disposed || revoked || port !== boundPort) return;
        if (options.isCurrent?.() === false) return;
        const data = event.data as { type?: unknown; height?: unknown } | null;
        if (typeof data !== "object" || data === null || data.type !== PLUGIN_FRAME_HEIGHT_MESSAGE) return;
        if (typeof data.height !== "number" || !Number.isFinite(data.height) || data.height < 0) return;
        options.onPanelResize!(clampPluginSectionHeight(data.height));
      };
      window.addEventListener("message", onHeight);
      cancelHeightListen = () => window.removeEventListener("message", onHeight);
    }
    boundPort.onmessage = (event: MessageEvent) => {
      if (options.isCurrent?.() === false) { closeChannel(); return; }
      /*
        Blob frames are answered **synchronously**, calls asynchronously, and the two are told apart
        by `type` alone. A blob frame carries a transferred `ArrayBuffer` and stages it; answering it
        on a later microtask would mean the frame side either pipelines into a buffer that may have
        already refused it, or stalls for a round trip per 256 KiB.
      */
      const raw: unknown = event.data;
      if (boundSession.acceptDocumentEnd(raw)) {
        // FIFO on this exact port places all earlier snapshots before pagehide. Close now, even
        // when pagehide beats the new document's load, and never accept anything past the fence.
        if (revoked) finishReload();
        else closeChannel();
        return;
      }
      if (typeof raw === "object" && raw !== null && (raw as { type?: unknown }).type === "cadre-plugin-bridge.blob") {
        const ack = boundSession.handleBlob(raw);
        if (ack !== undefined && !revoked && port === boundPort) postPluginBridgeOutcome(boundPort, ack);
        return;
      }
      void boundSession.handle(raw).then((response) => {
        // Posted through the helper rather than directly, so a binary result's buffer is *moved*
        // and its `transfer` key never reaches the frame. See `postPluginBridgeOutcome`.
        if (response !== undefined && !revoked && port === boundPort && options.isCurrent?.() !== false) postPluginBridgeOutcome(boundPort, response);
      });
    };
    boundPort.start();
    const ownerDocument = iframe.ownerDocument;
    const init: PluginBridgeInit = {
      locale: ownerDocument.documentElement.lang || "en",
      tokens: readPluginFrameTokens(ownerDocument.documentElement),
      ...(options.input === undefined ? {} : { input: options.input }),
      type: "cadre-plugin-bridge.init",
      pluginId: identity.pluginId,
      contributionId: identity.contributionId,
      instanceId: identity.instanceId,
      machineId: identity.machineId,
      sessionId: identity.sessionId,
      workspacePath: identity.workspacePath,
      contextId: identity.contextId,
    };
    // `"*"` is the only legal target origin for a sandboxed frame with no `allow-same-origin`: it
    // has no origin of its own to name. That is not a weakened check -- the payload here carries
    // no secret, and the port transferred alongside it is the actual capability; anyone who could
    // intercept this postMessage already shares this page's process.
    contentWindow.postMessage(init, "*", [channel.port2]);
    // Host-observable readiness for layout/screenshot settling. This says only that the document
    // loaded (through the loader, that the plugin's document ran) and received its private port; it
    // grants no authority and reads no opaque-frame DOM.
    iframe.dataset.cadrePluginDocument = "loaded";
  };
  iframe.addEventListener("load", onLoad);

  /**
   * Post one host → frame message on the live port, or do nothing.
   *
   * The guards are the same three the outcome path applies, for the same reason: a revoked channel,
   * a replaced port and a disposed bridge are all "this frame is not the one to tell". `"*"` is the
   * only legal target for an opaque-origin frame -- see {@link grantChannel}.
   */
  const pushToFrame = (message: PluginBridgeTokens | PluginBridgeLocale | { type: typeof PLUGIN_PANEL_ACTION; id: string }): void => {
    if (disposed || revoked || port === undefined) return;
    if (options.isCurrent?.() === false) return;
    port.postMessage(message);
  };

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      iframe.removeEventListener("load", onLoad);
      closeChannel();
    },
    pushTokens() {
      // Re-read at the moment of the change rather than reusing the `init` snapshot: the point of
      // the message is that the document has already been rewritten by the time it is asked for.
      const tokens = readPluginFrameTokens(iframe.ownerDocument.documentElement);
      if (tokens === undefined) return;
      pushToFrame({ type: PLUGIN_BRIDGE_TOKENS_MESSAGE, tokens });
    },
    pushLocale() {
      pushToFrame({ type: PLUGIN_BRIDGE_LOCALE_MESSAGE, locale: iframe.ownerDocument.documentElement.lang || "en" });
    },
    pushPanelAction(id) {
      pushToFrame({ type: PLUGIN_PANEL_ACTION, id });
    },
  };
}

/** A per-pane cryptographically random instance id -- never `Math.random()`, which is not a CSPRNG. */
/** A random hex token for a host that may lack `crypto.randomUUID` (a non-secure WKWebView page). */
export function randomPluginToken(): string {
  return randomPluginInstanceId();
}

export function randomPluginInstanceId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
