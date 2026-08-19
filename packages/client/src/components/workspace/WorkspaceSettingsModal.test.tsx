import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrgWorkspaceNode, WorkspaceRole } from "@cadre/protocol";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { WorkspaceSettingsModal, type WorkspaceSection } from "./WorkspaceSettingsModal.js";

const SERVER: JoinedServer = {
  serverId: "http://relay.example#u-me",
  relayUrl: "http://relay.example",
  userId: "u-me",
  publicKey: "pk-me",
  secretKey: "sk-me",
  displayName: "Me",
};

/** The three routes `listUsers` walks: a challenge, a verify, and the directory itself. */
const relayFetch: typeof fetch = async (input) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input.toString() : input.url);
  const known = url.pathname === "/users" || url.pathname.startsWith("/auth/");
  const body =
    url.pathname === "/auth/challenge"
      ? { challengeId: "c-1", nonce: "Y2hhbGxlbmdl" }
      : url.pathname === "/auth/verify"
        ? { token: "t-1" }
        : url.pathname === "/users"
          ? [{ userId: "u-bea", displayName: "Bea", online: true }]
          : { error: "not found" };
  return new Response(JSON.stringify(body), {
    status: known ? 200 : 404,
    headers: { "content-type": "application/json" },
  });
};

function workspaceNode(role: WorkspaceRole): OrgWorkspaceNode {
  return { workspaceId: "ws-core", name: "Core", role, createdAt: "2026-06-25T00:00:00.000Z", projects: [] };
}

const MEMBERS = [
  { userId: "u-me", displayName: "Me", role: "owner" as const, createdAt: "2026-06-25T00:00:00.000Z" },
  { userId: "u-bea", displayName: "Bea", role: "member" as const, createdAt: "2026-07-02T00:00:00.000Z" },
];

/**
 * A joined, active relay context holding one workspace with the given role - or, when `role` is
 * undefined, the local context, which has no workspace at all.
 */
function seed(role: WorkspaceRole | undefined, overrides: Partial<Controller> = {}) {
  const store = createSessionStore();
  if (role) {
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setActiveScope({ contextId: SERVER.serverId });
    store.getState().setOrgTree({ workspaces: [workspaceNode(role)] }, SERVER.serverId);
  }

  const stubs = {
    listWorkspaceMembers: vi.fn(async () => MEMBERS),
    renameWorkspace: vi.fn(async () => workspaceNode(role ?? "owner")),
    setWorkspaceMemberRole: vi.fn(async () => MEMBERS[1]),
    removeWorkspaceMember: vi.fn(async () => {}),
    addWorkspaceMember: vi.fn(async () => MEMBERS[1]),
    createWorkspaceInvite: vi.fn(async () => ({
      code: "wsinv_7Q2K4M9XA3TB",
      workspaceId: "ws-core",
      role: "member" as const,
      // Five seconds past the quarter hour so the countdown floors to the number the relay meant,
      // rather than to fourteen because rendering happened a millisecond after the fixture was built.
      expiresAt: new Date(Date.now() + 15 * 60_000 + 5_000).toISOString(),
    })),
    ...overrides,
  };
  return { store, controller: stubs as unknown as Controller, stubs };
}

function mount(seeded: ReturnType<typeof seed>, initialSection: WorkspaceSection) {
  return render(
    <AppProvider value={{ store: seeded.store, controller: seeded.controller }}>
      <WorkspaceSettingsModal open initialSection={initialSection} onClose={() => {}} fetchImpl={relayFetch} />
    </AppProvider>,
  );
}

function button(name: string): HTMLButtonElement {
  return screen.getByLabelText(name) as HTMLButtonElement;
}

function select(name: string): HTMLSelectElement {
  return screen.getByLabelText(name) as HTMLSelectElement;
}

/**
 * The gate is `owner || admin`, which is `org.CanManage` on the relay - deliberately the same
 * predicate, because every control it covers is a request the relay re-checks. So what this asserts is
 * that the two sides agree: a role the relay would refuse is never handed a live control, and a role it
 * would accept is never denied one.
 *
 * Everything is asserted through the *disabled* state rather than through absence, because that is the
 * design: a member who cannot see that renaming and inviting exist has no way to know what to ask for.
 * The members list beside the disabled control is the answer to "ask whom".
 */
