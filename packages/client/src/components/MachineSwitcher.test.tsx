import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree, WorkspaceRole } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { emptyContext } from "../store/context.js";
import { getWorkspaceDialog, resetWorkspacePage } from "./workspacePages/route.js";
import { MachineSwitcher } from "./MachineSwitcher.js";

/**
 * **The workspace-level items, in the control that owns them now.**
 *
 * These cases were `ProjectSwitcher.test.tsx` until the 2026-09-12 inversion deleted that component.
 * `Add project…` lived here too until it became the `+` in the PROJECTS header; its flows are tested
 * in `ChatList.add-project.test.tsx` now, and this file only holds that the menu no longer offers it.
 *
 * What did **not** come across, and why:
 *
 * - Anything about *selecting a project*. There is no project list here and no project selection
 *   anywhere: `activeProjectKey` is derived from the focused editor tab now (design §2), so "picking
 *   a project scopes the list" and "the trigger names the project" describe a control that does not
 *   exist. The trigger names the machine, and that is `MachineSwitcher`'s own business.
 * - `Project settings…` and the rename that reached the old trigger's label. Both went the other
 *   way, down onto the project heading, and are covered in `ProjectActions.test.tsx`.
 */

function stubController(createOrgProject?: Controller["createOrgProject"]): Controller {
  return {
    addProject: vi.fn(),
    addDaemonProject: vi.fn(async (machineId: string, path: string) => ({ projectId: `daemon-${machineId}`, path })),
    createOrgProject: createOrgProject
      ?? vi.fn(async () => ({ projectId: "op-new", workspaceId: "w-1", name: "", createdAt: "", checkouts: [] })),
  } as unknown as Controller;
}

const RELAY_URL = "wss://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

function orgTree(role: WorkspaceRole = "owner"): OrgTree {
  return {
    workspaces: [
      { workspaceId: "w-1", name: "Core", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
      { workspaceId: "w-2", name: "Side", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
    ],
  };
}

/**
 * A real relay context, because "which flow is this" is keyed on the active context's kind. Seeding
 * an org tree onto the *local* context - which an earlier version of these tests did - describes a
 * state the app cannot reach, and hid the case where a relay context has no tree yet.
 */
function seedRelayContext(
  store: ReturnType<typeof createSessionStore>,
  org: OrgTree | undefined,
  workspaceId?: string,
) {
  const server = {
    serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me",
  };
  // Keyed by the server, with the relay as a field of the context - the shape `ensureContextForServer` builds.
  const context = emptyContext("relay", SERVER_ID);
  context.relayUrl = RELAY_URL;
  context.identity = { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey, displayName: server.displayName };
  context.org = org;
  store.getState().addServer(server);
  store.getState().upsertContext(context);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId });
}

function mount(store = createSessionStore(), controller = stubController()) {
  render(<AppProvider value={{ store, controller }}><MachineSwitcher /></AppProvider>);
  return { store, controller };
}

// `activeMachineId` is persisted, so one test's selection would be the next test's start state.
beforeEach(() => { localStorage.clear(); resetWorkspacePage(); });

describe("MachineSwitcher list settings", () => {
  it("opens the Plugin Store for the selected machine from above Workspace settings", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" }]);
    store.getState().setConnection("connected");
    mount(store);

    const trigger = screen.getByLabelText("Switch machine");
    trigger.focus();
    await user.keyboard("{Enter}");
    const pluginStore = await screen.findByRole("menuitem", { name: "Plugin Store" });
    const settings = screen.getByRole("menuitem", { name: "workspace settings" });
    expect(pluginStore.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
    await user.click(pluginStore);
    expect(getWorkspaceDialog()).toMatchObject({ page: "plugins", machineId: "local" });
  });

  // Add project left this menu for the `+` in the PROJECTS header (`ChatList.add-project.test.tsx`),
  // where it is the one place a project is added from. The menu must still open with nothing
  // enrolled at all, for New workspace and the settings items.
  it("opens with no machines at all, and offers no Add project", async () => {
    const user = userEvent.setup();
    mount();

    const trigger = screen.getByLabelText("Switch machine");
    expect(trigger.hasAttribute("disabled")).toBe(false);
    await user.click(trigger);

    expect(await screen.findByRole("menu")).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "add project" })).toBeNull();
  });

  it("offers no Add project in a writable relay workspace either", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-1");
    mount(store);

    await user.click(screen.getByLabelText("Switch machine"));

    expect(await screen.findByLabelText("new workspace")).toBeDefined();
    expect(screen.queryByRole("menuitem", { name: "add project" })).toBeNull();
  });
});

