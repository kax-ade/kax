import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { normalizePath } from "../machine-overview.js";
import { FOCUS_RING } from "../ui/focus.js";
import type { MachineFolderGroup } from "./draftSpawn.js";

/**
 * Quick-start chips: the folders this person actually works in, one click from being chosen.
 *
 * The folder control lists everything on every machine, which is the right answer for browsing and
 * the wrong one for the common case -- the reader is starting another chat in the folder they were in
 * ten minutes ago, and finding it means opening a menu and reading paths. These are that folder,
 * already on screen.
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
  /** The draft's own machine: chips elsewhere wear their machine's name. */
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
          <button
            type="button"
            /*
              The whole path in the label, not the basename the chip shows. Two checkouts of the same
              repository are two chips reading `cadre`, and a screen reader would be offered the same
              choice twice; the machine name is in there for the same reason.
            */
            aria-label={t("spawn.draft.recentChipAria", { path: chip.path, machine: chip.machineName })}
            title={chip.path}
            disabled={disabled}
            onClick={() => onPick(chip.machineId, chip.path)}
            className={cn(
              "flex max-w-[16rem] items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1",
              "text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
              "disabled:pointer-events-none disabled:opacity-40",
              FOCUS_RING,
            )}
          >
            <span className="truncate text-foreground">{chip.label}</span>
            {/* The machine, only when it is not the one the draft is already on. */}
            {chip.machineId === machineId ? null : (
              <span className="truncate opacity-70">{chip.machineName}</span>
            )}
          </button>
        </li>
      ))}
    </ul>
  );
}

/** How many fit on one line under a `max-w-2xl` card without wrapping into a second block of chrome. */
export const MAX_RECENT_CHIPS = 4;

export interface RecentChip {
  machineId: string;
  machineName: string;
  /** The registered folder's path, exactly as the picker spells it - never the session's `cwd`. */
  path: string;
  /** The last segment, which is what the chip shows. Falls back to the whole path for a root. */
  label: string;
}

/**
 * The chips, in order, deduped and capped.
 *
 * Exported for its own test: everything interesting about this component is which folders come out
 * and in what order, and driving that through a rendered menu would test Radix instead.
 */
export function recentChips(input: {
  groups: readonly MachineFolderGroup[];
  recent: readonly { machineId: string; cwd: string }[];
  /** The draft's own machine, which is the only one `selected` can be a path on. */
  machineId: string;
  selected: string | undefined;
}): RecentChip[] {
  const byMachine = new Map<string, Map<string, RecentChip>>();
  for (const group of input.groups) {
    /*
      An offline machine's folders are listed by the picker and `disabled` there, because a folder
      that vanishes when its machine drops is worse than one that is visibly out of reach. A chip is
      the other way round: it exists only to be clicked, and there is no disabled state that would
      make a quick-start shortcut worth the row it sits in. So the picker keeps them and this drops
      them, and the two disagree on purpose.
    */
    if (!group.online) continue;
    const folders = new Map<string, RecentChip>();
    for (const option of group.folders) {
      folders.set(normalizePath(option.path), {
        machineId: group.machineId,
        machineName: group.name,
        path: option.path,
        label: basename(option.path),
      });
    }
    byMachine.set(group.machineId, folders);
  }

  const chips: RecentChip[] = [];
  const taken = new Set<string>();
  const skip = input.selected === undefined ? undefined : normalizePath(input.selected);
  for (const entry of input.recent) {
    if (chips.length >= MAX_RECENT_CHIPS) break;
    const key = normalizePath(entry.cwd);
    /*
      A session's directory is only a chip when the picker has it too. A worktree the spawn cut, or a
      folder somebody ran `claude` in by hand, is a real directory and a dead chip: nothing resolves
      `draft.path` to it, so choosing it would silently leave the folder unset.
    */
    const chip = byMachine.get(entry.machineId)?.get(key);
    if (chip === undefined) continue;
    // The folder already chosen is not offered: a chip that changes nothing reads as broken. Only on
    // the draft's own machine - the same path on another box is a different folder, and picking it
    // moves the chat there, which is very much a change.
    if (entry.machineId === input.machineId && key === skip) continue;
    const unique = `${entry.machineId}␟${key}`;
    if (taken.has(unique)) continue;
    taken.add(unique);
    chips.push(chip);
  }
  return chips;
}

/** The last non-empty segment of a path, in either spelling. */
function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}
