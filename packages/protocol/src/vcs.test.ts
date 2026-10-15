import { describe, it, expect } from "vitest";
import {
  ClientCommand, DaemonEvent, FileEntryStatus, ProjectInfo, VcsCapabilities, VcsChange, VcsDescriptor,
  VcsDiffCmd, VcsDiffFile, VcsDiffResult, VcsRemoteResult, VcsRepoSummary, VcsSummaryResult,
  VCS_DIFF_FILE_OFFSET_MAX, VCS_DIFF_MAX_BYTES_BRIDGE, VCS_DIFF_MAX_BYTES_DEFAULT, VCS_DIFF_MAX_BYTES_MAX,
  WorktreeInfo, WorktreeStatus,
} from "./index.js";

const caps = {
  isolation: "worktree", branches: true, aheadBehind: true,
  merge: true, fileStatus: true, stage: true, needsConnection: false,
};

describe("vcs entities", () => {
  it("validates VcsCapabilities", () => {
    expect(VcsCapabilities.parse(caps).isolation).toBe("worktree");
    expect(VcsCapabilities.safeParse({ ...caps, isolation: "bogus" }).success).toBe(false);
  });

  it("validates a git VcsDescriptor", () => {
    const d = VcsDescriptor.parse({ kind: "git", capabilities: caps, refKind: "branch" });
    expect(d.kind).toBe("git");
    expect(d.config).toBeUndefined();
  });

  it("validates WorktreeStatus with optional divergence", () => {
    expect(WorktreeStatus.parse({ state: "clean", changedFiles: 0 }).ahead).toBeUndefined();
    expect(WorktreeStatus.parse({ state: "dirty", changedFiles: 3, ahead: 2, behind: 0 }).ahead).toBe(2);
  });

  it("validates a WorktreeInfo and ProjectInfo", () => {
    const status = { state: "clean", changedFiles: 0 };
    const wt = WorktreeInfo.parse({
      worktreeId: "wt-1", projectId: "prj-1", ref: "main", path: "/p",
      isPrimary: true, status, lastActivityAt: "2026-06-21T00:00:00.000Z",
    });
    expect(wt.isPrimary).toBe(true);
    const prj = ProjectInfo.parse({
      projectId: "prj-1", machineId: "m1", name: "api", path: "/p",
      vcs: { kind: "git", capabilities: caps, refKind: "branch" },
      defaultRef: "main", health: "ok",
    });
    expect(prj.health).toBe("ok");
  });

  it("FileEntryStatus enum round-trips", () => {
    expect(FileEntryStatus.parse("modified")).toBe("modified");
    expect(FileEntryStatus.safeParse("nope").success).toBe(false);
  });
});

/* ------------------------------------------------------------------ *
 * The session git reads
 * ------------------------------------------------------------------ */

