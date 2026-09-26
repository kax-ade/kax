import { useCallback, useState } from "react";
import { Lock, Users } from "lucide-react";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { writeMachineSharing } from "../relay/permissions.js";
import { t as translate, useT } from "../i18n/index.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { cn } from "../lib/utils.js";
import { MachinePermissionIcon } from "./MachinePermissionIcon.js";
import { RELAY_OFFLINE_TOOLTIP, useRelayOffline } from "./relayOffline.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";

/**
 * **Whether this machine is on offer to anybody else** — one glyph on your own machine's row.
 *
 * Sharing is a boolean above the permission system, not a fourth permission: while it is off, the
 * relay resolves `none` for everybody but the owner *before* it reads the role grid, an explicit
 * grant or workspace membership. See `services/api/migrations/00011_machine_sharing.sql` for why it
 * is a column on the machine row rather than a value in `MachinePermission`, and
 * `rolelattice.Resolve`'s machine layer for where the rule lives.
 *
 * # It replaces the permission glyph rather than joining it
 *
 * `MachinePermissionIcon` says what *you* may do here, and on a machine you own that is always
 * `write` — the one row where the glyph carries no information at all. So on your own machines this
 * takes its place, and on everybody else's the glyph stays. {@link useMachineSharing} is what tells
 * the two apart, and it answers `undefined` for a machine that is not yours, for the local context,
 * and before the first fetch lands: three states that all mean "no switch to draw here", which is
 * why one absent value serves for all of them.
 *
 * # A pair of glyphs, and they must differ by **silhouette**
 *
 * `Users` when shared, `Lock` when not. A single icon shown only in one state would make "not
 * shared" and "we do not know" the same picture, and would make the *off* state — the one worth
 * noticing, and the one every machine starts in — the quietest thing on the line.
 *
 * The pair was `LockOpen` / `Lock` first, and that failed for a reason worth recording: those two
 * differ only in the **offset of the shackle**, which is two or three pixels at `h-3 w-3`, so at the
 * size this is actually drawn the states were told apart by a detail rather than by a shape. Every
 * candidate that lost did so the same way — `DoorOpen`/`DoorClosed`, `Link`/`Unlink` and
 * `Users`/`UserLock` all hide their difference inside a common outline. `Users` against `Lock` is a
 * wide horizontal cluster against a narrow tall body: legible at 12px without being looked at.
 *
 * The two rejected finalists, so the choice is not re-litigated from scratch: `Globe` is the
 * strongest *learned* convention (GitHub's public/private) and overstates the feature — a globe says
 * "the internet", and this switch only ever exposes a machine to one workspace. `Share2` is honest
 * and collision-free but is conventionally an *action* glyph, so it reads as "click to share" even on
 * a machine that already is.
 *
 * **`Users` is also `WorkspaceNav`'s Members glyph, and that is the one cost of this choice.** The
 * standing rule is one glyph per meaning — `MachinePermissionIcon` declined `Pencil` because
 * `ChatList` spends it on rename — and the reason this is admitted rather than avoided is that both
 * uses mean *the people in this workspace*: there, the list of them; here, that this machine is on
 * offer to them. A reader who learns the glyph in one place is not misled in the other. `UsersRound`
 * would sidestep the overlap entirely and was passed over because it is a denser shape at 12px,
 * which is the property the whole choice turns on.
 *
 * Colour carries nothing here. Both states are ordinary and neither is a fault, so both glyphs take
 * the muted ink `MachinePermissionIcon` uses for `read` and `write`; the destructive swatch stays
 * spoken for by `none`, which is a refusal rather than a setting.
 *
 * # A real button, labelled with the state *and* the action
 *
 * Icon-only by instruction, so a sighted reader who does not recognise the glyph has only the
 * `title` to ask — and a screen reader only the `aria-label`. `aria-pressed` makes it a toggle rather
 * than a command.
 *
 * **The tooltip and the accessible name are different strings**, because the two readers do not
 * arrive with the same information. A screen reader is told the state by `aria-pressed`, so the
 * accessible name is the action alone and names no input device. A sighted reader hovering has no
 * `aria-pressed` to lean on, so the tooltip leads with the status and then offers the action:
 * "Private — only you can see this machine. Click to share it with your workspace."
 *
 * The first version used one string for both and said only the action, which left a hover with an
 * instruction and no statement of which state it applied to — "Share this machine" on an
 * already-shared machine reads as though it were not shared yet. Putting the status into the
 * *accessible name* instead would have traded that for a screen reader hearing the state twice and
 * being told to click. See `machine.sharing` in the catalogue for the wording rule, including why
 * neither string says "shared with everyone".
 *
 * # The write re-reads; nothing here is optimistic
 *
 * `PermissionsSection`'s standing rule — every write re-reads, so a refused change cannot linger on
 * screen as though it had applied. The re-read is `controller.refreshMachineAccess()`, the same seam
 * `MachineAccessNotice` uses for its retry, which republishes the whole map this button rendered
 * from. Disabled while in flight so a double click cannot queue two opposite writes.
 *
 * A failure is deliberately **not** rendered here. There is no room on a sidebar row for a sentence,
 * and the refresh that follows puts the glyph back to whatever the relay actually holds — which is
 * the honest report. The owner-only settings page is where a failure gets words.
 */
