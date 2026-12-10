import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { DaemonStatus } from "../platform/localDaemon.js";
import { LocalDaemonContext } from "../daemon/context.js";
import type { LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import { ThisMachineBadge, ThisMachineIcon, useThisMachineId } from "./ThisMachineBadge.js";

/**
 * Which roster row is the reader's own box.
 *
 * Worth its own file because the answer has two spellings and only one of them is guessable: in a
 * local context it is the synthesized `local`, and in a relay context it is a **relay-minted** id
 * that lives nowhere but the daemon's own bindings. Getting it wrong does not fail loudly -- it
 * decorates somebody else's machine as yours, on the surface where the decision is "where do I run
 * this".
 */

const RELAY_URL = "http://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Tester",
  relayOnly: true,
};

function running(bindings?: { bindingId: string; relayUrl: string; machineId: string }[]): DaemonStatus {
  return {
    state: "running",
    url: "ws://127.0.0.1:7878",
    canStop: true,
    info: {
      pid: 1, port: 7878, stateDir: "C:/s", logFile: "C:/s/l.log", startedBy: "app",
      cadreVersion: "0.1.0", protocolVersion: "0.1.0", nodeVersion: "none", capabilities: ["claude"],
      ...(bindings === undefined ? {} : { bindings }),
    },
  };
}

function controls(over: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return {
    available: true, status: running([]), busy: null, actionError: null, logLines: null,
    paths: { nativeCli: "C:/app/cadre.exe", stateDir: "C:/s", isDev: false },
    mirror: null, mirrorPending: false,
    start: vi.fn(), stop: vi.fn(), restart: vi.fn(), refresh: vi.fn(), loadLogs: vi.fn(),
    revealLog: vi.fn(), setMirror: vi.fn(), addThisMachine: vi.fn(),
    ...over,
  } as unknown as LocalDaemonControls;
}

/** Renders the hook's answer, so a test can read it as text. */
function Probe() {
  return <span data-testid="answer">{useThisMachineId() ?? "(none)"}</span>;
}

function mount(options: { relay?: boolean; daemon?: Partial<LocalDaemonControls> } = {}) {
  const store = createSessionStore();
  if (options.relay) {
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  }
  render(
    <LocalDaemonContext.Provider value={controls(options.daemon)}>
      <AppProvider value={{ store, controller: {} as Controller }}>
        <Probe />
      </AppProvider>
    </LocalDaemonContext.Provider>,
  );
  return store;
}

const answer = () => screen.getByTestId("answer").textContent;

describe("useThisMachineId", () => {
  /*
    Nothing in a local context, and that is the point of the badge rather than a gap in it: there is
    one machine, and it is already *named* "This machine". A badge repeating that has nothing to
    distinguish its row from -- and it collided with the name, which is how this was found.
  */
  it("names nothing in a local context, where there is one machine already called that", () => {
    mount();
    expect(answer()).toBe("(none)");
  });

  it("is the relay's own id for this box in a relay context", () => {
    mount({
      relay: true,
      daemon: { status: running([{ bindingId: "b-1", relayUrl: RELAY_URL, machineId: "m-this-box" }]) },
    });
    // Not `local`: over a relay this box is whatever the relay minted for it, and `local` names a
    // machine the workspace has never heard of.
    expect(answer()).toBe("m-this-box");
  });

  it("names nothing when this box is enrolled with a different relay", () => {
    mount({
      relay: true,
      daemon: { status: running([{ bindingId: "b-1", relayUrl: "http://elsewhere.test", machineId: "m-elsewhere" }]) },
    });
    // A binding for another relay says nothing about this one, and guessing would badge a colleague's
    // machine as the reader's own.
    expect(answer()).toBe("(none)");
  });

  it("names nothing when the daemon is too old to report bindings", () => {
    mount({ relay: true, daemon: { status: running(undefined) } });
    expect(answer()).toBe("(none)");
  });
});

/**
 * The two renderings of that answer, and the fact that they say the same thing.
 *
 * The badge is the better one wherever it fits; the sidebar's machine row is where it stopped
 * fitting, so that row wears the glyph instead (design 2026-08-28). Both read the same catalogue
 * key, which is what stops the two from drifting into two claims about one fact.
 */
describe("ThisMachineBadge and ThisMachineIcon", () => {
  it("says it in words, where there is room", () => {
    render(
      <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
        <ThisMachineBadge />
      </AppProvider>,
    );
    expect(screen.getByText("this machine")).toBeTruthy();
  });

  /*
    `getByRole("img", {name})` rather than a test id, and a `title` beside it: this is icon-only, so
    the label is the *only* thing that says what the house means, and an `aria-label` on a bare
    `span` labels a `generic` role that assistive tech may skip entirely.
  */
  it("says it as a named image, where there is not", () => {
    render(
      <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
        <ThisMachineIcon />
      </AppProvider>,
    );
    const glyph = screen.getByRole("img", { name: "this machine" });
    expect(glyph.getAttribute("title")).toBeNull();
    expect(glyph.closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label")).toBe("this machine");
    // No visible text - if this ever renders words it is the badge, and the row has no width for it.
    expect(glyph.textContent).toBe("");
  });
});