describe("vcs summary / diff / remote", () => {
  const commit = {
    sha: "3b2d1cdf58f7247a26cd71fff82d547b2a579ff5",
    shortSha: "3b2d1cd",
    subject: "fix(protocol): an unknown enum degrades",
    author: "Ada",
    at: "2026-09-30T10:00:00+08:00",
  };
  const repo = {
    repoName: "gear-cadre",
    root: "/work/gear-cadre",
    branch: "summary-git-width",
    isWorktree: false,
    commits: [commit],
    changes: [{ path: "a.ts", status: "modified", added: 3, removed: 1 }],
  };

  it("parses a full summary", () => {
    const parsed = VcsSummaryResult.parse({
      type: "vcs.summary.result", requestId: "r1", sessionId: "s1", repo,
    });
    expect(parsed.repo?.commits[0].shortSha).toBe("3b2d1cd");
    expect(parsed.error).toBeUndefined();
    expect(parsed.repo?.changesTruncated).toBeUndefined();
  });

  it("parses a detached worktree summary, and one with nothing in it", () => {
    const detached = VcsRepoSummary.parse({
      ...repo, branch: "", detachedSha: "3b2d1cd", isWorktree: true,
      mainRoot: "/work/gear-cadre", upstream: "origin/main", ahead: 2, behind: 1,
      commitsTruncated: true, changesTruncated: true,
    });
    expect(detached.branch).toBe("");
    expect(detached.detachedSha).toBe("3b2d1cd");
    expect(detached.mainRoot).toBe("/work/gear-cadre");

    // Not a repo, and a refusal: both are answers, and neither carries a `repo`.
    expect(VcsSummaryResult.parse({ type: "vcs.summary.result", requestId: "r1", sessionId: "s1", notRepo: true }).notRepo).toBe(true);
    expect(VcsSummaryResult.parse({ type: "vcs.summary.result", requestId: "r1", sessionId: "s1", error: "no" }).repo).toBeUndefined();
  });

  it("keeps a change's counts absent when git has none to give", () => {
    // An untracked file has no numstat row, and a binary one prints `-`: both mean "no number", and
    // a client that read either as 0 would draw a bar it has no basis for.
    const untracked = VcsChange.parse({ path: "new.ts", status: "untracked" });
    expect(untracked.added).toBeUndefined();
    expect(untracked.removed).toBeUndefined();
    const binary = VcsChange.parse({ path: "blob.bin", status: "modified", binary: true });
    expect(binary.added).toBeUndefined();
    // A rename carries the name the file had.
    const renamed = VcsChange.parse({ path: "b.ts", status: "renamed", oldPath: "a.ts", added: 0, removed: 0 });
    expect(renamed.oldPath).toBe("a.ts");
    expect(VcsChange.safeParse({ path: "a.ts", status: "bogus" }).success).toBe(false);
  });

  it("parses a diff, at both ends of its optional fields", () => {
    const parsed = VcsDiffResult.parse({
      type: "vcs.diff.result", requestId: "r1", sessionId: "s1", target: "worktree:a.ts",
      files: [{ path: "a.ts", status: "modified", added: 3, removed: 1, patch: "diff --git a/a.ts b/a.ts\n" }],
    });
    expect(parsed.files[0].patch).toContain("diff --git");
    expect(parsed.truncated).toBeUndefined();
    // A binary file's patch is "", and the schema says so rather than allowing it to be absent.
    expect(VcsDiffFile.parse({ path: "b.bin", status: "added", binary: true, patch: "" }).patch).toBe("");
    expect(VcsDiffResult.parse({ type: "vcs.diff.result", requestId: "r1", sessionId: "s1", target: "commit:abc1234", files: [], truncated: true }).truncated).toBe(true);
  });

  it("parses a remote with and without a forge", () => {
    const withPrs = VcsRemoteResult.parse({
      type: "vcs.remote.result", requestId: "r1", sessionId: "s1",
      remoteUrl: "git@github.com:AlayaGear/gear-cadre.git",
      github: { owner: "AlayaGear", repo: "gear-cadre" },
      prs: [{ number: 1063, title: "session git card", branch: "summary-git-width", url: "https://github.com/AlayaGear/gear-cadre/pull/1063" }],
    });
    expect(withPrs.github?.owner).toBe("AlayaGear");
    expect(withPrs.prs?.[0].number).toBe(1063);

    // A pull request's or an issue's `url` becomes a link, so only a web address is one (#1103).
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "/relative"]) {
      const base = { type: "vcs.remote.result", requestId: "r1", sessionId: "s1" };
      expect(VcsRemoteResult.safeParse({ ...base, prs: [{ number: 1, title: "t", url }] }).success, url).toBe(false);
      expect(VcsRemoteResult.safeParse({ ...base, issues: [{ number: 1, title: "t", url }] }).success, url).toBe(false);
    }

    // A non-GitHub remote, and a missing or unauthenticated `gh`: neither is an error.
    const plain = VcsRemoteResult.parse({
      type: "vcs.remote.result", requestId: "r1", sessionId: "s1",
      remoteUrl: "https://gitlab.com/o/r.git", unavailable: "gh is not available on this machine",
    });
    expect(plain.github).toBeUndefined();
    expect(plain.unavailable).toBe("gh is not available on this machine");
    expect(plain.error).toBeUndefined();
    expect(VcsRemoteResult.parse({ type: "vcs.remote.result", requestId: "r1", sessionId: "s1" }).remoteUrl).toBeUndefined();
  });

  it("rejects an empty diff target", () => {
    expect(VcsDiffCmd.safeParse({ type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "" }).success).toBe(false);
  });

  it("parses the three commands through ClientCommand", () => {
    for (const cmd of [
      { type: "vcs.summary", requestId: "r1", sessionId: "s1" },
      { type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "worktree:src/main.rs" },
      { type: "vcs.remote", requestId: "r1", sessionId: "s1" },
    ]) {
      expect(ClientCommand.parse(cmd)).toMatchObject(cmd);
    }
    // `sessionId` is required, which is what routes a command to the machine that owns it.
    expect(ClientCommand.safeParse({ type: "vcs.summary", requestId: "r1" }).success).toBe(false);
  });

  it("parses the three results through DaemonEvent", () => {
    for (const event of [
      { type: "vcs.summary.result", requestId: "r1", sessionId: "s1", repo },
      { type: "vcs.diff.result", requestId: "r1", sessionId: "s1", target: "worktree:a.ts", files: [] },
      { type: "vcs.remote.result", requestId: "r1", sessionId: "s1", remoteUrl: "https://example.test/r.git" },
    ]) {
      expect(DaemonEvent.parse(event).type).toBe(event.type);
    }
  });

  it("strips an unknown extra field, as every schema here does", () => {
    // The convention the whole artifact shares: an unknown key is *dropped*, not rejected — which
    // is what lets a newer daemon add a field without an older client dropping the reply.
    const parsed = VcsSummaryResult.parse({
      type: "vcs.summary.result", requestId: "r1", sessionId: "s1", repo,
      somethingFromTheFuture: 1,
    });
    expect(parsed).not.toHaveProperty("somethingFromTheFuture");
    expect(DaemonEvent.parse({
      type: "vcs.remote.result", requestId: "r1", sessionId: "s1", somethingFromTheFuture: 1,
    })).not.toHaveProperty("somethingFromTheFuture");
  });

  describe("the diff byte budget", () => {
    // `vcs.diff` serves two transports whose ceilings are an order of magnitude apart, so the
    // budget is a field rather than a constant. These pin the three numbers that make it work.
    it("takes a caller-declared budget, and its absence means the default", () => {
      const bare = VcsDiffCmd.parse({ type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "worktree:a.ts" });
      expect(bare.maxBytes).toBeUndefined();

      const named = VcsDiffCmd.parse({
        type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "worktree:a.ts",
        maxBytes: VCS_DIFF_MAX_BYTES_BRIDGE,
      });
      expect(named.maxBytes).toBe(VCS_DIFF_MAX_BYTES_BRIDGE);
    });

    it("refuses a budget above the ceiling, below one, or not an integer", () => {
      const of = (maxBytes: unknown) =>
        VcsDiffCmd.safeParse({ type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "worktree:a.ts", maxBytes }).success;
      expect(of(VCS_DIFF_MAX_BYTES_MAX)).toBe(true);
      expect(of(VCS_DIFF_MAX_BYTES_MAX + 1)).toBe(false);
      // A caller cannot ask for a megabyte by sending one — the schema is the clamp.
      expect(of(8 * 1024 * 1024)).toBe(false);
      expect(of(0)).toBe(false);
      expect(of(-1)).toBe(false);
      expect(of(1.5)).toBe(false);
      expect(of("1024")).toBe(false);
    });

    it("keeps the bridge budget below the ceiling, and the default at it", () => {
      // The bridge number is *below* the bridge's own 64 KiB envelope on purpose: the bound is
      // measured on the whole envelope, which carries the request id, the session id, the echoed
      // target and every file's metadata around its patches. A request asking for exactly 64 KiB
      // would be refused for the JSON wrapping the patches, which the caller cannot see coming.
      expect(VCS_DIFF_MAX_BYTES_BRIDGE).toBeLessThan(64 * 1024);
      expect(VCS_DIFF_MAX_BYTES_DEFAULT).toBe(VCS_DIFF_MAX_BYTES_MAX);
    });

    it("carries a file offset for paging a large commit, bounded like the budget", () => {
      // Absent means the first page — what an older caller and an older daemon both mean.
      const bare = VcsDiffCmd.parse({ type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "commit:abc1234" });
      expect(bare.fileOffset).toBeUndefined();

      const second = VcsDiffCmd.parse({
        type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "commit:abc1234", fileOffset: 50,
      });
      expect(second.fileOffset).toBe(50);

      const of = (fileOffset: unknown) =>
        VcsDiffCmd.safeParse({ type: "vcs.diff", requestId: "r1", sessionId: "s1", target: "commit:abc1234", fileOffset }).success;
      expect(of(0)).toBe(true);
      expect(of(VCS_DIFF_FILE_OFFSET_MAX)).toBe(true);
      // A position, not a way to make the daemon count to a number of a caller's choosing.
      expect(of(VCS_DIFF_FILE_OFFSET_MAX + 1)).toBe(false);
      expect(of(-1)).toBe(false);
      expect(of(1.5)).toBe(false);
    });

    it("reports a total, so a caller knows when paging is finished", () => {
      const page = VcsDiffResult.parse({
        type: "vcs.diff.result", requestId: "r1", sessionId: "s1", target: "commit:abc1234",
        files: [{ path: "a.ts", status: "modified", patch: "x" }],
        totalFiles: 51,
        truncated: true,
      });
      expect(page.totalFiles).toBe(51);
      expect(page.files).toHaveLength(1);
      // Absence means unknown, not zero — an older daemon omits it, and a failure reply has no
      // total to give, so a caller pages on a short page instead of on this number.
      const legacy = VcsDiffResult.parse({
        type: "vcs.diff.result", requestId: "r1", sessionId: "s1", target: "commit:abc1234", files: [],
      });
      expect(legacy.totalFiles).toBeUndefined();
    });

    it("round-trips the reply's own account of what the budget cut", () => {
      const cut = VcsDiffResult.parse({
        type: "vcs.diff.result", requestId: "r1", sessionId: "s1", target: "commit:abc1234",
        files: [{ path: "a.ts", status: "modified", patch: "" }],
        truncated: true,
        patchTruncatedFiles: 1,
      });
      expect(cut.truncated).toBe(true);
      expect(cut.patchTruncatedFiles).toBe(1);
      // The file keeps its row and its metadata; only its patch is short. That is the distinction
      // the field's name exists to carry — a caller draws the file list and marks this one.
      expect(cut.files[0].path).toBe("a.ts");
      expect(cut.files[0].patch).toBe("");

      // Absent means nothing was cut by bytes, which is the common case.
      const whole = VcsDiffResult.parse({
        type: "vcs.diff.result", requestId: "r1", sessionId: "s1", target: "worktree:a.ts", files: [],
      });
      expect(whole.patchTruncatedFiles).toBeUndefined();
      expect(whole.truncated).toBeUndefined();
    });
  });
});