export function MachineSharingToggle({ machineId, className }: { machineId: string; className?: string }) {
  const t = useT();
  const controller = useController();
  const server = useSessionState(selectActiveServer);
  const shared = useMachineSharing(machineId);
  const [busy, setBusy] = useState(false);
  // Writing a share is a relay call (`relay/permissions.ts`), so an outage refuses it outright.
  // Called above the early return below: a hook after it would run on some renders and not others.
  const relayOffline = useRelayOffline();

  const flip = useCallback(() => {
    if (server === undefined || shared === undefined) return;
    setBusy(true);
    void writeMachineSharing(server.relayUrl, server, machineId, !shared)
      /*
        The refresh runs whether the write succeeded or not, and that is the point: on success it
        publishes the new state, and on failure it publishes the state that is actually stored, so a
        refused click leaves the mark where the relay says it belongs rather than where the click
        implied. A refused write is reported through the workbench problems strip -- a row has no
        room for the words, and a mark that silently snaps back reads as a click that did not
        register. The refresh swallows its own error: `refreshMachineAccess` already logs through
        `onKeyAccessLog`.
      */
      .catch((error: unknown) => {
        // `translate`, not the hook's `t`: this lands after render, in the language current then.
        reportWorkbenchProblem(translate("machine.sharing.changeFailed"), error);
      })
      .then(() => controller.refreshMachineAccess())
      .catch(() => undefined)
      .finally(() => { setBusy(false); });
  }, [server, shared, machineId, controller]);

  if (shared === undefined) return null;

  /*
    Two strings, because the two audiences already hold different information.

    `aria-pressed` tells a screen reader the state, so the **accessible name** is the action alone
    and names no input device -- "click" is someone else's hardware to a keyboard user. The
    **tooltip** has no `aria-pressed` to lean on, so it leads with the status. See `machine.sharing`
    for the wording rule and for why neither of them says "everyone".
  */
  const label = t(shared ? "machine.sharing.stopAria" : "machine.sharing.startAria");
  const hover = t(shared ? "machine.sharing.stopTitle" : "machine.sharing.startTitle");
  const Icon = shared ? Users : Lock;
  return (
    <button
      type="button"
      aria-pressed={shared}
      aria-label={label}
      // The outage explains itself where it is met. Kept as a `title` rather than replacing the
      // label, because the label is what a screen reader reads and "start sharing" is still what
      // this control is *for* - it is unavailable, not something else.
      title={relayOffline ? t(RELAY_OFFLINE_TOOLTIP) : hover}
      // Folded in, never replacing: a switch the relay would refuse anyway must stay refused when
      // the relay comes back.
      disabled={busy || server === undefined || relayOffline}
      onClick={flip}
      className={cn(
        // A 12px glyph: the 24px target is drawn around it, so it can be hit without growing the row.
        `inline-flex shrink-0 rounded text-muted-foreground hover:text-foreground disabled:opacity-60 ${HIT_TARGET_24} ${FOCUS_RING}`,
        className,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden />
    </button>
  );
}

/**
 * Whether a machine of **this user's own** is shared, or `undefined` when there is no switch here.
 *
 * `undefined` covers three situations on purpose, because they call for the same rendering:
 *
 * - the machine belongs to somebody else — the relay omits the member rather than reporting `false`,
 *   so the client is never in a position to draw a switch the reader cannot use;
 * - the context reaches its machines without a relay, so nobody was ever going to be asked;
 * - `GET /machines/access` has not landed yet.
 *
 * Collapsing them is what keeps the call sites to one branch. Distinguishing them would only matter
 * if some state deserved a *different* control, and none does: there is either a switch that is
 * yours or there is not.
 *
 * Shared with the three row surfaces rather than each reaching into `s.machineSharing`, for the
 * reason `useMachinePermission` gives about its own map: one place knows where it lives.
 */
export function useMachineSharing(machineId: string): boolean | undefined {
  return useSessionState((s) => s.machineSharing.get(machineId));
}

/**
 * **The one mark a machine row wears for access**: your sharing toggle on your own machine, the permission
 * glyph on everybody else's.
 *
 * One component rather than the same ternary at three call sites, and the argument is the one
 * `MachineRowMarks` makes for keeping the dot and the badge together: these two answer one question
 * between them and must never both appear, nor both vanish. Three copies of "which of these do I
 * draw" is three chances for a surface to keep showing `Keyboard` on a machine whose owner is looking
 * for the switch.
 *
 * Both halves render nothing when they have no answer, so a row that wraps this in its own line still
 * has to ask first — see `useMachinePermission`'s note about the padding an empty glyph leaves
 * behind.
 */
export function MachineAccessMark({
  machineId,
  className,
  interactive = true,
}: {
  machineId: string;
  className?: string;
  /**
   * `false` where the mark sits *inside* another control - the machine switcher's trigger and its
   * menu items. A sharing button nested in a button is two actions under one click, and the switch is
   * one Enter away on the machine's Permissions page, so there it is drawn as the state alone.
   */
  interactive?: boolean;
}) {
  const shared = useMachineSharing(machineId);
  if (shared !== undefined) {
    return interactive
      ? <MachineSharingToggle machineId={machineId} className={className} />
      : <MachineSharingMark shared={shared} className={className} />;
  }
  return <MachinePermissionIcon machineId={machineId} className={className} />;
}

/** The sharing state as a glyph with a name, and nothing to press. */
function MachineSharingMark({ shared, className }: { shared: boolean; className?: string }) {
  const t = useT();
  const Icon = shared ? Users : Lock;
  const label = t(shared ? "machine.sharing.stateShared" : "machine.sharing.statePrivate");
  return (
    <span role="img" aria-label={label} title={label} className={cn("inline-flex shrink-0 text-muted-foreground", className)}>
      <Icon className="h-3 w-3" aria-hidden />
    </span>
  );
}
