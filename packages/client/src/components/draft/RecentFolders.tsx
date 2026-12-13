import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { recentChips } from "./recentChips.js";
import { FOCUS_RING } from "../ui/focus.js";
import { FilePathTooltip } from "../ui/tooltip.js";
import type { MachineFolderGroup } from "./draftSpawn.js";

/**
 * Quick-start chips: the folders this person actually works in, one click from being chosen.
 *
 * The folder control lists every folder this machine has registered, which is the right answer for
 * browsing and the wrong one for the common case -- the reader is starting another chat in the folder
 * they were in ten minutes ago, and finding it means opening a menu and reading paths. These are that
 * folder, already on screen.
 *
 * **Ordered by recent sessions, drawn from registered folders.** The recency comes from the sessions
 * the chat list already holds, newest first; the *chips themselves* are folders taken from the same
 * groups the picker offers. That intersection is load-bearing rather than tidy: a session's `cwd` can
 * be a worktree the spawn cut, or a directory nobody registered, and a chip setting `draft.path` to
 * one of those would resolve to nothing -- `selectedFolder` would find no option, the folder control
 * would show its placeholder, and Send would stay dead with no way to see why.
 *
 * Renders nothing when there is nothing, rather than an empty row: on a fresh install there are no
 * sessions, and a heading over a blank strip is worse than the absence of the strip.
 */
export function RecentFolders({
  groups,
  recent,
  machineId,
  selected,
  disabled = false,
  onPick,
}: {
  /** The same groups the folder control draws, so a chip can only name a folder the picker has. */
  groups: readonly MachineFolderGroup[];
  /** Working directories, most recently active first. Duplicates and strangers are fine. */
  recent: readonly { machineId: string; cwd: string }[];
  /** The draft's own machine, which is the only one a chip is ever offered for. */
  machineId: string;
  /** The folder already chosen, which is not offered again. */
  selected: string | undefined;
  disabled?: boolean;
  onPick: (machineId: string, path: string) => void;
}) {
  const t = useT();
  const chips = recentChips({ groups, recent, machineId, selected });
  if (chips.length === 0) return null;

  return (
    <ul className="flex flex-wrap justify-center gap-1.5" aria-label={t("spawn.draft.recentAria")}>
      {chips.map((chip) => (
        <li key={`${chip.machineId}␟${chip.path}`}>
          <FilePathTooltip label={chip.path}>
            <button
              type="button"
              /*
                The whole path in the label, not the basename the chip shows. Two checkouts of the same
                repository are two chips reading `kax`, and a screen reader would be offered the same
                choice twice.
              */
              aria-label={t("spawn.draft.recentChipAria", { path: chip.path })}
              disabled={disabled}
              onClick={() => onPick(chip.machineId, chip.path)}
              className={cn(
                "flex max-w-[16rem] items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1",
                "text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
                "disabled:pointer-events-none disabled:opacity-40",
                FOCUS_RING,
              )}
            >
              <span className="truncate font-mono text-foreground">{chip.label}</span>
            </button>
          </FilePathTooltip>
        </li>
      ))}
    </ul>
  );
}

export { MAX_RECENT_CHIPS, recentChips, type RecentChip } from "./recentChips.js";
