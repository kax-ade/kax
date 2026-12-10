/**
 * The @-mention badge on a chat row.
 *
 * Small and separate on purpose: the e2e suite shards by file and runs `fullyParallel`, so folding
 * these into `sidebar-panes.test.tsx` would make one already-large worker larger. Nothing here
 * shares mutable state between cases beyond `localStorage`, which is cleared per test.
 */

import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { ChatList } from "./ChatList.js";

const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  localDaemon: null,
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
  async getAppVersion() { return "test"; },
  themeReader() { return null; },
  async exportTheme() {},
  async openExternal() {},
};

const project: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

/**
 * Dated **relative to now**, not to a fixed instant.
 *
 * A machine's session list is time-windowed (default `7d`, `machineSessionView.ts`), so a fixture
 * pinned to a calendar date silently ages out of every row assertion in this file -- which is what a
 * hardcoded June date did the moment it was more than a week old. The badge is what these cases are
 * about; whether the row survives the horizon is `useMachineSessionView`'s own test.
 */
const JUST_NOW = new Date(Date.now() - 60_000).toISOString();

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: "Fix the transport race",
    status: "running",
    startedAt: JUST_NOW,
    lastSeq: -1,
    state: "alive" as const,
    ...over,
  };
}

/** A store seeded as Bob, with one visible session. */
function seeded(pending?: Record<string, number>) {
  const store = createSessionStore();
  store.getState().setUserId("u-b");
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: JUST_NOW },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [project] });
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [session("s-1", { projectId: "p-1" })],
  });
  if (pending !== undefined) {
    store.getState().applyEvent({ type: "mention.state", sessionId: "s-1", pending });
  }
  return store;
}

function renderList(store: ReturnType<typeof createSessionStore>) {
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller: { openSession: vi.fn(), renameSession: vi.fn() } as unknown as Controller }}>
        <ChatList onOpenSession={vi.fn()} />
      </AppProvider>
    </PlatformProvider>,
  );
}

beforeEach(() => localStorage.clear());

describe("mention badge", () => {
  const queryBadge = (label?: string) =>
    label === undefined
      ? document.querySelector('[data-tooltip-label*="unanswered mention"]')
      : document.querySelector(`[data-tooltip-label="${label}"]`);

  it("draws nothing when nobody has been mentioned", () => {
    renderList(seeded());
    expect(queryBadge()).toBeNull();
  });

  it("draws nothing for a session where somebody *else* was mentioned", () => {
    // The map is broadcast for everyone in the session, so filtering it to this reader is the
    // client's job. Without that filter every viewer sees every badge.
    renderList(seeded({ "u-a": 3 }));
    expect(queryBadge()).toBeNull();
  });

  it("draws the count when this reader is the one being asked", () => {
    renderList(seeded({ "u-b": 2 }));
    expect(queryBadge("2 unanswered mentions")?.textContent).toBe("2");
  });

  it("says the count in the row's own label, not only in the pixels", () => {
    // A bare numeral beside a timestamp tells a screen reader nothing. This is the only way the
    // count reaches somebody who is not looking at the colour.
    renderList(seeded({ "u-b": 1 }));
    expect(
      screen.getByLabelText(/open session Fix the transport race, 1 unanswered mention,/),
    ).toBeDefined();
  });

  it("stops counting precisely past nine", () => {
    renderList(seeded({ "u-b": 42 }));
    expect(queryBadge("42 unanswered mentions")?.textContent).toBe("9+");
  });

  it("clears when the daemon sends an emptied map", () => {
    // The payload that must never be suppressed as "nothing to say": an empty map is how a badge is
    // told to clear, so a client that ignores it leaves the count on screen for ever.
    const store = seeded({ "u-b": 2 });
    renderList(store);
    expect(queryBadge("2 unanswered mentions")).not.toBeNull();

    act(() => {
      store.getState().applyEvent({ type: "mention.state", sessionId: "s-1", pending: {} });
    });
    expect(queryBadge()).toBeNull();
  });

  it("drops its badges when the connection goes away, so the reseed is authoritative", () => {
    // A badge cleared while this client was disconnected is *absent* from the relay's reconnect
    // seed, not zeroed in it -- so a store that kept the old value would strand it on screen with
    // nothing able to clear it. Raised by an independent review.
    const store = seeded({ "u-b": 2 });
    renderList(store);
    expect(queryBadge("2 unanswered mentions")).not.toBeNull();

    act(() => store.getState().clearMentions());
    expect(queryBadge()).toBeNull();
  });

  /**
   * The ordering rule, read on the surface that still shows both facts at once.
   *
   * A filed conversation somebody has just asked you a question in is one you are being asked to
   * reopen, so the question is the more urgent of the two. The *sidebar* is no longer where that
   * pair meets -- archiving takes the row out of the list entirely -- but the rule is a property of
   * the row's label rather than of the list, and a session can be filed while its own tab is open.
   * So the fixture keeps the mention and drops `done`, and the done half is asserted where it is
   * still reachable: the label's own branch, exercised by the archived-row case in
   * `sidebar-panes.test.tsx`.
   */
  it("prefers the mention sentence over the plain one", () => {
    const store = createSessionStore();
    store.getState().setUserId("u-b");
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: JUST_NOW },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [project] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-1", { projectId: "p-1" })],
    });
    store.getState().applyEvent({ type: "mention.state", sessionId: "s-1", pending: { "u-b": 1 } });
    renderList(store);

    expect(screen.getByLabelText(/1 unanswered mention/)).toBeDefined();
    expect(screen.queryByLabelText(/open done session/)).toBeNull();
  });
});
