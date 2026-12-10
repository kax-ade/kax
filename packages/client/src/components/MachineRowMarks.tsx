import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { useMachinePermission } from "./MachinePermissionIcon.js";
import { relativeTime } from "./session-list.js";
import { ROW_BADGE_CLASS } from "./ThisMachineBadge.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * The two marks a machine row wears beside its name: **how reachable it is**, and **whether it is
 * out of bounds**.
 *
 * One module because they answer one question between them and must never disagree about it. The dot
 * used to be painted from `online` alone at each call site, which is the bug this closes: a machine
 * somebody else is working on is *online*, so a box the relay will refuse you drew the same green dot
 * as the one you are typing into, and the refusal was left to be discovered by trying. Access is not
 * a shade of liveness, so it takes the swatch that is not on the liveness scale at all.
 *
 * # Where the answer comes from
 *
 * `GET /machines/access`, through {@link useMachinePermission} -- the relay's own resolution, from the
 * same predicates that gate its reads and the daemon's writes. Nothing here derives it: see
 * `relay/permissions.ts` for why a second opinion computed in the browser is the defect rather than
 * the fix.
 *
 * # Absent is not a refusal
 *
 * The map is empty until the first fetch lands and stays empty in a local context, where there is no
 * relay to ask. So `undefined` falls back to liveness and the badge renders nothing -- the rule
 * `MachinePermissionIcon` already keeps, for the same reason: a mark that guessed would accuse the
 * relay of a refusal it never made.
 */
export function MachineStatusDot({
  machineId,
  online,
  pending,
  unknown,
  className,
}: {
  machineId: string;
  online: boolean;
  /**
   * The row offering to enrol this box, which is neither reachable nor unreachable -- see
   * `HostGroup.pending`. Drawn hollow, and it wins over everything: a machine the relay has never
   * heard of has no access answer to report.
   */
  pending?: boolean;
  /**
   * **Nobody has said whether this machine is up**, as opposed to somebody having said it is not.
   *
   * True for a row the roster never supplied -- a checkout on a machine with no roster entry, or the
   * synthetic group a session invents. Those rows carry `online: false` because a `HostGroup` has to
   * carry something, and reporting that absence as "offline" is a statement the client is in no
   * position to make. Drawn like `pending`, because both mean "this is not a liveness answer", and
   * told apart by the sentence. (Raised by an independent review.)
   */
  unknown?: boolean;
  className?: string;
}) {
  const t = useT();
  const permission = useMachinePermission(machineId);
  const noAccess = permission === "none";

  return (
    /* `role="img"`: an `aria-label` on a bare `span` labels an element whose implicit role is
       `generic`, which assistive tech may ignore entirely - and this dot is the only thing that says
       whether the machine is reachable. `MachinePermissionIcon` does it this way. */
    <span
      role="img"
      /* A sentence per state, not one with a colour bolted on. "Offline" says a box that belongs
         here is unreachable; "not on this server yet" says it has never been added; "liveness
         unknown" says nobody has told us either way; "no access" says it is not yours to use.
         Reading any of them as another is a mistake somebody would act on.

         The refusal carries the liveness *with* it, because the colour cannot: red is spoken for, so
         a machine that is both refused and down would otherwise read as merely refused. Only when
         the liveness is an answer at all -- an `unknown` row has nothing to append. */
      aria-label={t(
        pending
          ? "session.chatList.thisMachineNotAdded"
          : noAccess
            ? (!unknown && !online
              ? "session.chatList.machineNoAccessOffline"
              : "session.chatList.machineNoAccess")
            : unknown
              ? "session.chatList.machineLivenessUnknown"
              : online
                ? "session.chatList.machineOnline"
                : "session.chatList.machineOffline",
      )}
      className={cn(
        "h-1.5 w-1.5 shrink-0 rounded-full",
        pending || (!noAccess && unknown)
          /* Hollow rather than grey. The label already said "not on this server yet", but the dot was
             painted `bg-muted-foreground` - the *offline* swatch - so the row read as an unreachable
             machine to anyone looking at it rather than listening to it. An unknown liveness is the
             same shape of claim and takes the same swatch: neither is a machine reported down. */
          ? "border border-muted-foreground"
          : noAccess
            ? "bg-destructive"
            : online
              ? "bg-ok"
              : "bg-muted-foreground",
        className,
      )}
    />
  );
}

/**
 * "You may not use this one", in two words beside the name.
 *
 * The dot carries the same fact in colour, and this is here because colour alone is not a cue: the
 * red swatch is 6px across, it is the only red in a list of greys, and a reader who has not learned
 * the palette has nothing to look it up in. `MachinePermissionIcon` states it at length on the line
 * below, which is the explanation; this is the label.
 *
 * Only for `none`. `read` is a perfectly ordinary state - most people watching a colleague's box are
 * in it - and badging it would turn the normal case into a warning.
 */
export function NoAccessBadge({ machineId }: { machineId: string }) {
  const t = useT();
  if (useMachinePermission(machineId) !== "none") return null;
  return (
    <span className={cn(ROW_BADGE_CLASS, "bg-destructive/10 text-destructive")}>
      {t("machine.access.noneBadge")}
    </span>
  );
}

/**
 * "What you are looking at here is from the last time the relay answered."
 *
 * The row is already under OFFLINE and already refuses the `+` — `known: false` does both, and a
 * cached row inherits that treatment rather than needing its own (see `HostGroup.seeded`). What
 * neither of those conveys is the one thing a reader can act on: *how old* this is. So this mark
 * exists to carry the date, in its `title`, and the bar above carries the explanation.
 *
 * Not a dot. The liveness dot beside it is spoken for, and its `unknown` state - hollow, "liveness
 * unknown" - is the honest thing for a cached row to say in that slot; a second swatch would be one
 * more thing to learn and would compete with the one that is already right.
 */
export function CachedBadge({ seeded, takenAt }: {
  seeded: boolean;
  /** When the snapshot was recorded, epoch ms. Absent while nothing has been recorded yet. */
  takenAt?: number;
}) {
  const t = useT();
  if (!seeded) return null;
  return (
    <Tooltip
      label={takenAt === undefined
        ? t("connection.relayOffline.noSnapshot")
        : t("connection.relayOffline.cachedMarkTitle", { when: relativeTime(new Date(takenAt).toISOString()) })}
      anchorClassName="shrink-0"
    >
      <span className={cn(ROW_BADGE_CLASS, "bg-accent text-muted-foreground")}>
        {t("connection.relayOffline.cachedMark")}
      </span>
    </Tooltip>
  );
}
