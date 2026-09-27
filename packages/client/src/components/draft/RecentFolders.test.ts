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
  {
    machineId: "m-4",
    name: "Desktop",
    // A second box of this person's own, laid out the same way - which is the ordinary case, and the
    // one where a path says nothing about which machine a session ran on.
    online: true,
    folders: [{ path: "D:/scratch/api" }],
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
 * Another machine's folder is not offered at all, whatever its path.
 *
 * It used to be, and clicking it moved the whole draft to that machine - the shortest route to a
 * machine change there was, from a control whose promise is "the folder you were just in". A chat
 * now starts on the machine it was started under, so a session elsewhere contributes nothing here.
 */
it("offers nothing for a folder on another machine, even one spelled exactly the same", () => {
  expect(chips([
    { machineId: "m-2", cwd: "/home/me/cadre" },
    /*
      `D:/scratch/api` is registered on this machine as well, so nothing about the *path* disqualifies
      this entry - only the machine does. It is the case worth pinning: the chip would be minted from
      our own folder list, look entirely ordinary, and claim to be the folder last worked in here while
      pushing the folder that really was down the row.
    */
    { machineId: "m-4", cwd: "D:/scratch/api" },
    { machineId: "m-1", cwd: "C:/work/notes" },
  ], "C:/work/cadre")).toEqual(["C:/work/notes"]);
});

/** And the machine's own group is what is read, not whichever group happens to hold the path. */
it("offers nothing when the draft's machine has no group at all", () => {
  expect(recentChips({
    groups: GROUPS, recent: [{ machineId: "m-9", cwd: "/home/me/cadre" }],
    machineId: "m-9", selected: undefined,
  })).toEqual([]);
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
  it("shows the last segment, and carries the picker's own spelling of the path", () => {
    // The label is the basename because that is what fits; `path` is the folder exactly as the
    // picker spells it rather than the session's `cwd`, so `draft.path` resolves against the menu.
    expect(recentChips({
      groups: GROUPS, recent: [{ machineId: "m-1", cwd: "c:/work/NOTES" }],
      machineId: "m-1", selected: undefined,
    })).toEqual([{ machineId: "m-1", path: "C:/work/notes", label: "notes" }]);
  });
});

// Two checkouts of one repository used to be two chips reading `cadre`; each takes as many parent
// segments as it needs to be told apart, and a label nobody shares stays a basename.
describe("recent chip labels", () => {
  it("tells checkouts with the same basename apart", () => {
    const chips = recentChips({
      groups: [{ machineId: "m-1", name: "Studio", online: true, folders: [{ path: "C:/work/cadre" }, { path: "D:/scratch/cadre" }, { path: "D:/scratch/api" }] }],
      recent: [{ machineId: "m-1", cwd: "C:/work/cadre" }, { machineId: "m-1", cwd: "D:/scratch/cadre" }, { machineId: "m-1", cwd: "D:/scratch/api" }],
      machineId: "m-1",
      selected: undefined,
    });
    expect(chips.map((chip) => chip.label)).toEqual(["work/cadre", "scratch/cadre", "api"]);
  });
});

it("resolves a collision however deep the shared prefix goes", () => {
  const a = "C:/a/b/c/d/e/f/g/h/i/repo";
  const b = "D:/a/b/c/d/e/f/g/h/i/repo";
  const chips = recentChips({
    groups: [{ machineId: "m-1", name: "Studio", online: true, folders: [{ path: a }, { path: b }] }],
    recent: [{ machineId: "m-1", cwd: a }, { machineId: "m-1", cwd: b }],
    machineId: "m-1",
    selected: undefined,
  });
  expect(new Set(chips.map((chip) => chip.label)).size).toBe(2);
});
