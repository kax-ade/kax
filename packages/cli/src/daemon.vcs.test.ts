import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonEventMsg } from "@cadre/protocol";
import { FakeAdapter } from "@cadre/adapter";
import { TransportClient } from "@cadre/transport";
import { RelayForwarder, type RelayForwarderOptions } from "cadred";
import { startDaemon, type DaemonHandle } from "./daemon.js";
import { createAdapterRegistry } from "./host.js";

type ProjectLifecycleEvent = Extract<DaemonEventMsg, { type: "project.lifecycle" }>;
type WorktreeListResultEvent = Extract<DaemonEventMsg, { type: "worktree.list.result" }>;
type WorktreeLifecycleEvent = Extract<DaemonEventMsg, { type: "worktree.lifecycle" }>;
type SessionLifecycleEvent = Extract<DaemonEventMsg, { type: "session.lifecycle" }>;

const gitMissing = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return false;
  } catch {
    return true;
  }
})();

let daemon: DaemonHandle | undefined;
let client: TransportClient | undefined;
const cleanupPaths: string[] = [];

afterEach(async () => {
  await client?.close();
  client = undefined;
  await daemon?.stop();
  daemon = undefined;
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("cadre up VCS wiring", () => {
  (gitMissing ? it.skip : it)("routes project/worktree commands and resolves spawn targets", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cadre-vcs-state-"));
    const repo = mkdtempSync(join(tmpdir(), "cadre-vcs-repo-"));
    cleanupPaths.push(stateDir, repo);
    initGitRepo(repo);

    const adapterRegistry = createAdapterRegistry();
    adapterRegistry.register(new FakeAdapter({ scripted: [] }));
    daemon = await startDaemon({ port: 0, stateDir, adapterRegistry });

    client = new TransportClient(`ws://127.0.0.1:${daemon.port}`);
    await client.connect();

    const added = waitForEvent<ProjectLifecycleEvent>(
      client,
      (event): event is ProjectLifecycleEvent => event.type === "project.lifecycle" && event.change === "added",
    );
    client.send({ type: "project.add", machineId: "m1", path: repo });
    const project = (await added).project;

    const listed = waitForEvent<WorktreeListResultEvent>(
      client,
      (event): event is WorktreeListResultEvent => event.type === "worktree.list.result" && event.projectId === project.projectId,
    );
    client.send({ type: "worktree.list", projectId: project.projectId });
    const worktrees = (await listed).worktrees;
    expect(worktrees.some((worktree) => worktree.isPrimary)).toBe(true);

    const created = waitForEvent<WorktreeLifecycleEvent>(
      client,
      (event): event is WorktreeLifecycleEvent => event.type === "worktree.lifecycle" && event.change === "created",
    );
    const spawned = waitForEvent<SessionLifecycleEvent>(
      client,
      (event): event is SessionLifecycleEvent =>
        event.type === "session.lifecycle" &&
        event.change === "created" &&
        event.summary.projectId === project.projectId &&
        event.summary.name === "feat/test",
    );
    client.send({
      type: "session.spawn",
      vendor: "claude",
      machineId: "m1",
      target: { kind: "worktree.new", projectId: project.projectId, ref: "feat/test" },
      args: { adapterId: "fake" },
    });

    const worktree = (await created).worktree;
    const session = await spawned;
    expect(session.summary.projectId).toBe(project.projectId);
    expect(session.summary.worktreeId).toBe(worktree.worktreeId);
    expect(session.summary.name).toBe("feat/test");
  });

  it("relay forwarder routes project.add and fs.listDir to their managers (regression)", async () => {
    // Spy on RelayForwarder.start so no socket is opened.
    const start = vi.spyOn(RelayForwarder.prototype, "start").mockResolvedValue(undefined);
    const configDir = mkdtempSync(join(tmpdir(), "cadre-up-"));
    process.env.CADRE_CONFIG_DIR = configDir;
    writeFileSync(join(configDir, "relay.json"), JSON.stringify({ relayUrl: "http://relay.test", machineId: "m-1", publicKey: "pk", secretKey: "sk" }));
    const tmp = mkdtempSync(join(tmpdir(), "cadre-fs-"));
    try {
      const handle = await startDaemon({ port: 0, relay: true });
      const forwarder = handle.forwarders[0]!;
      const opts = (forwarder as unknown as { options: RelayForwarderOptions }).options;
      const replies: any[] = [];
      const ctx = { connectionId: "c", reply: (e: any) => replies.push(e) };
      // fs.listDir reaches FsManager:
      await opts.handle({ type: "fs.listDir", machineId: "m-1", path: tmp, requestId: "r1" }, ctx);
      await waitForReply(replies, "fs.listDir.result");
      expect(replies.some((r) => r.type === "fs.listDir.result")).toBe(true);
      // project.list reaches ProjectManager (even with no projects added):
      await opts.handle({ type: "project.list" } as any, ctx);
      await waitForReply(replies, "project.list.result");
      expect(replies.some((r) => r.type === "project.list.result")).toBe(true);
      await handle.stop();
    } finally {
      start.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

function initGitRepo(repo: string): void {
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test User");
  writeFileSync(join(repo, "README.md"), "# Test\n", "utf8");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function waitForEvent<T extends DaemonEventMsg>(
  transport: TransportClient,
  predicate: (event: DaemonEventMsg) => event is T,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("timed out waiting for daemon event"));
    }, timeoutMs);
    const unsubscribe = transport.onEvent((event) => {
      if (!predicate(event)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(event);
    });
  });
}

async function waitForReply(replies: any[], type: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    if (replies.some((reply) => reply.type === type)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
