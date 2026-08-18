import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrgWorkspaceNode } from "@cadre/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { JoinedServer } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

const SERVER: JoinedServer = {
  serverId: "http://a.example#u-a",
  relayUrl: "http://a.example",
  userId: "u-a",
  publicKey: "pk-a",
  secretKey: "sk-a",
  displayName: "Alpha",
};

function workspace(workspaceId: string, name: string): OrgWorkspaceNode {
  return { workspaceId, name, role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] };
}

/** A joined server, active, with the roster a connected one would have delivered. */
function seed(roster: OrgWorkspaceNode[] | undefined) {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  if (roster) store.getState().setOrgTree({ workspaces: roster }, SERVER.serverId);

  const createWorkspace = vi.fn(async (name: string) => workspace(`ws-new-${name}`, name));
  const controller = {
    createWorkspace,
    joinWorkspace: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
  } as unknown as Controller;
  return { store, controller, createWorkspace };
}

function createButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Create workspace" }) as HTMLButtonElement;
}

function mount(store: ReturnType<typeof createSessionStore>, controller: Controller) {
  return render(
    <AppProvider value={{ store, controller }}>
      <WorkspaceDialog onClose={() => {}} />
    </AppProvider>,
  );
}

/**
 * A name that is already on the rail cannot be created again.
 *
 * The guard is refused *before* the call, not reported after it: `createWorkspace` returning a
 * workspace means one now exists, and a message at that point is an epitaph rather than a guard.
 * So every assertion here is about `createWorkspace` never being reached.
 */
describe("WorkspaceDialog duplicate names", () => {
  beforeEach(() => localStorage.clear());

  it("refuses a name the server already has, naming the existing spelling", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([workspace("ws-acme", "Acme")]);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), "Acme");

    expect((await screen.findByRole("alert")).textContent).toBe(
      "“Acme” is already a workspace on this server.",
    );
    expect(createButton().disabled).toBe(true);
    await user.keyboard("{Enter}");
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  /*
   * Case and stray whitespace do not make a new workspace. The name is a label read off a 60px
   * rail, and "acme" beside "Acme" is two icons nobody can tell apart - which is the confusion the
   * guard exists to prevent, not a spelling technicality.
   */
  it.each([["acme"], ["  ACME  "], ["Acme  App"]])(
    "treats %j as the name it normalizes to",
    async (typed) => {
      const user = userEvent.setup();
      const { store, controller, createWorkspace } = seed([
        workspace("ws-acme", "Acme"),
        workspace("ws-acme-app", "Acme App"),
      ]);
      mount(store, controller);

      await user.type(screen.getByLabelText("new workspace name"), typed);

      expect(await screen.findByRole("alert")).not.toBeNull();
      expect(createButton().disabled).toBe(true);
      expect(createWorkspace).not.toHaveBeenCalled();
    },
  );

  /*
   * Two spellings of the same word, neither of them typed on purpose. A name copied off a Mac
   * arrives decomposed, and a name pasted from a web page can carry a zero-width space; both render
   * on the rail as exactly the name that is already there, which is the confusion this guard is for.
   */
  it.each([
    ["Café", "Café"],
    ["Ac​me", "Acme"],
  ])("treats %j as the invisible-character twin of %j", async (typed, existing) => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([workspace("ws-x", existing)]);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), typed);

    expect(await screen.findByRole("alert")).not.toBeNull();
    expect(createButton().disabled).toBe(true);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("still creates a name the server does not have", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([workspace("ws-acme", "Acme")]);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), "Preview Team");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create workspace" }));

    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Preview Team"));
  });

  /*
   * No roster, no refusal. While the server is not connected the client has only pins, which carry
   * ids and not names - so refusing here would mean refusing on a guess, and the one thing worse
   * than a duplicate workspace is being unable to make a workspace that does not exist.
   */
  it("does not refuse when the server has sent no roster", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed(undefined);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), "Acme");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create workspace" }));

    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Acme"));
  });
});
