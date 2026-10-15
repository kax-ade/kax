/**
 * The `cadre-plugin-bridge.open` family: the host-owned methods a plugin asks the host to open a
 * surface with.
 *
 * # Why this is a dispatch fallback and not a registration
 *
 * `pluginBridge.ts`'s registry is keyed on `(pluginId, contributionId, method)`, and a registration
 * is private to the plugin that made it. These methods must answer for **every** plugin — including
 * a third-party package with no client code at all — so there is no plugin id to register under.
 * What the bridge gets instead is one more arm in its lookup, the same shape `pluginDataBridge.ts`
 * takes: registered entry, the data family, **this**, then the service forward.
 *
 * # Why the arm is not optional
 *
 * Without it, an unregistered `cadre-plugin-bridge.open` falls to the **service forward**, which
 * routes a call to the calling plugin's own `service` if its manifest declares one. A plugin shipping
 * a service could therefore answer a name the host is supposed to own — a hole, not a mistake in a
 * manifest. Answering the method here for every plugin closes it: the name is the host's whichever
 * package asks, and no plugin can claim it.
 *
 * # Three things a frame may ask for, and how each is confined
 *
 * - **A git diff in the session's Review tab** — `open` with `{ target }` (`commit:<sha>`,
 *   `worktree:<path>`). Opened in the *host's own* Review tab, gated on the calling identity's
 *   `sessionId`; the frame never sees a path, a diff or a file (#1125).
 * - **One of its own `panelView`s** — `open` with `{ contributionId, input? }`, as spec §3.1 wrote
 *   it. The contribution must be a `panelView` **in the calling plugin's own manifest**, the anchors
 *   come **only from the calling identity** (truncated to the view's scope, never widened — a scope
 *   the identity cannot satisfy is refused rather than answered with a picker), and `input` is
 *   carried **beside** those anchors as opaque payload the host never parses. A plugin-supplied
 *   `title` is ignored: the tab carries the contribution's own title, so a frame cannot label its tab
 *   as something else.
 * - **An external web address** — `openExternal` with `{ url }`. Only an absolute `http:`/`https:`
 *   URL with no credentials, normalised by the URL parser **before** anything is shown, and only
 *   after a person has seen that exact address in the host's own dialog and allowed it (#1103).
 *
 * # Reading, and the one that is a gesture
 *
 * Opening the session's own Review tab, or one of the plugin's own views, is a **read**: it shows
 * data the frame could already reach, in the app, and §6's rule covers *typing, writing and sending
 * off the machine* rather than this. The spec makes the same argument for the panel-view open
 * (`2026-09-30-plugin-panel-and-data-api-design.md`, "Deferred"), so neither asks.
 *
 * Handing an address to the user's browser is the opposite case: it leaves the app, and the risk is
 * entirely *where* it goes. So `openExternal` is the `"gesture"` effect class — confirmed on every
 * call, never answered by a standing "allow for this chat", and not skipped by the user's "let
 * plugins act without asking" setting (`pluginBridge.ts`'s {@link PluginEffectClass}). That is the
 * conservative reading of an owner question the spec leaves open — whether a trusted plugin may skip
 * the dialog — and is stated as such in the PR that added it. The sandbox stays `allow-scripts`:
 * there is no `allow-popups`, and this method is the only way a frame reaches a browser.
 */

import {
  VCS_COMMIT_PREFIX,
  VCS_WORKTREE_PREFIX,
} from "../components/git/gitModel.js";
import {
  PluginBridgeRefusal,
  type PluginBridgeCallRequest,
  type PluginBridgeIdentity,
  type PluginBridgeMethodRegistration,
  type PluginEffectClass,
} from "../workbench/pluginBridge.js";

/**
 * The methods this family answers.
 *
 * Named as constants rather than spelled at each use so the effect table in `pluginBridge.ts`, the
 * confirmation's sentence table (`pluginConfirm.ts`) and the reader below cannot drift — the same
 * reason `pluginDataBridge.ts` names its family.
 */
export const PLUGIN_BRIDGE_OPEN_METHOD = "cadre-plugin-bridge.open";
export const PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD = "cadre-plugin-bridge.openExternal";

