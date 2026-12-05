/**
 * The host-owned confirmation surface for a gated plugin action (D4).
 *
 * # Why this is a module and not a component
 *
 * A gate has to be answered by whoever is *dispatching* the call — the bridge session, deep under
 * `workbench/` — and drawn by whoever owns the host's React tree, which is a component several
 * layers up. This module is the seam between them, and it is deliberately the same shape as
 * `agentTarget.ts`: a single pending request, a listener set, and a promise that a component settles
 * by calling `finish`. That precedent is not a coincidence — it is the same problem (a plugin asks a
 * question that only the host document may draw), solved once already.
 *
 * # What a confirmation must do, and what it must not
 *
 * A plugin-rendered button is **not** a gesture, so the frame cannot draw this, cannot suppress it,
 * and cannot tell whether it was drawn. The surface is handed the *bridge's* identity — never
 * anything the frame supplied — so what it names is the plugin the call really came from, and the
 * `params` it carries are for display only: the host never parses them to decide anything.
 *
 * # One at a time, and a cancelled one is a refusal
 *
 * A second request while one is open is refused rather than queued, for `agentTarget`'s reason: a
 * stacked dialog is a dialog nobody reads, and a queue would let a plugin bury its question behind
 * enough of its own noise to make "cancel everything" the only way through. Cancellation — the pane
 * closing, the frame reloading, the deadline passing — resolves **`false`**, which is the same answer
 * as a person saying no, because in every one of those cases nobody said yes.
 */

import type { PluginConfirmRequest } from "../workbench/pluginBridge.js";

/** One question the host is drawing, and how the dispatcher learns the answer. */
export interface PluginConfirmPending extends PluginConfirmRequest {
  /** The plugin's display name, resolved by the caller that knows the roster. Render this, not the id. */
  readonly pluginName: string;
  /**
   * The effect in one sentence, from a closed template per method class.
   *
   * Built by the caller rather than here, because it needs the machine's and the session's display
   * names and this module holds no store.
   */
  readonly effectLabel: string;
  /** Fixed host-only evidence; never taken from a frame request. */
  readonly vision?: { text: string; images: { label: string; png: string }[] };
  /**
   * Settle the question. Idempotent — a second call is a no-op, which is what makes the nonce
   * single-use.
   *
   * `standing` is the person's second choice: allow, and do not ask again for this plugin in this
   * chat. It implies `granted`, so the surface cannot express a refusal that also grants.
   */
  finish(granted: boolean, standing?: boolean): void;
}

/**
 * Standing consents: "let this plugin act in this chat without asking again".
 *
 * The **second choice** the owner's answer asks for, and the reason the gate is usable rather than
 * merely present. A studio that uploads a sprite every few seconds cannot ask every time — a dialog
 * that appears that often is one somebody learns to dismiss without reading, which is strictly worse
 * than no dialog. Once per `(plugin, chat)` it is a question a person can actually answer.
 *
 * # The key, and why it is not the instance
 *
 * `(pluginId, sessionId)`, deliberately *not* including the instance id. `instanceId` is minted per
 * frame, so keying on it would make the grant lapse on every reload — and the person who chose "for
 * this chat" was not thinking about frame identities. Dropping it means a reload does not re-ask,
 * which is what they asked for; it also means a plugin cannot escape the grant's *scope* by
 * reloading, because the scope is the chat either way.
 *
 * A `sessionId` of `undefined` (an `app`- or machine-level frame) is not grantable: there is no chat
 * to say "this chat" about, so those ask every time and the surface offers only "allow once".
 *
 * # Not persisted, and bounded
 *
 * Memory only, so quitting the app re-arms every gate — the honest reading of "this session". Capped
 * because a long-lived window over many chats would otherwise accumulate an entry per chat it ever
 * saw, and a grant nobody can see the end of is one nobody can revoke.
 */
const standingConsents = new Map<string, true>();

