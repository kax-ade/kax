import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { MachineSection } from "./MachineSection.js";
import type { HostGroup } from "./session-list.js";
import type { SessionSummary } from "@cadre/protocol";

/**
 * The machine header, and the one property this component now exists to hold: **it is one row.**
 *
 * It used to be two, and the second was conditional on a permission answer and a session count --
 * facts nobody scanning the sidebar is looking for, so the list's vertical rhythm moved for reasons
 * invisible to the reader (design 2026-08-28). The cases below are the four-way cross of those two
 * conditions, because that cross is exactly what used to decide the height.
 *
 * `<h3>` is the header, and the assertion is that nothing renders between it and the `<ul>`. That is
 * stronger than measuring a height -- jsdom has no layout, so a height assertion here would be
 * vacuous -- and it is the structural fact the e2e's pixel assertion depends on.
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

function session(sessionId: string): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: "",
    status: "running",
    startedAt: new Date("2026-08-28T00:00:00Z").toISOString(),
    lastSeq: -1,
    state: "alive",
  };
}

function host(over: Partial<HostGroup> = {}): HostGroup {
  return {
    machineId: "m-1",
    name: "Studio",
    online: true,
    sessions: [],
    paths: [],
    known: true,
    ...over,
  };
}

function mount(group: HostGroup, access?: Map<string, "none" | "read" | "write">) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  if (access !== undefined) store.getState().setMachineAccess(access, SERVER_ID);
  return render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <MachineSection host={group}>
        <li>a session row</li>
      </MachineSection>
    </AppProvider>,
  );
}

/** The header, and whatever the component put after it inside the same block. */
function headerAndSiblings(): { header: HTMLElement; after: Element[] } {
  const header = screen.getByRole("heading", { level: 3 });
  const block = header.parentElement;
  if (block === null) throw new Error("the header has no block around it");
  const after = [...block.children].filter((child) => child !== header);
  return { header, after };
}

describe("MachineSection - the header is one row", () => {
  /*
    The four-way cross that used to decide the height. Before this change, the bottom three of these
    drew a second line and the first did not.
  */
  it.each([
    ["no permission answer and no sessions", undefined, 0],
    ["a permission answer but no sessions", "write", 0],
    ["sessions but no permission answer", undefined, 2],
    ["both", "write", 2],
  ] as const)("draws nothing below the heading with %s", (_label, permission, sessionCount) => {
    const { unmount } = mount(
      host({ sessions: Array.from({ length: sessionCount }, (_, index) => session(`s-${index}`)) }),
      permission === undefined ? undefined : new Map([["m-1", permission]]),
    );
    const { after } = headerAndSiblings();
    /*
      Exactly one thing after the heading, and it is the list. Not "no siblings": the sessions live in
      a `<ul>` and always did. What must not be here is the control strip that used to sit between the
      two -- a `<div>` holding the permission glyph and the two `Select`s.
    */
    expect(after.map((element) => element.tagName)).toEqual(["UL"]);
    unmount();
  });

  it("draws nothing at all below the heading while collapsed", () => {
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    store.getState().setMachineAccess(new Map([["m-1", "write"]]), SERVER_ID);
    store.getState().setMachineCollapsed("m-1", true);
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host({ sessions: [session("s-1")] })}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    expect(headerAndSiblings().after).toEqual([]);
    // ...and the count is what tells a folded machine from an empty one.
    expect(screen.getByTitle("1 sessions").textContent).toBe("1");
  });
});

describe("MachineSection - what the header says", () => {
  it("puts the permission glyph on the heading itself, not under it", () => {
    mount(host(), new Map([["m-1", "write"]]));
    const { header } = headerAndSiblings();
    expect(within(header).getByRole("img", { name: "You can run and type here" })).toBeTruthy();
  });

  /*
    The badges became glyphs, so the words they carried must still reach a reader who cannot see
    them. `getByRole("img", {name})` rather than text, because that is the whole contract for an icon
    with nothing written beside it.
  */
  it("marks this machine with a named glyph rather than a text badge", () => {
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host()}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    /*
      No daemon binding in this store, so `useThisMachineId` answers `undefined` and the glyph is
      absent -- which is the honest half of the contract and worth pinning too: a mark that guessed
      would label somebody else's machine as the reader's own. `ThisMachineBadge.test.tsx` covers the
      id resolution itself.
    */
    expect(screen.queryByRole("img", { name: "this machine" })).toBeNull();
  });

  it("offers one menu, and no gear or `+` beside it", () => {
    mount(host({ sessions: [session("s-1")] }), new Map([["m-1", "write"]]));
    const { header } = headerAndSiblings();
    expect(within(header).getByLabelText("more actions for Studio")).toBeTruthy();
    // The two controls the menu absorbed. Their labels are reused *inside* it, so the assertion is
    // about the header specifically.
    expect(within(header).queryByLabelText("settings for Studio")).toBeNull();
    expect(within(header).queryByLabelText("new chat on Studio")).toBeNull();
  });

  /*
    The slot the pending row uses. `ChatList` decides *when* to fill it -- a machine that is not
    enrolled has no sessions to order and no settings to open, so it gets the enrol button and no
    menu -- and this pins the half `MachineSection` owns: a filled slot replaces the menu rather than
    joining it, so the header never carries both.
  */
  it("lets the caller replace the menu, rather than adding to it", () => {
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <MachineSection host={host({ pending: true })} addSlot={<button type="button">enrol</button>}>
          <li>a session row</li>
        </MachineSection>
      </AppProvider>,
    );
    const { header } = headerAndSiblings();
    expect(within(header).getByRole("button", { name: "enrol" })).toBeTruthy();
    expect(within(header).queryByLabelText("more actions for Studio")).toBeNull();
  });
});
