import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { b64 } from "@cadre/crypto";
import { AppProvider } from "../react/context.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { createSessionStore } from "../store/store.js";
import { selectActiveRelayAccount } from "../store/context.js";
import { buildProvisioning, sealUskForDevice } from "../crypto/recovery.js";
import { LoginPanel } from "./LoginPanel.js";

const { RECOVERY_CODE } = vi.hoisted(() => ({ RECOVERY_CODE: "ABCD-EFGH-JKLM-NPQR" }));

vi.mock("../crypto/recovery.js", () => ({
  buildProvisioning: vi.fn(async (input: { deviceId: string }) => ({
    recoveryPublicKey: "UPK",
    recoverySecretKey: "USK",
    usk: "USK",
    recoveryCode: RECOVERY_CODE,
    recoveryCodeWrap: "{\"salt\":\"s\",\"nonce\":\"n\",\"ciphertext\":\"c\"}",
    deviceWrap: { deviceId: input.deviceId, boxed: "boxed-self", nonce: "nonce-self", senderPublicKey: "UPK" },
  })),
  recoverUskFromCode: vi.fn(async (_input: { recoveryCodeWrap: string }, code: string) =>
    code === RECOVERY_CODE ? "USK" : null,
  ),
  sealUskForDevice: vi.fn((
    _usk: string,
    _recoverySecretKey: string,
    deviceId: string,
    _devicePublicKey: string,
    recoveryPublicKey: string,
  ) => ({ deviceId, boxed: `boxed-${deviceId}`, nonce: `nonce-${deviceId}`, senderPublicKey: recoveryPublicKey })),
}));

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const VERIFICATION_URL = "http://test/device?user_code=ABCDEFGH";

/** Just enough relay to reach the "awaiting approval" screen, and no further. */
function deviceStartOnlyFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.pathname === "/auth/device/start") {
      return jsonResponse({
        deviceCode: "dc",
        userCode: "ABCDEFGH",
        verificationUrl: VERIFICATION_URL,
        interval: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    // The panel polls forever otherwise, and these tests are about the screen it shows while it does.
    if (url.pathname === "/auth/device/poll") return jsonResponse({ status: "authorization_pending" });
    return jsonResponse({ error: "not found" }, 404);
  }) as unknown as typeof fetch;
}

function stubPlatform(openExternal: Platform["openExternal"]): Platform {
  return {
    kind: "tauri",
    hasLocalDaemon: true,
    localDaemon: null,
    async getAppVersion() { return "test"; },
    themeReader() { return null; },
    async exportTheme() {},
    openExternal,
  };
}

function renderAwaitingPanel(platform: Platform, openBrowser?: (url: string) => void | Promise<void>) {
  const store = createSessionStore();
  render(
    <AppProvider value={{ store, controller: {} as any }}>
      <PlatformProvider value={platform}>
        <LoginPanel
          defaultRelayUrl="http://relay.test"
          fetchImpl={deviceStartOnlyFetch()}
          {...(openBrowser ? { openBrowser } : {})}
          delayMs={() => new Promise<void>(() => {})}
          pollLimit={1}
        />
      </PlatformProvider>
    </AppProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: /sign in/i }));
}

