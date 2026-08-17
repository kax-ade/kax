import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AsyncEventQueue, type AgentAdapter, type AgentSession, type NormalizedEvent, type SpawnOptions } from "./adapter/index.js";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { ArchiveInfo, Vendor } from "@cadre/protocol";
import { SessionKeyStore } from "./archive/key-store.js";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";

function openAdapter(vendor: Vendor = "claude", vendorSessionId?: string, id = "open"): AgentAdapter & { sessions: AgentSession[]; starts: SpawnOptions[] } {
  const sessions: AgentSession[] = [];
  const starts: SpawnOptions[] = [];
  return {
    id,
    vendor,
    capabilities: { interactiveApprovals: true },
    sessions,
    starts,
    async start(opts) {
      starts.push(opts);
      const queue = new AsyncEventQueue<NormalizedEvent>();
      const session: AgentSession = {
        events: queue,
        vendorSessionId,
        async send() {},
        async respondPermission() {},
        async stop() { queue.close(); },
      };
      sessions.push(session);
      return session;
    },
  };
}

function archiveInfo(overrides: Partial<ArchiveInfo> = {}): ArchiveInfo {
  const owner = generateSigningKeyPair();
  return {
    id: "A1",
    sessionId: "s-1",
    workspaceId: "w-1",
    ownerUserId: "u-owner",
    vendor: "claude",
    status: "active",
    currentKeyId: 0,
    chunkCount: 0,
    totalBytes: 0,
    createdAt: 0,
    updatedAt: 0,
    ownerRecoveryPublicKey: owner.publicKey,
    orgRecoveryPublicKey: null,
    ...overrides,
  };
}

function archiveClient() {
  return {
    createArchive: vi.fn((body: { sessionId: string; vendor: Vendor }) => Promise.resolve(archiveInfo({
      sessionId: body.sessionId,
      vendor: body.vendor,
    }))),
    findArchive: vi.fn(() => Promise.resolve(null)),
    getArchiveContents: vi.fn(),
    patchStatus: vi.fn(() => Promise.resolve(archiveInfo({ status: "complete" }))),
    registerChunk: vi.fn(),
    confirmChunk: vi.fn(),
    postKeyWrap: vi.fn(() => Promise.resolve()),
    rotateKeyEpoch: vi.fn(() => Promise.resolve({ newKeyId: 1 })),
    putObject: vi.fn(),
  };
}

function tempTranscript(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-archive-manager-"));
  const path = join(dir, "session.jsonl");
  writeFileSync(path, "");
  return path;
}

