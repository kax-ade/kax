import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { createSessionStore } from "../store/store.js";
import { AddWorkspaceDialog } from "./AddWorkspaceDialog.js";

const LATE_ACCOUNT: PersistedRelayAccount = {
  relayUrl: "https://relay.test",
  userId: "u-late",
  publicKey: "p",
  secretKey: "s",
  displayName: "U",
};

/**
 * Stand in for the real device flow: a button that completes sign-in on demand, and an escape
 * hatch that completes it *after* the host has unmounted, which is what a late approval does.
 */
let lateLogin: ((account: PersistedRelayAccount) => void) | undefined;
vi.mock("./LoginPanel.js", () => ({
  LoginPanel: ({ onLogin }: { onLogin: (account: PersistedRelayAccount) => void }) => {
    lateLogin = onLogin;
    return <button type="button" onClick={() => onLogin(LATE_ACCOUNT)}>complete</button>;
  },
}));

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
  beforeEach(() => { localStorage.clear(); lateLogin = undefined; });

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

  /**
   * The rail's `+` is the only relay entry point now that the footer "Sign in" (and the
   * `LoginDialog` it opened) are gone, so the sign-in behaviours that dialog owned are this
   * dialog's to keep. Both were `LoginDialog.test.tsx`'s.
   */
  describe("as the rail's sign-in host", () => {
    it("opens on the login panel when there is no account, and switches context on completion", () => {
      const store = createSessionStore();
      const controller = makeController();

      render(
        <AppProvider value={{ store, controller }}>
          <AddWorkspaceDialog onClose={vi.fn()} />
        </AppProvider>,
      );

      screen.getByRole("button", { name: "complete" }).click();

      expect(store.getState().relayAccounts).toHaveLength(1);
      // Not `setActiveScope`: signing in happens while the engine is already connected to the
      // local daemon, so merely re-pointing the active context would leave that socket live and
      // file its events under the new relay context.
      expect(controller.switchContext).toHaveBeenCalledWith({ contextId: LATE_ACCOUNT.relayUrl });
    });

    it("moves focus to the relay select when the login panel it replaces goes away", () => {
      const store = createSessionStore();
      const controller = makeController();

      render(
        <AppProvider value={{ store, controller }}>
          <AddWorkspaceDialog onClose={vi.fn()} />
        </AppProvider>,
      );

      const complete = screen.getByRole("button", { name: "complete" });
      complete.focus();
      complete.click();

      // Signing in unmounts the panel the focused control lived in. Without somewhere to send
      // focus the browser drops it on `<body>`, which leaves a keyboard user standing outside an
      // open modal - the relay select survives both states, so it is where focus lands.
      expect(document.activeElement).toBe(screen.getByLabelText("relay"));
    });

    it("ignores an approval that arrives after the dialog was dismissed", () => {
      const store = createSessionStore();
      const controller = makeController();
      const view = render(
        <AppProvider value={{ store, controller }}>
          <AddWorkspaceDialog onClose={vi.fn()} />
        </AppProvider>,
      );

      view.unmount();
      lateLogin?.(LATE_ACCOUNT);

      expect(store.getState().relayAccounts).toHaveLength(0);
      expect(controller.switchContext).not.toHaveBeenCalled();
    });
  });
});
