import { act, render, screen, waitFor } from "@testing-library/react";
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
  store.getState().setActiveScope({ contextId: account.accountId });
  store.getState().patchContext(account.accountId, (ctx) => {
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
      accountId: "http://relay.test#u-1",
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

  /**
   * The archive is read **once**, however busy the rest of the app is.
   *
   * Every store write publishes a new state object, and the account selector merges two sources into
   * a fresh object per call - so with no equality check every unrelated transcript line invalidated
   * the load effect: back to "Loading archive...", another relay authentication, another
   * `GET /archives/:id/contents`, another chunk download, another decrypt. A session doing ~25
   * events a second kept the pane flickering indefinitely and never rendered a transcript.
   */
  it("does not re-download the archive when an unrelated session gets an event", async () => {
    const account: PersistedRelayAccount = {
      accountId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
      usk: "USK",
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
    expect(getArchiveContents).toHaveBeenCalledTimes(1);

    // One line of a conversation that has nothing to do with this archive.
    act(() => {
      store.getState().applyEvent({
        type: "session.event",
        sessionId: "some-other-session",
        seq: 1,
        ts: "2026-08-10T10:00:00Z",
        event: { kind: "assistant_text", data: { text: "elsewhere" } },
      });
    });

    // Still the transcript, and no second read of anything.
    expect(screen.queryByText("Loading archive...")).toBeNull();
    expect(screen.getByText("archived hello")).toBeDefined();
    expect(getArchiveContents).toHaveBeenCalledTimes(1);
    expect(readArchive).toHaveBeenCalledTimes(1);
  });

  it("renders archive read errors", async () => {
    const store = activateRelayAccount({
      accountId: "http://relay.test#u-1",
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

    // The reason token is machine-readable, not a message: what a person needs to know is that the
    // archive was never shared with them.
    await waitFor(() => expect(screen.getByText(/none of the keys this archive was sealed to are yours/i)).toBeDefined());
    expect(screen.queryByText(/no-key/)).toBeNull();
  });

  it("passes a relay failure's own explanation through instead of the word 'unknown'", async () => {
    const store = activateRelayAccount({
      accountId: "http://relay.test#u-1", relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk",
      secretKey: "device-secret", displayName: "User",
    });
    // What `relayFailure` builds: status, the relay's detail, and the advice for that status.
    vi.mocked(getArchiveContents).mockRejectedValue(
      new Error("getting archive contents failed (403): not a participant. Your account does not have permission for this"),
    );

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );

    await waitFor(() => expect(screen.getByText(/does not have permission/i)).toBeDefined());
    expect(screen.queryByText(/unknown/i)).toBeNull();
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