describe("SessionManager archive wiring", () => {
  it("starts an archiver for spawned app-managed sessions when archive deps exist", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const client = archiveClient();
    const transcriptPath = tempTranscript();
    const locateTranscript = vi.fn(() => Promise.resolve(transcriptPath));
    const manager = new SessionManager({
      registry,
      newId: () => "s-1",
      now: () => "T",
      sessionKeyStore: new SessionKeyStore(),
      archive: {
        client,
        locateTranscript,
        ownerUserIdFor: () => Promise.resolve("u-owner"),
        workspaceIdFor: () => Promise.resolve("w-1"),
      },
    });

    manager.handle(
      { type: "session.spawn", machineId: "m-1", vendor: "claude", cwd: "/x", args: { adapterId: "open" } },
      { connectionId: "c-1", identity: { userId: "u-owner", name: "Owner" }, reply: () => {} },
    );

    await vi.waitFor(() => expect(client.createArchive).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "s-1", machineId: "m-1" })));
    expect(locateTranscript).toHaveBeenCalledWith("claude", "s-1", undefined);
    await manager.stopAll();
  });

  it("spawns without archive deps without throwing", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const manager = new SessionManager({ registry, newId: () => "s-1", now: () => "T" });
    manager.handle({ type: "session.spawn", machineId: "m-1", vendor: "claude", cwd: "/x", args: { adapterId: "open" } });
    await vi.waitFor(() => expect(manager.listSessionSummaries().map((s) => s.sessionId)).toEqual(["s-1"]));
    await manager.stopAll();
  });

  it("finalizes an archiver when a session is stopped", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const client = archiveClient();
    const manager = new SessionManager({
      registry,
      newId: () => "s-1",
      now: () => "T",
      sessionKeyStore: new SessionKeyStore(),
      archive: {
        client,
        locateTranscript: () => Promise.resolve(tempTranscript()),
        ownerUserIdFor: () => Promise.resolve("u-owner"),
        workspaceIdFor: () => Promise.resolve("w-1"),
      },
    });
    manager.handle(
      { type: "session.spawn", machineId: "m-1", vendor: "claude", cwd: "/x", args: { adapterId: "open" } },
      { connectionId: "c-1", identity: { userId: "u-owner", name: "Owner" }, reply: () => {} },
    );
    await vi.waitFor(() => expect(client.createArchive).toHaveBeenCalled());

    await manager.stop("s-1");

    expect(client.patchStatus).toHaveBeenCalledWith("s-1", { status: "complete" });
  });

  it("starts an archiver when a discovered conversation is awakened", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter("claude", undefined, "claude"));
    const mirrorQueue = new AsyncEventQueue<NormalizedEvent>();
    const mirror: AgentSession = {
      events: mirrorQueue,
      async send() {},
      async respondPermission() {},
      async stop() { mirrorQueue.close(); },
    };
    const client = archiveClient();
    const locateTranscript = vi.fn(() => Promise.resolve(tempTranscript()));
    const manager = new SessionManager({
      registry,
      newId: (() => {
        let i = 0;
        return () => ["app-1"][i++] ?? `extra-${i}`;
      })(),
      now: () => "T",
      sessionKeyStore: new SessionKeyStore(),
      archive: {
        client,
        locateTranscript,
        ownerUserIdFor: () => Promise.resolve("u-owner"),
        workspaceIdFor: () => Promise.resolve("w-1"),
      },
    });
    manager.adopt({
      sessionId: "mirror-1",
      machineId: "m-1",
      vendor: "claude",
      cwd: "/x",
      agent: mirror,
      resumeId: "mirror-1",
    });

    manager.handle(
      { type: "session.takeover", sessionId: "mirror-1", userId: "u-owner", clientMsgId: "c-1", force: false },
      { connectionId: "c-1", identity: { userId: "u-owner", name: "Owner" }, reply: () => {} },
    );

    // The **same** session id: awakening resumes the conversation in place, so the archive it
    // starts belongs to the entry that was already on the roster rather than to a fork beside it.
    await vi.waitFor(() => expect(client.createArchive).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "mirror-1", machineId: "m-1" })));
    expect(locateTranscript).toHaveBeenCalledWith("claude", "mirror-1", undefined);
    await manager.stopAll();
  });

  it("handles session.rotate-key by rotating the active archiver and notifying the forwarder hook", async () => {
    const registry = new AdapterRegistry();
    registry.register(openAdapter());
    const client = archiveClient();
    const sessionKeyStore = new SessionKeyStore();
    const rotated: { sessionId: string; key: string }[] = [];
    const manager = new SessionManager({
      registry,
      newId: () => "s-1",
      now: () => "T",
      sessionKeyStore,
      onSessionKeyRotated: (sessionId, key) => {
        rotated.push({ sessionId, key });
      },
      archive: {
        client,
        locateTranscript: () => Promise.resolve(tempTranscript()),
        ownerUserIdFor: () => Promise.resolve("u-owner"),
        workspaceIdFor: () => Promise.resolve("w-1"),
      },
    });

    manager.handle(
      { type: "session.spawn", machineId: "m-1", vendor: "claude", cwd: "/x", args: { adapterId: "open" } },
      { connectionId: "c-1", identity: { userId: "u-owner", name: "Owner" }, reply: () => {} },
    );
    await vi.waitFor(() => expect(client.createArchive).toHaveBeenCalled());
    const oldKey = sessionKeyStore.get("s-1");

    await manager.handleSessionRotateKey({
      type: "session.rotate-key",
      sessionId: "s-1",
      archiveId: "A1",
      newKeyId: 1,
    });

    const newKey = sessionKeyStore.get("s-1");
    expect(newKey).toBeDefined();
    expect(newKey).not.toBe(oldKey);
    expect(client.postKeyWrap).toHaveBeenCalledWith("s-1", expect.objectContaining({ keyId: 1, recipient: "owner" }));
    // start() publishes once the epoch is established, so the rotation is the last
    // notification rather than the only one.
    expect(rotated.at(-1)).toEqual({ sessionId: "s-1", key: newKey });
    await manager.stopAll();
  });
});
