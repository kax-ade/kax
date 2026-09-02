import { describe, expect, it } from "vitest";
import type { DiscoveredFolder } from "../session-list.js";
import { arrangeDetected, locationOf, parentOf } from "./detectedFolders.js";

function folder(path: string, sessionCount: number, lastActiveAt = "2026-06-15T09:00:00.000Z"): DiscoveredFolder {
  const trimmed = path.replace(/[\\/]+$/, "");
  return { machineId: "m-1", path, name: trimmed.split(/[\\/]/).pop() ?? path, sessionCount, lastActiveAt };
}

describe("locationOf", () => {
  /**
   * The disk, where the platform has one. Case-folded because `c:/` and `C:\` are one drive, and a
   * group per spelling would split the folders the reader is trying to see together.
   */
  it.each([
    ["C:/Users/admin", "C:"],
    ["c:\\work\\cadre", "C:"],
    ["D:\\", "D:"],
  ])("names the drive of %s", (path, expected) => {
    expect(locationOf(path)).toBe(expected);
  });

  it("keeps a UNC share whole, since the share is the disk", () => {
    expect(locationOf("\\\\nas\\projects\\cadre")).toBe("\\\\nas\\projects");
    expect(locationOf("//nas/projects/cadre")).toBe("\\\\nas\\projects");
  });

  /**
   * POSIX has no drive letters, so the first component is the closest thing the path can say about
   * where it is -- except under the three mount-point conventions, where the disk is one level down.
   */
  it.each([
    ["/home/u/work/cadre", "/home"],
    ["/tmp/probe", "/tmp"],
    ["/Volumes/Data/work", "/Volumes/Data"],
    ["/mnt/d/work", "/mnt/d"],
    ["/media/u/usb/work", "/media/u"],
    ["/", "/"],
    ["/Volumes", "/Volumes"],
  ])("groups %s under %s", (path, expected) => {
    expect(locationOf(path)).toBe(expected);
  });
});

describe("parentOf", () => {
  it.each([
    ["C:/Users/admin/Documents/wardrobeTest", "C:/Users/admin/Documents"],
    ["C:\\Users\\admin", "C:\\Users"],
    ["/home/u/work", "/home/u"],
    // A top-level folder's parent is the root, spelled as the platform would.
    ["C:/Users", "C:"],
    ["/home", "/"],
    ["D:\\", "D:"],
    // A root is its own parent rather than an empty string or a bare `\\server`.
    ["/", "/"],
    ["\\\\nas\\projects", "\\\\nas\\projects"],
    ["\\\\nas\\projects\\cadre", "\\\\nas\\projects"],
  ])("gives the parent of %s", (path, expected) => {
    expect(parentOf(path)).toBe(expected);
  });
});