/** How many standing grants to remember before the oldest is dropped. */
export const MAX_STANDING_CONSENTS = 64;

/** A host-generated build quote must be reviewed whole, without generic payload truncation. */
export const VISION_CONFIRM_EFFECT = "plugin.confirm.effectVisionJudge";
export const MESSAGE_COINS_EFFECT = "plugin.confirm.effectMessageCoins";
export const AUTOMATIC_SPENDING_EFFECT = "plugin.confirm.effectAutomaticSpending";
export const TRIPO_CONFIRM_EFFECT = "plugin.confirm.effectTripo";
export const BUILD_CONFIRM_EFFECT = "plugin.confirm.effectBuildPreview";
export const BUILD_QUOTE_LIMIT = 32_768;
export const BUILD_WARNING = "Project scripts run with your access. They can modify files and use the network. This is not sandboxed. The package manager may run lifecycle hooks such as prebuild and postbuild, and scripts may install or download things.";

/** Whether this plugin already holds a standing grant for this chat. */
export function hasStandingConsent(pluginId: string, sessionId: string | undefined): boolean {
  return sessionId !== undefined && standingConsents.has(consentKey(pluginId, sessionId)) === true;
}

/**
 * Record a standing grant. Called by the surface when the person picks the second choice.
 *
 * Idempotent, and the cap evicts the **oldest insertion** rather than refusing the newest: a person
 * granting a fresh consent has just made a decision, and dropping it in favour of one made an hour
 * ago would be the wrong way round.
 */
export function grantStandingConsent(pluginId: string, sessionId: string): void {
  const key = consentKey(pluginId, sessionId);
  if (standingConsents.has(key)) return;
  if (standingConsents.size >= MAX_STANDING_CONSENTS) {
    const oldest = standingConsents.keys().next().value;
    if (oldest !== undefined) standingConsents.delete(oldest);
  }
  standingConsents.set(key, true);
}

function consentKey(pluginId: string, sessionId: string): string {
  // A NUL cannot occur in either half (both are bounded protocol strings), so this is injective
  // rather than a delimiter that a crafted id could forge.
  return `${pluginId}\u0000${sessionId}`;
}

let pending: PluginConfirmPending | undefined;
const listeners = new Set<() => void>();
const emit = (): void => { for (const listener of listeners) listener(); };

/** The open question, if there is one. Read by the host's confirmation component. */
export const pluginConfirmPending = (): PluginConfirmPending | undefined => pending;

/** Subscribe to "the open question changed"; the host's component re-reads on every call. */
export function onPluginConfirm(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * How long a question stays open before it is refused.
 *
 * Long — five minutes — because this is a person stopping to read, and because the alternative is a
 * dialog that vanishes while somebody is looking at the thing it describes. The deadline exists for
 * the one case a person never gets to answer at all: a machine that went away with the dialog on
 * screen, which must not leave the dispatching call parked for ever.
 */
export const PLUGIN_CONFIRM_TIMEOUT_MS = 300_000;

/**
 * Ask the host to confirm one call, and resolve when the person answers.
 *
 * `false` — never a hang — when a question is already open, when the caller is already aborted, or
 * when the deadline passes. Every one of those is "nobody said yes", which is the only safe reading.
 *
 * @param signal Aborted when the frame is torn down or the plugin is disabled on the machine. This
 *   is the cancellation path the design requires: a pending confirmation must not outlive the
 *   authority that raised it, and it must not be answerable into a handler whose frame is gone.
 */
export function confirmPluginAction(
  request: PluginConfirmRequest,
  label: { pluginName: string; effectLabel: string; vision?: PluginConfirmPending["vision"] },
  signal?: AbortSignal,
): Promise<boolean> {
  // A grant the person already gave, and gave about *this* plugin in *this* chat. Read before
  // anything is raised, so a standing consent is not a dialog somebody has to dismiss again.
  //
  // A `"gesture"` call is the exception, in both directions: no standing grant answers it, and its
  // own answer never becomes one (below). What is being decided is a *destination*, and a grant
  // given about one destination says nothing about the next.
  const gesture = request.effect === "gesture";
  if (!gesture && hasStandingConsent(request.pluginId, request.sessionId)) return Promise.resolve(true);
  if (pending !== undefined || signal?.aborted) return Promise.resolve(false);
  if (gesture && gestureCoolingDown(request.pluginId)) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settle: (granted: boolean, standing?: boolean) => void;
    const cancel = (): void => settle(false);
    const timer = setTimeout(cancel, PLUGIN_CONFIRM_TIMEOUT_MS);
    settle = (granted: boolean, standing?: boolean): void => {
      if (pending !== entry) return;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      pending = undefined;
      // A refusal never grants, whatever the second argument says: the two are one decision, and
      // `standing` only ever *extends* a yes.
      if (granted && standing === true && !gesture && request.sessionId !== undefined) {
        grantStandingConsent(request.pluginId, request.sessionId);
      }
      if (gesture && !granted) gestureCooldowns.set(request.pluginId, Date.now() + PLUGIN_GESTURE_COOLDOWN_MS);
      emit();
      resolve(granted);
    };
    const entry: PluginConfirmPending = { ...request, ...label, finish: settle };
    pending = entry;
    signal?.addEventListener("abort", cancel, { once: true });
    emit();
  });
}

