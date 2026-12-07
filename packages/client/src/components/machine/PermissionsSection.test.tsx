import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { generateSigningKeyPair } from "@cadre/crypto";
import type { SignedShareManifest } from "@cadre/protocol";
import { describe, expect, it, vi } from "vitest";
import { verifyShareManifest } from "../../crypto/share-manifest.js";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { pickByLabel } from "../../test-support/select.js";
import { PermissionsSection } from "./PermissionsSection.js";

/**
 * The permissions pane: the grid, the people list, and what each control writes.
 *
 * The relay is faked at `fetchImpl`, which is the component's declared seam. Signing is pure-JS
 * tweetnacl, so the fake accepts any signature and answers the challenge handshake.
 *
 * What these cases are *not* testing is the union rule. `effective` arrives from the relay and the
 * component only renders it -- deliberately, because the rule is authorization and lives in the
 * role lattice. A test here that computed an expected `effective` would be asserting a second
 * implementation into existence.
 */

const server = {
  serverId: "http://relay.test#u-1",
  relayUrl: "http://relay.test",
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Owner",
  relayOnly: true,
};

const permissions = {
  machineId: "m-1",
  workspaceId: "w-1",
  // The sharing switch, on. Every existing case below is about the grid and the people list, which
  // only mean anything on a machine that *is* on offer -- so this is the state they were written
  // against, now said out loud. The off case is its own test.
  shared: true,
  roles: { owner: "write", admin: "write", member: "read", viewer: "read" },
  users: [
    { userId: "u-2", displayName: "Bea", workspaceRole: "member", grant: null, effective: "read" },
    { userId: "u-3", displayName: "Cal", workspaceRole: "admin", grant: "none", effective: "none" },
    { userId: "u-4", displayName: "Dee", workspaceRole: null, grant: "read", effective: "read" },
  ],
};

type Call = { url: string; method: string; body: unknown };

