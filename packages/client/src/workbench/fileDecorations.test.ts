import { describe, expect, it, beforeEach } from "vitest";
import type { FileStatusEntry, ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { buildThemeColors } from "./theme.js";
import {
  decorationFor,
  fileDecorationFor,
  resetFileDecorations,
  setFileDecorations,
  worktreeFileDecorations,
} from "./fileDecorations.js";

const project = (over: Partial<ProjectInfo> = {}): ProjectInfo => ({
  projectId: "p-cadre",
  machineId: "studio",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true,
      stage: true, needsConnection: false,
    },
  },
  health: "ok",
  ...over,
});

const worktree = (over: Partial<WorktreeInfo> = {}): WorktreeInfo => ({
  worktreeId: "wt-main",
  projectId: "p-cadre",
  ref: "main",
  path: "C:/work/cadre",
  isPrimary: true,
  status: { state: "dirty", changedFiles: 1 },
  lastActivityAt: "2026-06-15T09:00:00.000Z",
  ...over,
});

const files = (...entries: [string, FileStatusEntry["status"]][]): FileStatusEntry[] =>
  entries.map(([path, status]) => ({ path, status }));

describe("worktreeFileDecorations", () => {
  it("resolves a status path against its own worktree, not against the project", () => {
    // The case this exists for: a worktree lives outside the project directory, and
    // `git status --porcelain` reports paths relative to the worktree root. Resolving against the
    // project would decorate a file in the wrong checkout.
    const entries = worktreeFileDecorations({
      projects: [project()],
      worktrees: new Map([["p-cadre", [
        worktree(),
        worktree({ worktreeId: "wt-sidebar", ref: "feat/sidebar", path: "C:/work/cadre-sidebar", isPrimary: false }),
      ]]]),
      worktreeFiles: new Map([
        ["wt-main", files(["packages/client/src/main.tsx", "modified"])],
        ["wt-sidebar", files(["packages/client/src/sample.ts", "added"])],
      ]),
      pathStyles: () => "windows",
    });

    expect(entries).toEqual([
      { uri: "cadre://studio/c%3A/work/cadre/packages/client/src/main.tsx", status: "modified" },
      { uri: "cadre://studio/c%3A/work/cadre-sidebar/packages/client/src/sample.ts", status: "added" },
    ]);
  });

  it("decorates nothing for a clean file", () => {
    // "Unchanged" is what an undecorated row already says, and a provider that answers for every
    // file makes every row a decorated row.
    const entries = worktreeFileDecorations({
      projects: [project()],
      worktrees: new Map([["p-cadre", [worktree()]]]),
      worktreeFiles: new Map([["wt-main", files(["a.ts", "clean"], ["b.ts", "deleted"])]]),
      pathStyles: () => "windows",
    });

    expect(entries).toEqual([
      { uri: "cadre://studio/c%3A/work/cadre/b.ts", status: "deleted" },
    ]);
  });

  it("refuses a status path that escapes its worktree", () => {
    const entries = worktreeFileDecorations({
      projects: [project()],
      worktrees: new Map([["p-cadre", [worktree()]]]),
      worktreeFiles: new Map([["wt-main", files(["../elsewhere/secret.ts", "modified"])]]),
      pathStyles: () => "windows",
    });

    expect(entries).toEqual([]);
  });

  it("keeps the first answer when two projects claim the same worktree", () => {
    // Same rule as `explorerRoots`: two projects registered at one
    // directory enumerate the same worktrees, and a decoration is not a thing to resolve by
    // iteration order.
    const entries = worktreeFileDecorations({
      projects: [
        project({ projectId: "p-second", name: "zeta" }),
        project(),
      ],
      worktrees: new Map([
        ["p-cadre", [worktree()]],
        ["p-second", [worktree({ worktreeId: "wt-copy" })]],
      ]),
      worktreeFiles: new Map([
        ["wt-main", files(["a.ts", "modified"])],
        ["wt-copy", files(["a.ts", "deleted"])],
      ]),
      pathStyles: () => "windows",
    });

    // `cadre` sorts before `zeta`, so the primary project's status is the one that stands.
    expect(entries).toEqual([{ uri: "cadre://studio/c%3A/work/cadre/a.ts", status: "modified" }]);
  });
});

