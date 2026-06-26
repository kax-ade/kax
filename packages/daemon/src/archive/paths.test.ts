import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { reconstructClaudePath, reconstructCodexPath } from "./paths.js";

describe("fork-resume path reconstruction", () => {
  it("reconstructs Claude project transcript paths from cwd", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-claude-paths-"));

    const path = await reconstructClaudePath("s-new", "C:\\foo.bar/baz", { projectsRoot: root });

    expect(path).toBe(join(root, "C--foo-bar-baz", "s-new.jsonl"));
    expect((await stat(dirname(path))).isDirectory()).toBe(true);
  });

  it("reconstructs Codex rollout paths matching locateCodex's filename shape", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-codex-paths-"));
    const sessionId = "11111111-2222-4333-8444-555555555555";

    const path = await reconstructCodexPath(sessionId, new Date("2026-06-26T01:02:03.004Z"), { sessionsRoot: root });

    expect(path).toBe(join(root, "2026", "06", "26", `rollout-2026-06-26T01-02-03-004Z-${sessionId}.jsonl`));
    expect((await stat(dirname(path))).isDirectory()).toBe(true);
  });
});
