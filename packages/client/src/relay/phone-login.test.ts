import { describe, expect, it, vi } from "vitest";
import {
  decideDeviceSignIn,
  formatUserCode,
  inspectDeviceSignIn,
  parsePhoneApprovalInput,
  pollPhoneLogin,
  startPhoneLogin,
  type PhoneLoginPollStatus,
  type PhoneLoginSession,
} from "./phone-login.js";

/**
 * @vitest-environment node
 */

const RELAY = "https://relay.example.com";

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("parsePhoneApprovalInput and formatUserCode", () => {
  it("normalizes typed user codes with hyphens, whitespace, and lowercase", () => {
    expect(parsePhoneApprovalInput("abcd-2345")).toEqual({
      ok: true,
      userCode: "ABCD2345",
      relayOrigin: undefined,
    });
    expect(parsePhoneApprovalInput("  ab cd 2345 ")).toEqual({
      ok: true,
      userCode: "ABCD2345",
      relayOrigin: undefined,
    });
    expect(formatUserCode("abcd2345")).toBe("ABCD-2345");
  });

  it("extracts user_code from a verification URL and checks relay origin", () => {
    expect(
      parsePhoneApprovalInput(
        "https://relay.example.com/device?user_code=WXYZ-6789",
        "https://relay.example.com",
      ),
    ).toEqual({
      ok: true,
      userCode: "WXYZ6789",
      relayOrigin: "https://relay.example.com",
    });

    expect(
      parsePhoneApprovalInput(
        "https://other.example.com/device?user_code=WXYZ6789",
        "https://relay.example.com",
      ),
    ).toEqual({
      ok: false,
      reason: "wrong-relay",
      foundHost: "other.example.com",
      expectedHost: "relay.example.com",
    });

    expect(parsePhoneApprovalInput("https://relay.example.com/login")).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(parsePhoneApprovalInput("   ")).toEqual({ ok: false, reason: "empty" });
  });
});

