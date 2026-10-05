import { describe, expect, it } from "vitest";
import type { ProjectInfo } from "@cadre/protocol";
import { folderKey, loadLocalProjectNames, projectName, renameLocalProject } from "./localProjects.js";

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
