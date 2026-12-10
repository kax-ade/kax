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
import { MembersPage } from "./MembersPage.js";

const SERVER: JoinedServer = {
  serverId: "http://relay.example#u-me",
  relayUrl: "http://relay.example",
  userId: "u-me",
  // A real ed25519 pair, because `relayAuthenticate` signs the challenge nonce with it and a
  // placeholder string throws inside `signDetached` - which the stub relay then never hears about,
  // since both callers here swallow their own failure. A test with fake keys would assert that the
  // machine column is missing and pass for the wrong reason.
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Me",
};

/**
 * A second relay, joined as the same person. Switching between two of these is the case the page's
 * async reads have to survive: every one of them is keyed to a server, and an answer that outlives
 * the server it was asked of describes a workspace the user has left.
 */
const SERVER_B: JoinedServer = {
  ...SERVER,
  serverId: "http://relay-b.example#u-me",
  relayUrl: "http://relay-b.example",
};

const MEMBERS = [
  { userId: "u-me", displayName: "Me", role: "owner" as const, createdAt: "2026-06-25T00:00:00.000Z" },
  { userId: "u-bea", displayName: "Bea", role: "member" as const, createdAt: "2026-07-02T00:00:00.000Z" },
];

/**
 * The relay, as far as this page is concerned: the auth pair, the user directory, and one
 * permissions read per machine.
 *
 * `permissions` decides each machine's answer, so a case can mix a machine that reads with one the
 * relay refuses - which is the shape this page exists to describe honestly, and is the normal state
 * of a fleet with more than one owner in it.
 */
type PermissionAnswer = { status: number | "hang"; users?: unknown[] };