describe("startPhoneLogin and pollPhoneLogin", () => {
  it("starts with a key-binding proof, distinguishes 429 from pending, and returns proven keys on approval", async () => {
    const calls: string[] = [];
    let pollAttempt = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === "/auth/challenge") {
        return jsonResponse({
          challengeId: "ch-1",
          nonce: Buffer.alloc(32, 7).toString("base64"),
        });
      }
      if (path === "/auth/device/start") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        expect(body.deviceKind).toBe("desktop");
        expect(typeof body.devicePublicKey).toBe("string");
        expect(body.proof).toBeTruthy();
        return jsonResponse({
          deviceCode: "dev-code-1",
          userCode: "ABCD2345",
          verificationUrl: `${RELAY}/device?user_code=ABCD2345`,
          interval: 5,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }
      if (path === "/auth/device/poll") {
        pollAttempt += 1;
        if (pollAttempt === 1) return jsonResponse({ status: "authorization_pending" });
        if (pollAttempt === 2) {
          return jsonResponse({ error: "Too Many Requests" }, 429, { "Retry-After": "12" });
        }
        return jsonResponse({
          status: "ok",
          token: "tok-1",
          refreshToken: "rt-1",
          userId: "user-1",
          deviceId: "dev-1",
        });
      }
      return jsonResponse({ error: "not found" }, 404);
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    const session = await startPhoneLogin({
      relayUrl: RELAY,
      deviceKind: "desktop",
      signal: controller.signal,
      fetchImpl,
    });
    expect(session.userCode).toBe("ABCD2345");
    expect(session.keyFingerprint).toMatch(/^\d{3}-\d{3}$/);

    const statuses: PhoneLoginPollStatus[] = [];
    const delays: number[] = [];
    const outcome = await pollPhoneLogin(session, {
      relayUrl: RELAY,
      signal: controller.signal,
      fetchImpl,
      onStatus: (s) => statuses.push(s),
      sleepImpl: async (ms) => {
        delays.push(ms);
      },
    });

    expect(statuses).toEqual([
      { kind: "pending" },
      { kind: "rate-limited", retryAfterSec: 12 },
    ]);
    // Normal 5s interval, then 5s after pending, then backed off to 12s after 429.
    expect(delays).toEqual([5000, 5000, 12000]);
    expect(outcome).toEqual({
      kind: "approved",
      credentials: {
        token: "tok-1",
        refreshToken: "rt-1",
        userId: "user-1",
        displayName: "user-1",
        keys: session.keys,
      },
    });
    expect(calls).toEqual([
      "/auth/challenge",
      "/auth/device/start",
      "/auth/device/poll",
      "/auth/device/poll",
      "/auth/device/poll",
    ]);
  });

  it("treats denied as a terminal outcome without re-polling", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: "denied" })) as unknown as typeof fetch;
    const session: PhoneLoginSession = {
      deviceCode: "dev-code",
      userCode: "ABCD2345",
      verificationUrl: `${RELAY}/device?user_code=ABCD2345`,
      intervalMs: 1000,
      expiresAtMs: Date.now() + 60_000,
      keys: { publicKey: "pub", secretKey: "sec" },
      keyFingerprint: "123-456",
    };

    const outcome = await pollPhoneLogin(session, {
      relayUrl: RELAY,
      signal: new AbortController().signal,
      fetchImpl,
      sleepImpl: async () => undefined,
    });
    expect(outcome).toEqual({ kind: "denied" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("treats server-reported or local expiry as terminal without auto-restarting", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: "expired" })) as unknown as typeof fetch;
    const session: PhoneLoginSession = {
      deviceCode: "dev-code",
      userCode: "ABCD2345",
      verificationUrl: `${RELAY}/device?user_code=ABCD2345`,
      intervalMs: 1000,
      expiresAtMs: Date.now() + 60_000,
      keys: { publicKey: "pub", secretKey: "sec" },
      keyFingerprint: "123-456",
    };

    const outcome = await pollPhoneLogin(session, {
      relayUrl: RELAY,
      signal: new AbortController().signal,
      fetchImpl,
      sleepImpl: async () => undefined,
    });
    expect(outcome).toEqual({ kind: "expired" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("inspectDeviceSignIn and decideDeviceSignIn", () => {
  it("inspects pending request context and approves or denies it", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      expect((init?.headers as Record<string, string>).authorization).toBe("Bearer user-tok");
      if (path === "/auth/device/inspect") {
        return jsonResponse({
          deviceKind: "desktop",
          devicePublicKey: "pub-key",
          requestedFrom: "203.0.113.10",
          userAgent: "CadreDesktop/0.3",
          createdAt: "2026-12-08T00:00:00.000Z",
          expiresAt: "2026-12-08T00:10:00.000Z",
        });
      }
      if (path === "/auth/device/approve" || path === "/auth/device/deny") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: "invalid request" }, 400);
    }) as unknown as typeof fetch;

    const inspected = await inspectDeviceSignIn({
      relayUrl: RELAY,
      token: "user-tok",
      userCode: "ABCD2345",
      fetchImpl,
    });
    expect(inspected).toEqual({
      ok: true,
      request: {
        deviceKind: "desktop",
        devicePublicKey: "pub-key",
        requestedFrom: "203.0.113.10",
        userAgent: "CadreDesktop/0.3",
        createdAt: "2026-12-08T00:00:00.000Z",
        expiresAt: "2026-12-08T00:10:00.000Z",
      },
    });

    expect(
      await decideDeviceSignIn({
        relayUrl: RELAY,
        token: "user-tok",
        userCode: "ABCD2345",
        decision: "approve",
        fetchImpl,
      }),
    ).toEqual({ ok: true });

    expect(
      await decideDeviceSignIn({
        relayUrl: RELAY,
        token: "user-tok",
        userCode: "ABCD2345",
        decision: "deny",
        fetchImpl,
      }),
    ).toEqual({ ok: true });
  });

  it("maps 400, 401, and 429 cleanly", async () => {
    const inspect400 = await inspectDeviceSignIn({
      relayUrl: RELAY,
      token: "tok",
      userCode: "BADCODE1",
      fetchImpl: vi.fn(async () => jsonResponse({ error: "invalid request" }, 400)) as unknown as typeof fetch,
    });
    expect(inspect400).toEqual({ ok: false, error: { kind: "invalid-or-expired" } });

    const decide429 = await decideDeviceSignIn({
      relayUrl: RELAY,
      token: "tok",
      userCode: "ABCD2345",
      decision: "approve",
      fetchImpl: vi.fn(async () =>
        jsonResponse({ error: "Too Many Requests" }, 429, { "Retry-After": "25" }),
      ) as unknown as typeof fetch,
    });
    expect(decide429).toEqual({ ok: false, error: { kind: "rate-limited", retryAfterSec: 25 } });

    const decide401 = await decideDeviceSignIn({
      relayUrl: RELAY,
      token: "tok",
      userCode: "ABCD2345",
      decision: "deny",
      fetchImpl: vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401)) as unknown as typeof fetch,
    });
    expect(decide401).toEqual({ ok: false, error: { kind: "unauthorized" } });
  });
});