describe("the published set", () => {
  beforeEach(() => resetFileDecorations());

  it("answers for a decorated file and, on Windows, for the same path in another case", () => {
    setFileDecorations([{ uri: "cadre://studio/c%3A/work/cadre/a.ts", status: "modified" }], () => "windows");

    expect(fileDecorationFor("cadre://studio/c%3A/work/cadre/a.ts")).toBe("modified");
    expect(fileDecorationFor("cadre://studio/c%3a/Work/Cadre/A.ts")).toBe("modified");
    expect(fileDecorationFor("cadre://studio/c%3A/work/cadre/b.ts")).toBeUndefined();
  });

  /**
   * Folding is per machine, and a lookup folds the same way the publish did (#33).
   *
   * The URI carries the machine in its authority, which is what lets one published set hold two
   * machines under two rules - a Windows machine's badge survives a case change, a Linux machine's
   * does not, and neither answer depends on the OS this client runs on.
   */
  it("folds each machine's URIs by that machine's rules", () => {
    setFileDecorations(
      [
        { uri: "cadre://m-win/c%3A/work/cadre/a.ts", status: "modified" },
        { uri: "cadre://m-posix/srv/cadre/a.ts", status: "added" },
      ],
      (machineId) => (machineId === "m-win" ? "windows" : "posix"),
    );

    expect(fileDecorationFor("cadre://m-win/c%3A/Work/Cadre/A.ts")).toBe("modified");
    expect(fileDecorationFor("cadre://m-posix/srv/cadre/a.ts")).toBe("added");
    expect(fileDecorationFor("cadre://m-posix/srv/Cadre/A.ts")).toBeUndefined();
  });

  it("announces only what changed, and says nothing when nothing did", () => {
    // This is published from the store subscription that fires for **every** transcript line, so a
    // set that has not changed must not tell the tree to re-decorate.
    const a = "cadre://studio/c%3A/work/cadre/a.ts";
    const b = "cadre://studio/c%3A/work/cadre/b.ts";

    expect(setFileDecorations([{ uri: a, status: "modified" }, { uri: b, status: "added" }])).toEqual([a, b]);
    expect(setFileDecorations([{ uri: a, status: "modified" }, { uri: b, status: "added" }])).toEqual([]);
    // A status that changed under the same path.
    expect(setFileDecorations([{ uri: a, status: "deleted" }, { uri: b, status: "added" }])).toEqual([a]);
    // A file that was committed loses its badge rather than keeping it forever, so its removal is
    // announced too.
    expect(setFileDecorations([{ uri: a, status: "deleted" }])).toEqual([b]);
    expect(fileDecorationFor(b)).toBeUndefined();
  });
});

describe("how a status is drawn", () => {
  it("uses the git letters a user has already learned, and colours that exist in this build", () => {
    expect(decorationFor("modified")).toEqual({ letter: "M", color: "list.warningForeground", tooltip: "Modified" });
    expect(decorationFor("conflicted")).toEqual({ letter: "!", color: "list.errorForeground", tooltip: "Conflicted" });
    expect(decorationFor("clean")).toBeUndefined();
    // `gitDecoration.*` is contributed by VS Code's git extension, which does not exist here: an id
    // from it resolves to no CSS variable at all and the badge would be uncoloured.
    for (const status of ["modified", "added", "untracked", "deleted", "renamed", "conflicted", "ignored"] as const) {
      expect(decorationFor(status)!.color.startsWith("gitDecoration.")).toBe(false);
    }
    expect(decorationFor("ignored")).toEqual({ letter: "I", color: "descriptionForeground", tooltip: "Ignored" });
  });

  /**
   * The badge is the theme's own ok / warn / error, not VS Code's stock palette (owner,
   * 2026-10-21): every colour id a badge uses is one CADRE's theme maps to one of its tokens.
   */
  it("paints every badge in a colour CADRE's theme maps", () => {
    const tokens: Record<string, string> = {
      "--color-warn": "#aa7700", "--destructive": "#bb2222", "--color-ok": "#118844", "--muted-foreground": "#777777",
    };
    const colors = buildThemeColors((token) => tokens[token] ?? "#000000");
    expect(colors["list.warningForeground"]).toBe("#aa7700");
    expect(colors["list.errorForeground"]).toBe("#bb2222");
    expect(colors["charts.green"]).toBe("#118844");
    for (const status of ["modified", "added", "untracked", "deleted", "renamed", "conflicted", "ignored"] as const) {
      expect(colors[decorationFor(status)!.color]).toBeDefined();
    }
  });
});
