import type { MachineInfo } from "@cadre/protocol";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";

/**
 * **Naming a machine** -- what a workspace calls it, and what it calls itself -- and the gates that
 * decide who may change each.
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

const NAME_SNAPSHOT = { name: null, hostname: "STUDIO-HOST", version: "v1" };

function stubController(overrides: Partial<Controller> = {}): Controller {
  return {
    renameMachine: vi.fn(async () => {}),
    // General's default-name field reads and writes this, for whichever machine the page is about.
    readMachineName: vi.fn(async () => NAME_SNAPSHOT),
    writeMachineName: vi.fn(async () => NAME_SNAPSHOT),
    ...overrides,
  } as unknown as Controller;
}

/**
 * The page for a machine that is **not** this box: the viewed machine lives in a relay context and
 * the local roster holds a different one. `manage` says whether the relay counts this reader as one
 * who may administer it.
 */
function mountSomebodyElsesMachine(row: MachineInfo, manage: boolean, controller = stubController()) {
  const store = createSessionStore();
  store.getState().setMachines([machineRow({ machineId: "m-this-box", name: "Mine" })], "local");
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  store.getState().setMachines([row], SERVER_ID);
  store.getState().setMachineAccess([{ machineId: row.machineId, permission: "write", manage }], SERVER_ID);
  render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: row.machineId, machineName: row.name, section: "general", nonce: 1 }}
      />
    </AppProvider>,
  );
  return controller;
}

function mount(row: MachineInfo, manage: boolean, controller = stubController()) {
  const store = createSessionStore();
  store.getState().setMachines([row]);
  // `write` in both cases: the point is that the *manage* set is what moves, so a test that also
  // varied the permission would not be measuring the split.
  store.getState().setMachineAccess([{ machineId: row.machineId, permission: "write", manage }]);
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
const defaultNameField = async () => (await screen.findByLabelText("default machine name")) as HTMLInputElement;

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
   * **The machine's own name is edited here, for whichever machine the page is about** (design
   * 2026-09-07 §D3). It used to be a read-only line with a button that opened the app dialog -- for
   * this box only, because the dialog could only address this box. The command was always addressed
   * by `machineId`; now the field is, and the local-box distinction is gone from this page.
   */
  it("edits the machine's own name through the machine command, with the token from the read", async () => {
    const user = userEvent.setup();
    const { controller } = mount(machineRow({ defaultName: "Studio", nameOverridden: false }), true);

    const field = await defaultNameField();
    // The machine's own hostname as the placeholder, not the reader's: on a remote box the reader's
    // would be somebody else's entirely.
    expect(field.placeholder).toBe("STUDIO-HOST");
    expect(controller.readMachineName).toHaveBeenCalledWith("m-1");
    await user.type(field, "build box");
    await waitFor(() => { expect((screen.getByLabelText("default machine name") as HTMLInputElement).value).toBe("build box"); });
    await user.click(screen.getByLabelText("save default machine name"));
    expect(controller.writeMachineName).toHaveBeenCalledWith("m-1", "build box", "v1");
    await waitFor(() => { expect(screen.getByText("Saved.")).toBeTruthy(); });
    // And no way to the app dialog any more: this *is* where it is set.
    expect(screen.queryByText(/Open Settings/)).toBeNull();
  });

  /** An empty box is a *clear*, spelled `null`: the daemon refuses `""` rather than reading it as a reset. */
  it("clears the machine's own name with null rather than an empty string", async () => {
    const user = userEvent.setup();
    const { controller } = mount(
      machineRow({ defaultName: "Studio", nameOverridden: false }),
      true,
      stubController({ readMachineName: vi.fn(async () => ({ name: "Studio", hostname: "STUDIO-HOST", version: "v1" })) }),
    );
    await waitFor(async () => { expect((await defaultNameField()).value).toBe("Studio"); });
    await user.clear(await defaultNameField());
    await user.click(screen.getByLabelText("save default machine name"));
    expect(controller.writeMachineName).toHaveBeenCalledWith("m-1", null, "v1");
  });

  /**
   * Somebody else's machine, which this reader may manage: the field is offered, addressed at that
   * machine. The relay answers `machine.name.write` for the owner, and the daemon's refusal is what a
   * manager who is not the owner sees -- the honest rendering, not the enforcement.
   */
  it("offers the machine's own name on somebody else's machine to a reader who may manage it", async () => {
    const controller = mountSomebodyElsesMachine(machineRow({ defaultName: "Studio", nameOverridden: false }), true);
    expect((await defaultNameField()).disabled).toBe(false);
    expect(controller.readMachineName).toHaveBeenCalledWith("m-1");
  });

  it("disables the machine's own name, with the reason on the page, for a reader who may not manage it", async () => {
    mountSomebodyElsesMachine(machineRow({ defaultName: "Studio", nameOverridden: false }), false);
    expect((await defaultNameField()).disabled).toBe(true);
    expect((screen.getByLabelText("save default machine name") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Only the machine's owner can change what it calls itself.")).toBeTruthy();
  });

  /**
   * Two General sections can be on screen at once: the app dialog renders this box's over a machine
   * page that has its own mounted (design 2026-09-07). Fixed element ids would give both fields one
   * id, and a label's `htmlFor` would then resolve to whichever came first. Raised by an independent
   * review.
   */
  it("gives each mounted General its own field ids, so two at once do not share a label", async () => {
    const store = createSessionStore();
    store.getState().setMachines([machineRow(), machineRow({ machineId: "m-2", name: "Lab" })]);
    store.getState().setMachineAccess([
      { machineId: "m-1", permission: "write", manage: true },
      { machineId: "m-2", permission: "write", manage: true },
    ]);
    render(
      <AppProvider value={{ store, controller: stubController() }}>
        <MachineSettingsPage route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "general", nonce: 1 }} />
        <MachineSettingsPage route={{ page: "machine", machineId: "m-2", machineName: "Lab", section: "general", nonce: 1 }} />
      </AppProvider>,
    );
    const own = await screen.findAllByLabelText("default machine name");
    const workspace = screen.getAllByLabelText("machine name");
    expect(own).toHaveLength(2);
    expect(workspace).toHaveLength(2);
    const ids = [...own, ...workspace].map((el) => el.id);
    expect(ids.every((id) => id !== "")).toBe(true);
    expect(new Set(ids).size).toBe(4);
    // And each label reaches its own field: clicking the text focuses the input beside it, not the
    // first one with that id in the document.
    for (const label of screen.getAllByText("Machine's own name")) {
      expect(document.getElementById(label.getAttribute("for") ?? "")).toBe(
        label.parentElement?.querySelector("input"),
      );
    }
  });

  /** A daemon too old to answer never resolves the read, and the field simply never appears. */
  it("hides the machine's own name when its daemon cannot answer", async () => {
    mount(
      machineRow({ defaultName: "Studio", nameOverridden: false }),
      true,
      stubController({ readMachineName: vi.fn(async () => { throw new Error("timeout"); }) }),
    );
    // The workspace name is still there; only the daemon's field is absent.
    expect(nameField()).toBeTruthy();
    await waitFor(() => { expect(screen.queryByLabelText("default machine name")).toBeNull(); });
  });

  /** A failed rename is reported where the reader is looking, and does not claim success. */
  it("shows the relay's refusal rather than a success line", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([machineRow({ defaultName: "Studio", nameOverridden: false })]);
    store.getState().setMachineAccess([{ machineId: "m-1", permission: "write", manage: true }]);
    const controller = stubController({
      renameMachine: vi.fn(async () => { throw new Error("that name is taken"); }),
    });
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