/** Whether a method name is one this family answers. */
export function isPluginBridgeOpenMethod(method: string): boolean {
  return method === PLUGIN_BRIDGE_OPEN_METHOD || method === PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD;
}

/**
 * The longest address `openExternal` accepts, before and after normalisation.
 *
 * The same bound a native panel document's `action: { url }` has (`@cadre/protocol/plugin-panel`),
 * so a plugin cannot open through one door what the other refuses.
 */
export const PLUGIN_EXTERNAL_URL_MAX = 4096;

/**
 * The longest `input` a panel view may be opened with.
 *
 * Opaque to the host, but persisted with the tab and posted to the frame on every load, so it is
 * bounded well under the bridge's 64 KiB envelope. A view that needs more is naming something the
 * plugin should look up, not carrying it.
 */
export const PLUGIN_VIEW_INPUT_MAX = 8192;

/** The host's sentences for a refused call. Constants, so they may cross to the frame verbatim. */
export const PLUGIN_OPEN_REFUSED = {
  /** `openExternal` was handed something other than an absolute http(s) address. */
  url: "openExternal opens an absolute http or https address with no user name or password only",
  /** `open` named both a diff target and a view, so which was meant is a guess. */
  ambiguous: "open takes a target or a contributionId, not both",
  /** `open` named a view with no usable id. */
  contribution: "open needs a contributionId naming one of this plugin's panel views",
  /** The view input was not a string, or was too long. */
  input: `a panel view's input must be a string of at most ${PLUGIN_VIEW_INPUT_MAX} characters`,
  /** The id is not a `panelView` of the calling plugin's own manifest. */
  notOwnView: "open can only open a panelView of the calling plugin",
  /** The view's scope needs anchors the calling frame does not have. */
  outOfScope: "this panel view needs a machine, folder or chat that the calling frame is not bound to",
  /** Everything checked out, and the host still did not open a tab — the machine went, say. */
  notOpened: "the panel view could not be opened",
} as const;

/**
 * What the host does when a frame asks to open something.
 *
 * Supplied by the boot path, the way {@link PluginDataDeps} is, because the real implementation
 * reaches the workbench, the store and the platform, and this module must stay importable from a
 * test with none of them. A host that was built without one refuses every call (`EMPTY_OPENERS`),
 * which is the safe direction: a missing seam must not be the thing that invents a surface.
 */
export interface PluginOpenDeps {
  /**
   * Open one git diff of `sessionId`'s checkout in that session's Review tab.
   *
   * The same `reviewTarget`/`openReview` path the Review tab already uses, so a plugin row lands on
   * the tab the session's own edits open in, rather than on a second surface that could disagree.
   */
  openReviewDiff(sessionId: string, target: string): Promise<void>;
  /**
   * Open the calling plugin's own panel view `contributionId` at the calling identity's anchors,
   * with `input` beside them. Throws (a {@link PluginBridgeRefusal}, ideally) when it may not.
   *
   * Handed the bridge's **identity**, never anything the frame named about where it stands: the
   * plugin id and the anchors are the identity's, which is what confines this to the plugin's own
   * surfaces at the frame's own reach.
   */
  openPanelView?(identity: PluginBridgeIdentity, contributionId: string, input: string | undefined): Promise<void>;
  /**
   * Hand an already-validated, already-confirmed `http(s)` address to the user's browser — the
   * platform's `openExternal`, and nothing else.
   */
  openExternal?(url: string): Promise<void>;
}

/**
 * The registration for an `open`-family call, or `undefined` when the method is not this family's.
 *
 * A name this family does **not** answer gets no registration and falls through, which is correct
 * for somebody else's method. A name it *does* answer always gets one — even from a host with no
 * opener wired, whose {@link EMPTY_OPENERS} then throws — because falling through is the hazard: the
 * service forward would route the call to the *calling plugin's own* service, and the frame would
 * see a success for a surface that never appeared.
 *
 * That is defence in depth rather than the only guard. `workbench/pluginBridge.ts` reserves the
 * `cadre-plugin-bridge.` prefix at dispatch, so a host that wired **no arm at all** refuses the name
 * rather than forwarding it — the same rule `plugin.data.` already has.
 */
