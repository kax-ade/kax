import { useId } from "react";
import { Plus } from "lucide-react";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { useOpenNewChat } from "./newChat.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";
import { Tooltip } from "./ui/tooltip.js";

/**
 * The `+` on one machine's row: start a chat **here**, with no target to infer.
 *
 * # Why it is back on the row
 *
 * It was on the row, moved up to the CHATS heading when the row was cut to one line, and has moved
 * back (design 2026-08-28). The heading version had to answer "which machine" without being one, so
 * it inferred a target from four ordered rules and greyed itself when none applied -- a button whose
 * effect depended on facts the reader could not see, on the one row in the sidebar that names no
 * machine. A chat only ever runs *somewhere*, so the control that starts one belongs on the row that
 * says where. The inference is gone rather than hidden: `newChatTarget` and the view-title action it
 * fed are deleted, not disabled.
 *
 * The row has the width for it now because the `...` gave its slot back: the machine's menu is the
 * row's own context menu (see {@link MachineRowMenu}), so this is the row's only trailing control.
 *
 * # What it does, and what it refuses
 *
 * {@link useOpenNewChat} -- create this machine's draft or focus the one it already has, never a
 * second one. Not gated on `online`: the dot beside the name already reports liveness, and a daemon
 * that reconnects between opening a draft and sending it is ordinary.
 *
 * It *is* gated on `known`, and refuses **reachably**: `aria-disabled` with a described-by sentence
 * rather than the native `disabled` this button once used. A disabled button leaves the focus order,
 * which makes the reason it is refused hover-only -- unreachable by exactly the readers who cannot
 * see the greyed ink. The click is guarded below, since `aria-disabled` stops nothing on its own.
 */
export function MachineNewChatButton({
  machineId,
  name,
  known,
}: {
  machineId: string;
  name: string;
  /**
   * Whether the roster actually names this machine.
   *
   * `false` for a synthetic row, invented because a session named a machine the roster does not
   * have. Such a machine advertises no capabilities and has no owner to ask, so the composer inside
   * the draft would have nothing to offer and nothing to explain.
   */
  known: boolean;
}) {
  const t = useT();
  const openNewChat = useOpenNewChat();
  const reasonId = useId();
  const blocked = !known;

  return (
    <Tooltip label={blocked
          ? t("project.projectActions.newChatUnknown", { machine: name })
          : t("project.projectActions.newChatTitle", { machine: name })}><button
      type="button"
      aria-label={t("project.projectActions.newChatAria", { machine: name })}
      {...(blocked ? { "aria-disabled": true, "aria-describedby": reasonId } : {})}
      className={cn(
        `flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground ${HIT_TARGET_24} ${FOCUS_RING}`,
        blocked ? "cursor-default opacity-50" : "hover:bg-accent hover:text-foreground",
      )}
      onClick={() => {
        if (blocked) return;
        openNewChat(machineId);
      }}
    >
      <Plus className="h-3.5 w-3.5" aria-hidden />
      {blocked ? (
        <span id={reasonId} className="sr-only">
          {t("project.projectActions.newChatUnknown", { machine: name })}
        </span>
      ) : null}
    </button></Tooltip>
  );
}
