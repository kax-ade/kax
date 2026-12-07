import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JoinedServer } from "../../store/context.js";
import { ApproveSignInDialog } from "./ApproveSignInDialog.js";

afterEach(cleanup);

const SERVER: JoinedServer = {
  serverId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pub",
  secretKey: "sec",
  displayName: "Ada Lovelace",
  deviceId: "d-phone",
};

// Real base64-encoded 32-byte key so deviceKeyFingerprint succeeds.
const REQUESTING_PUBKEY = "5dc35fmmk4uBIQAfDTw2u4FkTvQrd20HV5oGbEslO4c=";

describe("ApproveSignInDialog", () => {
  it("inspects a pasted link, displays device context + fingerprint, and approves", async () => {
    const inspectImpl = vi.fn(async () => ({
      ok: true as const,
      request: {
        deviceKind: "desktop" as const,
        devicePublicKey: REQUESTING_PUBKEY,
        requestedFrom: "203.0.113.42",
        userAgent: "CadreDesktop/0.3 (Windows)",
        createdAt: "2026-12-08T00:00:00.000Z",
        expiresAt: "2026-12-08T00:10:00.000Z",
      },
    }));
    const decideImpl = vi.fn(async () => ({ ok: true as const }));

    render(
      <ApproveSignInDialog
        server={SERVER}
        onClose={vi.fn()}
        tokenImpl={vi.fn(async () => "user-token")}
        inspectImpl={inspectImpl}
        decideImpl={decideImpl}
      />,
    );

    const input = screen.getByLabelText("Sign-in code or link");
    fireEvent.change(input, {
      target: { value: "https://relay.test/device?user_code=ABCD2345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review request" }));

    await screen.findByTestId("approve-signin-review");
    expect(inspectImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        relayUrl: "https://relay.test",
        token: "user-token",
        userCode: "ABCD2345",
      }),
    );
    expect(screen.getByTestId("approve-signin-device-kind").textContent).toBe("Desktop app");
    expect(screen.getByTestId("approve-signin-fingerprint").textContent).toMatch(/^\d{3}-\d{3}$/);
    expect(screen.getByTestId("approve-signin-from").textContent).toBe("203.0.113.42");
    expect(screen.getByTestId("approve-signin-ua").textContent).toBe("CadreDesktop/0.3 (Windows)");
    expect(screen.getByTestId("approve-signin-code").textContent).toBe("ABCD-2345");

    fireEvent.click(screen.getByRole("button", { name: "Approve sign-in" }));
    const done = await screen.findByTestId("approve-signin-done");
    expect(done.textContent).toContain("Sign-in approved");
    expect(decideImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        userCode: "ABCD2345",
        decision: "approve",
      }),
    );
  });

  it("supports denying a sign-in request", async () => {
    const decideImpl = vi.fn(async () => ({ ok: true as const }));

    render(
      <ApproveSignInDialog
        server={SERVER}
        onClose={vi.fn()}
        tokenImpl={vi.fn(async () => "user-token")}
        decideImpl={decideImpl}
        initialReview={{
          userCode: "WXYZ6789",
          request: {
            deviceKind: "cli",
            devicePublicKey: null,
            requestedFrom: "198.51.100.5",
            userAgent: null,
            createdAt: "2026-12-08T00:00:00.000Z",
            expiresAt: "2026-12-08T00:10:00.000Z",
          },
        }}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    const done = await screen.findByTestId("approve-signin-done");
    expect(done.textContent).toContain("Sign-in denied");
    expect(decideImpl).toHaveBeenCalledWith(
      expect.objectContaining({
        userCode: "WXYZ6789",
        decision: "deny",
      }),
    );
  });

  it("rejects links targeting a different relay before sending any request", async () => {
    const inspectImpl = vi.fn();
    render(
      <ApproveSignInDialog
        server={SERVER}
        onClose={vi.fn()}
        tokenImpl={vi.fn(async () => "user-token")}
        inspectImpl={inspectImpl}
      />,
    );

    fireEvent.change(screen.getByLabelText("Sign-in code or link"), {
      target: { value: "https://other.relay/device?user_code=ABCD2345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review request" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("other.relay");
    expect(alert.textContent).toContain("relay.test");
    expect(inspectImpl).not.toHaveBeenCalled();
  });

  it("surfaces invalid/expired and rate-limited inspect errors cleanly", async () => {
    const inspectImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { kind: "invalid-or-expired" } })
      .mockResolvedValueOnce({ ok: false, error: { kind: "rate-limited", retryAfterSec: 10 } });

    render(
      <ApproveSignInDialog
        server={SERVER}
        onClose={vi.fn()}
        tokenImpl={vi.fn(async () => "user-token")}
        inspectImpl={inspectImpl}
      />,
    );

    fireEvent.change(screen.getByLabelText("Sign-in code or link"), {
      target: { value: "ABCD-2345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Review request" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("invalid, expired");
    });

    fireEvent.click(screen.getByRole("button", { name: "Review request" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Too many attempts");
    });
  });
});
