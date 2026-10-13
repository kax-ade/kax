import { useState } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { MachineRowMenu } from "./MachineRowMenu.js";

/**
 * The machine row's context menu: what is left after the row took its `+` back.
 *
 * What is worth pinning here is not that a menu renders. It is that the two controls folded into it
 * still *write the store* (a group bound to nothing would look identical), that they stay out of a
 * menu where they would act on an empty list, and that the menu says **which machine** it is about --
 * which is a harder claim now than when a labelled `...` opened it, because the anchor a right-click
 * positions is `aria-hidden` and nameless by design.
 *
 * Driven through a controlled harness rather than a trigger, for the same reason: there is no trigger.
 * `MachineSection`'s suite covers the right-click that produces the position.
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

/** The menu as the row hands it over: open at a point, with somewhere for `onClose` to go. */
function OpenMenu({ sessionCount }: { sessionCount: number }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>({ x: 12, y: 34 });
  return (
    <MachineRowMenu machineId="m-1" name="Studio" sessionCount={sessionCount} at={at} onClose={() => setAt(null)} />
  );
}

function mount(over: { sessionCount?: number } = {}) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  /*
    Back to the defaults first. This view is *persisted* -- the setter writes through `saveSettings`
    and a fresh store hydrates from the same jsdom `localStorage` -- so the cases below that choose an
    order would otherwise choose it for every case after them. Writing the default deletes the entry.
  */
  store.getState().setMachineSessionView("m-1", { sort: "activity", window: "7d", groupBy: "project", pageSize: 10 });
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <OpenMenu sessionCount={over.sessionCount ?? 3} />
    </AppProvider>,
  );
  return store;
}

describe("MachineRowMenu", () => {
  /*
    The one thing that says which machine these answers govern. The `...` used to carry it, and the
    0x0 anchor that replaced it is `aria-hidden` -- so if this name were dropped, the menu would be
    an unattributed list of radio items and nothing on screen would fix that.
  */
  it("names the machine on the menu itself, now that no trigger does", async () => {
    mount();
    expect(await screen.findByRole("menu", { name: "more actions for Studio" })).toBeTruthy();
  });

  /*
    The anchor the menu positions against is **not a control**, and that is a stronger claim than the
    `tabIndex={-1}` it used to make. A native `<button>` stays programmatically focusable however you
    label it, so an `aria-hidden` one can still take focus while announcing nothing -- the exact
    pairing that hides a focus bug from a screen reader. Asserting the *tag* is what rules it out;
    asserting `tabindex` would pass again the moment someone put the button back.

    This component renders the anchor only. The reachable `⋯` is `MachineRowMenuButton`, mounted by
    the row -- see `MachineSection.test.tsx`.
  */
  it("positions against an anchor that is not focusable", () => {
    mount();
    const anchor = document.querySelector<HTMLElement>("[data-machine-menu-anchor]");
    expect(anchor).not.toBeNull();
    expect(anchor?.getAttribute("aria-hidden")).toBe("true");

    /*
      Demonstrated, not inferred from the tag. A `<span>` is only non-focusable while it carries
      neither `tabindex` nor `contenteditable`, so asserting `tagName === "SPAN"` would still permit
      the hidden-focus regression this test is named for. Asking it to take focus and watching it
      fail is the claim itself.
    */
    anchor?.focus();
    expect(document.activeElement).not.toBe(anchor);

    // Nothing focusable answers to the menu's name inside this component.
    expect(screen.queryByRole("button", { name: "more actions for Studio" })).toBeNull();
  });

  /*
    The point of drawing these flat rather than behind a submenu: opening the menu shows *which*
    answer is current for both controls at once, which is the fact the labels on the old second line
    used to keep on screen for free.
  */
  it("marks the current sort and horizon, without a hover", async () => {
    mount();
    expect((await screen.findByRole("menuitemradio", { name: "Last response" })).getAttribute("aria-checked"))
      .toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "Date created" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("menuitemradio", { name: "Last 7 days" }).getAttribute("aria-checked")).toBe("true");
  });

  // The machine's name is on the two groups and nowhere else inside the menu, so a screen reader
  // landing on "Date created" can still find out what it orders.
  it("names the machine on each group of answers", async () => {
    mount();
    expect(await screen.findByLabelText("sort Studio's sessions")).toBeTruthy();
    expect(screen.getByLabelText("how far back Studio's sessions go")).toBeTruthy();
  });

  it("writes the sort through to the store in one click", async () => {
    const store = mount();
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "Date created" }));
    expect(store.getState().machineSessionViews["m-1"]?.sort).toBe("created");
  });

  it("writes the horizon through to the store, leaving the sort alone", async () => {
    const store = mount();
    store.getState().setMachineSessionView("m-1", { sort: "created", window: "7d", groupBy: "project", pageSize: 10 });
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "All time" }));
    expect(store.getState().machineSessionViews["m-1"]).toEqual({ sort: "created", window: "all", groupBy: "project", pageSize: 10 });
  });

  /*
    Nothing to order and no horizon worth naming on a machine with no sessions: the two groups would
    act on an empty list. This is the gate the second line carried, kept rather than dropped -- a menu
    of dead controls is worse than a short one.
  */
  it("omits ordering and horizon on a machine with no sessions", async () => {
    mount({ sessionCount: 0 });
    expect(await screen.findByLabelText("settings for Studio")).toBeTruthy();
    expect(screen.queryByLabelText("sort Studio's sessions")).toBeNull();
    expect(screen.queryByLabelText("how far back Studio's sessions go")).toBeNull();
    expect(screen.queryAllByRole("menuitemradio")).toEqual([]);
  });

  /*
    A machine whose horizon is hiding everything still has a non-zero count, and that is the case
    that most needs the controls -- so the gate is on `sessionCount`, which is the roster's count
    before the filter, and not on how many rows are visible.
  */
  it("keeps them when the horizon is what emptied the list", async () => {
    mount({ sessionCount: 4 });
    expect(await screen.findByRole("menuitemradio", { name: "All time" })).toBeTruthy();
  });
});
