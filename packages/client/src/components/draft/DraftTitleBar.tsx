import { X } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useSessionState } from "../../react/context.js";
import { draftLabel } from "../sessionLabels.js";
import { buttonVariants } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { DragSpacer } from "../chrome/DragSpacer.js";

/**
 * A draft's header in buddy mode, in the strip its tab used to fill.
 *
 * The session's `SessionHeader` does this for a conversation: buddy mode hides the group's tabs and
 * the header takes their place, so the chat reads as the window rather than as a tab in it. A draft
 * has nothing to rename or file, so this is the two things the tab was carrying and nothing more -
 * its name, and the close button that is an unsent chat's only discard.
 *
 * Same row shape and close button as `SessionHeader`, so swapping a conversation for a new chat
 * leaves the strip where it was.
 */
/**
 * `hoisted`: the bar is in the editor group's title strip, at the top of the window, so the stretch
 * between the name and the discard button drags the window there - the same rule as the session
 * header (frameless design, 2026-10-27, §3 and §5). The name is as wide as itself, not the row.
 */
export function DraftTitleBar({ machineId, onClose, hoisted = false }: { machineId: string; onClose: () => void; hoisted?: boolean }) {
  const t = useT();
  const title = useSessionState((s) => draftLabel(s, machineId));
  return (
    <div data-draft-title-bar className="flex items-center gap-2 px-3 py-1">
      <span className="min-w-0 flex-[0_1_auto] truncate text-base font-semibold tracking-tight">{title}</span>
      <DragSpacer drag={hoisted} />
      <Tooltip label={t("spawn.draft.discard")} anchorClassName="shrink-0"><button
        type="button"
        data-testid="draft-close"
        aria-label={t("spawn.draft.discard")}
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon" }),
          "h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
        )}
        onClick={onClose}
      >
        <X aria-hidden />
      </button></Tooltip>
    </div>
  );
}
