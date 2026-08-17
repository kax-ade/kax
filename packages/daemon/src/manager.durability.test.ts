import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentAdapter, NormalizedEvent } from "./adapter/index.js";
import { AsyncEventQueue } from "./adapter/index.js";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { TranscriptVault } from "./conversation/vault.js";

const flush = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 10); });
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-dur-"));
  dirs.push(dir);
  return dir;
}

function adapter(starts: { args: Record<string, unknown> | undefined }[]): AgentAdapter {
  return {
    id: "rec",
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push({ args: opts.args });
      const queue = new AsyncEventQueue<NormalizedEvent>();
      return {
        events: queue,
        vendorSessionId: "native-1",
        async send() {},
        async respondPermission() {},
        async stop() { queue.close(); },
        async setModel() {},
      };
    },
  };
}

describe("transcript durability (§2.2)", () => {
  it("mirrors an owned transcript into the vault and files it as an artifact", async () => {
    const dir = tempDir();
    const transcript = join(dir, "vendor", "native-1.jsonl");
    rmSync(join(dir, "vendor"), { recursive: true, force: true });
    writeFileSync(join(dir, "native-1.jsonl"), `{"turn":1}\n`);
    const vault = new TranscriptVault(join(dir, "vault"));
    const artifacts: { nativeSessionId: string; owned: boolean }[] = [];
    const registry = new AdapterRegistry();
    registry.register(adapter([]));

    const mgr = new SessionManager({
      registry,
      newId: () => "s-1",
      newConversationId: () => "c-1",
      now: () => "T",
      vault,
      // Never fires on the timer: the copy under test is the final pass at stop, which is the one
      // that must not lose the session's last turn.
      captureIntervalMs: 1_000_000,
      locateTranscript: async () => join(dir, "native-1.jsonl"),
      conversations: {
        async createConversation() {}, async getConversation() { return null; },
        async recordArtifact(a) { artifacts.push({ nativeSessionId: a.nativeSessionId, owned: a.owned }); },
        async artifactsFor() { return []; }, async conversationForNativeId() { return null; },
        async openBinding() {}, async closeBinding() {}, async liveBinding() { return null; },
        async bindingHistory() { return []; }, async close() {},
      },
    });
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "rec" } },
      { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: () => {} },
    );
    await flush();
    await mgr.stop("s-1");

    expect(readFileSync(vault.copyPath("claude", "native-1"), "utf8")).toBe(`{"turn":1}\n`);
    expect(artifacts).toEqual([{ nativeSessionId: "native-1", owned: true }]);
    expect(existsSync(transcript)).toBe(false);
  });

  it("still captures on shutdown, not only on a single stop", async () => {
    // stopAll clears the conversation map the capture pass reads to know what it is copying, so
    // running the final passes after that clear silently skipped every copy on daemon shutdown.
    const dir = tempDir();
    writeFileSync(join(dir, "native-1.jsonl"), `{"turn":1}\n`);
    const vault = new TranscriptVault(join(dir, "vault"));
    const registry = new AdapterRegistry();
    registry.register(adapter([]));
    const mgr = new SessionManager({
      registry,
      newId: () => "s-1",
      newConversationId: () => "c-1",
      now: () => "T",
      vault,
      captureIntervalMs: 1_000_000,
      locateTranscript: async () => join(dir, "native-1.jsonl"),
    });
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "rec" } },
      { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: () => {} },
    );
    await flush();
    await mgr.stopAll();

    expect(readFileSync(vault.copyPath("claude", "native-1"), "utf8")).toBe(`{"turn":1}\n`);
  });

  it("never copies a human-started mirror — it is not CADRE's to duplicate", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "native-1.jsonl"), `{"turn":1}\n`);
    const vault = new TranscriptVault(join(dir, "vault"));
    let located = 0;
    const mgr = new SessionManager({
      registry: new AdapterRegistry(),
      now: () => "T",
      vault,
      captureIntervalMs: 1_000_000,
      locateTranscript: async () => { located += 1; return join(dir, "native-1.jsonl"); },
    });
    const queue = new AsyncEventQueue<NormalizedEvent>();
    mgr.adopt({
      sessionId: "mirror-1", machineId: "m", vendor: "claude", cwd: "/x",
      agent: { events: queue, async send() {}, async respondPermission() {}, async stop() { queue.close(); } },
    });
    await flush();
    await mgr.stop("mirror-1");

    expect(existsSync(vault.copyPath("claude", "mirror-1"))).toBe(false);
    // Not even looked for: a mirror has no conversation of its own, so no capture pass may run.
    expect(located).toBe(0);
  });

  it("restores a swept transcript before invoking native resume", async () => {
    // Durability layer 3, at the seam that matters: the vendor deleted the file, so `--resume` would
    // fail — CADRE puts it back and then resumes unchanged.
    const dir = tempDir();
    const vendorPath = join(dir, "vendor", "native-1.jsonl");
    const vault = new TranscriptVault(join(dir, "vault"));
    writeFileSync(join(dir, "seed.jsonl"), `{"turn":1}\n`);
    await vault.capture("claude", "native-1", join(dir, "seed.jsonl"));

    const starts: { args: Record<string, unknown> | undefined }[] = [];
    const registry = new AdapterRegistry();
    registry.register(adapter(starts));
    const events: DaemonEventMsg[] = [];
    const mgr = new SessionManager({
      registry,
      newId: () => "s-1",
      newConversationId: () => "c-1",
      now: () => "T",
      vault,
      captureIntervalMs: 1_000_000,
      // The vendor has swept it: nothing to find.
      locateTranscript: async () => null,
      vendorTranscriptPath: () => vendorPath,
    });
    mgr.onEvent((e) => events.push(e));
    mgr.handle(
      { type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: { adapterId: "rec" } },
      { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: () => {} },
    );
    await flush();

    mgr.handle(
      { type: "session.rebind", sessionId: "s-1", to: { endpoint: "https://proxy.test" }, acceptTier: "T1", interrupt: false },
      { connectionId: "conn", identity: { userId: "u", name: "U" }, reply: (e) => events.push(e) },
    );
    await flush();

    expect(readFileSync(vendorPath, "utf8")).toBe(`{"turn":1}\n`);
    expect(starts).toHaveLength(2);
    expect(starts[1]!.args).toMatchObject({ resume: "native-1" });
    await mgr.stopAll();
  });
});