describe("WorkspaceSettingsModal role gate", () => {
  it.each<WorkspaceRole>(["owner", "admin"])("lets a %s rename, invite and manage members", async (role) => {
    const general = mount(seed(role), "general");
    // Renaming needs a change as well as the right role, so the field is typed into first: a Rename
    // button that is live while the name is untouched would submit the name it already has.
    await userEvent.setup().type(screen.getByLabelText("workspace name"), "!");
    expect(button("rename workspace").disabled).toBe(false);
    general.unmount();

    const invite = mount(seed(role), "invite");
    expect(select("invite role").disabled).toBe(false);
    expect(button("create invite").disabled).toBe(false);
    invite.unmount();

    mount(seed(role), "members");
    expect(((await screen.findByLabelText("role for Bea")) as HTMLSelectElement).disabled).toBe(false);
    expect(button("remove Bea").disabled).toBe(false);
  });

  it.each<WorkspaceRole>(["member", "viewer"])("disables every management control for a %s", async (role) => {
    const seeded = seed(role);
    const view = mount(seeded, "general");

    // Nothing to type into either: renaming belongs to the manager, so the field is not a draft a
    // member can fill in and then be refused at the button.
    expect((screen.getByLabelText("workspace name") as HTMLInputElement).disabled).toBe(true);
    const rename = button("rename workspace");
    expect(rename.disabled).toBe(true);
    expect(rename.title).toBe("Only the workspace owner and admins can rename it.");
    await userEvent.setup().click(rename);
    expect(seeded.stubs.renameWorkspace).not.toHaveBeenCalled();
    view.unmount();

    const invited = seed(role);
    const inviteView = mount(invited, "invite");
    const create = button("create invite");
    expect(create.disabled).toBe(true);
    expect(create.title).toBe("Only the workspace owner and admins can invite people.");
    expect(select("invite role").disabled).toBe(true);
    expect(
      screen.getByText("Only the workspace owner and admins can invite people. Ask one of them for a link."),
    ).toBeDefined();
    await userEvent.setup().click(create);
    expect(invited.stubs.createWorkspaceInvite).not.toHaveBeenCalled();
    inviteView.unmount();

    const managed = seed(role);
    mount(managed, "members");
    // The roster itself is *not* gated: the relay hands it to any member, and a member who cannot see
    // who else is here has nobody to ask for access.
    const roster = await screen.findByLabelText("workspace members");
    expect(within(roster).getByText("Bea")).toBeDefined();
    expect(select("role for Bea").disabled).toBe(true);
    const remove = button("remove Bea");
    expect(remove.disabled).toBe(true);
    expect(remove.title).toBe("Only the workspace owner and admins can remove people.");
    await userEvent.setup().click(remove);
    expect(managed.stubs.removeWorkspaceMember).not.toHaveBeenCalled();
    // The add-member picker is absent rather than disabled: it is a whole form, and a dead one reads as
    // broken instead of as forbidden. The sentence above it already said who may do this.
    expect(screen.queryByLabelText("member to add")).toBeNull();
  });

  // An owner row is words, not a disabled control, even for a manager: the relay answers 409 to an
  // owner-targeted member write, so a select there could only ever produce a refusal.
  it("shows the owner role as words with nothing to press", async () => {
    mount(seed("owner"), "members");
    const roster = await screen.findByLabelText("workspace members");
    expect(within(roster).getByText("owner")).toBeDefined();
    expect(screen.queryByLabelText("role for Me")).toBeNull();
    expect(screen.queryByLabelText("remove Me")).toBeNull();
  });

  /*
   * The local (direct-daemon) context has no workspace, so the three workspace pages are *absent*
   * rather than disabled - there is no id to rename, nobody to list, and nothing to invite anyone to.
   * What remains is the pair that was never about a workspace, and the modal opens on it even though
   * the caller asked for General.
   */
  it("offers only Connection and Machines when there is no workspace to configure", () => {
    mount(seed(undefined), "general");
    const nav = screen.getByLabelText("workspace sections");
    expect(within(nav).getAllByRole("button").map((entry) => entry.textContent)).toEqual([
      "Connection",
      "Machines",
    ]);
    expect(within(nav).getByRole("button", { current: "page" }).textContent).toBe("Connection");
    expect(screen.queryByLabelText("workspace name")).toBeNull();
  });
});

describe("WorkspaceSettingsModal invites", () => {
  it("mints an invite and shows the code, the link and how long it lasts", async () => {
    const seeded = seed("owner");
    mount(seeded, "invite");
    const user = userEvent.setup();

    await user.selectOptions(select("invite role"), "admin");
    await user.click(button("create invite"));

    expect(seeded.stubs.createWorkspaceInvite).toHaveBeenCalledWith("ws-core", "admin");
    const invite = await screen.findByLabelText("invite");
    expect(within(invite).getByLabelText("invite code").textContent).toBe("wsinv_7Q2K4M9XA3TB");
    // Both halves of one shape: the link shown here has to be the link the Join box reads back.
    expect(within(invite).getByLabelText("invite link").textContent).toBe(
      "cadre://join?code=wsinv_7Q2K4M9XA3TB&relay=http%3A%2F%2Frelay.example",
    );
    expect(invite.textContent).toContain("single use");
    expect(invite.textContent).toContain("expires in 15 minutes");
    // Minting again is offered, because a code is single-use and the second person needs a second one.
    expect(button("create invite").textContent).toContain("Create another invite");
  });

  /*
   * `requireManage` answers one deliberately byte-identical 401 for "you are not a manager" and for
   * "there is no such workspace", so that the endpoint cannot be used to discover which workspaces
   * exist. A role can also be stale - held here, revoked on the relay - so the enabled button is a best
   * guess, and the refusal has to be reported as permission and never as a deletion.
   */
  it("reports a revoked manager role as permission, not as a missing workspace", async () => {
    const seeded = seed("admin", {
      createWorkspaceInvite: vi.fn(async () => {
        throw new Error("create workspace invite failed (401)");
      }),
    });
    mount(seeded, "invite");

    await userEvent.setup().click(button("create invite"));

    const error = await screen.findByLabelText("invite error");
    expect(error.textContent).toBe("You may not manage this workspace.");
    expect(error.textContent).not.toMatch(/exist|found|gone|missing/i);
    await waitFor(() => expect(button("create invite").disabled).toBe(false));
    expect(screen.queryByLabelText("invite")).toBeNull();
  });
});
