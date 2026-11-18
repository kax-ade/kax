import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { DEFAULT_MACHINE_SESSION_VIEW } from "../../store/machineSessionView.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";
import { resetWorkspacePage, type MachineSettingsRoute } from "../workspacePages/route.js";

/**
 * **The order and horizon are reachable without a right-click.**
 *
 * They used to be reachable only from the machine row's menu, and that menu is opened by
 * `contextmenu` -- which a touch device does not produce. The row's `⋯` existed to close that gap
 * (#529) and is gone again (design 2026-08-30), so what closes it now is this section: the machine's
 * name is an ordinary button, it opens the settings page, and View is a rail entry on it.
 *
 * That is the whole claim, and it is why these cases assert on the *store* rather than on which
 * radio looks selected. A section that renders two beautiful radio rows and writes nothing would
 * leave the horizon exactly as unreachable as the menu did.
 */

const MACHINE = "m-1";

function route(overrides: Partial<MachineSettingsRoute> = {}): MachineSettingsRoute {
  return {
    page: "machine",
    machineId: MACHINE,
    machineName: "Studio",
    section: "view",
    nonce: 1,
    ...overrides,
  };
}

function mount(overrides: Partial<MachineSettingsRoute> = {}) {
  const store = createSessionStore();
  /*
    Put the view back to the default explicitly, because a fresh store is *not* a fresh answer here:
    `machineSessionViews` rides in the persisted settings document, which outlives the store and is
    shared across the cases in this file. Without this the second case reads the first's horizon and
    fails on a value it never set -- which is what it did.

    The setter drops a view equal to the default rather than storing one (see
    `isDefaultMachineSessionView`), so this leaves the entry genuinely absent rather than explicitly
    default: the same state a machine nobody has configured is in.
  */
  store.getState().setMachineSessionView(MACHINE, { ...DEFAULT_MACHINE_SESSION_VIEW });
  store.getState().setMachines([
    { machineId: MACHINE, name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-30T00:00:00.000Z" },
  ]);
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <MachineSettingsPage route={route(overrides)} />
    </AppProvider>,
  );
  return store;
}

/** What the store holds for this machine, or `undefined` while it is still on the default. */
const view = (store: ReturnType<typeof createSessionStore>) => store.getState().machineSessionViews[MACHINE];

beforeEach(() => {
  resetWorkspacePage();
});

describe("machine settings - view", () => {
  it("writes the horizon through to the store", async () => {
    const store = mount();
    await userEvent.click(screen.getByRole("radio", { name: "Last 7 days" }));
    await waitFor(() => expect(view(store)?.window).toBe("7d"));
    // And leaves the sort where it was: the two are independent, and a setter that supplied only its
    // own half would silently revert the other. `useMachineSessionView` reads both at call time for
    // exactly this reason.
    expect(view(store)?.sort).toBe("activity");
  });

  it("writes the sort through to the store", async () => {
    const store = mount();
    await userEvent.click(screen.getByRole("radio", { name: "Date created" }));
    await waitFor(() => expect(view(store)?.sort).toBe("created"));
    expect(view(store)?.window).toBe("all");
  });

  /*
    One Tab stop per group, and the arrow keys move within it -- which is what `role="radiogroup"`
    promises and what a row of plain buttons does not deliver. `RadioRow` implements it; this pins
    that the section is actually using it rather than rendering its own buttons with the roles on.
  */
  it("gives each group one tab stop, and moves with the arrow keys", async () => {
    const user = userEvent.setup();
    const store = mount();
    const sort = screen.getByRole("radiogroup", { name: "sort Studio's sessions" });

    /*
      Counted rather than tabbed to. The rail is six buttons ahead of this group in the document, so
      "press Tab and see where it lands" would be measuring the rail; what the roving tabindex
      promises is that the *group* contributes one stop, and that is a property of the group alone.
    */
    const stops = within(sort).getAllByRole("radio").filter((radio) => radio.getAttribute("tabindex") === "0");
    expect(stops).toHaveLength(1);
    expect(stops[0]).toBe(within(sort).getByRole("radio", { name: "Last response" }));

    stops[0]!.focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(within(sort).getByRole("radio", { name: "Date created" }));
    // Selection follows focus, which is the expected behaviour for a choice that is free to make.
    await waitFor(() => expect(view(store)?.sort).toBe("created"));

    // And Tab leaves the group rather than walking it, which is the difference between a composite
    // widget and two buttons.
    await user.tab();
    expect(sort.contains(document.activeElement)).toBe(false);
  });

  /*
    The section a machine with no sessions gets, which is the one place this deliberately differs
    from the menu: `MachineRowMenu` hides both groups at zero sessions because a dropdown of radio
    items over an empty list is a menu of dead controls. A settings page has no such excuse -- a rail
    entry that comes and goes with the session count is a worse surprise than a control that
    currently orders nothing, and the setting applies the moment the first session lands.
  */
  it("offers the controls on a machine with no sessions at all", () => {
    mount();
    expect(screen.getByRole("radiogroup", { name: "sort Studio's sessions" })).toBeTruthy();
    expect(screen.getByRole("radiogroup", { name: "how far back Studio's sessions go" })).toBeTruthy();
  });
});

/*
  The way back used to be a link in this page's own body and now lives on the shared page header
  (`WorkspacePageHost`'s `closeOf`), where one `x` serves every page. Its cases moved with it, to
  `WorkspacePageHost.test.tsx` - a page mounted directly, as it is here, has no header to press.
*/
