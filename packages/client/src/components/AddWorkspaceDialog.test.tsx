import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { AddWorkspaceDialog } from "./AddWorkspaceDialog.js";

function makeController(overrides: Partial<Controller> = {}): Controller {
  return {
    switchContext: vi.fn(async () => {}),
    createWorkspace: vi.fn(async () => ({
      workspaceId: "w-new",
      name: "New",
      role: "owner" as const,
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [],
    })),
    joinWorkspace: vi.fn(async () => {}),
    ...overrides,
  } as unknown as Controller;
}

function seedRelay(store: ReturnType<typeof createSessionStore>, account: PersistedRelayAccount, org: OrgTree) {
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setOrgTree(org, account.relayUrl);
  store.getState().setActiveScope({ contextId: account.relayUrl });
}

describe("AddWorkspaceDialog", () => {
  beforeEach(() => localStorage.clear());

  it("pins unpinned workspaces and delegates create/join actions", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    const account = {
      relayUrl: "http://relay.test",
      userId: "u-1",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Yihao",
    };
    seedRelay(store, account, {
      workspaces: [
        { workspaceId: "w-pinned", name: "Pinned", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
        { workspaceId: "w-alpha", name: "Alpha", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
        { workspaceId: "w-beta", name: "Beta", role: "member", createdAt: "2026-06-25T00:00:00.000Z", projects: [] },
      ],
    });
    store.getState().pinWorkspace({ relayUrl: account.relayUrl, workspaceId: "w-pinned" });
    const pinWorkspace = vi.spyOn(store.getState(), "pinWorkspace");
    const createWorkspace = vi.fn(async () => ({
      workspaceId: "w-created",
      name: "Created",
      role: "owner" as const,
      createdAt: "2026-06-25T00:00:00.000Z",
      projects: [],
    }));
    const joinWorkspace = vi.fn(async () => {});
    const controller = makeController({ createWorkspace, joinWorkspace });
    const onClose = vi.fn();

    render(
      <AppProvider value={{ store, controller }}>
        <AddWorkspaceDialog onClose={onClose} />
      </AppProvider>,
    );

    expect(screen.queryByRole("checkbox", { name: "Pinned" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Alpha" })).toBeDefined();
    expect(screen.getByRole("checkbox", { name: "Beta" })).toBeDefined();

    fireEvent.click(screen.getByRole("checkbox", { name: "Alpha" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Beta" }));
    fireEvent.click(screen.getByRole("button", { name: "Pin selected" }));

    expect(pinWorkspace).toHaveBeenNthCalledWith(1, { relayUrl: account.relayUrl, workspaceId: "w-alpha" });
    expect(pinWorkspace).toHaveBeenNthCalledWith(2, { relayUrl: account.relayUrl, workspaceId: "w-beta" });

    await user.type(screen.getByLabelText("new workspace name"), "Created");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Created"));

    await user.type(screen.getByLabelText("invite code"), "INVITE-123");
    await user.click(screen.getByRole("button", { name: "Join" }));
    await waitFor(() => expect(joinWorkspace).toHaveBeenCalledWith("INVITE-123"));
  });
});
