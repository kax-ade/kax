import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonProjectStore } from "./store.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "cadre-store-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const caps = { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false } as const;
const prj = { projectId: "prj-1", machineId: "m1", name: "api", path: "/p", vcs: { kind: "git", capabilities: caps, refKind: "branch" }, defaultRef: "main", health: "ok" as const };

describe("JsonProjectStore", () => {
  it("returns empty when no file exists", async () => {
    const s = new JsonProjectStore(join(dir, "state.json"));
    expect(await s.load()).toEqual([]);
  });
  it("persists and reloads projects across instances", async () => {
    const path = join(dir, "state.json");
    await new JsonProjectStore(path).save([prj]);
    expect(await new JsonProjectStore(path).load()).toEqual([prj]);
  });
});
