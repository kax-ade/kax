import { act, render, screen } from "@testing-library/react";
import type { OrgTree, WorkspaceTrustMode } from "@cadre/protocol";
import { beforeEach, describe, expect, it } from "vitest";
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
  beforeEach(() => localStorage.clear());

  it("names a trusted workspace as trusted relay", () => {
    mount({ ...REMOTE, trustMode: "trusted" });
    expect(screen.getByLabelText("trust mode").textContent).toBe("Trusted relay");
    expect(screen.getByText(/This server is trusted with the workspace's sessions/)).not.toBeNull();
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

  it("disables public visibility on private workspaces (#981)", () => {
    mount({ ...REMOTE, trustMode: "private" });
    expect(screen.getByLabelText("trust mode").textContent).toBe("Private (end-to-end encrypted)");
    expect((screen.getByLabelText("workspace visibility") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Private \(end-to-end encrypted\) workspaces cannot be made public/)).not.toBeNull();
  });
});

/**
 * The same section fed the way the settings page feeds it - `useActiveWorkspace` over the store's
 * org tree - so the mode has to survive the selector, the hook, and the local downgrade pin (#981).
 */
describe("GeneralSection trust mode from the org tree", () => {
  beforeEach(() => localStorage.clear());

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

  it("pins private workspaces locally and flags any relay attempt to downgrade to trusted (#981)", () => {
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
    expect(screen.queryByRole("alert")).toBeNull();

    // A relay trying to silently downgrade a pinned private workspace is refused on the client.
    act(() => store.getState().setOrgTree(tree("trusted"), SERVER.serverId));
    expect(screen.getByLabelText("trust mode").textContent).toBe("Private (end-to-end encrypted)");
    expect(screen.getByRole("alert").textContent).toContain("Downgrade blocked");
  });
});