export function pluginBridgeOpenRegistration(
  request: PluginBridgeCallRequest,
  deps: PluginOpenDeps,
): PluginBridgeMethodRegistration | undefined {
  if (request.method === PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD) return openExternalRegistration(deps);
  if (request.method !== PLUGIN_BRIDGE_OPEN_METHOD) return undefined;
  return {
    /*
      Declared, not inferred. Dispatch reads `registration.effect ?? pluginDataEffect(method)`, and
      `pluginDataEffect` only classifies `plugin.data.*` — so without this line the method would run
      unclassified and the class would be an accident of the name rather than a decision. Stating
      `"read"` here is what makes "this does not need a gesture" a claim someone can review, and it
      survives a future change that widens the prefix rule.
    */
    effect: "read",
    handler: async (params, identity) => {
      const request = (params ?? undefined) as { target?: unknown; contributionId?: unknown; input?: unknown } | undefined;
      const namesView = typeof request === "object" && request !== null && "contributionId" in request;
      if (!namesView) {
        await openReviewDiff(params, identity.sessionId, deps);
        return undefined;
      }
      if ("target" in request) throw new PluginBridgeRefusal(PLUGIN_OPEN_REFUSED.ambiguous);
      await openPanelView(request, identity, deps);
      return undefined;
    },
  };
}

/**
 * `openExternal`'s registration: validate in `prepare`, confirm as a `"gesture"`, then open.
 *
 * **Validation is `prepare`, not the handler's first line**, and the order is the point. A refused
 * scheme is refused without a dialog — nobody is asked to allow a `javascript:` address that was
 * never going to open — and the value the dialog shows is the very object the handler then opens:
 * the URL parser's own serialisation, not the frame's string. That rules out the confusion between
 * what was shown and what was opened, including the parser's own rewriting (a tab or newline
 * stripped out of the middle, an IDN host turned into punycode): what a person reads is already the
 * rewritten form.
 */
function openExternalRegistration(deps: PluginOpenDeps): PluginBridgeMethodRegistration {
  const effect: PluginEffectClass = "gesture";
  return {
    effect,
    prepare: (params) => {
      const url = pluginExternalUrl((params as { url?: unknown } | null | undefined)?.url);
      if (url === undefined) throw new PluginBridgeRefusal(PLUGIN_OPEN_REFUSED.url);
      return { url };
    },
    handler: async (params) => {
      /*
        Re-checked although `prepare` produced it: a handler is a function anyone can call, and the
        one property this method promises must hold even for a caller that skipped the dispatch.
      */
      const url = pluginExternalUrl((params as { url?: unknown } | undefined)?.url);
      if (url === undefined) throw new PluginBridgeRefusal(PLUGIN_OPEN_REFUSED.url);
      if (deps.openExternal === undefined) throw new Error("opening a web address is not wired in this build");
      await deps.openExternal(url);
      return undefined;
    },
  };
}

/**
 * The address `openExternal` would open for `value`, or `undefined` to refuse it.
 *
 * Parsed rather than prefix-matched — the question is what the browser will be handed, and only the
 * parser answers that. Refused: anything not a string; an empty or over-long one; one carrying ASCII
 * whitespace or a control character (the parser would quietly strip or re-encode them, so what a
 * person saw in the frame and what is opened would differ — refusing is simpler than explaining);
 * anything relative; any scheme but `http:`/`https:`; a host-less URL; and an address carrying a user
 * name or password, which is the oldest way to make `https://github.com@evil.example` read as
 * somewhere it is not.
 *
 * The result is `URL.href`, which is ASCII by construction — a non-ASCII host becomes punycode and a
 * non-ASCII path is percent-encoded — so a bidirectional-override or look-alike character cannot
 * reach the dialog in a form that renders as something else.
 */
export function pluginExternalUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > PLUGIN_EXTERNAL_URL_MAX) return undefined;
  // eslint-disable-next-line no-control-regex -- the control characters are exactly what is refused
  if (/[\u0000- \u007f-\u009f]/.test(value)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username !== "" || parsed.password !== "" || parsed.hostname === "") return undefined;
  // The WHATWG parser does not hold a host to DNS's limits, so a frame could hand over a host of
  // thousands of characters -- one no resolver would accept, whose only use is to bury the part of
  // the address a person needs to read. 253 for the name, 63 for a label, as DNS has it.
  if (parsed.hostname.length > 253 || parsed.hostname.split(".").some((label) => label.length > 63)) return undefined;
  const href = parsed.href;
  return href.length > PLUGIN_EXTERNAL_URL_MAX ? undefined : href;
}

