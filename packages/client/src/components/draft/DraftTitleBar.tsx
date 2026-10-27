import { X } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useSessionState } from "../../react/context.js";
import { draftLabel } from "../sessionLabels.js";
import { buttonVariants } from "../ui/button.js";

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
export function DraftTitleBar({ machineId, onClose }: { machineId: string; onClose: () => void }) {
  const t = useT();
  const title = useSessionState((s) => draftLabel(s, machineId));
  return (
    <div data-draft-title-bar className="flex items-center gap-2 px-3 py-1">
      <span className="min-w-0 flex-1 truncate text-base font-semibold tracking-tight">{title}</span>
      <button
        type="button"
        data-testid="draft-close"
        aria-label={t("spawn.draft.discard")}
        title={t("spawn.draft.discard")}
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon" }),
          "h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
        )}
        onClick={onClose}
      >
        <X aria-hidden />
      </button>
    </div>
  );
}
