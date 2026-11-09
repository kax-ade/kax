import { describe, expect, it, vi } from "vitest";
import { browserLogin } from "./browser-login.js";

function fetchFor(
  verificationUrl = "https://relay.test/device?user_code=ABCD1234",
) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/auth/challenge")
      return new Response(
        JSON.stringify({
          challengeId: "challenge",
          nonce: Buffer.alloc(32, 7).toString("base64"),
        }),
      );
    if (path === "/auth/device/start")
      return new Response(
        JSON.stringify({
          deviceCode: "secret-device-code",
          userCode: "ABCD1234",
          verificationUrl,
          interval: 1,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        }),
      );
    if (path === "/auth/device/poll") {
      expect(JSON.parse(String(init?.body))).toEqual({
        deviceCode: "secret-device-code",
      });
      return new Response(
        JSON.stringify({
          status: "ok",
          token: "cadre-token",
          refreshToken: "refresh",
          userId: "user-one",
          deviceId: "d1",
        }),
      );
    }
    throw new Error("unexpected path " + path);
  });
}

describe("browser device login", () => {
  it("binds the device key and returns that same key for recovery enrollment", async () => {
    const fetchImpl = fetchFor();
    const open = vi.fn(async () => {});
    const onRequest = vi.fn();
    const result = await browserLogin({
      relayUrl: "https://relay.test",
      deviceKind: "desktop",
      signal: new AbortController().signal,
      fetchImpl,
      open,
      onRequest,
    });
    expect(open).toHaveBeenCalledWith(
      "https://relay.test/device?user_code=ABCD1234",
    );
    const call = fetchImpl.mock.calls.find(([input]) =>
      String(input).endsWith("/auth/device/start"),
    )!;
    const body = JSON.parse(String(call[1]?.body));
    expect(body.devicePublicKey).toBe(result.keys?.publicKey);
    expect(body.proof.signature).toBeTruthy();
    expect(result.token).toBe("cadre-token");
    expect(result.password).toBeUndefined();
  });
  it("never opens an off-origin verification page", async () => {
    const open = vi.fn(async () => {});
    await expect(
      browserLogin({
        relayUrl: "https://relay.test",
        deviceKind: "desktop",
        signal: new AbortController().signal,
        fetchImpl: fetchFor("https://evil.test/device?user_code=ABCD1234"),
        open,
        onRequest: () => {},
      }),
    ).rejects.toThrow("verification URL");
    expect(open).not.toHaveBeenCalled();
  });
  it("stops polling when the dialog is dismissed", async () => {
    const controller = new AbortController();
    const fetchImpl = fetchFor();
    await expect(
      browserLogin({
        relayUrl: "https://relay.test",
        deviceKind: "desktop",
        signal: controller.signal,
        fetchImpl,
        open: async () => controller.abort(),
        onRequest: () => {},
      }),
    ).rejects.toThrow();
    expect(
      fetchImpl.mock.calls.some(([input]) =>
        String(input).endsWith("/auth/device/poll"),
      ),
    ).toBe(false);
  });
});
