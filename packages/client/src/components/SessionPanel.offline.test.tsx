import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionPanel } from "./SessionPanel.js";

/**
 * A conversation while the relay is unreachable.
 *
 * The pair of cases at the centre of this file is the whole feature: a session on a *remote* machine
 * becomes read-only and says why, and a session on the box the reader is sitting at does **not** —
 * because the fan-out still reaches that one, over loopback. Getting the second wrong would take
 * away the only thing that still works, on the surface where it would be noticed most.
 *
 * `disabled` is read off the DOM property rather than asserted with `toBeDisabled`: this suite has
 * no jest-dom, so that matcher fails as "Invalid Chai property" and the assertion never runs.
 */

const RELAY_URL = "http://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;
const RELAY_USER = {
  serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1",
  publicKey: "pk", secretKey: "sk", displayName: "Tester",
};

const LOCAL = "m-here";
const REMOTE = "m-there";

/**
 * A controller that answers every method with a spy.
 *
 * A `Proxy` rather than the forty hand-written stubs the sibling suite carries, deliberately: this
 * file is about one condition on one pane, and a literal would have to be extended every time the
 * `Controller` interface grows — which is exactly how it grew to forty. The panel mounts a provider
 * probe and a directory read on the way up, and neither is what is under test here.
 */
function noop(): Controller {
  const spies = new Map<string, (...args: unknown[]) => Promise<undefined>>();
  return new Proxy({}, {
    get(_target, key: string) {
      if (key === "readSessionRounds") return undefined;
      const held = spies.get(key);
      if (held !== undefined) return held;
      const spy = vi.fn(async () => undefined);
      spies.set(key, spy);
      return spy;
    },
  }) as unknown as Controller;
}

function mount(options: {
  machineId: string;
  reachability?: "unknown" | "online" | "offline";
  bindings?: { relayUrl: string; machineId: string }[];
  state?: SessionSummary["state"];
}) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID });
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: options.machineId, vendor: "claude", cwd: "/repo",
      name: "a conversation", status: "running", startedAt: "2026-09-10T10:00:00Z",
      lastSeq: 0, state: options.state ?? "alive",
    },
  });
  store.getState().applyEvent({
    type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-09-10T10:00:00Z",
    event: { kind: "assistant_text", data: { text: "what the agent last said" } },
  });
  if (options.reachability !== undefined) {
    store.getState().setRelayReachability(options.reachability, SERVER_ID);
  }
  store.getState().setDaemonBindings(options.bindings ?? [{ relayUrl: RELAY_URL, machineId: LOCAL }]);
  render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
  return store;
}

const note = () => screen.queryByText(/relay network is disconnected/i);
// `Message`, not `getByRole("textbox")`: `SessionHeader`'s rename box is one too, so the role is
// ambiguous here. The sibling suite selects it the same way for the same reason.
const field = () => screen.getByLabelText<HTMLTextAreaElement>("Message");

describe("SessionPanel while the relay is unreachable", () => {
  it("refuses a conversation on a machine only the relay can reach, and says why", () => {
    mount({ machineId: REMOTE, reachability: "offline" });
    expect(note()).not.toBeNull();
    expect(field().disabled).toBe(true);
    /*
      The send too, not only the field. A screenshot cannot tell these apart - a disabled textarea
      keeps its placeholder and the send button keeps its fill - so the button is asserted here
      rather than eyeballed. A live send over an unreachable machine would be a command that goes
      nowhere and a message the reader believes they sent.
    */
    const send = screen.getByRole("button", { name: /send/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    // What it *was* is still on screen: a read-only pane with nothing in it would be a worse
    // answer than a stale one, since the transcript is what the reader came back for.
    expect(screen.getByText(/what the agent last said/)).toBeTruthy();
  });

  it("leaves a conversation on this machine alone, because the fan-out still reaches it", () => {
    mount({ machineId: LOCAL, reachability: "offline" });
    expect(note()).toBeNull();
    expect(field().disabled).toBe(false);
  });

  it("matches this machine case-insensitively, as every other machine-id comparison does", () => {
    // Ids are folded when they become `cadre://` authorities, so a case difference deciding
    // reachability would make the relay look down for one row and up for its neighbour.
    mount({ machineId: LOCAL.toUpperCase(), reachability: "offline" });
    expect(note()).toBeNull();
    expect(field().disabled).toBe(false);
  });

  it("refuses this machine's conversation too when the daemon is bound to another relay", () => {
    mount({ machineId: LOCAL, reachability: "offline", bindings: [{ relayUrl: "http://other.test", machineId: LOCAL }] });
    // Nothing is reaching this box on *this* relay, so there is no bypass to exempt it.
    expect(note()).not.toBeNull();
    expect(field().disabled).toBe(true);
  });

  it("says nothing while the relay is answering", () => {
    mount({ machineId: REMOTE, reachability: "online" });
    expect(note()).toBeNull();
    expect(field().disabled).toBe(false);
  });

  it("says nothing while reachability is unknown", () => {
    mount({ machineId: REMOTE, reachability: "unknown" });
    expect(note()).toBeNull();
  });

  /**
   * The overlay's whole content is a take-over — a `session.takeover` addressed to the machine
   * running the process. That command cannot leave this client during an outage, so offering it
   * would be an offer nothing could accept, over a transcript whose real explanation is the note.
   */
  it("does not offer a take-over it could not deliver", () => {
    mount({ machineId: REMOTE, reachability: "offline", state: "occupied" });
    expect(screen.queryByRole("button", { name: /take over/i })).toBeNull();
    expect(note()).not.toBeNull();
  });

  it("still offers the take-over when the relay is up", () => {
    mount({ machineId: REMOTE, reachability: "online", state: "occupied" });
    // The occupied overlay is the whole layer, and its text is its accessible name.
    expect(screen.queryByRole("button", { name: /take over/i })).not.toBeNull();
  });
});
