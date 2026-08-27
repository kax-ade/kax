import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore, type SessionStore } from "../store/store.js";
import { MachineRowMenu } from "./MachineRowMenu.js";

/*
  The draft pane is a workbench module: it reaches into `@codingame/monaco-vscode-api` and has no
  business loading in jsdom. `openDraftPane` already defers that behind a dynamic import, so mocking
  it here is about *observing* the call rather than about avoiding a crash.
*/
const openDraftPane = vi.fn<(machineId: string) => Promise<void>>(async () => {});
vi.mock("../workbench/openDraft.js", () => ({
  openDraftPane: (machineId: string) => openDraftPane(machineId),
  closeDraftPane: async () => {},
}));

/**
 * The machine row's `...`: the four things a machine can do, now that its row has no room for them.
 *
 * What is worth pinning here is not that a menu renders. It is that the two controls folded into it
 * still *write the store* (a submenu bound to nothing would look identical), that the refusable item
 * refuses **reachably**, and that the ordering/horizon pair stays out of a menu where they would act
 * on an empty list.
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

function mount(over: { known?: boolean; sessionCount?: number } = {}): SessionStore {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <MachineRowMenu
        machineId="m-1"
        name="Studio"
        known={over.known ?? true}
        sessionCount={over.sessionCount ?? 3}
      />
    </AppProvider>,
  );
  return store;
}

/** Open the `...`. Every case starts here, because every item is behind it. */
async function openMenu(): Promise<void> {
  await userEvent.click(screen.getByLabelText("more actions for Studio"));
}

beforeEach(() => {
  openDraftPane.mockClear();
});

describe("MachineRowMenu", () => {
  it("names itself the way a chat row's menu does", () => {
    mount();
    const trigger = screen.getByLabelText("more actions for Studio");
    expect(trigger.getAttribute("title")).toBe("More actions");
  });

  it("starts a chat on this machine, creating the draft once", async () => {
    const store = mount();
    await openMenu();
    await userEvent.click(await screen.findByLabelText("new chat on Studio"));
    expect(openDraftPane).toHaveBeenCalledWith("m-1");
    expect(store.getState().drafts["m-1"]).toBeTruthy();
  });

  /*
    The one refusal. `aria-disabled` plus a reachable sentence, **not** Radix's `disabled` -- that
    removes the item from roving focus and kills its pointer events, so the reason it is refused
    becomes the one thing on screen nobody can get to.
  */
  it("refuses a machine the roster does not name, reachably", async () => {
    const store = mount({ known: false });
    await openMenu();
    const item = await screen.findByLabelText("new chat on Studio");
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(item.getAttribute("data-disabled")).toBeNull();
    expect(item.getAttribute("title")).toBe("Studio is not in this workspace's machine list");
    const describedBy = item.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      "Studio is not in this workspace's machine list",
    );

    await userEvent.click(item);
    expect(openDraftPane).not.toHaveBeenCalled();
    expect(store.getState().drafts["m-1"]).toBeUndefined();
  });

  /*
    The point of drawing these flat rather than behind a submenu: opening the menu shows *which*
    answer is current for both controls at once, which is the fact the labels on the old second line
    used to keep on screen for free.
  */
  it("marks the current sort and horizon, without a hover", async () => {
    mount();
    await openMenu();
    expect((await screen.findByRole("menuitemradio", { name: "Last response" })).getAttribute("aria-checked"))
      .toBe("true");
    expect(screen.getByRole("menuitemradio", { name: "Date created" }).getAttribute("aria-checked")).toBe("false");
    expect(screen.getByRole("menuitemradio", { name: "Last 7 days" }).getAttribute("aria-checked")).toBe("true");
  });

  // The machine's name is on the two groups and nowhere else inside the menu, so a screen reader
  // landing on "Date created" can still find out what it orders.
  it("names the machine on each group of answers", async () => {
    mount();
    await openMenu();
    expect(await screen.findByLabelText("sort Studio's sessions")).toBeTruthy();
    expect(screen.getByLabelText("how far back Studio's sessions go")).toBeTruthy();
  });

  it("writes the sort through to the store in one click", async () => {
    const store = mount();
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "Date created" }));
    expect(store.getState().machineSessionViews["m-1"]?.sort).toBe("created");
  });

  it("writes the horizon through to the store, leaving the sort alone", async () => {
    const store = mount();
    store.getState().setMachineSessionView("m-1", { sort: "created", window: "7d" });
    await openMenu();
    await userEvent.click(await screen.findByRole("menuitemradio", { name: "All time" }));
    expect(store.getState().machineSessionViews["m-1"]).toEqual({ sort: "created", window: "all" });
  });

  /*
    Nothing to order and no horizon worth naming on a machine with no sessions: the two submenus
    would be menus over an empty list. This is the gate the second line carried, kept rather than
    dropped -- a menu of dead controls is worse than a short one.
  */
  it("omits ordering and horizon on a machine with no sessions", async () => {
    mount({ sessionCount: 0 });
    await openMenu();
    expect(await screen.findByLabelText("new chat on Studio")).toBeTruthy();
    expect(screen.queryByLabelText("sort Studio's sessions")).toBeNull();
    expect(screen.queryByLabelText("how far back Studio's sessions go")).toBeNull();
    expect(screen.queryAllByRole("menuitemradio")).toEqual([]);
    // The other two survive: a machine with no sessions is exactly one you want to start one on.
    expect(screen.getByLabelText("settings for Studio")).toBeTruthy();
  });

  /*
    A machine whose horizon is hiding everything still has a non-zero count, and that is the case
    that most needs the controls -- so the gate is on `sessionCount`, which is the roster's count
    before the filter, and not on how many rows are visible.
  */
  it("keeps them when the horizon is what emptied the list", async () => {
    mount({ sessionCount: 4 });
    await openMenu();
    expect(await screen.findByRole("menuitemradio", { name: "All time" })).toBeTruthy();
  });
});
