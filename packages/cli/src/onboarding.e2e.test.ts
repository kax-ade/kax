// Issue #51, end to end and in process: an admin mints an enrollment key with `cadre invite`, a
// teammate signs in as a human and redeems it, and `cadre ps` shows them the machine they enrolled.
//
// The relay is the real app over an in-memory store, and every step goes through the code the CLI
// commands call (`mintAuthKey`, `runEnrollMachine`, `fetchMachines`) rather than through hand-rolled
// requests, so the test fails if any of them stops carrying the identity along.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, InMemoryPresenceTracker, InMemoryRelayStore, RelayAuth } from "cadre-relay";
import type { MachineAdvertisements } from "cadre-relay";
import { fetchMachines } from "./fanout.js";
import { mintAuthKey, type RelaySession } from "./invite.js";
import { runEnrollMachine } from "./pair.js";

const SECRET = new TextEncoder().encode("onboarding-test-secret-32-plus-chars!!");

describe("onboarding a teammate (#51)", () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let relayUrl: string;

  beforeAll(async () => {
    const store = new InMemoryRelayStore();
    app = await buildApp({
      store,
      auth: new RelayAuth(SECRET),
      online: new Set<string>(),
      advertisements: new Map() as MachineAdvertisements,
      presence: new InMemoryPresenceTracker(),
      inviteTtlMs: 900_000,
      logLevel: "silent",
    });
    await app.ready();
    await app.listen({ host: "127.0.0.1", port: 0 });
    relayUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  });

  afterAll(async () => {
    await app?.close();
  });

  /** A human account with a bearer token, the way the relay's own web sign-up produces one. */
  async function signUp(email: string, displayName: string): Promise<{ token: string; userId: string }> {
    const register = await fetch(`${relayUrl}/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "longpass1", displayName }),
    });
    expect(register.status).toBe(200);
    const { userId } = (await register.json()) as { userId: string };

    const login = await fetch(`${relayUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: "longpass1" }),
    });
    expect(login.status).toBe(200);
    return { token: ((await login.json()) as { token: string }).token, userId };
  }

  async function createWorkspace(token: string, name: string): Promise<void> {
    const res = await fetch(`${relayUrl}/workspaces`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(200);
  }

  it("mint -> redeem -> the teammate signs in -> `cadre ps` shows their machine", async () => {
    const admin = await signUp("admin@onboarding.test", "Admin");
    await createWorkspace(admin.token, "Dev");
    const bob = await signUp("bob@onboarding.test", "Bob");

    const adminSession: RelaySession = { relayUrl, token: admin.token };
    const minted = await mintAuthKey(adminSession, {
      role: "member", uses: 1, ttlSeconds: 3600, name: "bob-laptop",
    });

    // Bob is signed in, so the enrolment carries his token — this is the fix.
    const enrolled = await runEnrollMachine({
      relayUrl,
      authKey: minted.authKey,
      name: "bob-laptop",
      configDir: mkdtempSync(join(tmpdir(), "cadre-onboarding-")),
      userToken: bob.token,
    });
    expect(enrolled.membership).toEqual({ userId: bob.userId, role: "member" });

    // What `cadre ps` asks the relay. Before #51 this was `[]`: Bob owned nothing and belonged to
    // nothing, so `effectiveRole` returned null for every machine on the relay including his own.
    const bobSees = await fetchMachines(relayUrl, bob.token);
    expect(bobSees.map((m) => m.name)).toEqual(["bob-laptop"]);

    // And the admin who minted the key still sees it, through workspace membership rather than
    // through owning a machine that is not theirs.
    const adminSees = await fetchMachines(relayUrl, admin.token);
    expect(adminSees.map((m) => m.name)).toEqual(["bob-laptop"]);
  });

  it("leaves a headless enrolment invisible to a teammate who did not redeem it", async () => {
    const admin = await signUp("admin2@onboarding.test", "Admin2");
    await createWorkspace(admin.token, "Ops");
    const carol = await signUp("carol@onboarding.test", "Carol");

    const minted = await mintAuthKey({ relayUrl, token: admin.token }, {
      workspace: "Ops", role: "member", uses: 1, ttlSeconds: 3600, name: "build-box",
    });
    const enrolled = await runEnrollMachine({
      relayUrl,
      authKey: minted.authKey,
      name: "build-box",
      configDir: mkdtempSync(join(tmpdir(), "cadre-onboarding-headless-")),
    });
    expect(enrolled.membership).toBeNull();

    // Not a regression: an anonymous redemption grants nobody anything, which is why the CLI
    // refuses it unless the caller says `--machine-only`.
    expect(await fetchMachines(relayUrl, carol.token)).toEqual([]);
  });
});
