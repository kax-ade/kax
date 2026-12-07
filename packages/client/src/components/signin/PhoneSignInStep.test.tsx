import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhoneLoginOutcome, PhoneLoginPollStatus, PhoneLoginSession } from "../../relay/phone-login.js";
import { PhoneSignInStep } from "./PhoneSignInStep.js";

afterEach(cleanup);

function makeSession(code = "ABCD2345"): PhoneLoginSession {
  return {
    deviceCode: `dev-${code}`,
    userCode: code,
    verificationUrl: `https://relay.test/device?user_code=${code}`,
    intervalMs: 5_000,
    expiresAtMs: Date.now() + 600_000,
    keys: { publicKey: "pub-key", secretKey: "sec-key" },
    keyFingerprint: "418-902",
  };
}

describe("PhoneSignInStep", () => {
  it("shows QR code, copyable verification URL, user code, and device fingerprint together", async () => {
    const startImpl = vi.fn(async () => makeSession());
    const pollImpl = vi.fn(
      () => new Promise<PhoneLoginOutcome>(() => undefined),
    );

    render(
      <PhoneSignInStep
        relayUrl="https://relay.test"
        deviceKind="desktop"
        onAuthenticated={vi.fn()}
        onBack={vi.fn()}
        startImpl={startImpl}
        pollImpl={pollImpl}
      />,
    );

    await screen.findByTestId("phone-signin-qr");
    expect(screen.getByTestId("phone-signin-code").textContent).toBe("ABCD-2345");
    expect(screen.getByTestId("phone-signin-url").textContent).toBe(
      "https://relay.test/device?user_code=ABCD2345",
    );
    expect(screen.getByTestId("phone-signin-fingerprint").textContent).toBe("418-902");
    expect(screen.getByTestId("phone-signin-waiting").textContent).toContain("Waiting for approval");
  });

  it("distinguishes rate-limited polling from waiting for approval", async () => {
    let emitStatus: ((status: PhoneLoginPollStatus) => void) | undefined;
    const startImpl = vi.fn(async () => makeSession());
    const pollImpl = vi.fn(
      (_session: PhoneLoginSession, options: { onStatus?: (s: PhoneLoginPollStatus) => void }) => {
        emitStatus = options.onStatus;
        return new Promise<PhoneLoginOutcome>(() => undefined);
      },
    );

    render(
      <PhoneSignInStep
        relayUrl="https://relay.test"
        deviceKind="desktop"
        onAuthenticated={vi.fn()}
        onBack={vi.fn()}
        startImpl={startImpl}
        pollImpl={pollImpl}
      />,
    );

    await screen.findByTestId("phone-signin-waiting");
    act(() => {
      emitStatus?.({ kind: "rate-limited", retryAfterSec: 15 });
    });

    const banner = await screen.findByTestId("phone-signin-rate-limited");
    expect(banner.textContent).toContain("rate-limited");
    expect(banner.textContent).toContain("15s");
    expect(screen.queryByTestId("phone-signin-waiting")).toBeNull();
  });

  it("never restarts silently on expiry and requests a new code only when asked", async () => {
    let calls = 0;
    const startImpl = vi.fn(async () => {
      calls += 1;
      return makeSession(calls === 1 ? "FIRST123" : "SECND456");
    });
    const pollImpl = vi.fn(async () => {
      if (calls === 1) return { kind: "expired" as const };
      return new Promise<PhoneLoginOutcome>(() => undefined);
    });

    render(
      <PhoneSignInStep
        relayUrl="https://relay.test"
        deviceKind="desktop"
        onAuthenticated={vi.fn()}
        onBack={vi.fn()}
        startImpl={startImpl}
        pollImpl={pollImpl}
      />,
    );

    await screen.findByTestId("phone-signin-expired");
    expect(startImpl).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Get a new code" }));

    await waitFor(() => {
      expect(screen.getByTestId("phone-signin-code").textContent).toBe("SECN-D456");
    });
    expect(startImpl).toHaveBeenCalledTimes(2);
  });

  it("renders denied as a terminal state with a reason", async () => {
    const onAuthenticated = vi.fn();
    render(
      <PhoneSignInStep
        relayUrl="https://relay.test"
        deviceKind="desktop"
        onAuthenticated={onAuthenticated}
        onBack={vi.fn()}
        startImpl={vi.fn(async () => makeSession())}
        pollImpl={vi.fn(async () => ({ kind: "denied" as const }))}
      />,
    );

    const denied = await screen.findByTestId("phone-signin-denied");
    expect(denied.textContent).toContain("denied");
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it("calls onAuthenticated when approved", async () => {
    const session = makeSession();
    const onAuthenticated = vi.fn();
    const creds = {
      token: "tok",
      refreshToken: "rt",
      userId: "u-1",
      displayName: "u-1",
      keys: session.keys,
    };

    render(
      <PhoneSignInStep
        relayUrl="https://relay.test"
        deviceKind="desktop"
        onAuthenticated={onAuthenticated}
        onBack={vi.fn()}
        startImpl={vi.fn(async () => session)}
        pollImpl={vi.fn(async () => ({ kind: "approved" as const, credentials: creds }))}
      />,
    );

    await waitFor(() => {
      expect(onAuthenticated).toHaveBeenCalledWith(creds);
    });
  });
});
