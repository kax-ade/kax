import { describe, expect, it } from "vitest";
import type { ProjectInfo } from "@cadre/protocol";
import { carryPromotedName, folderKey, loadLocalProjectNames, projectName, renameLocalProject } from "./localProjects.js";

/** Just the two fields a name lookup reads. */
function project(machineId: string, projectId: string): Pick<ProjectInfo, "machineId" | "projectId"> {
  return { machineId, projectId };
}

describe("reading stored names", () => {
  it("answers an empty map for anything that is not one, rather than throwing", () => {
    // The settings file is hand-editable and read at boot, and "no names" and "unreadable" are the
    // same answer -- the project is named after its directory -- so there is nothing to tell apart.
    for (const bad of [undefined, null, "nonsense", 7, [], ["a"]]) {
      expect(loadLocalProjectNames(bad)).toEqual({});
    }
  });

  it("keeps the names it can read and drops the ones it cannot", () => {
    expect(loadLocalProjectNames({
      "local:p-root": "Cadre Platform",
      "m-1:p-x": "",
      "local:p-blank": "   ",
      "local:p-num": 12,
      "local:p-ok": "Notes",
    })).toEqual({
      "local:p-root": "Cadre Platform",
      "local:p-ok": "Notes",
    });
  });
});

describe("naming a project", () => {
  it("reads the name by the machine and the root folder's daemon id", () => {
    const names = { [folderKey("local", "p-root")]: "Cadre Platform" };
    expect(projectName(names, project("local", "p-root"))).toBe("Cadre Platform");
    // The same id on another machine is another folder: it must not inherit the name.
    expect(projectName(names, project("m-2", "p-root"))).toBeUndefined();
    expect(projectName(names, project("local", "p-other"))).toBeUndefined();
  });

  it("answers undefined for a document with no names at all", () => {
    expect(projectName(undefined, project("local", "p-root"))).toBeUndefined();
    expect(projectName({}, project("local", "p-root"))).toBeUndefined();
  });

  it("writes a name for a folder that had none", () => {
    expect(renameLocalProject({}, folderKey("local", "p-root"), "Cadre Platform"))
      .toEqual({ "local:p-root": "Cadre Platform" });
  });

  it("leaves the other names alone and does not mutate the map it was given", () => {
    const before = { [folderKey("local", "p-a")]: "one", [folderKey("local", "p-b")]: "two" };
    const after = renameLocalProject(before, folderKey("local", "p-b"), "Renamed");
    expect(after).toEqual({ "local:p-a": "one", "local:p-b": "Renamed" });
    expect(before["local:p-b"]).toBe("two");
  });

  it("returns the same map when the name is unchanged, so a no-op does not re-render", () => {
    const before = { [folderKey("local", "p-a")]: "one" };
    expect(renameLocalProject(before, folderKey("local", "p-a"), "one")).toBe(before);
  });

  it("names a project whose root folder has never been seen, and the name survives", () => {
    // Nothing here checks the folder exists: a name is stored by identity, and the caller knows which
    // project it is renaming. A listing that has not arrived yet must not turn a rename into a no-op.
    const after = renameLocalProject({}, folderKey("local", "p-new"), "Later");
    expect(projectName(after, project("local", "p-new"))).toBe("Later");
  });
});

/**
 * **A promotion must not lose the user's name.** The daemon's registry re-roots a project on a
 * different one of its own folders whenever the root leaves -- by removal, or by being moved into
 * another project -- and keeps every id. The name map is keyed by the root, so without this the
 * project silently came back under its directory's name. See `carryPromotedName`.
 */