function relay(over: { permissions?: unknown; status?: number } = {}) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const json = (body: unknown, status = 200) =>
      ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
    if (url.endsWith("/auth/challenge")) return json({ challengeId: "c", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" });
    if (url.endsWith("/auth/verify")) return json({ token: "tok" });

    const method = init?.method ?? "GET";
    if (method !== "GET") {
      calls.push({ url, method, body: JSON.parse(init?.body as string) });
      return json({ ok: true });
    }
    if (over.status) return json({ error: "unavailable" }, over.status);
    return json(over.permissions ?? permissions);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function renderSection(fetchImpl: typeof fetch) {
  const store = createSessionStore();
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  return render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <PermissionsSection machineId="m-1" machineName="Studio" fetchImpl={fetchImpl} />
    </AppProvider>,
  );
}

describe("machine permissions section", () => {
  it("shows permissions after switching from a machine whose permissions are refused", async () => {
    const store = createSessionStore();
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    const refused = relay({ status: 401 });
    const allowed = relay();
    const component = (machineId: string, fetchImpl: typeof fetch) => (
      <AppProvider value={{ store, controller: {} as Controller }}>
        <PermissionsSection machineId={machineId} machineName="Studio" fetchImpl={fetchImpl} />
      </AppProvider>
    );
    const { rerender } = render(component("m-old", refused.fetchImpl));
    await screen.findByText(/only .*owner/i);
    rerender(component("m-1", allowed.fetchImpl));
    await screen.findByLabelText("permission for the member role");
  });

  it("renders the grid and every person's setting beside its consequence", async () => {
    const { fetchImpl } = relay();
    renderSection(fetchImpl);

    await screen.findByLabelText("permission for the member role");
    /*
      The **label**, not the wire value, because the control is a Radix trigger rather than a
      `<select>` and has no `.value` to read -- what it renders is the selected row's text. That is
      also the honest assertion: `value === "read"` passed against a trigger showing anything at
      all, and this one fails if the closed control stops naming the stored setting.
    */
    expect(screen.getByLabelText("permission for the member role").textContent).toBe("Read");
    expect(screen.getByLabelText("permission for the owner role").textContent).toBe("Write");

    // A person with no row shows `inherit`, not a permission they were never given.
    expect(screen.getByLabelText("permission for Bea").textContent).toBe("Use role");
    expect(screen.getByLabelText("permission for Cal").textContent).toBe("No access");
    // The resolved answer is rendered too, so a setting that changes nothing is visibly inert.
    expect(screen.getByText("→ No access")).toBeTruthy();
    // Somebody holding a grant without being a member of the workspace says so.
    expect(screen.getByText("not in this workspace")).toBeTruthy();
  });

  /*
    The sharing switch: the control, its consequence, and the write.

    Three assertions in one case because they are one story -- and the consequence line is the point
    of it. "Not shared" alone does not tell an owner that the grid below has stopped applying, and
    that is the whole of what the switch does; the grid is left *enabled* deliberately, so an owner
    can set the roles up before turning sharing on rather than being forced into two passes.
  */
  it("renders the sharing switch with what its state means, and writes the target state", async () => {
    const { fetchImpl, calls } = relay();
    renderSection(fetchImpl);
    const toggle = await screen.findByLabelText("Share this machine");

    expect(toggle.getAttribute("role")).toBe("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Shared. The roles below decide what each person may do.")).toBeTruthy();

    await userEvent.click(toggle);

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.method).toBe("PUT");
    // Its own path, **not** under `/permissions/`: sharing is the precondition for the permission
    // system rather than a part of it, and a nested route would read as a fourth thing the grid
    // governs.
    expect(calls[0]!.url).toBe("http://relay.test/machines/m-1/sharing");
    expect(calls[0]!.body).toEqual({ shared: false });
  });

  // The off state says what it costs, in terms of people rather than of permissions -- which is the
  // question an owner is actually asking, and the one the grid below cannot answer.
  it("says that nobody else can see an unshared machine", async () => {
    const { fetchImpl } = relay({ permissions: { ...permissions, shared: false } });
    renderSection(fetchImpl);

    const toggle = await screen.findByLabelText("Share this machine");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Not shared. Only you can see this machine.")).toBeTruthy();
    // The grid stays usable, so the roles can be set before the switch is thrown.
    expect((screen.getByLabelText("permission for the member role") as HTMLButtonElement).disabled)
      .toBe(false);
  });

  it("sends the whole grid when one role changes", async () => {
    const { fetchImpl, calls } = relay();
    renderSection(fetchImpl);
    await screen.findByLabelText("permission for the member role");

    await pickByLabel(userEvent.setup(), "permission for the member role", "Write");

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url).toBe("http://relay.test/machines/m-1/permissions/roles");
    // The changed role *and* the three that did not move: the route is a whole-grid replace.
    expect(calls[0]!.body).toEqual({ owner: "write", admin: "write", member: "write", viewer: "read" });
  });

  it("sends one person's setting, including a denial and a return to inherit", async () => {
    const { fetchImpl, calls } = relay();
    renderSection(fetchImpl);
    await screen.findByLabelText("permission for Bea");

    await pickByLabel(userEvent.setup(), "permission for Bea", "No access");
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.url).toBe("http://relay.test/machines/m-1/permissions/users/u-2");
    expect(calls[0]!.body).toEqual({ permission: "none" });

    await pickByLabel(userEvent.setup(), "permission for Cal", "Use role");
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.url).toBe("http://relay.test/machines/m-1/permissions/users/u-3");
    expect(calls[1]!.body).toEqual({ permission: "inherit" });
  });

  it("says who may manage the machine when the relay refuses", async () => {
    const { fetchImpl } = relay({ status: 401 });
    renderSection(fetchImpl);
    await screen.findByText("Only this machine's owner can see or change its permissions.");
    expect(screen.queryByLabelText("permission for the member role")).toBeNull();
  });

  /**
   * The ordering bug `SharePanel` had, kept fixed by construction.
   *
   * A failed read sets `error` and never sets the permissions, so a `!permissions` test taken first
   * matches the failure too -- and says "loading…" forever with the error render unreachable below
   * it. There is nothing in flight after a rejection; the pane has to say what went wrong and offer
   * the retry.
   */
  it("reports a failed read instead of loading forever", async () => {
    const { fetchImpl } = relay({ status: 503 });
    renderSection(fetchImpl);
    await screen.findByText(/The permissions could not be read/);
    expect(screen.queryByText("Reading this machine's permissions…")).toBeNull();
    expect(screen.getByText("Try again")).toBeTruthy();
  });

  it("explains a machine that is in no workspace instead of hiding the grid", async () => {
    const { fetchImpl } = relay({
      permissions: { ...permissions, workspaceId: null, users: [] },
    });
    renderSection(fetchImpl);
    await screen.findByText(/This machine is not in a workspace/);
    // Rendered and disabled, not absent: the grid is real and would apply if it were ever moved
    // into one.
    expect((screen.getByLabelText("permission for the member role") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText("There is nobody else here to give access to.")).toBeTruthy();
  });

  it("signs and publishes an owner-signed share manifest when changing permissions in a private workspace (#981)", async () => {
    const ownerRoot = generateSigningKeyPair();
    const beaRoot = generateSigningKeyPair();
    const deeRoot = generateSigningKeyPair();
    const privatePerms = {
      ...permissions,
      trustMode: "private" as const,
      shareManifest: null,
      users: [
        { userId: "u-2", displayName: "Bea", workspaceRole: "member", grant: null, effective: "read", upk: beaRoot.publicKey },
        { userId: "u-3", displayName: "Cal", workspaceRole: "admin", grant: "none", effective: "none" },
        { userId: "u-4", displayName: "Dee", workspaceRole: null, grant: "read", effective: "read", upk: deeRoot.publicKey },
      ],
    };
    const { fetchImpl, calls } = relay({ permissions: privatePerms });
    const store = createSessionStore();
    const ownerServer = {
      ...server,
      usk: ownerRoot.secretKey,
      recoveryPublicKey: ownerRoot.publicKey,
    };
    store.getState().addServer(ownerServer);
    store.getState().ensureContextForServer(ownerServer);
    store.getState().setActiveScope({ contextId: ownerServer.serverId });

    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <PermissionsSection machineId="m-1" machineName="Studio" fetchImpl={fetchImpl} />
      </AppProvider>,
    );

    // Out of sync initially (shared=true with Bea & Dee, no manifest yet) -> offers Sign & apply.
    const signButton = await screen.findByRole("button", { name: "Sign & apply" });
    await userEvent.click(signButton);

    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/machines/m-1/share-manifest"))).toBe(true));
    const manifestCall = calls.find((c) => c.url.endsWith("/machines/m-1/share-manifest"))!;
    expect(manifestCall.method).toBe("PUT");
    const signed = manifestCall.body as SignedShareManifest;
    expect(signed.manifest.version).toBe(1);
    expect(signed.manifest.ownerUpk).toBe(ownerRoot.publicKey);
    expect(signed.manifest.entries).toEqual([
      { userId: "u-2", role: "observer", upk: beaRoot.publicKey },
      { userId: "u-4", role: "observer", upk: deeRoot.publicKey },
    ]);
    expect(
      verifyShareManifest(signed, {
        machineId: "m-1",
        ownerUserId: "u-1",
        pinnedOwnerUpk: ownerRoot.publicKey,
      }),
    ).toBe("ok");
  });

  it("warns when a private workspace machine owner does not hold the account root key on this device (#981)", async () => {
    const beaRoot = generateSigningKeyPair();
    const { fetchImpl } = relay({
      permissions: {
        ...permissions,
        trustMode: "private",
        shareManifest: null,
        users: [
          { userId: "u-2", displayName: "Bea", workspaceRole: "member", grant: null, effective: "read", upk: beaRoot.publicKey },
        ],
      },
    });
    renderSection(fetchImpl);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("does not hold your account root key");
    expect((screen.getByRole("button", { name: "Sign & apply" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
