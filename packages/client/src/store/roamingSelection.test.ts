import { afterEach, describe, expect, it, vi } from "vitest";
import type { SelectionMemoryState } from "@cadre/protocol";
import { SelectionMemoryUnsupportedError } from "../relay/selectionMemory.js";
import type { JoinedServer } from "./context.js";
import { createRoamingSelectionSync } from "./roamingSelection.js";
import {
  emptySelectionMemory,
  extractRelaySelectionMemory,
  mergeRelaySelectionMemory,
  rememberMachine,
  rememberProject,
  rememberSession,
  type SelectionMemory,
} from "./selectionMemory.js";

const SERVER_A: JoinedServer = {
  serverId: "https://relay.example#u-1",
  relayUrl: "https://relay.example",
  userId: "u-1",
  displayName: "Alice",
  publicKey: "pk",
  secretKey: "sk",
};

const SERVER_B: JoinedServer = {
  serverId: "https://other.example#u-1",
  relayUrl: "https://other.example",
  userId: "u-1",
  displayName: "Alice",
  publicKey: "pk2",
  secretKey: "sk2",
};

describe("extractRelaySelectionMemory / mergeRelaySelectionMemory", () => {
  it("extracts only the requested relay's non-empty workspaces and never local scopes", () => {
    let mem: SelectionMemory = emptySelectionMemory();
    mem = rememberProject(mem, { contextId: "local" }, "cwd:/local-repo");
    mem = rememberSession(mem, { contextId: "local" }, "cwd:/local-repo", "s-local");
    mem = rememberProject(mem, { contextId: SERVER_A.serverId }, "org:pre-tree");
    mem = rememberProject(mem, { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:p-1");
    mem = rememberMachine(mem, { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "m-1");
    mem = rememberSession(mem, { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:p-1", "s-1");
    mem = rememberProject(mem, { contextId: SERVER_B.serverId, workspaceId: "w-b" }, "org:p-b");

    expect(extractRelaySelectionMemory(mem, SERVER_A.serverId)).toEqual({
      projects: { "w-1": "org:p-1" },
      machines: { "w-1": "m-1" },
      sessions: { "w-1\norg:p-1": "s-1" },
    });
    expect(extractRelaySelectionMemory(mem, "local")).toEqual({
      projects: {},
      machines: {},
      sessions: {},
    });
  });

  it("merges remote state for one relay while preserving local and other servers", () => {
    let mem: SelectionMemory = emptySelectionMemory();
    mem = rememberProject(mem, { contextId: "local" }, "cwd:/local-repo");
    mem = rememberProject(mem, { contextId: SERVER_B.serverId, workspaceId: "w-b" }, "org:p-b");
    mem = rememberProject(mem, { contextId: SERVER_A.serverId, workspaceId: "w-old" }, "org:old");

    const remote: SelectionMemoryState = {
      projects: { "w-1": "org:p-remote" },
      machines: { "w-1": "m-remote" },
      sessions: { "w-1\norg:p-remote": "s-remote" },
    };
    const merged = mergeRelaySelectionMemory(mem, SERVER_A.serverId, remote);
    expect(merged.projects["local\n"]).toBe("cwd:/local-repo");
    expect(merged.projects[`${SERVER_B.serverId}\nw-b`]).toBe("org:p-b");
    expect(merged.projects[`${SERVER_A.serverId}\nw-old`]).toBeUndefined();
    expect(merged.projects[`${SERVER_A.serverId}\nw-1`]).toBe("org:p-remote");
    expect(merged.machines[`${SERVER_A.serverId}\nw-1`]).toBe("m-remote");
    expect(merged.sessions[`${SERVER_A.serverId}\nw-1\norg:p-remote`]).toBe("s-remote");

    // Merging identical remote state returns identity.
    expect(mergeRelaySelectionMemory(merged, SERVER_A.serverId, remote)).toBe(merged);
  });
});

describe("createRoamingSelectionSync (#2064)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("enforces the upload gate: refuses to PUT before the first authoritative GET", async () => {
    let mem = rememberProject(emptySelectionMemory(), { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:p1");
    const fetchRemote = vi.fn().mockRejectedValue(new Error("offline"));
    const putRemote = vi.fn();
    const sync = createRoamingSelectionSync({
      getMemory: () => mem,
      applyRemote: vi.fn(),
      fetchRemote,
      putRemote,
      debounceMs: 10,
    });

    // Selection changes before hydrate: zero PUTs.
    sync.onSelectionChanged(SERVER_A);
    await sync.flushNow(SERVER_A);
    expect(putRemote).not.toHaveBeenCalled();

    // Failed GET leaves gate closed: still zero PUTs.
    await sync.hydrate(SERVER_A);
    mem = rememberProject(mem, { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:p2");
    sync.onSelectionChanged(SERVER_A);
    await sync.flushNow(SERVER_A);
    expect(putRemote).not.toHaveBeenCalled();
    sync.dispose();
  });

  it("hydrates remote state on 200 and uploads subsequent changes with lineage baseUpdatedAt", async () => {
    vi.useFakeTimers();
    let mem = emptySelectionMemory();
    const applyRemote = vi.fn((serverId: string, remote: SelectionMemoryState) => {
      mem = mergeRelaySelectionMemory(mem, serverId, remote);
    });
    const fetchRemote = vi.fn().mockResolvedValue({
      version: 1,
      state: { projects: { "w-1": "org:p1" }, machines: { "w-1": "m-1" }, sessions: {} },
      updatedAt: "2026-12-07T09:00:00.000Z",
    });
    const putRemote = vi.fn().mockResolvedValue({
      ok: true as const,
      version: 1,
      updatedAt: "2026-12-07T09:00:05.000Z",
    });

    const sync = createRoamingSelectionSync({
      getMemory: () => mem,
      applyRemote,
      fetchRemote,
      putRemote,
      debounceMs: 50,
    });

    await sync.hydrate(SERVER_A);
    expect(applyRemote).toHaveBeenCalledWith(
      SERVER_A.serverId,
      { projects: { "w-1": "org:p1" }, machines: { "w-1": "m-1" }, sessions: {} },
      { forceActive: false },
    );
    expect(putRemote).not.toHaveBeenCalled();

    // Local-only scope changes trigger ZERO uploads.
    mem = rememberProject(mem, { contextId: "local" }, "cwd:/my-local");
    sync.onSelectionChanged(SERVER_A);
    await vi.advanceTimersByTimeAsync(100);
    expect(putRemote).not.toHaveBeenCalled();

    // Relay workspace change triggers debounced PUT carrying baseUpdatedAt.
    mem = rememberProject(mem, { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:p2");
    sync.onSelectionChanged(SERVER_A);
    await vi.advanceTimersByTimeAsync(60);
    expect(putRemote).toHaveBeenCalledTimes(1);
    expect(putRemote.mock.calls[0]![1]).toEqual({
      version: 1,
      baseUpdatedAt: "2026-12-07T09:00:00.000Z",
      state: { projects: { "w-1": "org:p2" }, machines: { "w-1": "m-1" }, sessions: {} },
    });
    sync.dispose();
  });

  it("uploads local relay selections after authoritative 404, and yields to remote on 409 conflict", async () => {
    vi.useFakeTimers();
    let mem = rememberProject(emptySelectionMemory(), { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:local-choice");
    const applyRemote = vi.fn((serverId: string, remote: SelectionMemoryState) => {
      mem = mergeRelaySelectionMemory(mem, serverId, remote);
    });
    const fetchRemote = vi.fn().mockResolvedValue(null); // 404: never written
    const putRemote = vi.fn().mockResolvedValueOnce({
      ok: false as const,
      conflict: {
        error: "selection memory conflict",
        version: 1,
        state: { projects: { "w-1": "org:other-device" }, machines: {}, sessions: {} },
        updatedAt: "2026-12-07T09:01:00.000Z",
      },
    });

    const sync = createRoamingSelectionSync({
      getMemory: () => mem,
      applyRemote,
      fetchRemote,
      putRemote,
      debounceMs: 25,
    });

    await sync.hydrate(SERVER_A);
    await vi.advanceTimersByTimeAsync(30);
    expect(putRemote).toHaveBeenCalledTimes(1);
    expect(putRemote.mock.calls[0]![1].baseUpdatedAt).toBeNull();
    // 409 -> remote revision wins and replaces local server slice with forceActive: true.
    expect(applyRemote).toHaveBeenCalledWith(
      SERVER_A.serverId,
      { projects: { "w-1": "org:other-device" }, machines: {}, sessions: {} },
      { forceActive: true },
    );
    expect(mem.projects[`${SERVER_A.serverId}\nw-1`]).toBe("org:other-device");
    sync.dispose();
  });

  it("disables cleanly when an older relay answers 501/405", async () => {
    const mem = rememberProject(emptySelectionMemory(), { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:p1");
    const fetchRemote = vi.fn().mockRejectedValue(new SelectionMemoryUnsupportedError(501));
    const putRemote = vi.fn();
    const sync = createRoamingSelectionSync({
      getMemory: () => mem,
      applyRemote: vi.fn(),
      fetchRemote,
      putRemote,
      debounceMs: 10,
    });

    await sync.hydrate(SERVER_A);
    // Second hydrate is a no-op once disabled.
    await sync.hydrate(SERVER_A);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    sync.onSelectionChanged(SERVER_A);
    await sync.flushNow(SERVER_A);
    expect(putRemote).not.toHaveBeenCalled();
    sync.dispose();
  });

  it("preserves local selection changes made while hydration GET is in flight and uploads them", async () => {
    vi.useFakeTimers();
    let mem = emptySelectionMemory();
    let resolveGet!: (val: { version: number; state: SelectionMemoryState; updatedAt: string }) => void;
    const fetchRemote = vi.fn().mockImplementation(
      () => new Promise((resolve) => { resolveGet = resolve; }),
    );
    const putRemote = vi.fn().mockResolvedValue({
      ok: true as const,
      version: 1,
      updatedAt: "2026-12-07T09:05:00.000Z",
    });
    const applyRemote = vi.fn();

    const sync = createRoamingSelectionSync({
      getMemory: () => mem,
      applyRemote,
      fetchRemote,
      putRemote,
      debounceMs: 25,
    });

    const hydratePromise = sync.hydrate(SERVER_A);
    // User picks a project while GET is still in flight.
    mem = rememberProject(mem, { contextId: SERVER_A.serverId, workspaceId: "w-1" }, "org:user-choice");
    sync.onSelectionChanged(SERVER_A);

    resolveGet({
      version: 1,
      state: { projects: { "w-1": "org:older-remote" }, machines: {}, sessions: {} },
      updatedAt: "2026-12-07T09:00:00.000Z",
    });
    await hydratePromise;

    // Must NOT overwrite the user's fresh choice, and must upload it with the fetched baseUpdatedAt.
    expect(applyRemote).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30);
    expect(putRemote).toHaveBeenCalledTimes(1);
    expect(putRemote.mock.calls[0]![1]).toEqual({
      version: 1,
      baseUpdatedAt: "2026-12-07T09:00:00.000Z",
      state: { projects: { "w-1": "org:user-choice" }, machines: {}, sessions: {} },
    });
    sync.dispose();
  });

  it("revalidates on reconnect hydrate and applies newer remote selections", async () => {
    let mem = emptySelectionMemory();
    const applyRemote = vi.fn((serverId: string, remote: SelectionMemoryState) => {
      mem = mergeRelaySelectionMemory(mem, serverId, remote);
    });
    const fetchRemote = vi
      .fn()
      .mockResolvedValueOnce({
        version: 1,
        state: { projects: { "w-1": "org:v1" }, machines: {}, sessions: {} },
        updatedAt: "2026-12-07T09:00:00.000Z",
      })
      .mockResolvedValueOnce({
        version: 1,
        state: { projects: { "w-1": "org:v2-from-other-device" }, machines: {}, sessions: {} },
        updatedAt: "2026-12-07T09:10:00.000Z",
      });

    const sync = createRoamingSelectionSync({
      getMemory: () => mem,
      applyRemote,
      fetchRemote,
      putRemote: vi.fn(),
      debounceMs: 25,
    });

    await sync.hydrate(SERVER_A);
    expect(mem.projects[`${SERVER_A.serverId}\nw-1`]).toBe("org:v1");

    // Reconnect triggers hydrate again -> picks up v2 from other device.
    await sync.hydrate(SERVER_A);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    expect(applyRemote).toHaveBeenLastCalledWith(
      SERVER_A.serverId,
      { projects: { "w-1": "org:v2-from-other-device" }, machines: {}, sessions: {} },
      { forceActive: true },
    );
    expect(mem.projects[`${SERVER_A.serverId}\nw-1`]).toBe("org:v2-from-other-device");
    sync.dispose();
  });
});