// A sharing button inside the switcher's trigger (and inside its items) put two actions under one
// click. On a shared machine of the reader's own, the trigger holds no button of its own.
describe("MachineSwitcher and sharing", () => {
  it("draws the sharing state inside the trigger without nesting a button", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "local", name: "This machine", capabilities: [], online: true, lastSeenAt: "" }]);
    store.setState({ machineSharing: new Map([["local", true]]) } as never);
    mount(store);
    const trigger = screen.getByLabelText("Switch machine");
    expect(trigger.querySelector("button")).toBeNull();
    expect(trigger.querySelector('[role="img"][aria-label="Shared with your workspace"]')).not.toBeNull();
  });
});

// Which machine is selected is said, not only drawn by a hidden checkmark.
describe("MachineSwitcher selection", () => {
  it("shows a local hostname with a This machine badge, ignoring a stored relay selection", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "cms-local", name: "DESKTOP-TEST", capabilities: [], online: false, lastSeenAt: "" }]);
    store.getState().setActiveMachineId("cms-stale");
    store.getState().setConnection("connecting");
    mount(store);
    const trigger = screen.getByLabelText("Switch machine");
    expect(trigger.textContent).toContain("DESKTOP-TEST");
    expect(trigger.textContent).toContain("this machine");
    await user.click(trigger);
    expect((await screen.findByRole("menuitemradio", { name: "show DESKTOP-TEST" })).textContent).toContain("this machine");
  });

  it("does not turn old chat or checkout ids into machines, and badges the binding for this workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayContext(store, orgTree(), "w-2");
    store.getState().setMachines([
      { machineId: "real", name: "DESKTOP-TEST", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "peer", name: "Peer", capabilities: [], online: false, lastSeenAt: "" },
    ]);
    store.getState().setDaemonBindings([
      { relayUrl: RELAY_URL, machineId: "cms-old", workspaceId: "w-1" },
      { relayUrl: RELAY_URL, machineId: "real", workspaceId: "w-2" },
    ]);
    store.getState().applyEvent({ type: "session.list.result", sessions: [{
      sessionId: "cached", machineId: "cms-old", name: "Cached", vendor: "claude", cwd: "/repo",
      startedAt: "2026-06-25T00:00:00.000Z", state: "alive", status: "running", lastSeq: 0,
    }] });
    store.getState().applyEvent({ type: "project.list.result", projects: [{
      projectId: "old-project", machineId: "cms-other", name: "Old", path: "/other",
      health: "ok", vcs: { kind: "none", refKind: "none", capabilities: {
        isolation: "none", branches: false, stage: false, fileStatus: false, aheadBehind: false, merge: false, needsConnection: false,
      } },
    }] });
    mount(store);
    await user.click(screen.getByLabelText("Switch machine"));
    const rows = await screen.findAllByRole("menuitemradio", { name: /^show / });
    expect(rows).toHaveLength(2);
    expect(screen.getByRole("menuitemradio", { name: "show DESKTOP-TEST" }).textContent).toContain("this machine");
    expect(screen.getByRole("menuitemradio", { name: "show Peer" }).textContent).not.toContain("this machine");
    expect(store.getState().sessions.has("cached")).toBe(true);
  });

  it("marks the selected machine as checked", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-a", name: "Alpha", capabilities: [], online: true, lastSeenAt: "" },
      { machineId: "m-b", name: "Beta", capabilities: [], online: true, lastSeenAt: "" },
    ]);
    mount(store);
    await user.click(screen.getByLabelText("Switch machine"));
    const machines = await screen.findAllByRole("menuitemradio", { name: /^show / });
    expect(machines).toHaveLength(2);
    const checked = machines.filter((item) => item.getAttribute("aria-checked") === "true");
    expect(checked).toHaveLength(1);
    // ...and each says where it stands, which its name alone does not.
    for (const item of machines) {
      const described = (item.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      expect(described.trim().length).toBeGreaterThan(0);
      // The access mark is one of the descriptions, so a read-only or no-access machine says so.
      expect(item.getAttribute("aria-describedby")).toContain("-access-");
    }
  });
});
