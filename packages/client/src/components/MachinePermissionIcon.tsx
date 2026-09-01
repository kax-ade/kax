import { Ban, Eye, Keyboard } from "lucide-react";
import type { MachinePermission } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
import type { MachineAccessStatus } from "../store/context.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { cn } from "../lib/utils.js";

/**
 * The glyph and the sentence for each of the three answers.
 *
 * Deliberately **not** `Pencil` for write: `ChatList` already imports it as the *rename*
 * affordance, and one glyph meaning two things in the same window is worse than a slightly less
 * obvious one. `Ban` is already the refusal mark in `PermissionPrompt`, which is the same meaning
 * here rather than a collision.
 *
 * `Record<MachinePermission, …>` rather than a switch, so a fourth permission ever added to the
 * protocol fails to compile here instead of rendering nothing at the three call sites.
 */
const MARKS: Record<MachinePermission, { Icon: typeof Eye; key: MessageKey; ink: string }> = {
  write: { Icon: Keyboard, key: "machine.access.write", ink: "text-muted-foreground" },
  read: { Icon: Eye, key: "machine.access.read", ink: "text-muted-foreground" },
  /*
   * `none` is the loud one, and it is the only one.
   *
   * It carries the destructive ink because it inherited the job of the red `NO ACCESS` badge that
   * used to sit beside it on the chat list's machine row -- dropping that badge for width (design
   * 2026-08-28) would otherwise have made the state most worth noticing the quietest thing on the
   * line. `read` deliberately stays grey: it is a smaller permission, not a fault, and painting it
   * as one would say the machine is broken when it is working exactly as shared.
   *
   * Colour is not the only carrier. The `aria-label` and the `title` below say it in words for
   * every state, so a reader who cannot distinguish the ink loses nothing.
   */
  none: { Icon: Ban, key: "machine.access.none", ink: "text-destructive" },
};

/**
 * **What this caller may do on one machine**, as a single glyph under its name.
 *
 * This exists because the two halves of machine access are invisible from the roster. A machine you
 * can *see* may be one you can only watch, or one you cannot open at all -- the relay resolves that
 * per caller through its role lattice, and until this badge there was nowhere the answer appeared
 * except as a failure after the fact. What it replaces is a red workbench notice saying the machine
 * "has not been shared with you", which read as a system fault rather than as a statement about
 * permissions; that notice is gone.
 *
 * # Where the answer comes from
 *
 * `GET /machines/access`, resolved by the relay through the *same* predicates that gate its own key
 * handout and session list and that the daemon enforces on writes. Nothing here derives it from the
 * role grid: a second opinion computed in the browser would drift from the enforcing one, and a
 * badge that confidently describes access the user does not have is the exact bug this closes.
 *
 * # Absent means unknown, and unknown renders nothing
 *
 * The map is empty until the first fetch lands, and a failed refresh keeps whatever it last knew
 * rather than clearing. So `undefined` genuinely means "not asked yet", and painting `Ban` for it
 * would accuse the relay of a refusal it never made. Nothing is the honest answer -- which is also
 * why every local-context surface renders nothing: there is no relay to ask.
 *
 * # Known staleness
 *
 * An owner editing a machine's grid is announced to that *machine's daemon*, not to the clients of
 * the people it affects. So this refreshes when the org tree does -- reconnect, org events -- and
 * not at the instant the owner clicks. Being a few seconds behind is acceptable for an ambient
 * badge; it is not acceptable for enforcement, and enforcement is not here.
 */
export function MachinePermissionIcon({ machineId, className }: { machineId: string; className?: string }) {
  const t = useT();
  const permission = useMachinePermission(machineId);
  if (permission === undefined) return null;

  const { Icon, key, ink } = MARKS[permission];
  const label = t(key);
  return (
    <span
      /* `role="img"`: an `aria-label` on a bare `span` labels an element whose implicit role is
         `generic`, which assistive tech may ignore entirely -- and with no visible text beside it,
         the label is the *only* thing that says what this glyph means. The liveness dot in
         `MachineSection` is labelled the same way for the same reason. */
      role="img"
      aria-label={label}
      /* `title` as well, because this is icon-only by instruction: a sighted reader who does not
         recognise the glyph otherwise has no way to ask. */
      title={label}
      /* `ink` **after** `className`, unlike every other `cn` call in this file's neighbourhood.
         `cn` is tailwind-merge, so the last text colour wins -- and a caller passing one for layout
         reasons would silently turn the `none` glyph grey, which is the one state whose colour is
         carrying a meaning the row no longer says in words. Callers keep every other class. */
      className={cn("inline-flex shrink-0", className, ink)}
    >
      <Icon className="h-3 w-3" aria-hidden />
    </span>
  );
}

