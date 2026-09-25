import { act, render, screen, waitFor } from "@testing-library/react";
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

/** The three routes the share panels walk: a challenge, a verify, and the user directory. */
const relayFetch: typeof fetch = async (input) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? input.toString() : input.url,
  );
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
function seed(role: WorkspaceRole | undefined, overrides: Partial<Controller> = {}) {
  const store = createSessionStore();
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

function mount(seeded: ReturnType<typeof seed>, props: { anchor?: "invite" } = {}) {
  return render(
    <AppProvider value={{ store: seeded.store, controller: seeded.controller }}>
      <WorkspaceSettingsPage {...props} fetchImpl={relayFetch} />
    </AppProvider>,
  );
}

const button = (name: string) => screen.getByLabelText(name) as HTMLButtonElement;
/** A Radix select's trigger is a `button`, so `disabled` is read off it exactly as before. */
const select = (name: string) => screen.getByLabelText(name) as HTMLButtonElement;
const sections = () =>
  [...document.querySelectorAll("[data-workspace-section]")].map((node) =>
    node.getAttribute("data-workspace-section"),
  );

/**
 * The shape of the page, which is the whole point of the change: four sections at once, and the
 * roster no longer among them.
 */
describe("WorkspaceSettingsPage layout", () => {
  let restore: (() => void) | undefined;
  afterEach(async () => {
    restore?.();
    restore = undefined;
    // The locale is a module-level singleton, so a case that switched it would otherwise hand the
    // next one a Chinese UI it never asked for. Inside `act` because the tree from the case that
    // just ran is still mounted and re-renders on the way back to English.
    await act(async () => {
      await changeLocale(DEFAULT_LOCALE);
    });
  });


  it("stacks all four sections at once, with no nav to switch between them", () => {
    mount(seed("owner"));

    expect(sections()).toEqual(["general", "invite", "connection", "machines"]);
    expect(screen.getByText("General")).toBeDefined();
    expect(screen.getByText("Invite")).toBeDefined();
    // The modal's section nav is gone, not renamed: four visible headings need no control to
    // choose between them.
    expect(screen.queryByLabelText("workspace sections")).toBeNull();
  });

  /*
   * The headings come from the catalog, not from four string literals in the component.
   *
   * The page's *title* was already translated, so a zh-CN reader got "工作区设置" over
   * "General"/"Invite"/"Connection"/"Machines" - a page that reads as half-finished, and a fault no
   * English run can see. Asserted in another language for exactly that reason.
   */
  it("translates its section headings", async () => {
    // Switched *before* the mount, so the first render is the one being read - a locale change
    // landing on a live tree is a state update outside `act` and React says so at length.
    await changeLocale("zh-CN");
    mount(seed("owner"));

    expect(screen.getByText("常规")).toBeDefined();
    expect(screen.getByText("邀请")).toBeDefined();
    expect(screen.getByText("连接")).toBeDefined();
    expect(screen.getByText("机器")).toBeDefined();
    expect(screen.queryByText("General")).toBeNull();
  });

  /*
   * Members is a page of its own now (`MembersPage`), reached from the same sidebar nav that
   * reaches this one. Two roads to one roster would be two places to keep it working.
   */
  it("no longer contains the members roster", async () => {
    const seeded = seed("owner", { listWorkspaceMembers: vi.fn(async () => []) });
    mount(seeded);

    expect(screen.queryByLabelText("workspace members")).toBeNull();
    expect(screen.queryByLabelText("member to add")).toBeNull();
    // And it does not merely hide it: nothing here asks the relay for members at all.
    expect(seeded.stubs.listWorkspaceMembers).not.toHaveBeenCalled();
  });

  /*
   * The local (direct-daemon) context has no workspace, so General and Invite are *absent* rather
   * than disabled - there is no id to rename and nothing to invite anyone to. What remains is the
   * pair that was never about a workspace.
   */
  it("offers only Connection and Machines when there is no workspace to configure", () => {
    mount(seed(undefined));

    expect(sections()).toEqual(["connection", "machines"]);
    expect(screen.queryByLabelText("workspace name")).toBeNull();
    expect(screen.queryByLabelText("create invite")).toBeNull();
  });

  /*
   * "Invite people…" in the workspace menu is why the page takes an anchor: replacing a modal that
   * opened directly on a section must not lose the shortcut to it. jsdom has no `scrollIntoView`,
   * so the stub is both the seam and the assertion.
   */
  it("scrolls to the section the caller asked for", () => {
    const scrollIntoView = vi.fn();
    // Restored afterwards: this is a prototype the whole file shares, and jsdom's real answer is
    // *absence*, which is what the page's `node.scrollIntoView?.()` guard exists to survive. Leaving
    // a stub on it would silently disarm that guard for every case that ran after this one.
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    restore = () => {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    };
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    mount(seed("owner"), { anchor: "invite" });

    expect(scrollIntoView).toHaveBeenCalled();
    const target = scrollIntoView.mock.instances[0] as HTMLElement;
    expect(target.getAttribute("data-workspace-section")).toBe("invite");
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
 * ask for. The Members page beside this one is the answer to "ask whom".
 */
describe("WorkspaceSettingsPage role gate", () => {
  it.each<WorkspaceRole>(["owner", "admin"])("lets a %s rename and invite", async (role) => {
    mount(seed(role));

    // Renaming needs a change as well as the right role, so the field is typed into first: a Rename
    // button that is live while the name is untouched would submit the name it already has.
    await userEvent.setup().type(screen.getByLabelText("workspace name"), "!");
    expect(button("rename workspace").disabled).toBe(false);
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
    mount(seeded);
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
    mount(seed("owner"));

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
    mount(seeded);

    await userEvent.setup().click(button("create invite"));

    const error = await screen.findByLabelText("invite error");
    expect(error.textContent).toBe("You may not manage this workspace.");
    expect(error.textContent).not.toMatch(/exist|found|gone|missing/i);
    await waitFor(() => expect(button("create invite").disabled).toBe(false));
    expect(screen.queryByLabelText("invite")).toBeNull();
  });
});
