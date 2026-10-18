import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree, WorkspaceRole } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { emptyContext } from "../../store/context.js";
import { createSessionStore } from "../../store/store.js";
import { openLocalHome, resetWorkspacePage } from "./route.js";
import { WorkspacePageHost } from "./WorkspacePageHost.js";

/**
 * #944: the empty editor is a start page in **both** kinds of workspace. The local one is the
 * machine's home (its own suite); a shared one gets the workspace-wide actions and never the local
 * import.
 */

vi.mock("./LocalHomePage.js", () => ({ LocalHomePage: () => <div>local home body</div> }));

const RELAY_URL = "wss://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

function orgTree(role: WorkspaceRole): OrgTree {
  return { workspaces: [{ workspaceId: "w-1", name: "Core", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] }] };
}

function mount(relay: { org: OrgTree | undefined } | undefined) {
  localStorage.clear();
  const store = createSessionStore();
  if (relay !== undefined) {
    const context = emptyContext("relay", SERVER_ID);
    context.relayUrl = RELAY_URL;
    context.identity = { userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me" };
    context.org = relay.org;
    store.getState().addServer({ serverId: SERVER_ID, relayUrl: RELAY_URL, userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Me" });
    store.getState().upsertContext(context);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "w-1" });
  }
  const createOrgProject = vi.fn(async () => undefined);
  render(
    <AppProvider value={{ store, controller: { createOrgProject } as unknown as Controller }}>
      <WorkspacePageHost />
    </AppProvider>,
  );
  act(() => openLocalHome());
  return { store, createOrgProject };
}

beforeEach(() => {
  resetWorkspacePage();
});

describe("the start page (#944)", () => {
  it("draws the machine's home page in the local workspace", () => {
    mount(undefined);
    expect(screen.getByText("local home body")).toBeDefined();
    expect(screen.queryByTestId("workspace-home")).toBeNull();
  });

  it("offers creating a project and searching in a shared workspace, and never the local import", async () => {
    const { createOrgProject } = mount({ org: orgTree("owner") });

    expect(screen.getByRole("region", { name: "Start" })).toBeDefined();
    expect(screen.queryByText("local home body")).toBeNull();
    expect(screen.getByTestId("start-search")).toBeDefined();
    expect(screen.queryByTestId("home-import-projects")).toBeNull();

    const user = userEvent.setup();
    await user.click(screen.getByLabelText("create a project in this workspace"));
    // The switcher's own relay dialog: a project in a workspace is a name.
    await user.type(await screen.findByLabelText("project name"), "Atlas");
    await user.keyboard("{Enter}");
    expect(createOrgProject).toHaveBeenCalledWith("w-1", "Atlas");
  });

  it("says a read-only member cannot create a project, rather than offering a button that fails", () => {
    mount({ org: orgTree("viewer") });
    expect(screen.queryByTestId("start-create-project")).toBeNull();
    expect(screen.getByText("Your role in this workspace can't create projects.")).toBeDefined();
  });

  it("waits for the workspace tree before offering the create", () => {
    mount({ org: undefined });
    expect((screen.getByTestId("start-create-project") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("Loading this workspace…");
  });
});
