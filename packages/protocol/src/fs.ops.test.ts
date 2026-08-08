import { describe, it, expect } from "vitest";
import {
  ClientCommand, DaemonEvent, FsEntry, FsError, FsListDirCmd, FsListDirResult,
  FsDeleteCmd, FsMkdirCmd, FsReadFileCmd, FsReadFileResult, FsRenameCmd, FsStatCmd, FsStatResult,
  FsWriteFileCmd, FsWriteFileResult, FS_READ_CHUNK, FS_WRITE_CHUNK,
} from "./index.js";

describe("root-scoped fs commands", () => {
  it("accepts every new operation into ClientCommand", () => {
    const cmds = [
      { type: "fs.stat", machineId: "m1", path: "/p/a", requestId: "r1" },
      { type: "fs.readFile", machineId: "m1", path: "/p/a", requestId: "r2" },
      { type: "fs.writeFile", machineId: "m1", path: "/p/a", requestId: "r3" },
      { type: "fs.mkdir", machineId: "m1", path: "/p/a", requestId: "r4" },
      { type: "fs.delete", machineId: "m1", path: "/p/a", requestId: "r5" },
      { type: "fs.rename", machineId: "m1", from: "/p/a", to: "/p/b", requestId: "r6" },
    ];
    for (const cmd of cmds) expect(ClientCommand.parse(cmd)).toEqual(cmd);
    expect(FsStatCmd.parse(cmds[0]).path).toBe("/p/a");
    expect(FsReadFileCmd.parse(cmds[1]).requestId).toBe("r2");
    expect(FsRenameCmd.parse(cmds[5]).to).toBe("/p/b");
  });

  it("keeps every mode flag optional so a bare command parses", () => {
    expect(FsWriteFileCmd.parse({ type: "fs.writeFile", machineId: "m", path: "/a", requestId: "r" }).overwrite).toBeUndefined();
    expect(FsMkdirCmd.parse({ type: "fs.mkdir", machineId: "m", path: "/a", requestId: "r" }).recursive).toBeUndefined();
    expect(FsDeleteCmd.parse({ type: "fs.delete", machineId: "m", path: "/a", requestId: "r" }).recursive).toBeUndefined();
  });

  it("accepts every new result into DaemonEvent", () => {
    const events = [
      { type: "fs.stat.result", requestId: "r1", machineId: "m", path: "/p/a", stat: { size: 3, isDir: false, mtime: 1 } },
      { type: "fs.readFile.result", requestId: "r2", machineId: "m", path: "/p/a", bytes: 3, chunks: 1 },
      { type: "fs.writeFile.result", requestId: "r3", machineId: "m", path: "/p/a", bytes: 3 },
      { type: "fs.mkdir.result", requestId: "r4", machineId: "m", path: "/p/a" },
      { type: "fs.delete.result", requestId: "r5", machineId: "m", path: "/p/a" },
      { type: "fs.rename.result", requestId: "r6", machineId: "m", from: "/p/a", to: "/p/b" },
    ];
    for (const event of events) expect(DaemonEvent.parse(event)).toEqual(event);
    expect(FsStatResult.parse(events[0]).stat?.size).toBe(3);
    expect(FsReadFileResult.parse(events[1]).chunks).toBe(1);
    expect(FsWriteFileResult.parse(events[2]).bytes).toBe(3);
  });

  it("carries a structured error alongside the flattened string", () => {
    const error = { code: "ENOENT", message: "ENOENT: no such file", path: "/p/a", errno: -2, syscall: "open" };
    expect(FsError.parse(error)).toEqual(error);
    const res = {
      type: "fs.stat.result", requestId: "r", machineId: "m", path: "/p/a",
      error: "ENOENT: no such file", errorDetail: error,
    };
    expect(DaemonEvent.parse(res)).toEqual(res);
  });

  it("carries a denial reason that an unknown value cannot break", () => {
    const denied = { code: "EACCES", message: "refused", denied: "outside-roots" };
    expect(FsError.parse(denied).denied).toBe("outside-roots");
    // A reason a future daemon invents still parses on today's client: the field is a string,
    // not an enum, so the frame is not dropped (compatibility policy §8).
    expect(FsError.parse({ ...denied, denied: "some-future-reason" }).denied).toBe("some-future-reason");
  });

  it("names the binary-frame header types for content in both directions", () => {
    expect(FS_READ_CHUNK).toBe("fs.readFile.chunk");
    expect(FS_WRITE_CHUNK).toBe("fs.writeFile.chunk");
  });
});

describe("fs.listDir with stat folded in", () => {
  it("accepts size and mtime per entry", () => {
    const entry = { name: "a", path: "/p/a", isDir: false, size: 12, mtime: 1712345678901 };
    expect(FsEntry.parse(entry)).toEqual(entry);
  });

  it("still parses an entry without them, and a command without `stat`", () => {
    const old = { name: "a", path: "/p/a", isDir: false };
    expect(FsEntry.parse(old)).toEqual(old);
    const cmd = { type: "fs.listDir", machineId: "m1", path: "/p", requestId: "r1" };
    expect(FsListDirCmd.parse(cmd)).toEqual(cmd);
    expect(FsListDirCmd.parse({ ...cmd, stat: false }).stat).toBe(false);
  });

  it("still parses a pre-existing result verbatim", () => {
    const res = {
      type: "fs.listDir.result", requestId: "r1", machineId: "m1", path: "/p",
      parent: "/", entries: [{ name: "a", path: "/p/a", isDir: true }], truncated: false,
    };
    expect(FsListDirResult.parse(res)).toEqual(res);
  });
});
