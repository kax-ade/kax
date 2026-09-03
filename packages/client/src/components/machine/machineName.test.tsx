import type { MachineInfo } from "@cadre/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";

/**
 * **Naming a machine inside a workspace**, and the two gates that decide who may.
 *
 * The one worth breaking the build over is the permission split: the relay's rename route is
 * `CanManage` while `machineAccess` is `CanWrite`, so a plain workspace member is `write` and not
 * `manage`. Reusing the writable gate here would light the control up for them and have the relay
 * refuse it — which is the exact shape of the defect `readOnlySettings.test.tsx` exists to pin, one
 * permission tier over.
 *
 * Its own file rather than more cases beside that one: CI shards by file, and nothing here shares
 * mutable state.
 */

function machineRow(overrides: Partial<MachineInfo> = {}): MachineInfo {
  return {
    machineId: "m-1",
    name: "Studio",
    online: true,
    capabilities: [],
    lastSeenAt: "2026-08-21T00:00:00.000Z",
    ...overrides,
  };
}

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

/**
 * The page for a machine that is **not** this box: the viewed machine lives in a relay context and
 * the local roster holds a different one.
 *
 * The default mount below puts its machine in the *local* context, which makes it this box — fine
 * for every other case here and exactly wrong for the link, whose whole question is which box the
 * settings page would edit.
 */
function mountSomebodyElsesMachine(row: MachineInfo, onOpenSettings: (section: "connection") => void) {
  const store = createSessionStore();
  store.getState().setMachines([machineRow({ machineId: "m-this-box", name: "Mine" })], "local");
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  store.getState().setMachines([row], SERVER_ID);
  store.getState().setMachineAccess([{ machineId: row.machineId, permission: "write", manage: true }], SERVER_ID);
  render(
    <AppProvider
      value={{
        store,
        controller: {
          renameMachine: vi.fn(async () => {}),
          // The Node runtime section a remote machine's General tab mounts asks this; not what this case is about.
          readMachineNode: vi.fn(async () => ({
            resolution: { node: null, configured: null, system: null, systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22 },
            version: "v0",
            installing: false,
          })),
        } as unknown as Controller,
      }}
    >
      <MachineSettingsPage
        route={{ page: "machine", machineId: row.machineId, machineName: row.name, section: "general", nonce: 1 }}
        onOpenSettings={onOpenSettings}
      />
    </AppProvider>,
  );
}

function mount(row: MachineInfo, manage: boolean, onOpenSettings?: (section: "connection") => void) {
  const store = createSessionStore();
  store.getState().setMachines([row]);
  // `write` in both cases: the point is that the *manage* set is what moves, so a test that also
  // varied the permission would not be measuring the split.
  store.getState().setMachineAccess([{ machineId: row.machineId, permission: "write", manage }]);
  const controller = { renameMachine: vi.fn(async () => {}) } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: row.machineId, machineName: row.name, section: "general", nonce: 1 }}
        onOpenSettings={onOpenSettings}
      />
    </AppProvider>,
  );
  return { store, controller };
}

const renameButton = () => screen.getByLabelText("rename machine") as HTMLButtonElement;
const nameField = () => screen.getByLabelText("machine name") as HTMLInputElement;

