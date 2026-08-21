import { describe, expect, it } from "vitest";
import { MAX_RECENT_CHIPS, recentChips } from "./RecentFolders.js";
import type { MachineFolderGroup } from "./draftSpawn.js";

/**
 * The chips are a *projection* of two lists that disagree with each other: sessions know where work
 * happened, and the picker knows where work can be started. Everything interesting here is which
 * folders survive that intersection and in what order, which is why it is tested as a function -
 * driving it through a rendered menu would be a test of Radix.
 */

const GROUPS: MachineFolderGroup[] = [
  {
    machineId: "m-1",
    name: "Studio",
    online: true,
    folders: [
      { path: "C:/work/cadre" },
      { path: "C:/work/notes" },
      { path: "D:/scratch/api" },
      { path: "D:/scratch/relay" },
      { path: "D:/scratch/web" },
    ],
  },
  {
    machineId: "m-2",
    name: "Laptop",
    online: true,
    folders: [{ path: "/home/me/cadre" }],
  },
  {
    machineId: "m-3",
    name: "Server",
    online: false,
    folders: [{ path: "/srv/cadre" }],
  },
];

const chips = (recent: { machineId: string; cwd: string }[], selected?: string) =>
  recentChips({ groups: GROUPS, recent, machineId: "m-1", selected }).map((chip) => chip.path);

it("keeps the order it was given, which is the sessions' own", () => {
  expect(chips([
    { machineId: "m-1", cwd: "D:/scratch/api" },
    { machineId: "m-1", cwd: "C:/work/notes" },
  ])).toEqual(["D:/scratch/api", "C:/work/notes"]);
});

/**
 * A session's `cwd` is not a folder the picker holds - it can be a worktree the spawn cut, or a
 * directory somebody ran the CLI in by hand. A chip for one of those would set `draft.path` to
 * something nothing resolves, and the folder control would silently fall back to its placeholder.
 */
it("drops a directory the picker does not offer", () => {
  expect(chips([
    { machineId: "m-1", cwd: "C:/work/cadre-worktree-3" },
    { machineId: "m-1", cwd: "C:/work/notes" },
  ])).toEqual(["C:/work/notes"]);
});

/** Same folder, two sessions: one chip, in the position the newer session earned it. */
it("dedupes, keeping the first mention", () => {
  expect(chips([
    { machineId: "m-1", cwd: "D:/scratch/api" },
    { machineId: "m-1", cwd: "C:/work/notes" },
    { machineId: "m-1", cwd: "D:/scratch/api" },
  ])).toEqual(["D:/scratch/api", "C:/work/notes"]);
});

/** A chip that changes nothing reads as broken. Path comparison is the picker's, not string equality. */
it("drops the folder already chosen, in whatever case it was spelled", () => {
  expect(chips([{ machineId: "m-1", cwd: "C:/WORK/NOTES" }], "C:/work/notes")).toEqual([]);
});

/**
 * The same path on another machine is a different folder, and choosing it *moves the draft* - very
 * much a change, so it stays.
 */
it("keeps a same-named folder on another machine", () => {
  expect(chips([{ machineId: "m-2", cwd: "/home/me/cadre" }], "C:/work/cadre"))
    .toEqual(["/home/me/cadre"]);
});

/**
 * The picker lists an offline machine's folders and disables them, so a folder does not vanish when
 * its machine drops. A chip has no disabled state worth the row it would sit in, so here it goes.
 */
it("offers nothing on a machine that is offline", () => {
  expect(chips([
    { machineId: "m-3", cwd: "/srv/cadre" },
    { machineId: "m-1", cwd: "C:/work/notes" },
  ])).toEqual(["C:/work/notes"]);
});

it("stops at the row of chips one line can hold", () => {
  const many = GROUPS[0]!.folders.map((folder) => ({ machineId: "m-1", cwd: folder.path }));
  expect(many.length).toBeGreaterThan(MAX_RECENT_CHIPS);
  expect(chips(many)).toHaveLength(MAX_RECENT_CHIPS);
});

describe("what a chip says", () => {
  it("shows the last segment and the machine that holds it", () => {
    expect(recentChips({
      groups: GROUPS, recent: [{ machineId: "m-2", cwd: "/home/me/cadre" }],
      machineId: "m-1", selected: undefined,
    })).toEqual([{ machineId: "m-2", machineName: "Laptop", path: "/home/me/cadre", label: "cadre" }]);
  });
});
