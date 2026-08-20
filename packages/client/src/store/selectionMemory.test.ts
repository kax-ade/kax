import { describe, expect, it } from "vitest";
import {
  MAX_REMEMBERED_PROJECTS,
  MAX_REMEMBERED_SESSIONS,
  emptySelectionMemory,
  forgetContext,
  loadSelectionMemory,
  recallProject,
  recallSession,
  rememberProject,
  rememberSession,
  scopeKey,
} from "./selectionMemory.js";

const ALPHA = { contextId: "wss://a.example#u-a", workspaceId: "w-1" };
const BETA = { contextId: "wss://a.example#u-a", workspaceId: "w-2" };
const LOCAL = { contextId: "local" };

describe("scopeKey", () => {
  it("separates two workspaces on one server", () => {
    expect(scopeKey(ALPHA)).not.toBe(scopeKey(BETA));
  });

  it("treats a missing workspace as its own scope rather than as any workspace", () => {
    expect(scopeKey(LOCAL)).not.toBe(scopeKey({ contextId: "local", workspaceId: "w-1" }));
  });

  it("cannot be confused by a context id that ends where a workspace id begins", () => {
    // The pair below concatenates to the same string without a separator, which is the collision
    // the separator exists to prevent.
    expect(scopeKey({ contextId: "s", workspaceId: "ab" })).not.toBe(
      scopeKey({ contextId: "sa", workspaceId: "b" }),
    );
  });
});

describe("project memory", () => {
  it("recalls per scope, and nothing for a scope never visited", () => {
    const memory = rememberProject(emptySelectionMemory(), ALPHA, "org:p-1");
    expect(recallProject(memory, ALPHA)).toBe("org:p-1");
    expect(recallProject(memory, BETA)).toBeUndefined();
  });

  it("deletes rather than tombstones, so leaving with nothing selected reads as clean", () => {
    const remembered = rememberProject(emptySelectionMemory(), ALPHA, "org:p-1");
    const cleared = rememberProject(remembered, ALPHA, undefined);
    expect(recallProject(cleared, ALPHA)).toBeUndefined();
    expect(Object.keys(cleared.projects)).toHaveLength(0);
  });

  it("does not mutate the memory it is given", () => {
    const before = emptySelectionMemory();
    rememberProject(before, ALPHA, "org:p-1");
    expect(recallProject(before, ALPHA)).toBeUndefined();
  });

  it("evicts the least recently written scope past the cap", () => {
    let memory = emptySelectionMemory();
    for (let index = 0; index < MAX_REMEMBERED_PROJECTS; index += 1) {
      memory = rememberProject(memory, { contextId: "s", workspaceId: `w-${index}` }, `p-${index}`);
    }
    // Touch the oldest so recency, not insertion, decides what goes.
    memory = rememberProject(memory, { contextId: "s", workspaceId: "w-0" }, "p-0-again");
    memory = rememberProject(memory, { contextId: "s", workspaceId: "overflow" }, "p-new");

    expect(Object.keys(memory.projects)).toHaveLength(MAX_REMEMBERED_PROJECTS);
    expect(recallProject(memory, { contextId: "s", workspaceId: "w-0" })).toBe("p-0-again");
    expect(recallProject(memory, { contextId: "s", workspaceId: "w-1" })).toBeUndefined();
    expect(recallProject(memory, { contextId: "s", workspaceId: "overflow" })).toBe("p-new");
  });
});