function relay(permissions: Record<string, PermissionAnswer>): typeof fetch {
  return async (input) => {
    const url = new URL(
      typeof input === "string" || input instanceof URL ? input.toString() : input.url,
    );
    if (url.pathname === "/auth/challenge") {
      return json({ challengeId: "c-1", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" });
    }
    if (url.pathname === "/auth/verify") return json({ token: "t-1" });
    // Answered per host, so a directory on screen can be traced back to the relay that served it.
    if (url.pathname === "/users") {
      return json(
        url.host === new URL(SERVER_B.relayUrl).host
          ? [{ userId: "u-dex", displayName: "Dex", online: true }]
          : [{ userId: "u-cal", displayName: "Cal", online: true }],
      );
    }
    const permission = /^\/machines\/([^/]+)\/permissions$/.exec(url.pathname);
    if (permission) {
      const machineId = permission[1]!;
      const answer = permissions[machineId];
      if (!answer) return json({ error: "not found" }, 404);
      // A read that never answers, which is what a switch races against: the question is what is on
      // screen *while* the new server's report is still outstanding.
      if (answer.status === "hang") return new Promise<Response>(() => {});
      if (answer.status !== 200) return json({ error: "nope" }, answer.status);
      return json({ machineId, workspaceId: "ws-core", roles: {}, users: answer.users ?? [] });
    }
    return json({ error: "not found" }, 404);
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function workspaceNode(role: WorkspaceRole): OrgWorkspaceNode {
  return {
    workspaceId: "ws-core",
    name: "Core",
    role,
    createdAt: "2026-06-25T00:00:00.000Z",
    projects: [],
  };
}

function seed(
  role: WorkspaceRole,
  { machines = [] as string[], overrides = {} as Partial<Controller> } = {},
) {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  store.getState().setOrgTree({ workspaces: [workspaceNode(role)] }, SERVER.serverId);
  store.getState().setMachines(
    machines.map((machineId) => ({
      machineId,
      name: machineId === "m-studio" ? "Studio" : "Laptop",
      capabilities: ["claude"],
      online: true,
      lastSeenAt: "2026-07-02T00:00:00.000Z",
    })),
    SERVER.serverId,
  );

  const stubs = {
    listWorkspaceMembers: vi.fn(async () => MEMBERS),
    setWorkspaceMemberRole: vi.fn(async () => MEMBERS[1]),
    removeWorkspaceMember: vi.fn(async () => {}),
    addWorkspaceMember: vi.fn(async () => MEMBERS[1]),
    ...overrides,
  };
  return { store, controller: stubs as unknown as Controller, stubs };
}

function mount(seeded: ReturnType<typeof seed>, permissions: Record<string, PermissionAnswer> = {}) {
  return render(
    <AppProvider value={{ store: seeded.store, controller: seeded.controller }}>
      <MembersPage fetchImpl={relay(permissions)} />
    </AppProvider>,
  );
}

const button = (name: string) => screen.getByLabelText(name) as HTMLButtonElement;
/** A Radix select's trigger is a `button`, so `disabled` is read off it exactly as before. */
const select = (name: string) => screen.getByLabelText(name) as HTMLButtonElement;
const roster = () => screen.findByLabelText("workspace members");

/**
 * The roster and its gating, moved here from `WorkspaceSettingsModal.test.tsx` along with the
 * section itself. The gate is `owner || admin`, which is `org.CanManage` on the relay - deliberately
 * the same predicate, so a role the relay would refuse is never handed a live control.
 *
 * Gating is asserted through the *disabled* state rather than through absence, because that is the
 * design: a member who cannot see that these controls exist has no way to know what to ask for.
 */
describe("MembersPage roster", () => {
  it.each<WorkspaceRole>(["owner", "admin"])("lets a %s change roles and remove people", async (role) => {
    mount(seed(role));
    await roster();

    expect(select("role for Bea").disabled).toBe(false);
    expect(button("remove Bea").disabled).toBe(false);
  });

  it.each<WorkspaceRole>(["member", "viewer"])("shows a %s the roster with dead controls", async (role) => {
    const seeded = seed(role);
    mount(seeded);

    // Not gated: the relay hands the roster to any member, and a member who cannot see who else is
    // here has nobody to ask for access.
    expect(within(await roster()).getByText("Bea")).toBeDefined();
    expect(select("role for Bea").disabled).toBe(true);
    const remove = button("remove Bea");
    expect(remove.disabled).toBe(true);
    expect(remove.getAttribute("title")).toBeNull();
    expect(remove.closest("[data-tooltip-label]")?.getAttribute("data-tooltip-label")).toBe(
      "Only the workspace owner and admins can remove people.",
    );

    await userEvent.setup().click(remove);
    expect(seeded.stubs.removeWorkspaceMember).not.toHaveBeenCalled();
    // The add form is absent rather than disabled: it is a whole form, and a dead one reads as
    // broken instead of as forbidden. The sentence at the top already said who may do this.
    expect(screen.queryByLabelText("member to add")).toBeNull();
  });

  // An owner row is words, not a disabled control, even for a manager: the relay answers 409 to an
  // owner-targeted member write, so a select there could only ever produce a refusal.
  it("shows the owner role as words with nothing to press", async () => {
    mount(seed("owner"));
    expect(within(await roster()).getByText("owner")).toBeDefined();

    expect(screen.queryByLabelText("role for Me")).toBeNull();
    expect(screen.queryByLabelText("remove Me")).toBeNull();
  });

  it("adds somebody the relay directory already knows", async () => {
    const seeded = seed("owner");
    mount(seeded);
    await roster();
    const user = userEvent.setup();

    await pickOption(user, await screen.findByLabelText("member to add"), "Cal");
    await pickOption(user, select("role to add with"), "viewer");
    await user.click(button("add member"));

    expect(seeded.stubs.addWorkspaceMember).toHaveBeenCalledWith("ws-core", "u-cal", "viewer");
  });
});

/**
 * What the role lets each person do, spelled out per row.
 *
 * The point of the line is that "member" and "viewer" are not self-explanatory words, and the one
 * place a person looks them up is the roster they are reading them on.
 */
describe("MembersPage capabilities", () => {
  it("says what each row's role can do, and summarizes the owner's", async () => {
    mount(seed("owner"));
    const rows = within(await roster()).getAllByRole("listitem");

    expect(rows[0]!.textContent).toContain("can: everything");
    expect(rows[1]!.textContent).toContain("can: start and join sessions");
  });
});

/**
 * Per-machine access, and the honesty problem in it.
 *
 * `readMachinePermissions` is owner-only: a machine the viewer does not own answers a uniform 401.
 * Absent machines would read as "this person has no access there", which is a different claim and
 * usually a false one - so refusals are counted and said out loud, and a viewer who could read
 * nothing gets no machines column rather than a blank one.
 */
describe("MembersPage machine access", () => {
  it("lists each person's machines and how far they reach", async () => {
    mount(seed("owner", { machines: ["m-studio", "m-laptop"] }), {
      "m-studio": {
        status: 200,
        users: [
          { userId: "u-bea", displayName: "Bea", workspaceRole: "member", grant: "write", effective: "write" },
          { userId: "u-me", displayName: "Me", workspaceRole: "owner", grant: null, effective: "write" },
        ],
      },
      "m-laptop": {
        status: 200,
        users: [
          { userId: "u-bea", displayName: "Bea", workspaceRole: "member", grant: null, effective: "read" },
        ],
      },
    });

    const rows = within(await roster()).getAllByRole("listitem");
    await waitFor(() => expect(rows[1]!.textContent).toContain("machines:"));
    expect(rows[1]!.textContent).toContain("Studio (write)");
    expect(rows[1]!.textContent).toContain("Laptop (read)");
    expect(rows[0]!.textContent).toContain("Studio (write)");
    // Nothing was refused, so there is no "not shown" line to explain anything away.
    expect(screen.queryByLabelText("machines not shown")).toBeNull();
  });

  /** A machine nobody was granted is not a row saying so - `none` is every machine but a few. */
  it("says a person reaches none of the readable machines rather than listing zeroes", async () => {
    mount(seed("owner", { machines: ["m-studio"] }), {
      "m-studio": {
        status: 200,
        users: [
          { userId: "u-bea", displayName: "Bea", workspaceRole: "member", grant: null, effective: "none" },
        ],
      },
    });

    const rows = within(await roster()).getAllByRole("listitem");
    await waitFor(() =>
      expect(rows[1]!.textContent).toContain("machines: none of the machines you own"),
    );
    expect(rows[1]!.textContent).not.toContain("Studio");
  });

  it("counts the machines it was refused instead of pretending they hold no access", async () => {
    mount(seed("admin", { machines: ["m-studio", "m-laptop"] }), {
      "m-studio": {
        status: 200,
        users: [
          { userId: "u-bea", displayName: "Bea", workspaceRole: "member", grant: "read", effective: "read" },
        ],
      },
      "m-laptop": { status: 401 },
    });

    const notice = await screen.findByLabelText("machines not shown");
    expect(notice.textContent).toContain("1 machine you don't own");
    // The one machine that did answer is still reported - a refusal elsewhere is not a reason to
    // throw away the access that was readable.
    const rows = within(await roster()).getAllByRole("listitem");
    expect(rows[1]!.textContent).toContain("Studio (read)");
  });

  it("drops the machines column entirely when nothing could be read", async () => {
    mount(seed("admin", { machines: ["m-studio", "m-laptop"] }), {
      "m-studio": { status: 401 },
      "m-laptop": { status: 401 },
    });

    const notice = await screen.findByLabelText("machines not shown");
    expect(notice.textContent).toContain("2 machines you don't own");
    const rows = within(await roster()).getAllByRole("listitem");
    expect(rows[1]!.textContent).not.toContain("machines:");
  });

  /*
   * A failed read and a refused one get different sentences. "You don't own it" explains the gap;
   * "it couldn't be read" admits there is one. Merging them would make one of the two a guess.
   */
  it("distinguishes a machine it could not read from one it may not read", async () => {
    mount(seed("owner", { machines: ["m-studio"] }), { "m-studio": { status: 500 } });

    expect(await screen.findByText(/couldn't be read just now/)).toBeDefined();
    expect(screen.queryByLabelText("machines not shown")).toBeNull();
  });
});

/**
 * What happens on the way from one server to another.
 *
 * Every read this page makes is keyed to a server: the roster comes from a workspace on it, the
 * directory from its `/users`, the machine report from its machines. None of those answers mean
 * anything once the window has been scoped elsewhere, and the failure they share is not an error
 * state - it is a page that looks entirely normal while describing somewhere the user has left.
 */
describe("MembersPage across a server switch", () => {
  /** Joins the second relay and scopes the window to it, machines and all. */
  function switchToB(seeded: ReturnType<typeof seed>, machines: string[]) {
    act(() => {
      const state = seeded.store.getState();
      state.addServer(SERVER_B);
      state.ensureContextForServer(SERVER_B);
      state.setOrgTree(
        {
          workspaces: [
            {
              workspaceId: "ws-other",
              name: "Other",
              role: "owner",
              createdAt: "2026-06-25T00:00:00.000Z",
              projects: [],
            },
          ],
        },
        SERVER_B.serverId,
      );
      state.setMachines(
        machines.map((machineId) => ({
          machineId,
          name: "Beta box",
          capabilities: ["claude"],
          online: true,
          lastSeenAt: "2026-07-02T00:00:00.000Z",
        })),
        SERVER_B.serverId,
      );
      state.setActiveScope({ contextId: SERVER_B.serverId });
    });
  }

  it("stops naming the previous server's machines while the new report is outstanding", async () => {
    const seeded = seed("owner", { machines: ["m-studio"] });
    mount(seeded, {
      "m-studio": {
        status: 200,
        users: [
          {
            userId: "u-bea",
            displayName: "Bea",
            workspaceRole: "member",
            grant: "write",
            effective: "write",
          },
        ],
      },
      "m-beta": { status: "hang" },
    });
    await waitFor(() => expect(screen.getByText(/Studio \(write\)/)).toBeDefined());

    switchToB(seeded, ["m-beta"]);

    // "Bea can write on Studio" is a claim about a relay this window is no longer talking to. It is
    // not merely out of date - Studio is not a machine on this server at all.
    await waitFor(() => expect(screen.queryByText(/Studio/)).toBeNull());
  });

  /*
    The menu is **opened** to look in it, twice, because a Radix select renders its rows only while
    it is open -- a native `<select>` kept every `<option>` in the document, which is why this case
    used to assert on them without touching anything. Escape between the two looks, so the second
    `findByRole` cannot pass on a row left behind by the first.
  */
  it("stops offering the previous server's directory to add from", async () => {
    const seeded = seed("owner");
    mount(seeded);
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText("member to add"));
    await waitFor(() => expect(screen.getByRole("option", { name: "Cal" })).toBeDefined());
    await user.keyboard("{Escape}");

    switchToB(seeded, []);

    // Adding Cal here would post a userId this relay has never heard of.
    await user.click(await screen.findByLabelText("member to add"));
    await waitFor(() => expect(screen.queryByRole("option", { name: "Cal" })).toBeNull());
    expect(await screen.findByRole("option", { name: "Dex" })).toBeDefined();
  });

  /*
   * The roster read is the one that can land *after* the switch rather than merely survive it. The
   * controls beside each row are wired to whatever `workspaceId` is current, so a late roster does
   * not just mislead - it draws a Remove button that would aim at the wrong workspace entirely.
   */
  it("drops a roster that arrives after the workspace it was asked of was left", async () => {
    let landCore = () => {};
    const core = new Promise<typeof MEMBERS>((resolve) => {
      landCore = () => resolve(MEMBERS);
    });
    const seeded = seed("owner", {
      overrides: {
        listWorkspaceMembers: vi.fn(async (workspaceId: string) =>
          workspaceId === "ws-core"
            ? await core
            : [
                {
                  userId: "u-dex",
                  displayName: "Dex",
                  role: "member" as const,
                  createdAt: "2026-07-09T00:00:00.000Z",
                },
              ],
        ),
      },
    });
    mount(seeded);

    switchToB(seeded, []);
    expect(within(await roster()).getByText("Dex")).toBeDefined();

    await act(async () => {
      landCore();
      await core;
    });

    expect(within(await roster()).getByText("Dex")).toBeDefined();
    expect(screen.queryByText("Bea")).toBeNull();
  });
});

/**
 * The page in Chinese (#998). Asserted in another language because an untranslated literal is a
 * fault no English run can see - and the role picker is the one place a translation could reach the
 * wire, so the write below checks it did not.
 */
describe("MembersPage in zh-CN", () => {
  afterEach(async () => {
    await act(async () => {
      await changeLocale(DEFAULT_LOCALE);
    });
  });

  it("translates the roster, its controls and its machine line, and still writes the wire role", async () => {
    await changeLocale("zh-CN");
    const seeded = seed("owner", { machines: ["m-studio"] });
    mount(seeded, {
      "m-studio": {
        status: 200,
        users: [
          { userId: "u-bea", displayName: "Bea", workspaceRole: "member", grant: "write", effective: "write" },
        ],
      },
    });

    const list = await screen.findByLabelText("工作区成员");
    const rows = within(list).getAllByRole("listitem");
    expect(within(list).getByText("所有者")).toBeDefined();
    expect(rows[1]!.textContent).toContain("2026-07-02 加入");
    await waitFor(() => expect(rows[1]!.textContent).toContain("Studio (可写)"));
    expect(screen.getByLabelText("移除 Bea").textContent).toBe("移除");
    expect(screen.getByText("添加已在此服务器上的人")).toBeDefined();
    expect(screen.queryByText("Remove")).toBeNull();

    const user = userEvent.setup();
    await pickOption(user, await screen.findByLabelText("要添加的成员"), "Cal");
    await pickOption(user, select("添加时使用的角色"), "查看者");
    await user.click(button("添加成员"));
    expect(seeded.stubs.addWorkspaceMember).toHaveBeenCalledWith("ws-core", "u-cal", "viewer");
  });
});
