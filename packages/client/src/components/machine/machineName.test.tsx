import type { MachineInfo } from "@cadre/protocol";
import { render, screen, waitFor } from "@testing-library/react";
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

function mount(row: MachineInfo, manage: boolean) {
  const store = createSessionStore();
  store.getState().setMachines([row]);
  // `write` in both cases: the point is that the *manage* set is what moves, so a test that also
  // varied the permission would not be measuring the split.
  store.getState().setMachineAccess(
    new Map([[row.machineId, "write"]]),
    manage ? new Set([row.machineId]) : new Set<string>(),
  );
  const controller = { renameMachine: vi.fn(async () => {}) } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: row.machineId, machineName: row.name, section: "general", nonce: 1 }}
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

  /** A failed rename is reported where the reader is looking, and does not claim success. */
  it("shows the relay's refusal rather than a success line", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([machineRow({ defaultName: "Studio", nameOverridden: false })]);
    store.getState().setMachineAccess(new Map([["m-1", "write"]]), new Set(["m-1"]));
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
