import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import type { VcsProvider } from "./provider.js";

export interface ProviderConformanceFixture {
  provider: VcsProvider;
  projectPath: string;
  cleanup(): Promise<void>;
}

export type ProviderConformanceFixtureFactory = (
  provider: VcsProvider,
) => ProviderConformanceFixture | Promise<ProviderConformanceFixture>;

export function runProviderConformance(
  makeProvider: () => VcsProvider,
  makeFixture: ProviderConformanceFixtureFactory,
): void {
  const sample = makeProvider();
  const supportsWorktrees = sample.capabilities.isolation === "worktree" && sample.capabilities.branches;
  const supportsFileStatus = sample.capabilities.fileStatus;

  describe(`${sample.kind} VcsProvider conformance`, () => {
    it("advertises self-consistent capabilities", () => {
      expect(sample.kind.length).toBeGreaterThan(0);
      expect(sample.refKind.length).toBeGreaterThan(0);
      if (sample.capabilities.merge) {
        expect(sample.capabilities.branches).toBe(true);
        expect(sample.capabilities.isolation).not.toBe("none");
      }
      if (sample.capabilities.stage) expect(sample.capabilities.fileStatus).toBe(true);
    });

    it("detects the fixture root", async () => {
      await withFixture(makeProvider, makeFixture, async ({ provider, projectPath }) => {
        const detected = await provider.detectRoot(projectPath);
        expect(normalize(detected?.root ?? "")).toBe(normalize(projectPath));
      });
    });

    if (supportsWorktrees) {
      it("adds, lists, and removes a worktree", async () => {
        await withFixture(makeProvider, makeFixture, async ({ provider, projectPath }) => {
          const ref = `conf/add-${randomUUID()}`;
          const dest = join(dirname(projectPath), `wt-${randomUUID()}`);
          const worktree = await provider.addWorktree({ projectPath, ref, base: "main", dest });
          expect(worktree.ref).toContain(ref);
          expect((await provider.listWorktrees(projectPath)).some((entry) => normalize(entry.path) === normalize(dest))).toBe(true);
          await provider.removeWorktree({ projectPath, worktreePath: dest, ref, deleteRef: true });
          expect((await provider.listWorktrees(projectPath)).some((entry) => normalize(entry.path) === normalize(dest))).toBe(false);
        });
      });
    } else {
      it.skip("adds, lists, and removes a worktree", () => {});
    }

    if (supportsFileStatus) {
      it("reports clean then dirty status", async () => {
        await withFixture(makeProvider, makeFixture, async ({ provider, projectPath }) => {
          expect((await provider.status(projectPath)).state).toBe("clean");
          await writeFile(join(projectPath, "a.txt"), "2\n");
          const status = await provider.status(projectPath);
          expect(status.state).toBe("dirty");
          expect(status.changedFiles).toBeGreaterThan(0);
        });
      });

      it("classifies a modified file", async () => {
        await withFixture(makeProvider, makeFixture, async ({ provider, projectPath }) => {
          await writeFile(join(projectPath, "a.txt"), "2\n");
          const files = await provider.fileStatuses(projectPath);
          expect(files.find((file) => file.path === "a.txt")?.status).toBe("modified");
        });
      });
    } else {
      it.skip("reports clean then dirty status", () => {});
      it.skip("classifies a modified file", () => {});
    }
  });
}

async function withFixture(
  makeProvider: () => VcsProvider,
  makeFixture: ProviderConformanceFixtureFactory,
  run: (fixture: ProviderConformanceFixture) => Promise<void>,
): Promise<void> {
  const fixture = await makeFixture(makeProvider());
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}
