import { describe, expect, it } from "vitest";
import type { AuthKeyInfo, WorkspaceInfo } from "@cadre/protocol";
import {
  DEFAULT_INVITE_TTL_SECONDS,
  describeAuthKeyState,
  listAuthKeys,
  mintAuthKey,
  parseTtlSeconds,
  revokeAuthKey,
  selectWorkspace,
} from "./invite.js";

function workspace(overrides: Partial<WorkspaceInfo> = {}): WorkspaceInfo {
  return {
    workspaceId: "w-1",
    name: "Dev",
    createdAt: new Date(0).toISOString(),
    role: "owner",
    ...overrides,
  };
}

function authKeyInfo(overrides: Partial<AuthKeyInfo> = {}): AuthKeyInfo {
  return {
    id: "k-1",
    workspaceId: "w-1",
    role: "member",
    name: "invite",
    maxUses: 1,
    uses: 0,
    createdByUserId: "u-1",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    revokedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

/** A relay that answers from a table, and records what it was asked. */
function stubRelay(routes: Record<string, { status?: number; body: unknown }>) {
  const calls: { method: string; url: string; body?: unknown; authorization?: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = url.replace("http://relay.test", "");
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      method,
      url: path,
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
      ...(headers.authorization ? { authorization: headers.authorization } : {}),
    });
    const route = routes[`${method} ${path}`];
    if (!route) throw new Error(`unexpected request: ${method} ${path}`);
    const status = route.status ?? 200;
    return { ok: status < 400, status, json: async () => route.body } as unknown as Response;
  }) as unknown as typeof fetch;
  return { calls, session: { relayUrl: "http://relay.test", token: "tok", fetchImpl } };
}

describe("parseTtlSeconds", () => {
  it("reads durations and bare seconds", () => {
    expect(parseTtlSeconds("900")).toBe(900);
    expect(parseTtlSeconds("30m")).toBe(1800);
    expect(parseTtlSeconds("2h")).toBe(7200);
    expect(parseTtlSeconds("7d")).toBe(604_800);
  });

  it("refuses a lifetime beyond the relay's cap, naming the bound", () => {
    // The relay would answer 400 anyway; refusing here turns "bad request" into a sentence that
    // says what the limit is, which is the difference between a fixable error and a puzzle.
    expect(() => parseTtlSeconds("31d")).toThrow(/2592000s \(30d\)/);
    expect(() => parseTtlSeconds("365d")).toThrow(/bearer secret/);
  });

  it("refuses zero, negatives and things that are not durations", () => {
    expect(() => parseTtlSeconds("0")).toThrow(/greater than zero/);
    expect(() => parseTtlSeconds("-5m")).toThrow(/duration/);
    expect(() => parseTtlSeconds("soon")).toThrow(/duration/);
    expect(() => parseTtlSeconds("2w")).toThrow(/duration/);
  });
});

describe("selectWorkspace", () => {
  it("uses the one workspace the caller manages", () => {
    expect(selectWorkspace([workspace(), workspace({ workspaceId: "w-2", name: "Other", role: "viewer" })]))
      .toMatchObject({ workspaceId: "w-1" });
  });

  it("refuses to guess between several manageable workspaces", () => {
    // The workspace *is* the credential's scope. Picking one silently would scope an enrollment key
    // to a workspace the admin never named.
    expect(() => selectWorkspace([workspace(), workspace({ workspaceId: "w-2", name: "Ops", role: "admin" })]))
      .toThrow(/you manage 2 workspaces[\s\S]*w-2  Ops/);
  });

  it("names the command that fixes an empty relay", () => {
    expect(() => selectWorkspace([])).toThrow(/cadre workspaces create <name>/);
  });

  it("refuses when the caller is only a member, rather than sending them into a 401", () => {
    expect(() => selectWorkspace([workspace({ role: "member" })])).toThrow(/own or administer none/);
  });

  it("matches --workspace by id and by name, and lists the options when it matches neither", () => {
    const rows = [workspace(), workspace({ workspaceId: "w-2", name: "Ops", role: "admin" })];
    expect(selectWorkspace(rows, "w-2")).toMatchObject({ name: "Ops" });
    expect(selectWorkspace(rows, "Ops")).toMatchObject({ workspaceId: "w-2" });
    expect(() => selectWorkspace(rows, "Nope")).toThrow(/no workspace matches "Nope"[\s\S]*w-1  Dev/);
  });

  it("refuses an ambiguous --workspace name instead of taking the first", () => {
    const rows = [workspace(), workspace({ workspaceId: "w-2", name: "Dev", role: "admin" })];
    expect(() => selectWorkspace(rows, "Dev")).toThrow(/2 workspaces are named "Dev"/);
  });
});

