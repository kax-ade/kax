import { normalizePath } from "../machine-overview.js";

interface MachineFolderGroup {
  machineId: string;
  name?: string;
  online: boolean;
  folders: readonly { path: string }[];
}

/** How many fit on one line under a `max-w-2xl` card without wrapping into a second block of chrome. */
export const MAX_RECENT_CHIPS = 4;

export interface RecentChip {
  machineId: string;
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
 *
 * **This machine's folders only.** Choosing a folder on another machine used to move the whole draft
 * there, and a chip was the shortest way to do it by accident -- one click, from a control whose whole
 * promise is "the folder you were just in". Changing machines is now what it reads as: open a new chat
 * under the machine you want. A `recent` entry naming anywhere else is simply skipped, so the caller
 * may pass the whole roster.
 */
export function recentChips(input: {
  groups: readonly MachineFolderGroup[];
  recent: readonly { machineId: string; cwd: string }[];
  /** The draft's own machine, and the only one whose folders become chips. */
  machineId: string;
  selected: string | undefined;
}): RecentChip[] {
  const group = input.groups.find((candidate) => candidate.machineId === input.machineId);
  /*
    An offline machine's folders are listed by the picker and `disabled` there, because a folder that
    vanishes when its machine drops is worse than one that is visibly out of reach. A chip is the other
    way round: it exists only to be clicked, and there is no disabled state that would make a
    quick-start shortcut worth the row it sits in. So the picker keeps them and this drops them, and
    the two disagree on purpose.
  */
  if (group === undefined || !group.online) return [];

  const folders = new Map<string, RecentChip>();
  for (const option of group.folders) {
    folders.set(normalizePath(option.path), {
      machineId: group.machineId,
      path: option.path,
      label: basename(option.path),
    });
  }

  const chips: RecentChip[] = [];
  const taken = new Set<string>();
  const skip = input.selected === undefined ? undefined : normalizePath(input.selected);
  for (const entry of input.recent) {
    if (chips.length >= MAX_RECENT_CHIPS) break;
    /*
      A session on another machine contributes nothing, even when the path spells the same thing: two
      checkouts at `C:/work/notes` on two boxes are two different folders, and a chip minted from the
      foreign one would claim a recency this machine never had -- and jump the queue ahead of a folder
      that really was the last one used here. The lookup below drops most strangers on its own, since
      it holds only our own group's paths, which is exactly why this needs a line of its own.
    */
    if (entry.machineId !== input.machineId) continue;
    const key = normalizePath(entry.cwd);
    /*
      A session's directory is only a chip when the picker has it too. A worktree the spawn cut, or a
      folder somebody ran `claude` in by hand, is a real directory and a dead chip: nothing resolves
      `draft.path` to it, so choosing it would silently leave the folder unset.
    */
    const chip = folders.get(key);
    if (chip === undefined) continue;
    // The folder already chosen is not offered: a chip that changes nothing reads as broken.
    if (key === skip) continue;
    if (taken.has(key)) continue;
    taken.add(key);
    chips.push(chip);
  }
  return disambiguate(chips);
}

/**
 * Two checkouts of one repository are two chips reading `kax`. Where labels collide, each takes
 * as many parent segments as it needs to be told apart (`work/kax`, `scratch/kax`); the rest
 * keep their basename.
 */
function disambiguate(chips: RecentChip[]): RecentChip[] {
  const segments = chips.map((chip) => chip.path.split(/[\\/]+/).filter((part) => part !== ""));
  const depth = chips.map(() => 1);
  const label = (index: number) => segments[index]!.slice(-depth[index]!).join("/");
  // Terminates: every round either lengthens a colliding label or changes nothing, and no label
  // can grow past its own path.
  for (;;) {
    const seen = new Map<string, number[]>();
    chips.forEach((_, index) => {
      const key = label(index);
      seen.set(key, [...(seen.get(key) ?? []), index]);
    });
    let changed = false;
    for (const indices of seen.values()) {
      if (indices.length < 2) continue;
      for (const index of indices) {
        if (depth[index]! < segments[index]!.length) { depth[index]! += 1; changed = true; }
      }
    }
    if (!changed) break;
  }
  return chips.map((chip, index) => (depth[index] === 1 ? chip : { ...chip, label: label(index) }));
}

/** The last non-empty segment of a path, in either spelling. */
function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}
