import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AsyncEventQueue, type AgentAdapter, type AgentSession, type NormalizedEvent, type SpawnOptions } from "./adapter/index.js";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { ArchiveInfo, SessionForkEvent, Vendor } from "@cadre/protocol";
import { SessionKeyStore } from "./archive/key-store.js";
import { SessionManager } from "./manager.js";
import { AdapterRegistry } from "./registry.js";

function openAdapter(vendor: Vendor, id: string): AgentAdapter & { starts: SpawnOptions[]; sessions: AgentSession[] } {
  const starts: SpawnOptions[] = [];
  const sessions: AgentSession[] = [];
  return {
    id,
    vendor,
    starts,
    sessions,
    capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts);
      const queue = new AsyncEventQueue<NormalizedEvent>();
      const session: AgentSession = {
        events: queue,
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
    sessionId: "s-new",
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
    patchStatus: vi.fn(() => Promise.resolve(archiveInfo({ status: "complete" }))),
    registerChunk: vi.fn(),
    confirmChunk: vi.fn(),
    postKeyWrap: vi.fn(() => Promise.resolve()),
    rotateKeyEpoch: vi.fn(() => Promise.resolve({ newKeyId: 1 })),
    putObject: vi.fn(),
    getArchiveContents: vi.fn(),
  };
}

function tempTranscript(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-manager-fork-"));
  const path = join(dir, "session.jsonl");
  writeFileSync(path, "{\"type\":\"restored\"}\n");
  return path;
}

describe("SessionManager fork-resume", () => {
  it("restores a Claude archive, starts the restored session, and archives it with parentSessionId", async () => {
    const registry = new AdapterRegistry();
    const adapter = openAdapter("claude", "claude");
    registry.register(adapter);
    const client = archiveClient();
    const transcriptPath = tempTranscript();
    const restoreForkTranscript = vi.fn(async () => transcriptPath);
    const manager = new SessionManager({
      registry,
      now: () => "T",
      sessionKeyStore: new SessionKeyStore(),
      restoreForkTranscript,
      archive: {
        client,
        locateTranscript: vi.fn(() => Promise.resolve(transcriptPath)),
        ownerUserIdFor: () => Promise.resolve("u-owner"),
        workspaceIdFor: () => Promise.resolve("w-1"),
      },
    });
    const event: SessionForkEvent = {
      type: "session.fork",
      archiveSessionId: "s-old",
      newSessionId: "s-new",
      parentSessionId: "s-old",
      vendor: "claude",
      cwd: "C:\\repo",
      workspaceId: "w-1",
    };

    await manager.handleSessionFork(event, { machineId: "m-1", machineSecretKey: "machine-secret", bindingId: "b-1" });

    expect(restoreForkTranscript).toHaveBeenCalledWith(event, expect.objectContaining({
      client,
      machineId: "m-1",
      machineSecretKey: "machine-secret",
    }));
    expect(adapter.starts).toEqual([{ cwd: "C:\\repo", args: { resume: "s-new", forkSession: true, sessionId: "s-new" } }]);
    expect(manager.listSessionSummariesFor("b-1").map((summary) => summary.sessionId)).toEqual(["s-new"]);
    await vi.waitFor(() => expect(client.createArchive).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "s-new",
      machineId: "m-1",
      parentSessionId: "s-old",
    })));
    await manager.stopAll();
  });

  it("uses Codex resumeThreadId when restoring a Codex archive", async () => {
    const registry = new AdapterRegistry();
    const adapter = openAdapter("codex", "codex-app-server");
    registry.register(adapter);
    const client = archiveClient();
    const transcriptPath = tempTranscript();
    const manager = new SessionManager({
      registry,
      now: () => "T",
      sessionKeyStore: new SessionKeyStore(),
      restoreForkTranscript: vi.fn(async () => transcriptPath),
      archive: {
        client,
        locateTranscript: vi.fn(() => Promise.resolve(null)),
        ownerUserIdFor: () => Promise.resolve("u-owner"),
        workspaceIdFor: () => Promise.resolve("w-1"),
      },
    });

    await manager.handleSessionFork({
      type: "session.fork",
      archiveSessionId: "codex-old",
      newSessionId: "11111111-2222-4333-8444-555555555555",
      parentSessionId: "codex-old",
      vendor: "codex",
      cwd: "C:\\repo",
      workspaceId: "w-1",
    }, { machineId: "m-1", machineSecretKey: "machine-secret" });

    expect(adapter.starts).toEqual([{
      cwd: "C:\\repo",
      args: { resumeThreadId: "11111111-2222-4333-8444-555555555555" },
    }]);
    await manager.stopAll();
  });
});