/**
 * The same answer, for a caller that needs to know whether there *is* one.
 *
 * The icon renders `null` when the map has no entry, which is right, but a call site that wraps it
 * in its own second line would then leave an empty row's worth of padding behind -- so the three
 * surfaces ask this first and omit the line entirely. Sharing the lookup rather than duplicating
 * `s.machineAccess.get(...)` at each of them keeps one place that knows where the map lives.
 */
export function useMachinePermission(machineId: string): MachinePermission | undefined {
  return useSessionState((s) => s.machineAccess.get(machineId));
}

/**
 * What the client knows about its standing on one machine -- **three answers, not two**.
 *
 * - `local` -- there is no relay in front of this machine, so there is no answer to wait for and
 *   nothing that could have failed.
 * - `write` / `read` / `none` -- the relay answered, in its own words.
 * - `checking` -- a relay context whose first `GET /machines/access` is still in flight (or has not
 *   started, on a context that has not connected).
 * - `unknown` -- a relay context where the fetch **failed**, or where an answer landed and did not
 *   mention this machine. Two shapes of "we asked and came away with nothing".
 *
 * `checking` and `unknown` are the split this type exists for. They used to be one thing -- an
 * absent map entry -- and that one thing was read as permission to edit, which is how a viewer with
 * `read` on somebody else's machine was handed a Remove button the daemon then refused.
 */
export type MachineWriteAccess = "local" | "write" | "read" | "none" | "checking" | "unknown";

/**
 * Which of those six a machine is in, for this window.
 *
 * # It reads the relay's answer, it does not compute one
 *
 * The relay resolves `write` through `EffectiveRole`/`CanWrite`, the same predicate that gates the
 * daemon's own writes, so the machine's owner and a workspace admin arrive here as `write` because
 * the lattice says they do. That is deliberately *not* re-derived from ownership plus a workspace
 * role: `relay/permissions.ts` states the rule this file obeys --
 *
 * > Note what is *not* here: nothing computes `effective`. The rule -- a denial beats everything,
 * > then the grid and the grant union -- is authorization, it is implemented in the relay's role
 * > lattice, and a second implementation in the browser would disagree the moment either moved.
 *
 * -- and a page that locked its own controls on a rule it invented would be exactly that
 * disagreement, with the lock on it. Nothing below invents a permission: `checking` and `unknown`
 * are facts about the **fetch**, not about the lattice, and neither is ever reported as a grant.
 *
 * # Why the context kind is part of it
 *
 * `machineAccessStatus` is per context and `relayScoped` says whether that context reaches its
 * machines through a relay at all. A local context never asks and never will, so reading its
 * permanent `unasked` as "we could not find out" would lock the machine the user is sitting at on
 * the strength of a request nobody was ever going to make.
 */
export function useMachineAccessState(machineId: string): MachineWriteAccess {
  const relayScoped = useSessionState((s) => s.relayScoped);
  const status = useSessionState((s) => s.machineAccessStatus);
  const permission = useMachinePermission(machineId);
  return machineAccessState(permission, relayScoped, status);
}

/**
 * {@link useMachineAccessState} without the hooks, for a caller that has to ask about **many**
 * machines in one render.
 *
 * The CHATS row's `+` infers its target by scanning every machine under the active project for the
 * first writable one, and a hook cannot be called in a loop. The alternative -- re-deriving "may I
 * write here" at that call site -- is the second opinion `relay/permissions.ts` forbids and the
 * exact shape of bug the `checking`/`unknown` split was introduced to fix, so the rule stays in one
 * function and both the hook and the loop call it.
 *
 * The three arguments are the whole input: the relay's answer for this machine (or its absence),
 * whether the context reaches machines through a relay at all, and how the fetch went.
 */
export function machineAccessState(
  permission: MachinePermission | undefined,
  relayScoped: boolean,
  status: MachineAccessStatus,
): MachineWriteAccess {
  /*
    The relay's answer first, wherever it was filed. Only *then* the context kind.

    The other order is tempting and wrong: it would make a local context override an answer that
    exists, which is this hook deciding it knows better than `GET /machines/access` -- exactly the
    second opinion `relay/permissions.ts` forbids. Nothing writes a permission against the local
    context in production (`refreshMachineAccess` always files under a `serverId`), so this order
    costs nothing and cannot be the one that goes wrong.
  */
  if (permission !== undefined) return permission;
  if (!relayScoped) return "local";
  // No row for this machine. Which of the two silences it is depends entirely on the status, and
  // `loaded` is the interesting one: the relay answers with every machine it lists for the caller
  // (`ListMachinesForUser`, byte for byte `GET /machines`), so a machine missing from an answer
  // that *did* land is one the relay declined to speak about. That is unknown, not permission --
  // and calling it `none` would be the browser deriving a verdict, which is the rule above.
  return status === "unasked" || status === "pending" ? "checking" : "unknown";
}

