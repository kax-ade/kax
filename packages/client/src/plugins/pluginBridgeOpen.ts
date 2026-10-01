/**
 * The `cadre-plugin-bridge.open` family: the host-owned method a plugin asks the host to open a
 * surface with.
 *
 * # Why this is a dispatch fallback and not a registration
 *
 * `pluginBridge.ts`'s registry is keyed on `(pluginId, contributionId, method)`, and a registration
 * is private to the plugin that made it. This method must answer for **every** plugin — including a
 * third-party package with no client code at all — so there is no plugin id to register under. What
 * the bridge gets instead is one more arm in its lookup, the same shape `pluginDataBridge.ts` takes:
 * registered entry, the data family, **this**, then the service forward.
 *
 * # Why the arm is not optional
 *
 * Without it, an unregistered `cadre-plugin-bridge.open` falls to the **service forward**, which
 * routes a call to the calling plugin's own `service` if its manifest declares one. A plugin shipping
 * a service could therefore answer a name the host is supposed to own — a hole, not a mistake in a
 * manifest. Answering the method here for every plugin closes it: the name is the host's whichever
 * package asks, and no plugin can claim it.
 *
 * # What a frame may ask for, and what it may not
 *
 * The request names a **target string** (`commit:<sha>`, `worktree:<path>`) and nothing else. The
 * host decides what that means: the target is opened in the *host's own* Review tab, gated on the
 * calling identity's `sessionId`, and the frame never sees a path, a diff or a file. This is
 * `#1103`'s third primitive — the one the git panel's rows actually need — and it is deliberately
 * narrower than a general "open anything" call.
 *
 * # Reading, not a gesture
 *
 * Opening the session's own Review tab on a diff of that session's own checkout is a **read**: it is
 * the same surface, showing the same data, that the click on a built-in row already opens, and §6's
 * rule covers *typing, writing and sending off the machine* rather than this. So there is no
 * confirmation here — and the spec's own note on the panel-view open makes the same argument for the
 * same reason (`2026-09-30-plugin-panel-and-data-api-design.md`, "Deferred"). A method that opened
 * something *outside* the app would be a different matter and would need the gesture: that is the
 * external-URL case, and it is not this file's.
 */

import {
  VCS_COMMIT_PREFIX,
  VCS_WORKTREE_PREFIX,
} from "../components/git/gitModel.js";
import type { PluginBridgeCallRequest, PluginBridgeMethodRegistration } from "../workbench/pluginBridge.js";

/**
 * The methods this family answers, and the whole family.
 *
 * One member today. Named as a constant rather than spelled at each use so the effect table in
 * `pluginBridge.ts` and the reader below cannot drift — the same reason `pluginDataBridge.ts` names
 * its family.
 */
export const PLUGIN_BRIDGE_OPEN_METHOD = "cadre-plugin-bridge.open";

/** Whether a method name is one this family answers. */
export function isPluginBridgeOpenMethod(method: string): boolean {
  return method === PLUGIN_BRIDGE_OPEN_METHOD;
}

/**
 * What the host does when a frame asks to open something: show `target` in the session's Review tab.
 *
 * Supplied by the boot path, the way {@link PluginDataDeps} is, because the real implementation
 * reaches the workbench and the store and this module must stay importable from a test with neither.
 * A host that was built without one refuses every call (`EMPTY_OPENERS`), which is the safe
 * direction: a missing seam must not be the thing that invents a surface.
 */
export interface PluginOpenDeps {
  /**
   * Open one git diff of `sessionId`'s checkout in that session's Review tab.
   *
   * The same call the built-in git sections make (`components/git/GitSections.tsx`'s
   * `defaultOpenDiff`), so a plugin row and a built-in row land on the same tab showing the same
   * thing rather than on two surfaces that could disagree.
   */
  openReviewDiff(sessionId: string, target: string): Promise<void>;
}

/**
 * The registration for an `open` call, or `undefined` when the method is not this family's.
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
  if (!isPluginBridgeOpenMethod(request.method)) return undefined;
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
      await openReviewDiff(params, identity.sessionId, deps);
      return undefined;
    },
  };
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