describe("arrangeDetected", () => {
  const folders = [
    folder("D:/scratch/api", 9, "2026-06-10T00:00:00.000Z"),
    folder("C:/Users/admin", 6, "2026-06-18T00:00:00.000Z"),
    folder("D:/games/daodun-godot", 4, "2026-06-01T00:00:00.000Z"),
    folder("C:/Users/admin/Documents/Unreal Projects/wardrobeTest", 2, "2026-06-20T00:00:00.000Z"),
    folder("C:/XboxGames/Minecraft Launcher", 2, "2026-06-05T00:00:00.000Z"),
  ];
  const paths = (groups: ReturnType<typeof arrangeDetected>) =>
    groups.map((g) => [g.key, g.folders.map((f) => f.path)]);

  it("sorts busiest first with the path breaking ties, in one unnamed group", () => {
    const shuffled = [folders[3]!, folders[0]!, folders[4]!, folders[2]!, folders[1]!];
    expect(paths(arrangeDetected(shuffled, { query: "", sort: "sessions", group: "none" }))).toEqual([
      ["", folders.map((f) => f.path)],
    ]);
  });

  it("filters by name or path, case-insensitively and separator-agnostically", () => {
    expect(paths(arrangeDetected(folders, { query: "ADMIN", sort: "sessions", group: "none" }))).toEqual([
      ["", ["C:/Users/admin", "C:/Users/admin/Documents/Unreal Projects/wardrobeTest"]],
    ]);
    // Typed with backslashes, matched against a forward-slash path.
    expect(paths(arrangeDetected(folders, { query: "games\\daodun", sort: "sessions", group: "none" }))).toEqual([
      ["", ["D:/games/daodun-godot"]],
    ]);
    expect(arrangeDetected(folders, { query: "nowhere", sort: "sessions", group: "none" })).toEqual([]);
  });

  it("sorts by last use, newest first", () => {
    expect(paths(arrangeDetected(folders, { query: "", sort: "recent", group: "none" }))).toEqual([
      ["", [
        "C:/Users/admin/Documents/Unreal Projects/wardrobeTest",
        "C:/Users/admin",
        "D:/scratch/api",
        "C:/XboxGames/Minecraft Launcher",
        "D:/games/daodun-godot",
      ]],
    ]);
  });

  it("sorts by name, with the path breaking ties", () => {
    const twins = [...folders, folder("E:/other/api", 1)];
    const [group] = arrangeDetected(twins, { query: "", sort: "name", group: "none" });
    expect(group!.folders.map((f) => f.name)).toEqual([
      "admin", "api", "api", "daodun-godot", "Minecraft Launcher", "wardrobeTest",
    ]);
    expect(group!.folders.slice(1, 3).map((f) => f.path)).toEqual(["D:/scratch/api", "E:/other/api"]);
  });

  it("groups by location, orders the groups by key, and sorts inside each", () => {
    expect(paths(arrangeDetected(folders, { query: "", sort: "sessions", group: "location" }))).toEqual([
      ["C:", ["C:/Users/admin", "C:/Users/admin/Documents/Unreal Projects/wardrobeTest", "C:/XboxGames/Minecraft Launcher"]],
      ["D:", ["D:/scratch/api", "D:/games/daodun-godot"]],
    ]);
  });

  it("groups by parent folder", () => {
    expect(paths(arrangeDetected(folders, { query: "", sort: "sessions", group: "parent" }))).toEqual([
      ["C:/Users", ["C:/Users/admin"]],
      ["C:/Users/admin/Documents/Unreal Projects", ["C:/Users/admin/Documents/Unreal Projects/wardrobeTest"]],
      ["C:/XboxGames", ["C:/XboxGames/Minecraft Launcher"]],
      ["D:/games", ["D:/games/daodun-godot"]],
      ["D:/scratch", ["D:/scratch/api"]],
    ]);
  });

  /**
   * One directory, two spellings: a session started from a shell that says `c:\work` and one from a
   * tool that says `C:/Work`. Bucketed by the normalized key, they are siblings under one heading;
   * keyed raw, they were two groups for one folder.
   */
  it("puts differently spelled parents under one heading", () => {
    const twins = [folder("c:\\work\\alpha", 1), folder("C:/Work/beta", 1), folder("\\\\NAS\\Share\\x", 1), folder("//nas/share/y", 1)];
    expect(paths(arrangeDetected(twins, { query: "", sort: "sessions", group: "parent" }))).toEqual([
      ["\\\\NAS\\Share", ["\\\\NAS\\Share\\x", "//nas/share/y"]],
      ["c:\\work", ["c:\\work\\alpha", "C:/Work/beta"]],
    ]);
    expect(paths(arrangeDetected(twins, { query: "", sort: "sessions", group: "location" }))).toEqual([
      ["\\\\NAS\\Share", ["\\\\NAS\\Share\\x", "//nas/share/y"]],
      ["C:", ["c:\\work\\alpha", "C:/Work/beta"]],
    ]);
  });

  /**
   * A stamp that will not parse must not make the comparator lie. `Date.parse` gives `NaN`, and
   * `NaN || tieBreak` falls through to the path for *some* pairs -- a non-transitive comparator whose
   * output depends on the engine's sort. Through a clock that floors to zero, an unparseable stamp is
   * simply oldest, and the order is the same everywhere.
   */
  it("sorts an unparseable last-used stamp as oldest rather than at random", () => {
    const rows = [
      folder("D:/a", 1, "not a date"),
      folder("D:/b", 1, "2026-06-10T00:00:00.000Z"),
      folder("D:/c", 1, "2026-06-20T00:00:00.000Z"),
    ];
    for (const order of [rows, [rows[2]!, rows[0]!, rows[1]!], [rows[1]!, rows[2]!, rows[0]!]]) {
      expect(paths(arrangeDetected(order, { query: "", sort: "recent", group: "none" }))).toEqual([
        ["", ["D:/c", "D:/b", "D:/a"]],
      ]);
    }
  });

  it("applies the filter before grouping, so an emptied group is not shown", () => {
    expect(paths(arrangeDetected(folders, { query: "scratch", sort: "sessions", group: "location" }))).toEqual([
      ["D:", ["D:/scratch/api"]],
    ]);
  });
});