describe("session memory", () => {
  it("keys by scope and project together, so one project key in two scopes is two slots", () => {
    let memory = rememberSession(emptySelectionMemory(), ALPHA, "cwd:d:/repo", "s-alpha");
    memory = rememberSession(memory, LOCAL, "cwd:d:/repo", "s-local");
    expect(recallSession(memory, ALPHA, "cwd:d:/repo")).toBe("s-alpha");
    expect(recallSession(memory, LOCAL, "cwd:d:/repo")).toBe("s-local");
  });

  it("gives the scope's default project a slot of its own", () => {
    let memory = rememberSession(emptySelectionMemory(), ALPHA, undefined, "s-default");
    memory = rememberSession(memory, ALPHA, "org:p-1", "s-chosen");
    expect(recallSession(memory, ALPHA, undefined)).toBe("s-default");
    expect(recallSession(memory, ALPHA, "org:p-1")).toBe("s-chosen");
  });

  it("deletes on deselection, so the restore hook has nothing left to put back", () => {
    const remembered = rememberSession(emptySelectionMemory(), ALPHA, "org:p-1", "s-1");
    const cleared = rememberSession(remembered, ALPHA, "org:p-1", undefined);
    expect(recallSession(cleared, ALPHA, "org:p-1")).toBeUndefined();
  });

  it("evicts the least recently written slot past the cap", () => {
    let memory = emptySelectionMemory();
    for (let index = 0; index < MAX_REMEMBERED_SESSIONS; index += 1) {
      memory = rememberSession(memory, ALPHA, `p-${index}`, `s-${index}`);
    }
    memory = rememberSession(memory, ALPHA, "overflow", "s-new");
    expect(Object.keys(memory.sessions)).toHaveLength(MAX_REMEMBERED_SESSIONS);
    expect(recallSession(memory, ALPHA, "p-0")).toBeUndefined();
    expect(recallSession(memory, ALPHA, "overflow")).toBe("s-new");
  });
});

describe("forgetContext", () => {
  it("drops every scope and slot of one context and leaves the others alone", () => {
    let memory = rememberProject(emptySelectionMemory(), ALPHA, "org:p-1");
    memory = rememberProject(memory, BETA, "org:p-2");
    memory = rememberProject(memory, LOCAL, "cwd:d:/repo");
    memory = rememberSession(memory, ALPHA, "org:p-1", "s-1");
    memory = rememberSession(memory, LOCAL, "cwd:d:/repo", "s-2");

    const forgotten = forgetContext(memory, ALPHA.contextId);

    expect(recallProject(forgotten, ALPHA)).toBeUndefined();
    expect(recallProject(forgotten, BETA)).toBeUndefined();
    expect(recallSession(forgotten, ALPHA, "org:p-1")).toBeUndefined();
    expect(recallProject(forgotten, LOCAL)).toBe("cwd:d:/repo");
    expect(recallSession(forgotten, LOCAL, "cwd:d:/repo")).toBe("s-2");
  });

  it("returns the same object when there was nothing to forget", () => {
    const memory = rememberProject(emptySelectionMemory(), LOCAL, "cwd:d:/repo");
    expect(forgetContext(memory, "wss://gone.example#u-x")).toBe(memory);
  });

  it("does not forget a context whose id is a prefix of the one being forgotten", () => {
    const memory = rememberProject(emptySelectionMemory(), { contextId: "s" }, "p-1");
    expect(recallProject(forgetContext(memory, "sa"), { contextId: "s" })).toBe("p-1");
  });
});

describe("loadSelectionMemory", () => {
  it("round-trips what it wrote", () => {
    let memory = rememberProject(emptySelectionMemory(), ALPHA, "org:p-1");
    memory = rememberSession(memory, ALPHA, "org:p-1", "s-1");
    expect(loadSelectionMemory(JSON.parse(JSON.stringify(memory)))).toEqual(memory);
  });

  it("reads anything unrecognised as empty rather than throwing", () => {
    for (const junk of [undefined, null, 7, "x", [], { projects: 1 }]) {
      expect(loadSelectionMemory(junk)).toEqual(emptySelectionMemory());
    }
  });

  it("drops entries that are not strings and keeps the rest", () => {
    const loaded = loadSelectionMemory({
      projects: { "a\n": "org:p-1", "b\n": 7, "c\n": null },
      sessions: { "a\np": "s-1", "b\np": {} },
    });
    expect(loaded.projects).toEqual({ "a\n": "org:p-1" });
    expect(loaded.sessions).toEqual({ "a\np": "s-1" });
  });

  it("truncates an oversized stored map to the cap", () => {
    const projects: Record<string, string> = {};
    for (let index = 0; index < MAX_REMEMBERED_PROJECTS + 10; index += 1) projects[`w-${index}\n`] = `p-${index}`;
    expect(Object.keys(loadSelectionMemory({ projects, sessions: {} }).projects)).toHaveLength(
      MAX_REMEMBERED_PROJECTS,
    );
  });
});