/**
 * **Whether this caller may change anything on a machine** -- what makes machine settings editable.
 *
 * Editable in exactly two states: the relay said `write`, or there is no relay to say anything.
 *
 * # `checking` is editable and `unknown` is not, which is the whole fix
 *
 * Both used to be "absent", and absent was editable. That is right for one of them and wrong for
 * the other, and the argument is about *time*: the first `GET /machines/access` is one request, so
 * an owner meeting a locked page for its duration would be told they lack access on no evidence --
 * which is the reason #404 gave for failing open, and it still holds. A fetch that has **failed**
 * is not a moment, it is a standing condition, and staying open for it is not optimism but a
 * permanent guess -- the guess that produced the report this exists to answer.
 *
 * The lock is not a dead end either: `unknown` renders a retry (see `MachineAccessNotice`), because
 * the fetch has no retry of its own by design.
 *
 * This gate is an honest UI, not the enforcement. The daemon and the relay still refuse the write;
 * the point is not to offer it.
 */
export function useMachineWritable(machineId: string): boolean {
  return isWritable(useMachineAccessState(machineId));
}

/** {@link useMachineWritable}'s verdict over an already-resolved state. See {@link machineAccessState}. */
export function isWritable(state: MachineWriteAccess): boolean {
  return state === "local" || state === "write" || state === "checking";
}

/**
 * **Whether this caller may administer a machine** -- today, rename it.
 *
 * A separate gate from {@link useMachineWritable}, and the difference is load-bearing rather than
 * pedantic: the relay's rename route is `CanManage`, while `permission: "write"` is `CanWrite`. A
 * workspace *member* is `write` and not `manage`, so reusing the writable gate here would offer
 * them a Rename button whose every use is answered with a concealed 401.
 *
 * # The **first** fetch fails closed here, where `isWritable` fails open
 *
 * The asymmetry is deliberate and follows the same argument, applied to a different cost. Failing
 * open for the duration of one request is right for the Providers and Folders panes, where the
 * alternative is telling an owner they lack access on no evidence and the controls are the point of
 * the page. Renaming is one field on a page full of other things, so a moment's delay costs
 * nothing -- while an enabled-then-refused Rename button reads as a bug in the product rather than
 * as a permission. The set is simply empty until the first answer arrives.
 *
 * **A later refresh is a different case, and this does not fail closed for it.** `machineManage` is
 * replaced wholesale by the next answer and cleared by nothing, exactly as `machineAccess` beside it
 * is -- so while a *re*-fetch is in flight the previous verdict still stands. That is the same trade
 * `RelayContext.machineAccess` documents ("a fetch that fails is not evidence the answer changed"),
 * and the residue is one refused PATCH for somebody whose role was revoked mid-session. An
 * independent review read the doc above as claiming otherwise, which it did; the behaviour is the
 * intended one and the sentence was the defect.
 *
 * A **local** context has no relay to rename against at all: the machine's name lives on a relay
 * row, so there is nothing here to change. Nothing fills that context's set, so it reads as `false`
 * -- an invariant rather than a check, and stated here because it is load-bearing.
 *
 * Like every gate in this file, this is an honest UI and not the enforcement. The relay still
 * refuses; the point is not to offer it.
 */
export function useMachineManageable(machineId: string): boolean {
  return useSessionState((s) => s.machineManage.has(machineId));
}

/**
 * The sentence above the controls, as its key, or `undefined` when the page has nothing to explain.
 *
 * Four sentences rather than one, because these are four different things to say. `read` and `none`
 * are two different refusals -- telling somebody with no access that their access is "read-only"
 * describes a permission the relay did not grant and contradicts the badge on that machine's own
 * row (raised by an independent review) -- and neither of them is "we could not find out", which is
 * not a refusal at all and must not be worded as one.
 *
 * `checking` gets a line even though the page stays editable, because that line is the only thing
 * on screen that distinguishes a page which is open *because* you may write from one that is open
 * because nobody has said otherwise yet.
 *
 * Here rather than at the call sites so the settings pages cannot drift on which one they say.
 */
export function useMachineReadOnlyReason(machineId: string): MessageKey | undefined {
  const state = useMachineAccessState(machineId);
  if (state === "read") return "machine.settings.readOnly";
  if (state === "none") return "machine.settings.noAccess";
  if (state === "unknown") return "machine.settings.accessUnknown";
  if (state === "checking") return "machine.settings.accessChecking";
  return undefined;
}
