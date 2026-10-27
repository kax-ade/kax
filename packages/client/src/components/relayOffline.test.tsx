import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { MachineSharingToggle } from "./MachineSharingToggle.js";
import { PresenceAvatars } from "./PresenceAvatars.js";
import { renameBlock } from "./machine/GeneralSection.js";
import { useRelayOffline } from "./relayOffline.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";

/**
 * The controls an outage takes away, and the two rules about how.
 *
 * **Disabled, not hidden** — the opposite of what the local-mode spec chose for a context with no
 * account, and for the reason that made that right there: those controls had nothing to act on and
 * never would on that screen, while these will work again the moment the relay answers. Hiding them
 * would re-lay the screen on every blip.
 *
 * **Presence is the one exception**, and it is an exception because it is not a control. See its own
 * case below.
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

function relayStore(reachability: "unknown" | "online" | "offline") {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID });
  store.getState().setMachines([
    { machineId: "m-1", name: "workstation", online: true, lastSeenAt: "", capabilities: [] },
  ], SERVER_ID);
  // The owner's own machine, so the sharing switch is drawn at all.
  store.getState().patchContext(SERVER_ID, (ctx) => {
    ctx.machineSharing = new Map([["m-1", false]]);
    ctx.machineAccessStatus = "loaded";
    ctx.machineAccess = new Map([["m-1", "write"]]);
  });
  store.getState().setRelayReachability(reachability, SERVER_ID);
  return store;
}

function mount(node: React.ReactNode, reachability: "unknown" | "online" | "offline") {
  const store = relayStore(reachability);
  render(
    <AppProvider value={{ store, controller: { reconnect: vi.fn() } as unknown as Controller }}>
      {node}
    </AppProvider>,
  );
  return store;
}

/** Renders the gate's answer, so the selector itself can be read as text. */
function Probe() {
  return <span data-testid="answer">{String(useRelayOffline())}</span>;
}

describe("useRelayOffline", () => {
  it("is the one thing a relay-only control asks", () => {
    mount(<Probe />, "offline");
    expect(screen.getByTestId("answer").textContent).toBe("true");
  });

  it("is false while the relay answers", () => {
    mount(<Probe />, "online");
    expect(screen.getByTestId("answer").textContent).toBe("false");
  });

  it("is false while nobody has asked yet", () => {
    // Its own case rather than a second render in the one above: testing-library cleans up between
    // tests, not within one, so two mounts leave two probes and the query is ambiguous.
    mount(<Probe />, "unknown");
    expect(screen.getByTestId("answer").textContent).toBe("false");
  });

  it("is false in a local context, whatever is happening to any relay", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <Probe />
      </AppProvider>,
    );
    // The rule that keeps a relay failure off the machine the user is sitting at.
    expect(screen.getByTestId("answer").textContent).toBe("false");
  });
});

describe("the sharing switch", () => {
  // By the action it offers, which is its accessible name; `machine.sharing` records why the label
  // is imperative and device-neutral rather than describing the state.
  const toggle = () => screen.getByRole("button", { name: /Share this machine/i }) as HTMLButtonElement;

  it("is refused with the shared sentence while the relay is unreachable", () => {
    mount(<MachineSharingToggle machineId="m-1" />, "offline");
    expect(toggle().disabled).toBe(true);
    expect(tooltipLabel(toggle())).toBe("Unavailable while the relay network is disconnected");
  });

  it("works, and keeps its own tooltip, while the relay answers", () => {
    mount(<MachineSharingToggle machineId="m-1" />, "online");
    expect(toggle().disabled).toBe(false);
    // Its own wording, not the outage's: writing a share is what this control is *for*.
    expect(tooltipLabel(toggle())).not.toContain("disconnected");
  });
});

describe("presence", () => {
  /**
   * The one surface hidden rather than greyed, and it is not a control.
   *
   * A viewer list is a live claim *about other people*, made from data that stopped being able to
   * refresh the moment the relay went away. Held across an outage it goes on naming colleagues who
   * have since closed the session — the same reasoning `forgetPresence` records for dropping the
   * list on a drop, applied to the render. There is nothing to grey out and nothing true to say.
   */
  it("is not drawn at all while the relay is unreachable", () => {
    const store = relayStore("offline");
    store.getState().patchContext(SERVER_ID, (ctx) => {
      ctx.presence = new Map([["s-1", [{ userId: "u-2", name: "Bea", role: "collaborator" }]]]);
    });
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <PresenceAvatars sessionId="s-1" />
      </AppProvider>,
    );
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("is drawn while the relay answers", () => {
    const store = relayStore("online");
    store.getState().patchContext(SERVER_ID, (ctx) => {
      ctx.presence = new Map([["s-1", [{ userId: "u-2", name: "Bea", role: "collaborator" }]]]);
    });
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <PresenceAvatars sessionId="s-1" />
      </AppProvider>,
    );
    expect(screen.queryByRole("status")).not.toBeNull();
  });
});

describe("the rename refusal ladder", () => {
  it("puts the outage last, behind every refusal that will outlive it", () => {
    // A permission refusal will still be true when the relay comes back, so it is the more useful
    // thing to have read; the outage is not.
    expect(renameBlock("write", false, true, true)?.key).toBe("machine.settings.renameDenied");
    expect(renameBlock("local", true, true, true)?.key).toBe("machine.settings.renameLocal");
    expect(renameBlock("write", true, false, true)?.key).toBe("machine.settings.renameUnsupported");
  });

  it("refuses an otherwise-allowed rename while the relay is unreachable", () => {
    expect(renameBlock("write", true, true, true)?.key).toBe("connection.relayOffline.controlTooltip");
    // And allows it again the moment the relay answers.
    expect(renameBlock("write", true, true, false)).toBeUndefined();
  });

  it("defaults to allowing, so every existing caller is unchanged", () => {
    expect(renameBlock("write", true, true)).toBeUndefined();
  });
});
