import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { folderEntryKey, keptFolderAdditions } from "./keptFolders.js";
import { buildChatListModel } from "./session-list.js";

function session(sessionId: string, cwd: string, modifiedAt: string, repoRoot?: string): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd, name: "", status: "running",
    startedAt: modifiedAt, modifiedAt, lastSeq: -1, state: "dead",
    ...(repoRoot === undefined ? {} : { repoRoot }),
  };
}

describe("keptFolderAdditions (#944)", () => {
  const BEFORE = "2026-09-25T12:00:00.000Z";

  it("names the same key the chat list files the folder under, worktrees under their repository", () => {
    const sessions = [session("a", "E:/wt/api-feature", "2026-09-01T00:00:00.000Z", "C:/Work/API")];
    const model = buildChatListModel({
      machines: [{ machineId: "m-1", name: "box", online: true, capabilities: [], lastSeenAt: BEFORE }],
      sessions, projects: [], transcripts: new Map(), contextKind: "local",
    });
    expect(keptFolderAdditions(sessions, BEFORE, [])).toEqual([model.entries[0]!.key]);
    expect(folderEntryKey(sessions[0]!)).toBe("cwd:c:/work/api");
  });

  it("counts a conversation written at the moment of the upgrade, not one after it", () => {
    expect(keptFolderAdditions([session("a", "/a", BEFORE)], BEFORE, [])).toEqual(["cwd:/a"]);
    expect(keptFolderAdditions([session("b", "/b", "2026-09-25T12:00:00.001Z")], BEFORE, [])).toBeUndefined();
  });

  it("counts a conversation the daemon saw before the upgrade even when it was continued after it", () => {
    const continued = { ...session("a", "/a", "2026-09-26T00:00:00.000Z"), startedAt: "2026-09-20T00:00:00.000Z" };
    expect(keptFolderAdditions([continued], BEFORE, [])).toEqual(["cwd:/a"]);
  });

  it("adds nothing already kept, nothing without a folder, and nothing against a cutoff it cannot read", () => {
    const old = "2026-09-01T00:00:00.000Z";
    expect(keptFolderAdditions([session("a", "/a", old), session("b", "/a", old)], BEFORE, ["cwd:/a"])).toBeUndefined();
    expect(keptFolderAdditions([session("c", "", old)], BEFORE, [])).toBeUndefined();
    expect(keptFolderAdditions([session("d", "/d", old)], "not a date", [])).toBeUndefined();
  });
});