describe("mintAuthKey", () => {
  it("mints against the resolved workspace and carries the limits it was given", async () => {
    const info = authKeyInfo();
    const { calls, session } = stubRelay({
      "GET /workspaces": { body: [workspace()] },
      "POST /workspaces/w-1/auth-keys": { body: { authKey: "raw-secret", info } },
    });

    const minted = await mintAuthKey(session, {
      role: "member",
      uses: 1,
      ttlSeconds: DEFAULT_INVITE_TTL_SECONDS,
      name: "bob-laptop",
    });

    expect(minted).toEqual({ authKey: "raw-secret", info, workspace: workspace() });
    expect(calls[1]).toMatchObject({
      method: "POST",
      url: "/workspaces/w-1/auth-keys",
      authorization: "Bearer tok",
      body: { name: "bob-laptop", role: "member", maxUses: 1, ttlSeconds: 3600 },
    });
  });

  it("turns the relay's uniform 401 into the role the caller is missing", async () => {
    // `POST /workspaces/:id/auth-keys` answers 401 for "not a manager" as well as for "no token",
    // deliberately - it must not confirm that a workspace exists. The CLI always sends a token, so
    // the actionable reading is the first, and a bare "401" would leave the admin guessing.
    const { session } = stubRelay({
      "GET /workspaces": { body: [workspace({ role: "admin" })] },
      "POST /workspaces/w-1/auth-keys": { status: 401, body: { error: "unauthorized" } },
    });

    await expect(mintAuthKey(session, { role: "member", uses: 1, ttlSeconds: 3600, name: "x" }))
      .rejects.toThrow(/not allowed to mint an enrollment key for workspace Dev \(w-1\)[\s\S]*owner or admin/);
  });
});

describe("listAuthKeys / revokeAuthKey", () => {
  it("lists keys and never receives a raw token to print", async () => {
    const info = authKeyInfo();
    const { session } = stubRelay({ "GET /workspaces/w-1/auth-keys": { body: [info] } });
    const keys = await listAuthKeys(session, "w-1");
    expect(keys).toEqual([info]);
    expect(JSON.stringify(keys)).not.toContain("authKey");
  });

  it("revokes a key, and says what a 401 means for a caller that has a token", async () => {
    const { calls, session } = stubRelay({ "DELETE /workspaces/w-1/auth-keys/k-1": { body: { ok: true } } });
    await revokeAuthKey(session, "w-1", "k-1");
    expect(calls[0]).toMatchObject({ method: "DELETE", url: "/workspaces/w-1/auth-keys/k-1" });

    const denied = stubRelay({ "DELETE /workspaces/w-1/auth-keys/k-9": { status: 401, body: { error: "unauthorized" } } });
    await expect(revokeAuthKey(denied.session, "w-1", "k-9")).rejects.toThrow(/no such key .* or you do not manage/);
  });
});

describe("describeAuthKeyState", () => {
  it("distinguishes live, spent, expired and revoked", () => {
    const now = Date.now();
    expect(describeAuthKeyState(authKeyInfo(), now)).toBe("live");
    expect(describeAuthKeyState(authKeyInfo({ uses: 1 }), now)).toBe("spent");
    expect(describeAuthKeyState(authKeyInfo({ maxUses: 0, uses: 9 }), now)).toBe("live");
    expect(describeAuthKeyState(authKeyInfo({ expiresAt: new Date(now - 1).toISOString() }), now)).toBe("expired");
    expect(describeAuthKeyState(authKeyInfo({ revokedAt: new Date(now).toISOString() }), now)).toBe("revoked");
  });
});
