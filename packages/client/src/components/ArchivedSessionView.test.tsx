import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ArchiveContentsResponse } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { ArchivedSessionView, toSessionEventMsgs } from "./ArchivedSessionView.js";
import { getArchiveContents } from "../relay/archive.js";
import { ArchiveReadError, readArchive } from "../crypto/archive-reader.js";

vi.mock("../relay/archive.js", () => ({ getArchiveContents: vi.fn() }));
vi.mock("../crypto/archive-reader.js", async () => {
  const actual = await vi.importActual<typeof import("../crypto/archive-reader.js")>("../crypto/archive-reader.js");
  return { ...actual, readArchive: vi.fn() };
});

const contents = {
  archive: {
    id: "a-1",
    sessionId: "s-1",
    workspaceId: "w-1",
    ownerUserId: "u-1",
    vendor: "claude",
    status: "complete",
    currentKeyId: 0,
    chunkCount: 1,
    totalBytes: 10,
    createdAt: 1,
    updatedAt: 2,
    ownerRecoveryPublicKey: "UPK",
    orgRecoveryPublicKey: null,
  },
  chunks: [],
  unwraps: [],
  urlTtlSeconds: 60,
} satisfies ArchiveContentsResponse;

function noopController(): Controller {
  return {} as Controller;
}

function activateRelayAccount(account: PersistedRelayAccount, accessToken = "tok-1") {
  const store = createSessionStore();
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.relayUrl });
  store.getState().patchContext(account.relayUrl, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = accessToken;
  });
  return store;
}

describe("ArchivedSessionView", () => {
  beforeEach(() => {
    vi.mocked(getArchiveContents).mockReset();
    vi.mocked(readArchive).mockReset();
  });

  it("loads archive contents, reads with local keys, and renders the transcript", async () => {
    const account: PersistedRelayAccount = {
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
      usk: "USK",
      recoverySecretKey: "USK",
    };
    const store = activateRelayAccount(account);
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockResolvedValue({
      rawJsonl: "",
      bytesRead: 10,
      events: [{ kind: "assistant_text", data: { text: "archived hello" } }],
    });

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );

    expect(await screen.findByText("archived hello")).toBeDefined();
    expect(getArchiveContents).toHaveBeenCalledWith("http://relay.test", "tok-1", "s-1", expect.any(Function));
    expect(readArchive).toHaveBeenCalledWith(contents, {
      uskB64: "USK",
      deviceSecretKeyB64: "device-secret",
      fetchImpl: expect.any(Function),
    });
  });

  it("renders archive read errors", async () => {
    const store = activateRelayAccount({
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockRejectedValue(new ArchiveReadError("no-key", "no unwrap material"));

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );

    await waitFor(() => expect(screen.getByText("Cannot open this archive: no-key")).toBeDefined());
  });

  it("wraps normalized events as SessionEventMsg values", () => {
    expect(toSessionEventMsgs("s-1", [{ kind: "assistant_text", data: { text: "hello" } }])).toEqual([
      {
        type: "session.event",
        sessionId: "s-1",
        seq: 0,
        ts: "1970-01-01T00:00:00.000Z",
        event: { kind: "assistant_text", data: { text: "hello" } },
      },
    ]);
  });
});