describe("LoginPanel", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
  });

  it("starts device auth, provisions recovery, shows the code, and stores the relay user after dismissal", async () => {
    const store = createSessionStore();
    const addRelayAccount = vi.spyOn(store.getState(), "addRelayAccount");
    let pollCount = 0;
    let registeredPublicKey = "";
    let provisionBody: unknown;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl);

      if (url.pathname === "/auth/challenge") {
        return jsonResponse({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) });
      }

      if (url.pathname === "/auth/verify") {
        return jsonResponse({ token: "auth-token" });
      }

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
        registeredPublicKey = body.publicKey;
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

      if (url.pathname === "/auth/recovery/status") {
        expect((init!.headers as Record<string, string>).authorization).toBe("Bearer auth-token");
        return jsonResponse({ provisioned: false, recoveryPublicKey: null, devicesMissingWrap: [] });
      }

      if (url.pathname === "/auth/recovery/provision") {
        expect((init!.headers as Record<string, string>).authorization).toBe("Bearer auth-token");
        provisionBody = JSON.parse(init!.body as string);
        return jsonResponse({ ok: true });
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

    await screen.findByText(RECOVERY_CODE);
    expect(addRelayAccount).toHaveBeenCalledWith(expect.objectContaining({
      relayUrl: "http://relay.test",
      userId: "u1",
      deviceId: "d1",
      usk: "USK",
      recoverySecretKey: "USK",
      recoveryPublicKey: "UPK",
    }));
    expect(selectActiveRelayAccount(store.getState())).toBeUndefined();
    expect(buildProvisioning).toHaveBeenCalledWith({
      deviceId: "d1",
      devicePublicKey: registeredPublicKey,
      deviceSecretKey: expect.any(String),
    });
    expect(provisionBody).toEqual({
      recoveryPublicKey: "UPK",
      recoveryCodeWrap: "{\"salt\":\"s\",\"nonce\":\"n\",\"ciphertext\":\"c\"}",
      deviceWraps: [{ deviceId: "d1", boxed: "boxed-self", nonce: "nonce-self", senderPublicKey: "UPK" }],
    });

    fireEvent.click(screen.getByRole("button", { name: /i saved it/i }));

    await screen.findByText(/logged in as u1/i);
    expect(addRelayAccount).toHaveBeenLastCalledWith({
      relayUrl: "http://relay.test",
      userId: "u1",
      publicKey: expect.any(String),
      secretKey: expect.any(String),
      deviceId: "d1",
      displayName: "u1",
      usk: "USK",
      recoverySecretKey: "USK",
      recoveryPublicKey: "UPK",
      refreshToken: "r",
    });
    expect(selectActiveRelayAccount(store.getState())?.userId).toBe("u1");
  });

  /**
   * The regression behind #47.
   *
   * With no `openBrowser` prop - which is every production call site (`AppShell`,
   * `AddWorkspaceDialog`, `LoginDialog`) - the panel used to fall back to
   * `window.open(url, "_blank")`. In a packaged Tauri window that returns `null` and reaches no
   * browser, silently. The default has to be the platform's opener, which goes through the host
   * process. Asserting on the *platform* rather than on `window.open` is the point: it is the only
   * one of the two that a packaged window can honour.
   */
  it("hands the verification URL to the platform opener when no openBrowser is supplied", async () => {
    const openExternal = vi.fn(async () => {});
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);

    renderAwaitingPanel(stubPlatform(openExternal));

    await screen.findByText("ABCDEFGH");
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(VERIFICATION_URL));
    expect(openSpy, "the webview's own window.open is exactly what does not work").not.toHaveBeenCalled();
    openSpy.mockRestore();
  });

  /**
   * And the recovery path, because a browser hop can fail for reasons this app cannot see. Before
   * #47 the URL was never rendered at all: `verificationUrl` was read only to be passed to `open`,
   * so a failed hop left a code, a spinner, and no address anywhere on screen.
   */
  it("shows the verification URL, and says so when the browser will not open", async () => {
    renderAwaitingPanel(
      stubPlatform(async () => {
        throw new Error("no default browser is registered");
      }),
    );

    await screen.findByText("ABCDEFGH");
    const url = await screen.findByTestId("verification-url");
    expect(url.textContent).toBe(VERIFICATION_URL);
    // Selectable, so the address can be swept and copied by hand even if the clipboard is refused.
    expect(url.className).toContain("select-all");
    expect(await screen.findByText(/no default browser is registered/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /copy verification url/i })).toBeTruthy();
  });

  /**
   * Two hops can be in flight: the automatic one and the "Open browser" button. A rejection from the
   * abandoned one must not post an error over a retry that already worked.
   */
  it("does not post a stale failure over a retry that succeeded", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    const first = new Promise<void>((_, reject) => { rejectFirst = reject; });
    let calls = 0;
    const openBrowser = vi.fn(() => (calls++ === 0 ? first : Promise.resolve()));

    renderAwaitingPanel(stubPlatform(async () => {}), openBrowser);

    await screen.findByText("ABCDEFGH");
    // The retry, while the first attempt is still outstanding.
    fireEvent.click(screen.getByRole("button", { name: /^open browser$/i }));
    await waitFor(() => expect(openBrowser).toHaveBeenCalledTimes(2));

    await act(async () => { rejectFirst(new Error("stale failure")); });

    expect(screen.queryByText(/stale failure/)).toBeNull();
  });

  it("copies the verification URL to the clipboard", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    renderAwaitingPanel(stubPlatform(async () => {}));

    await screen.findByText("ABCDEFGH");
    fireEvent.click(await screen.findByRole("button", { name: /copy verification url/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(VERIFICATION_URL));
    expect(await screen.findByText("copied")).toBeTruthy();
  });

  it("recovers USK from a recovery code and fulfils missing device wraps", async () => {
    const store = createSessionStore();
    const addRelayAccount = vi.spyOn(store.getState(), "addRelayAccount");
    const postedWraps: unknown[] = [];
    let registeredPublicKey = "";
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === "string" || input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl);
      const method = init?.method?.toUpperCase() ?? "GET";

      if (url.pathname === "/auth/challenge") {
        return jsonResponse({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) });
      }

      if (url.pathname === "/auth/verify") {
        return jsonResponse({ token: "auth-token" });
      }

      if (url.pathname === "/auth/device/start") {
        return jsonResponse({
          deviceCode: "dc",
          userCode: "ABCDEFGH",
          verificationUrl: "http://test/device?user_code=ABCDEFGH",
          interval: 1,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
      }

      if (url.pathname === "/auth/device/poll") {
        return jsonResponse({ status: "ok", token: "t", refreshToken: "r", userId: "u1" });
      }

      if (url.pathname === "/auth/devices" && method === "POST") {
        const body = JSON.parse(init!.body as string) as { publicKey: string; kind: string; name: string };
        registeredPublicKey = body.publicKey;
        return jsonResponse({
          deviceId: "d1",
          publicKey: body.publicKey,
          kind: body.kind,
          name: body.name,
          createdAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          revokedAt: null,
        });
      }

      if (url.pathname === "/auth/recovery/status") {
        return jsonResponse({ provisioned: true, recoveryPublicKey: "UPK", devicesMissingWrap: ["d1", "d2"] });
      }

      if (url.pathname === "/auth/recovery/code-wrap") {
        return jsonResponse({ recoveryPublicKey: "UPK", recoveryCodeWrap: "{\"salt\":\"s\",\"nonce\":\"n\",\"ciphertext\":\"c\"}" });
      }

      if (url.pathname === "/auth/devices" && method === "GET") {
        expect((init!.headers as Record<string, string>).authorization).toBe("Bearer t");
        return jsonResponse([
          { deviceId: "d1", publicKey: registeredPublicKey, kind: "desktop", name: "desktop", createdAt: "", lastSeenAt: "", revokedAt: null },
          { deviceId: "d2", publicKey: "pk-d2", kind: "cli", name: "cli", createdAt: "", lastSeenAt: "", revokedAt: null },
        ]);
      }

      if (url.pathname === "/auth/recovery/wrap") {
        postedWraps.push(JSON.parse(init!.body as string));
        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: "not found" }, 404);
    }) as unknown as typeof fetch;

    render(
      <AppProvider value={{ store, controller: {} as any }}>
        <LoginPanel
          defaultRelayUrl="http://relay.test"
          fetchImpl={fetchImpl}
          openBrowser={() => {}}
          delayMs={() => Promise.resolve()}
          pollLimit={1}
        />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /sign in/i }));

    await screen.findByRole("button", { name: /recover with code/i });
    fireEvent.click(screen.getByRole("button", { name: /recover with code/i }));
    fireEvent.change(screen.getByLabelText(/recovery code/i), { target: { value: "wrong-code" } });
    fireEvent.click(screen.getByRole("button", { name: /^recover$/i }));

    await screen.findByText("incorrect recovery code");
    expect(addRelayAccount).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/recovery code/i), { target: { value: RECOVERY_CODE } });
    fireEvent.click(screen.getByRole("button", { name: /^recover$/i }));

    await waitFor(() => expect(addRelayAccount).toHaveBeenCalled());
    expect(addRelayAccount).toHaveBeenCalledWith({
      relayUrl: "http://relay.test",
      userId: "u1",
      publicKey: expect.any(String),
      secretKey: expect.any(String),
      deviceId: "d1",
      displayName: "u1",
      usk: "USK",
      recoverySecretKey: "USK",
      recoveryPublicKey: "UPK",
      refreshToken: "r",
    });
    expect(postedWraps).toEqual([
      { deviceId: "d1", boxed: "boxed-d1", nonce: "nonce-d1", senderPublicKey: "UPK" },
      { deviceId: "d2", boxed: "boxed-d2", nonce: "nonce-d2", senderPublicKey: "UPK" },
    ]);
    expect(sealUskForDevice).toHaveBeenCalledWith("USK", "USK", "d2", "pk-d2", "UPK");
  });
});
