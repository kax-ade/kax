import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NormalizedEvent } from "@cadre/adapter/normalize";
import type { ArchiveContentsResponse } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { JoinedServer } from "../store/context.js";
import { ARCHIVE_SEQ_END, ArchivedSessionView, toSessionEventMsgs } from "./ArchivedSessionView.js";
import { deleteArchive, getArchiveContents } from "../relay/archive.js";
import { ArchiveReadError, readArchive, type ArchiveReadResult } from "../crypto/archive-reader.js";

vi.mock("../relay/archive.js", () => ({
  getArchiveContents: vi.fn(),
  deleteArchive: vi.fn(),
  getMachineRelayKey: vi.fn(async () => undefined),
}));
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

/** A read that holds the whole file: no seam, nothing more to load. */
function wholeArchive(events: NormalizedEvent[]): ArchiveReadResult {
  return { events, rawJsonl: "", bytesRead: 10, windowStart: 0, declaredTotalBytes: 10, vendor: "claude", source: "raw" };
}

/**
 * A read that holds only the tail, with `loadMore` handing back the next step.
 *
 * `steps` is what each successive call yields, oldest history first in each - i.e. what the reader
 * sees after scrolling up once, twice, and so on.
 */
function windowedArchive(events: NormalizedEvent[], steps: NormalizedEvent[][]): ArchiveReadResult {
  const step = (index: number, held: NormalizedEvent[]): ArchiveReadResult => {
    const next = steps[index];
    const result: ArchiveReadResult = {
      events: held,
      rawJsonl: "",
      bytesRead: 1024 * (index + 1),
      windowStart: 4096 - 1024 * index,
      declaredTotalBytes: 8192,
      vendor: "claude",
      source: "raw",
    };
    if (next !== undefined) result.loadMore = async () => step(index + 1, [...next, ...held]);
    return result;
  };
  return step(0, events);
}

function activateRelayServer(server: JoinedServer, accessToken = "tok-1") {
  const store = createSessionStore();
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  store.getState().patchContext(server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = accessToken;
  });
  return store;
}