describe("carrying a name across a promotion", () => {
  /** A roster row: only the three fields the rule reads. */
  const row = (projectId: string, parentProjectId?: string) =>
    ({ machineId: "local", projectId, ...(parentProjectId === undefined ? {} : { parentProjectId }) });

  it("moves the name onto the folder the daemon promoted", () => {
    const names = { [folderKey("local", "p-root")]: "Cadre Platform" };
    // The roster still holds the heir as filed under the departing root: that is what the arriving
    // `added` is read against, and it is what identifies this as a promotion rather than an add.
    const after = carryPromotedName(names, [row("p-child", "p-root")], { machineId: "local", projectId: "p-child" });
    expect(after[folderKey("local", "p-child")]).toBe("Cadre Platform");
  });

  it("works when the departing root has already left the roster", () => {
    // The daemon emits `Removed` for the root *before* the promoted folders, so by the time this runs
    // the parent's row is gone. The name is read from the child's own `parentProjectId`, which still
    // names the root -- requiring the parent to be present would miss every removal.
    const names = { [folderKey("local", "p-gone")]: "Cadre Platform" };
    const after = carryPromotedName(names, [row("p-heir", "p-gone")], { machineId: "local", projectId: "p-heir" });
    expect(after[folderKey("local", "p-heir")]).toBe("Cadre Platform");
  });

  it("carries nothing from a project that had no name", () => {
    const names = {};
    const after = carryPromotedName(names, [row("p-child", "p-root")], { machineId: "local", projectId: "p-child" });
    expect(after).toBe(names);
  });

  it("does not move a name onto a folder that has one of its own", () => {
    // The heir was already named by the user in its own right, and that is the name it keeps.
    const names = { [folderKey("local", "p-root")]: "Cadre Platform", [folderKey("local", "p-child")]: "Backend" };
    const after = carryPromotedName(names, [row("p-child", "p-root")], { machineId: "local", projectId: "p-child" });
    expect(after).toBe(names);
    expect(after[folderKey("local", "p-child")]).toBe("Backend");
  });

  it("drops the key it carried from, so a later promotion is not blocked by it", () => {
    // A project's root can walk A -> B -> A. Once the name has moved off A, an entry left at A would
    // be read by the *next* promotion as "the heir is already named" and the carry would be skipped --
    // the project would lose its current name to its own history. So the carry drops what it took.
    const names = { [folderKey("local", "p-root")]: "Cadre Platform" };
    const after = carryPromotedName(names, [row("p-child", "p-root")], { machineId: "local", projectId: "p-child" });
    expect(after).toEqual({ [folderKey("local", "p-child")]: "Cadre Platform" });
  });

  it("carries the current name back when the root walks back to a folder it left", () => {
    // The shape of the bug above, end to end: A -> B carries "Old"; B is renamed "New"; B -> A must
    // carry "New", not resurrect the "Old" that was dropped when the name first left A.
    const promoted = carryPromotedName(
      { [folderKey("local", "p-a")]: "Old" },
      [row("p-b", "p-a")],
      { machineId: "local", projectId: "p-b" },
    );
    expect(promoted).toEqual({ [folderKey("local", "p-b")]: "Old" });

    const renamed = { ...promoted, [folderKey("local", "p-b")]: "New" };
    const back = carryPromotedName(renamed, [row("p-a", "p-b")], { machineId: "local", projectId: "p-a" });
    expect(back[folderKey("local", "p-a")]).toBe("New");
  });

  it("leaves an ordinary re-add of a root alone", () => {
    // `add` is idempotent and a spawn performs one. A folder that is *already* a root comes back with
    // no parent, and the roster holds it that way too, so nothing about it says "promotion".
    const names = { [folderKey("local", "p-root")]: "Cadre Platform" };
    const after = carryPromotedName(names, [row("p-root")], { machineId: "local", projectId: "p-root" });
    expect(after).toBe(names);
  });

  it("leaves a re-added folder that is still filed under its project alone", () => {
    // The distinction the two parent checks exist for. A folder P filed under R is announced as
    // `added` every time it is re-added, and the roster holds it as a child -- exactly the shape of a
    // promotion -- but the event still names its parent, so it has not been promoted and R's name
    // must not be carried onto it.
    const names = { [folderKey("local", "p-r")]: "Cadre Platform" };
    const after = carryPromotedName(
      names,
      [row("p-filed", "p-r")],
      { machineId: "local", projectId: "p-filed", parentProjectId: "p-r" },
    );
    expect(after).toBe(names);
  });

  it("leaves a folder that was merely moved to another project alone", () => {
    // Also an `added`, and the roster holds it filed under the project it left -- so the roster alone
    // would match it and carry that project's name onto a folder that has joined a different one.
    // It still names its new parent, which is what says it was moved rather than promoted.
    const names = { [folderKey("local", "p-old-holder")]: "Old Holder" };
    const after = carryPromotedName(
      names,
      [row("p-moved", "p-old-holder")],
      { machineId: "local", projectId: "p-moved", parentProjectId: "p-new-holder" },
    );
    expect(after).toBe(names);
  });

  it("does not carry a name across machines", () => {
    // The same id on another machine is another folder, so this map is a map over folders. The
    // foreign parent is *named*, so a lookup that ignored the machine would find it and carry.
    const names = { [folderKey("m-2", "p-root")]: "Someone Else's" };
    const after = carryPromotedName(
      names,
      [{ machineId: "m-2", projectId: "p-child", parentProjectId: "p-root" }],
      { machineId: "local", projectId: "p-child" },
    );
    expect(after).toBe(names);
  });

  it("returns the same map when there is nothing to carry, so a no-op does not re-render", () => {
    const names = { [folderKey("local", "p-root")]: "Cadre Platform" };
    expect(carryPromotedName(names, [], { machineId: "local", projectId: "p-x" })).toBe(names);
  });
});
