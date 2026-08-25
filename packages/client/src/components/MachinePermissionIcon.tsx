import { Ban, Eye, Keyboard } from "lucide-react";
import type { MachinePermission } from "@cadre/protocol";
import { useSessionState } from "../react/context.js";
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
const MARKS: Record<MachinePermission, { Icon: typeof Eye; key: MessageKey }> = {
  write: { Icon: Keyboard, key: "machine.access.write" },
  read: { Icon: Eye, key: "machine.access.read" },
  none: { Icon: Ban, key: "machine.access.none" },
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

  const { Icon, key } = MARKS[permission];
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
      className={cn("inline-flex shrink-0 text-muted-foreground", className)}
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
 * **Whether this caller may change anything on a machine** -- what makes machine settings editable.
 *
 * # It reads the answer, it does not compute one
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
 * disagreement, with the lock on it: it would refuse an owner the relay would have allowed.
 *
 * # `undefined` is editable, and that is the safe direction
 *
 * Absent means "nobody has answered", which happens in two ordinary ways: the first
 * `GET /machines/access` has not landed, and a **local** context has no relay to ask at all. So
 * silence keeps the page exactly as it was before this gate existed. The alternative -- locking on
 * no evidence -- makes machine settings unusable for every local-only user, to protect a write the
 * daemon and the relay both refuse anyway. This gate is an honest UI, not the enforcement.
 */
export function useMachineWritable(machineId: string): boolean {
  const permission = useMachinePermission(machineId);
  return permission !== "read" && permission !== "none";
}

/**
 * Why a page is read-only, as the key of the sentence that says so. `undefined` when it is not.
 *
 * Two sentences rather than one, because `read` and `none` are two different refusals: telling
 * somebody with no access that their access is "read-only" describes a permission the relay did not
 * grant and contradicts the badge on that machine's own row. Here rather than at the call sites so
 * the two settings pages cannot drift on which one they say. (Raised by an independent review.)
 */
export function useMachineReadOnlyReason(machineId: string): MessageKey | undefined {
  const permission = useMachinePermission(machineId);
  if (permission === "read") return "machine.settings.readOnly";
  if (permission === "none") return "machine.settings.noAccess";
  return undefined;
}
