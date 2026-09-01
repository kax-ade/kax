import { useCallback, useState } from "react";
import { Lock, LockOpen } from "lucide-react";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveServer } from "../store/context.js";
import { writeMachineSharing } from "../relay/permissions.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { MachinePermissionIcon } from "./MachinePermissionIcon.js";

/**
 * **Whether this machine is on offer to anybody else** — one padlock on your own machine's row.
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
 * # A pair of glyphs, not a presence
 *
 * `LockOpen` when shared, `Lock` when not. A single icon shown only in one state would make "not
 * shared" and "we do not know" the same picture, and would make the *off* state — the one worth
 * noticing, and the one every machine starts in — the quietest thing on the line.
 *
 * Colour carries nothing here. Both states are ordinary and neither is a fault, so the padlock takes
 * the muted ink `MachinePermissionIcon` uses for `read` and `write`; the destructive swatch stays
 * spoken for by `none`, which is a refusal rather than a setting.
 *
 * # A real button, labelled with the state *and* the action
 *
 * Icon-only by instruction, so a sighted reader who does not recognise the padlock has only the
 * `title` to ask — and a screen reader only the `aria-label`. `aria-pressed` makes it a toggle
 * rather than a command, which is what lets assistive tech announce the state without the label
 * having to spell it twice.
 *
 * The label names what a click *does* ("share this machine" / "stop sharing…") rather than only what
 * is true now, because a padlock's two states are not self-evidently a switch. `aria-pressed` covers
 * the state half.
 *
 * # The write re-reads; nothing here is optimistic
 *
 * `PermissionsSection`'s standing rule — every write re-reads, so a refused change cannot linger on
 * screen as though it had applied. The re-read is `controller.refreshMachineAccess()`, the same seam
 * `MachineAccessNotice` uses for its retry, which republishes the whole map this button rendered
 * from. Disabled while in flight so a double click cannot queue two opposite writes.
 *
 * A failure is deliberately **not** rendered here. There is no room on a sidebar row for a sentence,
 * and the refresh that follows puts the padlock back to whatever the relay actually holds — which is
 * the honest report. The owner-only settings page is where a failure gets words.
 */
export function MachineSharingToggle({ machineId, className }: { machineId: string; className?: string }) {
  const t = useT();
  const controller = useController();
  const server = useSessionState(selectActiveServer);
  const shared = useMachineSharing(machineId);
  const [busy, setBusy] = useState(false);

  const flip = useCallback(() => {
    if (server === undefined || shared === undefined) return;
    setBusy(true);
    void writeMachineSharing(server.relayUrl, server, machineId, !shared)
      /*
        The refresh runs whether the write succeeded or not, and that is the point: on success it
        publishes the new state, and on failure it publishes the state that is actually stored, so a
        refused click leaves the padlock where the relay says it belongs rather than where the click
        implied. Both paths swallow their own error -- `refreshMachineAccess` already logs through
        `onKeyAccessLog`, and a row has nowhere to say a second thing.
      */
      .catch(() => undefined)
      .then(() => controller.refreshMachineAccess())
      .catch(() => undefined)
      .finally(() => { setBusy(false); });
  }, [server, shared, machineId, controller]);

  if (shared === undefined) return null;

  const label = t(shared ? "machine.sharing.stopAria" : "machine.sharing.startAria");
  const Icon = shared ? LockOpen : Lock;
  return (
    <button
      type="button"
      aria-pressed={shared}
      aria-label={label}
      title={label}
      disabled={busy || server === undefined}
      onClick={flip}
      className={cn(
        "inline-flex shrink-0 rounded text-muted-foreground hover:text-foreground disabled:opacity-60",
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
 * **The one mark a machine row wears for access**: your padlock on your own machine, the permission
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
export function MachineAccessMark({ machineId, className }: { machineId: string; className?: string }) {
  const shared = useMachineSharing(machineId);
  if (shared !== undefined) return <MachineSharingToggle machineId={machineId} className={className} />;
  return <MachinePermissionIcon machineId={machineId} className={className} />;
}