/**
 * Validate a panel-view request and hand it to the opener, or throw.
 *
 * Only the shape is checked here — that the id is a non-empty string and the input a bounded one.
 * Whether the id is *this plugin's* `panelView`, and whether the identity can reach its scope, needs
 * the roster, and is the opener's (`components/openPlugin.ts`'s `openPanelViewForFrame`).
 */
async function openPanelView(
  request: { contributionId?: unknown; input?: unknown },
  identity: PluginBridgeIdentity,
  deps: PluginOpenDeps,
): Promise<void> {
  const { contributionId, input } = request;
  if (typeof contributionId !== "string" || contributionId.length === 0) throw new PluginBridgeRefusal(PLUGIN_OPEN_REFUSED.contribution);
  if (input !== undefined && (typeof input !== "string" || input.length > PLUGIN_VIEW_INPUT_MAX)) {
    throw new PluginBridgeRefusal(PLUGIN_OPEN_REFUSED.input);
  }
  if (deps.openPanelView === undefined) throw new Error("opening a panel view is not wired in this build");
  await deps.openPanelView(identity, contributionId, input);
}

/**
 * Validate the target and open it, or throw.
 *
 * **The session check comes first**, before the target is looked at: a frame with no `sessionId` — an
 * `app`-, machine- or project-level one — has no session whose Review tab could be opened, and
 * answering "no session" names the real reason rather than pretending the target was at fault. The
 * Review tab is one per session (`cadre-review:/<sessionId>`), which is what makes this a
 * session-scoped method and not a general one.
 *
 * **The target is confined to the two git prefixes**, rather than passed through for the workbench to
 * interpret. The frame chose the string, so a bare pass-through would let it name a `ReviewScope` arm
 * this method has no business opening — `{kind:"turn"}` and `{kind:"session"}` are scopes of the
 * *transcript*, not git reads, and reaching them through an "open a diff" call would be a wider
 * surface than the one being added. See {@link isGitDiffTarget} for why the prefix is the whole
 * check and the body is the daemon's.
 */
async function openReviewDiff(params: unknown, sessionId: string | undefined, deps: PluginOpenDeps): Promise<void> {
  if (sessionId === undefined) throw new Error(`${PLUGIN_BRIDGE_OPEN_METHOD} needs a session: this frame is not bound to one`);
  const target = (params as { target?: unknown } | undefined)?.target;
  if (typeof target !== "string" || target.length === 0) throw new Error(`${PLUGIN_BRIDGE_OPEN_METHOD} needs a target`);
  if (!isGitDiffTarget(target)) throw new Error(`${PLUGIN_BRIDGE_OPEN_METHOD} opens a git diff target only`);
  await deps.openReviewDiff(sessionId, target);
}

/**
 * Whether `target` names one of the two git diffs, by its **prefix only**.
 *
 * The question here is the *host's*, and it is not the one the daemon answers. The daemon validates
 * a target's **syntax** — a sha's length and hexadecimalness, a path's dashes and `..`
 * (`crates/cadred/src/git_view.rs::parse_target`), and that is the one implementation of that rule;
 * restating it here would be a second opinion, and the second one is the one that drifts
 * (`pluginDataBridge.ts` makes the same argument about the same field).
 *
 * What the daemon cannot check is **which scope the string is about to become**. This method builds
 * a `ReviewScope`, and that type has four arms — `last`, `{turn}`, `{session}` and `{diff}` — of
 * which only the last is a git read. A pass-through would let a plugin reach the transcript scopes
 * through a method that exists for commits and changed files, so the prefix is what confines the
 * call to the surface it was added for.
 *
 * The body is deliberately not examined: `commit:` with a bad sha reaches the daemon and is refused
 * there, which is the same outcome by the path that already handles it.
 */
export function isGitDiffTarget(target: string): boolean {
  return target.startsWith(VCS_COMMIT_PREFIX) || target.startsWith(VCS_WORKTREE_PREFIX);
}
