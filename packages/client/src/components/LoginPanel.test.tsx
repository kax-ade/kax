import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { selectActiveRelayAccount } from "../store/context.js";
import { LoginPanel } from "./LoginPanel.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("LoginPanel", () => {
  beforeEach(() => localStorage.clear());

  it("starts device auth, opens the browser, polls, registers the device, and stores the relay user", async () => {
    const store = createSessionStore();
    const addRelayAccount = vi.spyOn(store.getState(), "addRelayAccount");
    let pollCount = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl);

      if (url.pathname === "/auth/device/start") {
        const body = JSON.parse(init!.body as string) as { deviceKind: string; devicePublicKey: string };
        expect(body.deviceKind).toBe("desktop");
        expect(body.devicePublicKey.length).toBeGreaterThan(20);
        return jsonResponse({
          deviceCode: "dc",
          userCode: "ABCDEFGH",
          verificationUrl: "http://test/device?user_code=ABCDEFGH",
          interval: 1,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }

      if (url.pathname === "/auth/device/poll") {
        const body = JSON.parse(init!.body as string) as { deviceCode: string };
        expect(body.deviceCode).toBe("dc");
        pollCount += 1;
        return jsonResponse(
          pollCount === 1
            ? { status: "authorization_pending" }
            : { status: "ok", token: "t", refreshToken: "r", userId: "u1" },
        );
      }

      if (url.pathname === "/auth/devices") {
        expect((init!.headers as Record<string, string>).authorization).toBe("Bearer t");
        const body = JSON.parse(init!.body as string) as { publicKey: string; kind: string; name: string };
        expect(body.publicKey.length).toBeGreaterThan(20);
        expect(body.kind).toBe("desktop");
        return jsonResponse({
          deviceId: "d1",
          publicKey: body.publicKey,
          kind: "desktop",
          name: body.name,
          createdAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          revokedAt: null,
        });
      }

      return jsonResponse({ error: "not found" }, 404);
    }) as unknown as typeof fetch;
    const openBrowser = vi.fn();
    const pendingDelays: Array<() => void> = [];
    const delayMs = vi.fn((_: number) => new Promise<void>((resolve) => pendingDelays.push(resolve)));

    render(
      <AppProvider value={{ store, controller: {} as any }}>
        <LoginPanel
          defaultRelayUrl="http://relay.test"
          fetchImpl={fetchImpl}
          openBrowser={openBrowser}
          delayMs={delayMs}
          pollLimit={3}
        />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /sign in/i }));

    await screen.findByText("ABCDEFGH");
    expect(openBrowser).toHaveBeenCalledWith("http://test/device?user_code=ABCDEFGH");
    await waitFor(() => expect(pendingDelays).toHaveLength(1));

    await act(async () => pendingDelays.shift()!());
    await waitFor(() => expect(delayMs).toHaveBeenCalledTimes(2));
    await act(async () => pendingDelays.shift()!());

    await screen.findByText(/logged in as u1/i);
    expect(addRelayAccount).toHaveBeenCalledWith({
      relayUrl: "http://relay.test",
      userId: "u1",
      publicKey: expect.any(String),
      secretKey: expect.any(String),
      displayName: "u1",
      refreshToken: "r",
    });
    expect(selectActiveRelayAccount(store.getState())?.userId).toBe("u1");
  });
});