describe("machine settings, general", () => {
  it("renames the machine and reports it", async () => {
    const user = userEvent.setup();
    const { controller } = mount(machineRow({ defaultName: "Studio", nameOverridden: false }), true);

    // Nothing typed yet, so there is nothing to save.
    expect(renameButton().disabled).toBe(true);

    await user.clear(nameField());
    await user.type(nameField(), "The loud one");
    expect(renameButton().disabled).toBe(false);
    await user.click(renameButton());

    expect(controller.renameMachine).toHaveBeenCalledWith("m-1", "The loud one");
    await waitFor(() => { expect(screen.getByText("Renamed.")).toBeTruthy(); });
  });

  /**
   * The split this file exists for. `write` **and** no manage is a real relay answer for a plain
   * workspace member, and the honest rendering of it is a disabled control with a sentence.
   */
  it("disables the rename for somebody who may write but not manage", () => {
    mount(machineRow({ defaultName: "Studio", nameOverridden: false }), false);

    expect(nameField().disabled).toBe(true);
    expect(renameButton().disabled).toBe(true);
    // Said on the page, not only in a `title`: a greyed-out field with no addressee reads as a
    // broken page. `MachineAccessNotice` cannot carry it — this caller's *permission* is `write`,
    // so it renders nothing at all.
    expect(screen.getByText(/Only the machine's owner and this workspace's admins/)).toBeTruthy();
  });

  it("offers no reset while the machine is following its default", () => {
    mount(machineRow({ defaultName: "Studio", nameOverridden: false }), true);
    // A permanently visible Reset on a machine that is already following would be a control whose
    // only effect is to say "nothing changed".
    expect(screen.queryByLabelText("reset machine name to its default")).toBeNull();
  });

  it("clears the override with null rather than an empty name", async () => {
    const user = userEvent.setup();
    const { controller } = mount(
      machineRow({ name: "The loud one", defaultName: "Studio", nameOverridden: true }),
      true,
    );
    await user.click(screen.getByLabelText("reset machine name to its default"));
    // `null`, not `""`: the relay refuses a blank rather than reading it as a revert, so the two
    // intents have to stay different requests all the way down.
    expect(controller.renameMachine).toHaveBeenCalledWith("m-1", null);
  });

  it("names the default it is following, and says which side of the rule you are on", () => {
    mount(machineRow({ defaultName: "Studio Workstation", nameOverridden: false }), true);
    expect(screen.getByText(/Following this machine's own name \(Studio Workstation\)/)).toBeTruthy();
  });

  it("names the default it is overriding", () => {
    mount(machineRow({ name: "The loud one", defaultName: "Studio Workstation", nameOverridden: true }), true);
    expect(screen.getByText(/The machine calls itself Studio Workstation/)).toBeTruthy();
  });

  /**
   * A relay too old to send `defaultName` is also one with no rename route. The page states the rule
   * rather than inventing a default it cannot know — and must not print "undefined".
   */
  it("states the rule without a default when the relay did not send one", () => {
    mount(machineRow(), true);
    expect(screen.getByText(/changes what this workspace calls the machine, and nothing else/)).toBeTruthy();
    expect(screen.queryByText(/undefined/)).toBeNull();
  });

  /**
   * A blank default reads as absent rather than as a name, so the helper line never renders an empty
   * parenthetical. Fixed at the reader rather than by a stricter schema: a `MachineInfo` that fails
   * to parse is dropped from the roster entirely, which is a far worse answer than one odd sentence.
   */
  it("treats a blank default as no default rather than naming nothing", () => {
    mount(machineRow({ defaultName: "", nameOverridden: false }), true);
    expect(screen.getByText(/changes what this workspace calls the machine, and nothing else/)).toBeTruthy();
    expect(screen.queryByText(/\(\)/)).toBeNull();
  });

  /**
   * A rename by somebody else reaches the open page — and a field pinned to the name the page opened
   * with would let this reader press Rename and silently put the old one back. Found by an
   * independent review.
   */
  it("follows a rename that arrives while the page is open", async () => {
    const { store } = mount(machineRow({ defaultName: "Studio", nameOverridden: false }), true);

    act(() => {
      store.getState().applyRegistryEvent({
        type: "registry.machine.updated",
        machine: machineRow({ name: "The loud one", defaultName: "Studio", nameOverridden: true }),
      });
    });

    await waitFor(() => { expect(nameField().value).toBe("The loud one"); });
  });

  /** But not over the reader's own typing, which is the reason the naive fix is not the seed list. */
  it("leaves a half-typed name alone when somebody else's rename arrives", async () => {
    const user = userEvent.setup();
    const { store } = mount(machineRow({ defaultName: "Studio", nameOverridden: false }), true);

    await user.clear(nameField());
    await user.type(nameField(), "mine");
    act(() => {
      store.getState().applyRegistryEvent({
        type: "registry.machine.updated",
        machine: machineRow({ name: "theirs", defaultName: "Studio", nameOverridden: true }),
      });
    });

    expect(nameField().value).toBe("mine");
  });

  /** Reset must not leave the text it just discarded on screen beside "Renamed.". */
  it("clears typed text when the reset it discarded succeeds", async () => {
    const user = userEvent.setup();
    mount(machineRow({ name: "The loud one", defaultName: "Studio", nameOverridden: true }), true);

    await user.clear(nameField());
    await user.type(nameField(), "half typed");
    await user.click(screen.getByLabelText("reset machine name to its default"));

    await waitFor(() => { expect(screen.getByText("Renamed.")).toBeTruthy(); });
    expect(nameField().value).not.toBe("half typed");
  });

  /**
   * **The reported bug.** Against a relay that predates `PATCH /machines/{id}`, the owner was told
   * "only the machine's owner and this workspace's admins can rename it" -- a permission claim, made
   * to the one person it is false of, in a state where nothing had refused anything.
   *
   * Such a relay sends no `defaultName` (a current one always does; the column is NOT NULL), which
   * is how the page can tell without a version number.
   */
  it("blames the relay, not the reader, when the relay is too old to rename", () => {
    // No `defaultName`, and no `manage` in the access answer: exactly what an older relay produces.
    mount(machineRow(), false);

    expect(renameButton().disabled).toBe(true);
    expect(screen.getByText(/relay is too old to rename/)).toBeTruthy();
    expect(screen.queryByText(/Only the machine's owner/)).toBeNull();
  });

  /**
   * The way *to* the page that sets the default — offered only for the box that page would set it
   * on, because Settings > Connection edits **this** machine whatever machine is on screen.
   */
  it("links to the settings page for the box this window runs on", async () => {
    const user = userEvent.setup();
    const opened = vi.fn();
    mount(machineRow({ defaultName: "Studio", nameOverridden: false }), true, opened);

    await user.click(screen.getByText("Open Settings > Connection"));
    expect(opened).toHaveBeenCalledWith("connection");
  });

  /**
   * And **not** for anybody else's machine, which is the half that matters: the link would open a
   * page that edits this box while claiming to be about theirs, and report success.
   */
  it("offers no link for a machine that is not this box", () => {
    const opened = vi.fn();
    mountSomebodyElsesMachine(machineRow({ defaultName: "Studio", nameOverridden: false }), opened);

    expect(screen.queryByText("Open Settings > Connection")).toBeNull();
    // The line still says where it is set, naming *that* machine rather than this app's settings.
    expect(screen.getByText(/Set on that machine, in its own Settings/)).toBeTruthy();
  });

  /** A failed rename is reported where the reader is looking, and does not claim success. */
  it("shows the relay's refusal rather than a success line", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([machineRow({ defaultName: "Studio", nameOverridden: false })]);
    store.getState().setMachineAccess([{ machineId: "m-1", permission: "write", manage: true }]);
    const controller = {
      renameMachine: vi.fn(async () => { throw new Error("that name is taken"); }),
    } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <MachineSettingsPage
          route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "general", nonce: 1 }}
        />
      </AppProvider>,
    );

    await user.clear(nameField());
    await user.type(nameField(), "Taken");
    await user.click(renameButton());

    await waitFor(() => {
      expect((screen.getByLabelText("rename error") as HTMLElement).textContent).toBe("that name is taken");
    });
    expect(screen.queryByText("Renamed.")).toBeNull();
  });
});