describe("ArchivedSessionView", () => {
  beforeEach(() => {
    vi.mocked(getArchiveContents).mockReset();
    vi.mocked(deleteArchive).mockReset();
    vi.mocked(readArchive).mockReset();
  });

  it("loads archive contents, reads with local keys, and renders the transcript", async () => {
    const server: JoinedServer = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
      usk: "USK",
      recoverySecretKey: "USK",
    };
    const store = activateRelayServer(server);
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockResolvedValue(wholeArchive([{ kind: "assistant_text", data: { text: "archived hello" } }]));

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
      machineKeyPins: expect.objectContaining({
        get: expect.any(Function),
        trust: expect.any(Function),
      }),
    });
  });

  it("renders raw plaintext honesty banner, partial status warning, and owner delete confirmation", async () => {
    const server: JoinedServer = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    };
    const store = activateRelayServer(server);
    const rawPartial: ArchiveContentsResponse = {
      ...contents,
      archive: { ...contents.archive, archiveMode: "raw", status: "partial" },
      chunks: [{ index: 0, keyId: 0, nonce: "", encoding: "raw", size: 10, getUrl: "https://obj/0" }],
    };
    vi.mocked(getArchiveContents).mockResolvedValue(rawPartial);
    vi.mocked(readArchive).mockResolvedValue(wholeArchive([{ kind: "assistant_text", data: { text: "raw hello" } }]));
    vi.mocked(deleteArchive).mockResolvedValue({ deleted: true, sessionId: "s-1", deletedObjects: 1 });
    const onDeleted = vi.fn();

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" onDeleted={onDeleted} fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );

    expect(await screen.findByText("raw hello")).toBeDefined();
    expect(document.querySelector("[data-archive-mode='raw']")).not.toBeNull();
    expect(document.querySelector("[data-archive-status='partial']")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /delete archive/i }));
    fireEvent.click(screen.getByRole("button", { name: /delete permanently/i }));
    await waitFor(() => expect(deleteArchive).toHaveBeenCalledWith("http://relay.test", "tok-1", "s-1", expect.any(Function)));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
  });

  /**
   * The archive is read **once**, however busy the rest of the app is.
   *
   * Every store write publishes a new state object, and the server selector merges two sources into
   * a fresh object per call - so with no equality check every unrelated transcript line invalidated
   * the load effect: back to "Loading archive...", another relay authentication, another
   * `GET /archives/:id/contents`, another chunk download, another decrypt. A session doing ~25
   * events a second kept the pane flickering indefinitely and never rendered a transcript.
   */
  it("does not re-download the archive when an unrelated session gets an event", async () => {
    const server: JoinedServer = {
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
      usk: "USK",
    };
    const store = activateRelayServer(server);
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockResolvedValue(wholeArchive([{ kind: "assistant_text", data: { text: "archived hello" } }]));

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
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1",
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

  /**
   * A windowed archive says so, and offers the way back up.
   *
   * This is the reversal of #224's policy, and the marker is the whole of the argument. That
   * decision refused to render a prefix because a truncated transcript is indistinguishable from a
   * short conversation - which is true of an *unmarked* one. The alternative it left behind was that
   * a 67 MB session could not be opened at all, so what ships instead is a marked suffix: the reader
   * is told where the record starts and given the control that extends it.
   */
  it("marks a window that starts mid-file and names how much of the archive it holds", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockResolvedValue(
      windowedArchive([{ kind: "assistant_text", data: { text: "the tail" } }], []),
    );

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );

    // The transcript renders - that is the point - and the seam sits above it saying what is missing.
    expect(await screen.findByText("the tail")).toBeDefined();
    await waitFor(() => expect(screen.getByText(/earlier history is above this line/i)).toBeDefined());
    expect(screen.getByText(/1 KB of 8 KB/)).toBeDefined();
    // With no `loadMore`, the honest thing is to say the page will hold no more rather than to offer
    // a button that does nothing.
    expect(screen.getByText(/will not hold any more/i)).toBeDefined();
    expect(screen.queryByRole("button", { name: /load earlier history/i })).toBeNull();
  });

  it("renders no seam when the read holds the whole file", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockResolvedValue(wholeArchive([{ kind: "assistant_text", data: { text: "all of it" } }]));

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );

    expect(await screen.findByText("all of it")).toBeDefined();
    expect(screen.queryByText(/earlier history/i)).toBeNull();
  });

  it("prepends a step of older history without renumbering what is already on screen", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockResolvedValue(windowedArchive(
      [{ kind: "assistant_text", data: { text: "the tail" } }],
      [[{ kind: "assistant_text", data: { text: "one step earlier" } }]],
    ));

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );
    expect(await screen.findByText("the tail")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /load earlier history/i }));

    expect(await screen.findByText("one step earlier")).toBeDefined();
    expect(screen.getByText("the tail")).toBeDefined();
    // The archive was read once; the step came from the window's own `loadMore`, not from a second
    // pass over the relay and every chunk.
    expect(readArchive).toHaveBeenCalledTimes(1);
    expect(getArchiveContents).toHaveBeenCalledTimes(1);
    // And the seam's numbers moved with it.
    expect(screen.getByText(/2 KB of 8 KB/)).toBeDefined();
  });

  it("allows a replacement archive to load older history while the former step is pending", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1", relayUrl: "http://relay.test", userId: "u-1",
      publicKey: "pk", secretKey: "device-secret", displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    const old = windowedArchive([{ kind: "assistant_text", data: { text: "First archive" } }], []);
    old.loadMore = () => new Promise(() => {});
    const replacement = windowedArchive(
      [{ kind: "assistant_text", data: { text: "Replacement archive" } }],
      [[{ kind: "assistant_text", data: { text: "Earlier replacement history" } }]],
    );
    vi.mocked(readArchive).mockResolvedValueOnce(old).mockResolvedValueOnce(replacement);
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const component = (sessionId: string) => (
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId={sessionId} fetchImpl={fetchImpl} />
      </AppProvider>
    );
    const { rerender } = render(component("first"));
    await screen.findByText("First archive");
    fireEvent.click(screen.getByRole("button", { name: /load earlier history/i }));
    rerender(component("second"));
    await screen.findByText("Replacement archive");
    fireEvent.click(screen.getByRole("button", { name: /load earlier history/i }));
    await screen.findByText("Earlier replacement history");
  });

  /**
   * Scrolling to the top of what is loaded is the other way to ask, and the one the request named.
   *
   * The two DOM attributes this reads are `Transcript.tsx`'s. The second is the guard that matters:
   * the transcript windows its own messages, so while its marker still carries `data-holding-back`
   * the top of the scroll box is *not* the beginning of the conversation and a fetch would be
   * premature. jsdom has no layout, so `scrollTop` is defined here rather than measured - what is
   * under test is the decision, not the browser's arithmetic.
   */
  it("fetches on scroll-up only once the transcript is holding nothing back", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    const window = windowedArchive(
      [{ kind: "assistant_text", data: { text: "the tail" } }],
      [[{ kind: "assistant_text", data: { text: "one step earlier" } }]],
    );
    // Asserted on the spy rather than on the DOM: "the text has not appeared yet" would also be true
    // of a step that *was* asked for and has not resolved, which is a test that passes either way.
    const loadMore = vi.fn(window.loadMore!);
    window.loadMore = loadMore;
    vi.mocked(readArchive).mockResolvedValue(window);

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );
    expect(await screen.findByText("the tail")).toBeDefined();
    const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    const marker = document.querySelector<HTMLElement>("[data-transcript-window]")!;
    let scrollTop = 4000;
    /*
      Writable, and it has to be: the last scroll below really does fetch, the step really does land,
      and the restore then writes the offset back. A getter-only stub made that write a `TypeError`
      thrown inside a `MutationObserver` callback - which no assertion here catches, because it is
      raised outside the test's own stack, and which vitest reports as an unhandled error that fails
      the run while every case still reads green. Nothing about this case turns on the value; what it
      needs is somewhere for the product to put it.
    */
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => { scrollTop = value; },
    });

    // Nowhere near the top: nothing to ask for.
    fireEvent.scroll(viewport);
    expect(loadMore).not.toHaveBeenCalled();

    // At the top of the *window*, with the transcript still holding messages back - so the reader
    // has more history in the page already and the network is not the way to it.
    scrollTop = 0;
    marker.setAttribute("data-holding-back", "40");
    fireEvent.scroll(viewport);
    expect(loadMore).not.toHaveBeenCalled();

    // Nothing held back and the reader is at the top: now there really is no more, so fetch.
    marker.removeAttribute("data-holding-back");
    fireEvent.scroll(viewport);
    expect(loadMore).toHaveBeenCalledTimes(1);

    expect(await screen.findByText("one step earlier")).toBeDefined();
  });

  /**
   * The prepended history must not move the reader.
   *
   * `[overflow-anchor:none]` on the viewport means the browser will not preserve their position when
   * content appears above them - it is disabled deliberately, because browser anchoring defeats the
   * transcript's tail-following. So this component restores the offset itself, and it has to wait for
   * the step to actually render: `useExternalStoreRuntime` republishes from a passive effect inside
   * the transcript, so the commit that carries the new messages never re-renders this component.
   */
  it("keeps the reader's distance from the bottom when a step lands above them", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    vi.mocked(readArchive).mockResolvedValue(windowedArchive(
      [{ kind: "assistant_text", data: { text: "the tail" } }],
      [[{ kind: "assistant_text", data: { text: "one step earlier" } }]],
    ));

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );
    expect(await screen.findByText("the tail")).toBeDefined();
    const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    // jsdom lays nothing out, so height has to come from somewhere: the rendered text is a stand-in
    // that grows exactly when the step arrives, which is the signal the restore waits for.
    Object.defineProperty(viewport, "scrollHeight", {
      configurable: true,
      get: () => 1000 + (viewport.textContent?.length ?? 0),
    });
    let scrollTop = 120;
    Object.defineProperty(viewport, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    const before = viewport.scrollHeight;

    fireEvent.click(screen.getByRole("button", { name: /load earlier history/i }));
    expect(await screen.findByText("one step earlier")).toBeDefined();
    await waitFor(() => expect(scrollTop).toBeGreaterThan(120));

    // Distance from the bottom, preserved: the offset moved by exactly the height the content gained.
    expect(scrollTop).toBe(120 + (viewport.scrollHeight - before));
  });

  it("keeps the transcript when a step fails, and says why beside the seam", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1",
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "device-secret",
      displayName: "User",
    });
    vi.mocked(getArchiveContents).mockResolvedValue(contents);
    const window = windowedArchive([{ kind: "assistant_text", data: { text: "the tail" } }], []);
    // A presigned URL lives 300 s, so an expired one is the ordinary way a step fails on a session
    // somebody has been reading for a while.
    window.loadMore = () => Promise.reject(new ArchiveReadError("fetch-failed", "chunk 0:3 returned 403"));
    vi.mocked(readArchive).mockResolvedValue(window);

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <ArchivedSessionView sessionId="s-1" fetchImpl={vi.fn() as unknown as typeof fetch} />
      </AppProvider>,
    );
    expect(await screen.findByText("the tail")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: /load earlier history/i }));

    // The half that worked is not thrown away because the half that did not, did not: the reader is
    // looking at history they successfully decrypted.
    await waitFor(() => expect(screen.getByText(/could not be downloaded/i)).toBeDefined());
    expect(screen.getByText("the tail")).toBeDefined();
    expect(screen.queryByText(/cannot open this archive/i)).toBeNull();
  });

  it("passes a relay failure's own explanation through instead of the word 'unknown'", async () => {
    const store = activateRelayServer({
      serverId: "http://relay.test#u-1", relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk",
      secretKey: "device-secret", displayName: "User",
    });
    // What `relayFailure` builds: status, the relay's detail, and the advice for that status.
    vi.mocked(getArchiveContents).mockRejectedValue(
      new Error("getting archive contents failed (403): not a participant. Your server does not have permission for this"),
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
        seq: ARCHIVE_SEQ_END - 1,
        ts: "1970-01-01T00:00:00.000Z",
        event: { kind: "assistant_text", data: { text: "hello" } },
      },
    ]);
  });

  /**
   * The numbering is what makes a windowed archive possible at all.
   *
   * Every message id derives from `seq` (`convert.ts`, `makeId`) precisely so that an event arriving
   * out of order cannot churn the ids around it. Numbering an archive forward from zero would break
   * that the moment older history is prepended: every event on screen would take a new number, every
   * id would change, every message would remount, and the reader's scroll position - the thing they
   * scrolled up to keep - would go with it. Counted back from the end, only the new events are new.
   */
  it("numbers back from a fixed end, so prepending older history leaves the tail's seq alone", () => {
    const tail = toSessionEventMsgs("s-1", [
      { kind: "assistant_text", data: { text: "second last" } },
      { kind: "assistant_text", data: { text: "last" } },
    ]);

    const extended = toSessionEventMsgs("s-1", [
      { kind: "assistant_text", data: { text: "older" } },
      { kind: "assistant_text", data: { text: "second last" } },
      { kind: "assistant_text", data: { text: "last" } },
    ]);

    expect(extended.slice(1).map((m) => m.seq)).toEqual(tail.map((m) => m.seq));
    expect(extended[0]!.seq).toBe(tail[0]!.seq - 1);
    // Non-negative, because -1 already means "out of band, not part of the ordered stream".
    expect(extended.every((m) => m.seq >= 0)).toBe(true);
  });

  // Issue #455: every event of every archived session used to be dated 1970-01-01, so the times
  // were false and #447's separators had nothing to trigger on anywhere in the transcript.
  it("dates an archived event from the vendor's own stamp, and keeps it off the event body", () => {
    const [msg] = toSessionEventMsgs("s-1", [
      { kind: "assistant_text", data: { text: "hello" }, occurredAt: "2026-05-19T08:14:02.500Z" },
    ]);
    expect(msg.ts).toBe("2026-05-19T08:14:02.500Z");
    // `occurredAt` is how the stamp travelled, not part of the log: it must not ride into
    // `event.data`'s sibling position where a renderer would meet an unexpected key.
    expect(msg.event).toEqual({ kind: "assistant_text", data: { text: "hello" } });
  });

  // An archive is the vendor's file copied verbatim, so a stamp is either in the bytes or nowhere.
  // The epoch stays the answer for the second case, which is what leaves an archive written before
  // this change rendering exactly as it did.
  it("keeps the epoch for a record the vendor never stamped", () => {
    const [msg] = toSessionEventMsgs("s-1", [{ kind: "status", data: { phase: "rewound" } }]);
    expect(msg.ts).toBe("1970-01-01T00:00:00.000Z");
  });

  // `seq` is position and `ts` is time, and a transcript can disagree about their order: a rewound
  // or merged file holds stamps that go backwards. Re-sorting by clock would reorder a conversation
  // nobody reordered, so the index wins.
  it("numbers a backwards-stamped archive in file order, not clock order", () => {
    const msgs = toSessionEventMsgs("s-1", [
      { kind: "assistant_text", data: { text: "first" }, occurredAt: "2026-05-19T10:00:00.000Z" },
      { kind: "assistant_text", data: { text: "second" }, occurredAt: "2026-05-19T09:00:00.000Z" },
    ]);
    expect(msgs.map((m) => [m.seq, m.ts])).toEqual([
      [ARCHIVE_SEQ_END - 2, "2026-05-19T10:00:00.000Z"],
      [ARCHIVE_SEQ_END - 1, "2026-05-19T09:00:00.000Z"],
    ]);
  });
});