/**
 * How long a plugin's `"gesture"` questions are refused, unasked, after one of them was not allowed.
 *
 * A gesture is asked every time and the Settings bypass does not reach it, so without this a frame
 * could raise the dialog again the instant it was dismissed -- for ever, taking focus each time and
 * starving every other plugin's questions. A "no" (or a dismissal, or a timeout) therefore buys the
 * person a quiet spell from *that* plugin. Short, because a mis-click should not cost much: the next
 * real click on a link after it is asked as usual.
 */
export const PLUGIN_GESTURE_COOLDOWN_MS = 10_000;
const gestureCooldowns = new Map<string, number>();

function gestureCoolingDown(pluginId: string): boolean {
  const until = gestureCooldowns.get(pluginId);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  gestureCooldowns.delete(pluginId);
  return false;
}

/** Test hook: drop any open question, refusing it. */
export function resetPluginConfirm(): void {
  pending?.finish(false);
  pending = undefined;
  listeners.clear();
  standingConsents.clear();
  gestureCooldowns.clear();
}

/**
 * The sentence a confirmation shows for a method class, from a **closed** set.
 *
 * Closed on purpose, and it must stay closed: an effect description assembled from the frame's own
 * strings is a description the frame writes, which is the one thing this whole surface exists to
 * prevent. A method with no entry here has no sentence, and the caller treats that as a refusal
 * rather than inventing one — see `pluginConfirmLabelFor`.
 */
export type PluginEffectLabelKey =
  | "plugin.confirm.effectSendInput"
  | "plugin.confirm.effectWriteFile"
  | "plugin.confirm.effectOffMachine"
  | "plugin.confirm.effectOpenUrl"
  | "plugin.confirm.effectArcade";

/** The class a gated method belongs to, and therefore which sentence it gets. */
export function pluginEffectLabelKey(method: string): PluginEffectLabelKey {
  switch (method) {
    case "arcade.commit":
      return "plugin.confirm.effectArcade";
    case "cadre-plugin-bridge.openExternal":
      return "plugin.confirm.effectOpenUrl";
    case "host.sendAgent":
    case "host.sendImage":
    case "scene.improve":
      return "plugin.confirm.effectSendInput";
    case "help.attachment.save":
    case "host.bytes.put":
    case "resource.save":
    case "document.save":
    case "ideas.handover":
      return "plugin.confirm.effectWriteFile";
    default:
      return "plugin.confirm.effectOffMachine";
  }
}
