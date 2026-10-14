import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { OrgWorkspaceNode, WorkspaceRole } from "@cadre/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeLocale } from "../../i18n/index.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { AppProvider } from "../../react/context.js";
import type { JoinedServer } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { pickOption } from "../../test-support/select.js";
import { WorkspaceSettingsPage } from "./WorkspaceSettingsPage.js";
import {
  getWorkspaceRoute,
  openWorkspacePage,
  resetWorkspacePage,
  type WorkspaceSettingsSection,
} from "./route.js";

const SERVER: JoinedServer = {
  serverId: "http://relay.example#u-me",
  relayUrl: "http://relay.example",
  userId: "u-me",
  // A real ed25519 pair: the share panels sign a challenge nonce with it, and a placeholder string
  // throws inside `signDetached` before the stub relay is ever consulted.
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Me",
};

function workspaceNode(role: WorkspaceRole): OrgWorkspaceNode {
  return {
    workspaceId: "ws-core",
    name: "Core",
    role,
    createdAt: "2026-06-25T00:00:00.000Z",
    projects: [],
  };
}

/**
 * A joined, active relay context holding one workspace with the given role - or, when `role` is
 * undefined, the local context, which has no workspace at all.
 */
function seed(role: WorkspaceRole | undefined, overrides: Partial<Controller> = {}, remote = true) {
  const store = createSessionStore();
  store.setState({ remoteFeaturesExperiment: remote });
  if (role) {
    store.getState().addServer(SERVER);
    store.getState().ensureContextForServer(SERVER);
    store.getState().setActiveScope({ contextId: SERVER.serverId });
    store.getState().setOrgTree({ workspaces: [workspaceNode(role)] }, SERVER.serverId);
  }

  const stubs = {
    renameWorkspace: vi.fn(async () => workspaceNode(role ?? "owner")),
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

function mount(
  seeded: ReturnType<typeof seed>,
  props: { section?: WorkspaceSettingsSection; nonce?: number } = {},
) {
  return render(
    <AppProvider value={{ store: seeded.store, controller: seeded.controller }}>
      <WorkspaceSettingsPage {...props} />
    </AppProvider>,
  );
}

const button = (name: string) => screen.getByLabelText(name) as HTMLButtonElement;
/** A Radix select's trigger is a `button`, so `disabled` is read off it exactly as before. */
const select = (name: string) => screen.getByLabelText(name) as HTMLButtonElement;
/** The rail's rows, by their visible label. */
const railRows = () =>
  within(screen.getByRole("navigation"))
    .getAllByRole("button")
    .map((row) => row.textContent);
const rail = (name: string) => within(screen.getByRole("navigation")).getByRole("button", { name });
/** The label of the row the rail marks as the open section. */
const marked = () =>
  within(screen.getByRole("navigation"))
    .getAllByRole("button")
    .find((row) => row.getAttribute("aria-current") === "page")?.textContent;
const sections = () =>
  [...document.querySelectorAll("[data-workspace-section]")].map((node) =>
    node.getAttribute("data-workspace-section"),
  );

/**
 * The shape of the page: one rail, one section at a time, and the roster - which was a page of its
 * own - as the rail's last row.
 */
describe("WorkspaceSettingsPage layout", () => {
  afterEach(async () => {
    resetWorkspacePage();
    // The locale is a module-level singleton, so a case that switched it would otherwise hand the
    // next one a Chinese UI it never asked for. Inside `act` because the tree from the case that
    // just ran is still mounted and re-renders on the way back to English.
    await act(async () => {
      await changeLocale(DEFAULT_LOCALE);
    });
  });

  it("draws a rail of five sections, Members among them, and shows the first", () => {
    mount(seed("owner"));

    expect(railRows()).toEqual(["General", "Invite", "Connection", "Machines", "Members"]);
    expect(marked()).toBe("General");
    // One section on screen, not four stacked: the rail is what chooses between them.
    expect(sections()).toEqual(["general"]);
    expect(screen.getByRole("heading", { level: 2, name: "General" })).toBeDefined();
  });

  /*
   * The roster arrived from `MembersPage`, and it is *lazy*: nothing asks the relay for members
   * until the reader goes to them. A settings page that fetched the roster on every open would be a
   * relay round trip per glance at the workspace's name.
   */
  it("switches to Members from the rail, and only then asks the relay for the roster", async () => {
    const seeded = seed("owner", { listWorkspaceMembers: vi.fn(async () => []) });
    mount(seeded);
    expect(seeded.stubs.listWorkspaceMembers).not.toHaveBeenCalled();

    await userEvent.setup().click(rail("Members"));

    expect(marked()).toBe("Members");
    expect(sections()).toEqual(["members"]);
    await waitFor(() => expect(seeded.stubs.listWorkspaceMembers).toHaveBeenCalledWith("ws-core"));
    expect(screen.queryByLabelText("workspace name")).toBeNull();
  });

  /*
   * Each section scrolls on its own. One scroller shared across them would carry a long Machines
   * roster's offset into Members and open it part-way down. jsdom does not lay out, so the claim is
   * asserted as what guarantees it: a different scrolling element, which starts at the top.
   */
  it("gives each section its own scroller, so none inherits another's scroll offset", async () => {
    mount(seed("owner", { listWorkspaceMembers: vi.fn(async () => []) }));
    const before = document.querySelector("[data-workspace-section]");

    await userEvent.setup().click(rail("Members"));

    const after = document.querySelector("[data-workspace-section]");
    expect(after?.getAttribute("data-workspace-section")).toBe("members");
    expect(after).not.toBe(before);
  });

  /*
   * The labels come from the catalog, not from string literals in the component. Asserted in
   * another language because a fault here is invisible to every English run: a translated page
   * title over English rail rows.
   */
  it("translates its rail and its heading", async () => {
    // Switched *before* the mount, so the first render is the one being read - a locale change
    // landing on a live tree is a state update outside `act` and React says so at length.
    await changeLocale("zh-CN");
    mount(seed("owner"));

    expect(railRows()).toEqual(["常规", "邀请", "连接", "机器", "成员"]);
    expect(screen.getByRole("navigation", { name: "工作区设置分区" })).toBeDefined();
    expect(screen.getByRole("heading", { level: 2, name: "常规" })).toBeDefined();
    expect(screen.queryByText("General")).toBeNull();
  });

  /*
   * The local (direct-daemon) context has no workspace, so General and Invite are *absent* rather
   * than disabled - there is no id to rename and nothing to invite anyone to. Members stays, because
   * the sidebar's Members row still leads here and has to land on something that answers it.
   */
  it("offers Connection, Machines and Members when there is no workspace to configure", () => {
    mount(seed(undefined));

    expect(railRows()).toEqual(["Connection", "Machines", "Members"]);
    expect(sections()).toEqual(["connection"]);
    expect(screen.queryByLabelText("workspace name")).toBeNull();
    expect(screen.queryByLabelText("create invite")).toBeNull();
  });

  /**
   * Remote workspaces off: Machines goes from the local rail, because all it holds there is "join a
   * server from the corner of the rail" - and that corner is hidden.
   */
  it("drops Machines from the local rail while remote workspaces are off", () => {
    mount(seed(undefined, {}, false));

    expect(railRows()).toEqual(["Connection", "Members"]);
    expect(screen.queryByText(/corner of the rail/)).toBeNull();
  });

  /*
   * "Invite people…" in the workspace menu, and the sidebar's Members row, are why the page takes a
   * section: replacing a page that opened on the roster must not lose the one click to it.
   */
  it.each([
    ["invite", "Invite"],
    ["members", "Members"],
  ] as const)("opens on the %s section the caller asked for", (section, label) => {
    mount(seed("owner"), { section });

    expect(marked()).toBe(label);
    expect(sections()).toEqual([section]);
  });

  /*
   * A request for a section this context does not have lands on the first one it does, rather than
   * on an empty pane under a rail with nothing marked.
   */
  it("falls back to the first section when the one asked for is not offered here", () => {
    mount(seed(undefined), { section: "invite" });

    expect(marked()).toBe("Connection");
    expect(sections()).toEqual(["connection"]);
  });

  /*
   * The rail moves on its own, and a *caller* asking again moves it back: the second "Invite
   * people…" after a rail click to Members has to mean the same as the first. The nonce is what
   * carries the second request.
   */
  it("goes back to the requested section when a caller asks again", async () => {
    const seeded = seed("owner", { listWorkspaceMembers: vi.fn(async () => []) });
    const view = mount(seeded, { section: "invite", nonce: 1 });
    await userEvent.setup().click(rail("Members"));
    expect(marked()).toBe("Members");

    view.rerender(
      <AppProvider value={{ store: seeded.store, controller: seeded.controller }}>
        <WorkspaceSettingsPage section="invite" nonce={2} />
      </AppProvider>,
    );

    expect(marked()).toBe("Invite");
  });

  /*
   * The rail writes its position back into the route, which is how the sidebar knows to move its
   * mark from Settings to Members. Same nonce - this is the page reporting, not a caller asking.
   */
  it("reports a rail click to the open route, without bumping its nonce", async () => {
    const seeded = seed("owner", { listWorkspaceMembers: vi.fn(async () => []) });
    openWorkspacePage("settings");
    const before = getWorkspaceRoute();
    mount(seeded, { nonce: before?.nonce });

    await userEvent.setup().click(rail("Members"));

    expect(getWorkspaceRoute()).toMatchObject({ page: "settings", section: "members", nonce: before?.nonce });
  });

  /*
   * And conjures no route when there is none: the page rendered on its own (a scenario, a unit case)
   * must not open itself in the host by being clicked.
   */
  it("opens no route of its own when it is rendered outside the host", async () => {
    mount(seed("owner", { listWorkspaceMembers: vi.fn(async () => []) }));

    await userEvent.setup().click(rail("Members"));

    expect(getWorkspaceRoute()).toBeUndefined();
  });
});

/**
 * The gate is `owner || admin`, which is `org.CanManage` on the relay - deliberately the same
 * predicate, because every control it covers is a request the relay re-checks. So what this asserts
 * is that the two sides agree: a role the relay would refuse is never handed a live control, and a
 * role it would accept is never denied one.
 *
 * Everything is asserted through the *disabled* state rather than through absence, because that is
 * the design: a member who cannot see that renaming and inviting exist has no way to know what to
 * ask for. The Members section of this page is the answer to "ask whom".
 */
describe("WorkspaceSettingsPage role gate", () => {
  it.each<WorkspaceRole>(["owner", "admin"])("lets a %s rename and invite", async (role) => {
    mount(seed(role));

    // Renaming needs a change as well as the right role, so the field is typed into first: a Rename
    // button that is live while the name is untouched would submit the name it already has.
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("workspace name"), "!");
    expect(button("rename workspace").disabled).toBe(false);
    // Invite is its own rail row now, so the gate is read on the section a reader would go to.
    await user.click(rail("Invite"));
    expect(select("invite role").disabled).toBe(false);
    expect(button("create invite").disabled).toBe(false);
  });

  it.each<WorkspaceRole>(["member", "viewer"])(
    "disables every management control for a %s",
    async (role) => {
      const seeded = seed(role);
      mount(seeded);
      const user = userEvent.setup();

      // Nothing to type into either: renaming belongs to the manager, so the field is not a draft a
      // member can fill in and then be refused at the button.
      expect((screen.getByLabelText("workspace name") as HTMLInputElement).disabled).toBe(true);
      const rename = button("rename workspace");
      expect(rename.disabled).toBe(true);
      expect(rename.title).toBe("Only the workspace owner and admins can rename it.");
      await user.click(rename);
      expect(seeded.stubs.renameWorkspace).not.toHaveBeenCalled();

      await user.click(rail("Invite"));
      const create = button("create invite");
      expect(create.disabled).toBe(true);
      expect(create.title).toBe("Only the workspace owner and admins can invite people.");
      expect(select("invite role").disabled).toBe(true);
      expect(
        screen.getByText(
          "Only the workspace owner and admins can invite people. Ask one of them for a link.",
        ),
      ).toBeDefined();
      await user.click(create);
      expect(seeded.stubs.createWorkspaceInvite).not.toHaveBeenCalled();
    },
  );
});

describe("WorkspaceSettingsPage invites", () => {
  it("mints an invite and shows the code, the link and how long it lasts", async () => {
    const seeded = seed("owner");
    mount(seeded, { section: "invite" });
    const user = userEvent.setup();

    await pickOption(user, select("invite role"), "admin");
    await user.click(button("create invite"));

    expect(seeded.stubs.createWorkspaceInvite).toHaveBeenCalledWith("ws-core", "admin");
    const invite = await screen.findByLabelText("invite");
    expect(screen.getByLabelText("invite code").textContent).toBe("wsinv_7Q2K4M9XA3TB");
    // Both halves of one shape: the link shown here has to be the link the Join box reads back.
    expect(screen.getByLabelText("invite link").textContent).toBe(
      "cadre://join?code=wsinv_7Q2K4M9XA3TB&relay=http%3A%2F%2Frelay.example",
    );
    expect(invite.textContent).toContain("single use");
    expect(invite.textContent).toContain("expires in 15 minutes");
    // Minting again is offered, because a code is single-use and the second person needs a second one.
    expect(button("create invite").textContent).toContain("Create another invite");
  });

  /*
   * #138: no `cadre:` scheme is registered with the OS, so "open the link" sends a teammate to a
   * click that does nothing. The instruction has to name the one place the link does work.
   */
  it("tells the inviter the link is pasted into + → Join, never opened", () => {
    mount(seed("owner"), { section: "invite" });

    const instructions = screen.getByText(/Send them the link or the code/).textContent ?? "";
    expect(instructions).toContain("+ → Join");
    expect(instructions).toMatch(/paste/i);
    expect(instructions).not.toMatch(/\bopen\b|\bclick\b/i);
  });

  /*
   * `requireManage` answers one deliberately byte-identical 401 for "you are not a manager" and for
   * "there is no such workspace", so that the endpoint cannot be used to discover which workspaces
   * exist. A role can also be stale - held here, revoked on the relay - so the enabled button is a
   * best guess, and the refusal has to be reported as permission and never as a deletion.
   */
  it("reports a revoked manager role as permission, not as a missing workspace", async () => {
    const seeded = seed("admin", {
      createWorkspaceInvite: vi.fn(async () => {
        throw new Error("create workspace invite failed (401)");
      }),
    });
    mount(seeded, { section: "invite" });

    await userEvent.setup().click(button("create invite"));

    const error = await screen.findByLabelText("invite error");
    expect(error.textContent).toBe("You may not manage this workspace.");
    expect(error.textContent).not.toMatch(/exist|found|gone|missing/i);
    await waitFor(() => expect(button("create invite").disabled).toBe(false));
    expect(screen.queryByLabelText("invite")).toBeNull();
  });
});
