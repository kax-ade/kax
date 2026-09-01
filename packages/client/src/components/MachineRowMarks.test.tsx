import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { accessRows } from "../test-support/machine-access.js";
import { MachineStatusDot, NoAccessBadge } from "./MachineRowMarks.js";
import { ThisMachineBadge } from "./ThisMachineBadge.js";

/**
 * The two marks beside a machine's name: how reachable it is, and whether it is out of bounds.
 *
 * The claim worth pinning is that **no access is its own state**, not a shade of offline. A machine
 * you may not use is usually online -- somebody else is working on it -- so painting the dot from
 * liveness alone told the reader the box was fine and left the refusal to be discovered by trying.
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

function mount(node: React.ReactNode, access?: Map<string, "none" | "read" | "write">) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  if (access !== undefined) store.getState().setMachineAccess(accessRows(access), SERVER_ID);
  return render(<AppProvider value={{ store, controller: {} as Controller }}>{node}</AppProvider>);
}

describe("MachineStatusDot", () => {
  it("is green while the machine is online", () => {
    mount(<MachineStatusDot machineId="m-1" online />, new Map([["m-1", "write"]]));
    expect(screen.getByRole("img").className).toContain("bg-ok");
  });

  it("is grey while it is offline", () => {
    mount(<MachineStatusDot machineId="m-1" online={false} />, new Map([["m-1", "read"]]));
    const dot = screen.getByRole("img");
    expect(dot.className).toContain("bg-muted-foreground");
    expect(dot.getAttribute("aria-label")).toBe("machine offline");
  });

  /*
    The one this exists for. `none` is not a liveness answer, so it must not be reported as one: an
    online machine you cannot touch used to draw the same green dot as one you can drive.
  */
  it("is red when the relay says you have no access, whatever its liveness", () => {
    for (const online of [true, false]) {
      const { unmount } = mount(<MachineStatusDot machineId="m-1" online={online} />, new Map([["m-1", "none"]]));
      const dot = screen.getByRole("img");
      expect(dot.className).toContain("bg-destructive");
      expect(dot.className).not.toContain("bg-ok");
      unmount();
    }
  });

  /*
    ...but the liveness it displaces is still *said*, which is the half an independent review was
    right about. One swatch cannot carry two facts, and the colour is spoken for; the sentence is
    where the second one goes, so a machine that is both refused and down does not read as one that
    is merely refused.
  */
  it("still says whether a refused machine is up", () => {
    const { unmount } = mount(<MachineStatusDot machineId="m-1" online />, new Map([["m-1", "none"]]));
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("no access to this machine");
    unmount();

    mount(<MachineStatusDot machineId="m-1" online={false} />, new Map([["m-1", "none"]]));
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("no access to this machine, and it is offline");
  });

  /*
    A row the roster never supplied cannot be called offline. "Offline" is a statement the relay
    makes about a machine it knows; for a checkout on a machine with no roster row the client knows
    only that nobody has said, and reporting the absence of an answer as a negative one is the same
    class of lie as painting an unfetched permission red.
  */
  it("says nothing about liveness it was never told", () => {
    mount(<MachineStatusDot machineId="m-elsewhere" online={false} unknown />);
    const dot = screen.getByRole("img");
    expect(dot.getAttribute("aria-label")).toBe("liveness unknown");
    expect(dot.className).not.toContain("bg-muted-foreground");
    expect(dot.className).toContain("border");
  });

  it("lets a refusal outrank unknown liveness, since one of the two is an answer", () => {
    mount(<MachineStatusDot machineId="m-1" online={false} unknown />, new Map([["m-1", "none"]]));
    const dot = screen.getByRole("img");
    expect(dot.className).toContain("bg-destructive");
    // Not "and it is offline": nothing said it was.
    expect(dot.getAttribute("aria-label")).toBe("no access to this machine");
  });

  it("stays hollow for the row offering to enrol this box, which is neither", () => {
    mount(<MachineStatusDot machineId="pending:this-machine" online={false} pending />);
    const dot = screen.getByRole("img");
    expect(dot.className).toContain("border");
    expect(dot.getAttribute("aria-label")).toBe("not on this server yet");
  });

  /*
    Absent means "not asked yet" -- the map is empty until the first `GET /machines/access` lands,
    and it is empty forever in a local context. Painting red there would accuse the relay of a
    refusal it never made, which is the rule `MachinePermissionIcon` already keeps for its glyph.
  */
  it("does not invent a refusal before the access answer has arrived", () => {
    mount(<MachineStatusDot machineId="m-1" online />);
    expect(screen.getByRole("img").className).toContain("bg-ok");
  });
});

describe("NoAccessBadge", () => {
  it("names the state beside the machine, and only for no access", () => {
    const { unmount } = mount(<NoAccessBadge machineId="m-1" />, new Map([["m-1", "none"]]));
    expect(screen.getByText("no access")).toBeTruthy();
    unmount();

    for (const permission of ["read", "write"] as const) {
      const held = mount(<NoAccessBadge machineId="m-1" />, new Map([["m-1", permission]]));
      expect(screen.queryByText("no access")).toBeNull();
      held.unmount();
    }
  });

  it("renders nothing while the answer is unknown", () => {
    mount(<NoAccessBadge machineId="m-1" />);
    expect(screen.queryByText("no access")).toBeNull();
  });

  /*
    Sized from the same constant as "this machine", which is the badge it sits beside. The
    instruction on badges is that they are small *everywhere*, and two badges on one row that
    disagree about their own height is exactly how that slips.
  */
  it("wears the same chrome as the badge it sits next to", () => {
    const { unmount } = mount(<NoAccessBadge machineId="m-1" />, new Map([["m-1", "none"]]));
    const badge = screen.getByText("no access").className;
    unmount();
    mount(<ThisMachineBadge />);
    const sibling = screen.getByText("this machine").className;
    for (const token of ["text-[9px]", "px-1", "rounded", "uppercase"]) {
      expect(badge).toContain(token);
      expect(sibling).toContain(token);
    }
  });
});
