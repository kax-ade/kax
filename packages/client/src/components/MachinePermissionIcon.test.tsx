import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { accessRows } from "../test-support/machine-access.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";
import { MachinePermissionIcon } from "./MachinePermissionIcon.js";

/**
 * The badge under a machine's name: what this caller may do on that box.
 *
 * The failure this guards is not a broken render, it is a *confident wrong sentence*. The three
 * things worth pinning are that each permission gets its own words, that those words reach
 * assistive tech (an icon with no visible text is otherwise silent), and that "we have not asked
 * the relay yet" renders nothing rather than being painted as a refusal.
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

function mount(access?: Map<string, "none" | "read" | "write">) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  if (access !== undefined) store.getState().setMachineAccess(accessRows(access), SERVER_ID);
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <MachinePermissionIcon machineId="m-1" />
    </AppProvider>,
  );
}

describe("MachinePermissionIcon", () => {
  // `getByRole("img", {name})` rather than a test id: the assertion is that the glyph is *exposed*
  // as an image with a name, which is the whole accessibility contract for an icon with no text
  // beside it. A bare `span` carrying an `aria-label` would satisfy a test id and fail this.
  it.each([
    ["write", "You can run and type here"],
    ["read", "You can watch here, but not type"],
    ["none", "You have no access to this machine"],
  ] as const)("says in words what %s means", (permission, sentence) => {
    mount(new Map([["m-1", permission]]));
    expect(screen.getByRole("img", { name: sentence })).toBeTruthy();
  });

  it("also puts the sentence in a tooltip, for a reader who is looking rather than listening", () => {
    mount(new Map([["m-1", "read"]]));
    expect(tooltipLabel(screen.getByRole("img"))).toBe("You can watch here, but not type");
  });

  /*
   * The important one. An empty map is "the access fetch has not landed", not "the relay refused
   * you" -- and the two look identical to anyone who has only the glyph to go on. Painting `Ban`
   * here would be the badge inventing a refusal, which is the same class of lie as the workbench
   * notice this replaced.
   */
  it("renders nothing at all while the answer is unknown", () => {
    mount();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("renders nothing for a machine the answer does not cover", () => {
    mount(new Map([["m-other", "write"]]));
    expect(screen.queryByRole("img")).toBeNull();
  });

  /*
    `none` is the only loud one, and it is loud because it inherited the job of the red `NO ACCESS`
    badge that used to sit beside it (design 2026-08-28). Dropping that badge without this would have
    made the state most worth noticing the quietest thing on the row.

    `read` is asserted grey in the same breath, because that is the mistake this invites: a smaller
    permission is not a fault, and painting it red would say the machine is broken when it is working
    exactly as shared.
  */
  it.each([
    ["none", true],
    ["read", false],
    ["write", false],
  ] as const)("paints %s destructive: %s", (permission, destructive) => {
    mount(new Map([["m-1", permission]]));
    expect(screen.getByRole("img").className.includes("text-destructive")).toBe(destructive);
  });

  // Colour is never the only carrier. The words survive whatever the ink does, which is what keeps
  // the red an emphasis rather than the message.
  it("still says it in words when it says it in red", () => {
    mount(new Map([["m-1", "none"]]));
    const glyph = screen.getByRole("img");
    expect(glyph.getAttribute("aria-label")).toBe("You have no access to this machine");
    expect(tooltipLabel(glyph)).toBe("You have no access to this machine");
  });
});
