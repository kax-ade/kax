import { act, render, screen } from "@testing-library/react";
import type { OrgTree, WorkspaceTrustMode } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { ActiveWorkspace, JoinedServer } from "../../store/context.js";
import { useActiveWorkspace } from "../use-active-workspace.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { GeneralSection } from "./GeneralSection.js";

function mount(workspace: ActiveWorkspace) {
  render(
    <AppProvider value={{ store: createSessionStore(), controller: {} as unknown as Controller }}>
      <GeneralSection workspace={workspace} canManage />
    </AppProvider>,
  );
}

const REMOTE: ActiveWorkspace = { workspaceId: "ws-1", name: "Acme", role: "owner", local: false };

describe("GeneralSection trust mode", () => {
  it("names a trusted workspace as trusted relay, and says private mode is still to come", () => {
    mount({ ...REMOTE, trustMode: "trusted" });
    expect(screen.getByLabelText("trust mode").textContent).toBe("Trusted relay");
    expect(screen.getByText(/planned for a later release/)).not.toBeNull();
  });

  // A relay that predates the field sends no `trustMode`; every workspace it has is trusted.
  it("reads an absent trust mode as trusted", () => {
    mount(REMOTE);
    expect(screen.getByLabelText("trust mode").textContent).toBe("Trusted relay");
  });

  it("shows no trust mode for the local workspace, which has no server to trust", () => {
    mount({ name: "Local", local: true });
    expect(screen.queryByLabelText("trust mode")).toBeNull();
  });
});

/**
 * The same section fed the way the settings page feeds it - `useActiveWorkspace` over the store's
 * org tree - so the mode has to survive the selector and the hook, not just the props. `private`
 * cannot be created yet; it is here because it is the one value that proves the mode is read
 * rather than assumed.
 */
describe("GeneralSection trust mode from the org tree", () => {
  const SERVER: JoinedServer = {
    serverId: "http://a.example#u-a",
    relayUrl: "http://a.example",
    userId: "u-a",
    publicKey: "pk-a",
    secretKey: "sk-a",
    displayName: "Alpha",
  };

  function tree(trustMode: WorkspaceTrustMode): OrgTree {
    return {
      workspaces: [
        { workspaceId: "ws-1", name: "Acme", role: "owner", createdAt: "2026-06-25T00:00:00.000Z", trustMode, projects: [] },
      ],
    };
  }

  function FromStore() {
    return <GeneralSection workspace={useActiveWorkspace()} canManage />;
  }

  it("renders the mode the relay reported, and follows it when it changes", () => {
    const store = createSessionStore();
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setActiveScope({ contextId: SERVER.serverId, workspaceId: "ws-1" });
    store.getState().setOrgTree(tree("private"), SERVER.serverId);

    render(
      <AppProvider value={{ store, controller: {} as unknown as Controller }}>
        <FromStore />
      </AppProvider>,
    );
    expect(screen.getByLabelText("trust mode").textContent).toBe("Private (end-to-end encrypted)");

    act(() => store.getState().setOrgTree(tree("trusted"), SERVER.serverId));
    expect(screen.getByLabelText("trust mode").textContent).toBe("Trusted relay");
  });
});
