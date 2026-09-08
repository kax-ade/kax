import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { AwaitApproval } from "./AwaitApproval.js";
import { deviceSas } from "../../crypto/device-sas.js";
import type { JoinedServer } from "../../store/context.js";

/**
 * The joiner's side. Two properties, both invisible to a screenshot.
 *
 * The code has to be the fingerprint of **this device's own** public key, because the user compares
 * it against what the approver's screen computed from the key it is about to seal to. Any other
 * string -- a constant, the account id, the other machine's key -- renders identically and makes the
 * comparison prove nothing.
 *
 * And the poll has to keep going after an empty answer, then complete on the first non-empty one.
 * Stopping after the first look is the failure with no symptom: the screen sits there saying
 * "waiting" while nothing is being waited on, which is indistinguishable from nobody approving.
 */
const SELF = generateSigningKeyPair();

function server(over: Partial<JoinedServer> = {}): JoinedServer {
  return {
    serverId: "https://relay.test#u-1",
    relayUrl: "https://relay.test",
    userId: "u-1",
    publicKey: SELF.publicKey,
    secretKey: SELF.secretKey,
    displayName: "tester",
    deviceId: "d-2",
    ...over,
  };
}

describe("AwaitApproval", () => {
  it("shows the code for this device's own key", () => {
    render(
      <AwaitApproval
        server={server()}
        onApproved={() => undefined}
        claimImpl={async () => null}
        pollMs={50}
      />,
    );

    expect(screen.getByTestId("await-approval-sas").textContent).toBe(
      deviceSas("u-1", SELF.publicKey),
    );
  });

  it("completes the moment an approval is found", async () => {
    const onApproved = vi.fn();
    const unlocked = { ...server(), usk: "opened" } as JoinedServer;

    render(
      <AwaitApproval
        server={server()}
        onApproved={onApproved}
        claimImpl={async () => unlocked}
        pollMs={50}
      />,
    );

    await waitFor(() => expect(onApproved).toHaveBeenCalledWith(unlocked));
  });

  it("keeps looking after an empty answer", async () => {
    const claimImpl = vi.fn(async () => null);

    render(
      <AwaitApproval
        server={server()}
        onApproved={() => undefined}
        claimImpl={claimImpl}
        pollMs={10}
      />,
    );

    // More than one look, which is the whole property: a single call would satisfy "it polled" while
    // leaving the screen permanently stuck on the first empty answer.
    await waitFor(() => expect(claimImpl.mock.calls.length).toBeGreaterThan(1));
  });

  /*
   * A failed look is reported and the poll continues. A relay blip or a token that has just expired
   * must not turn this screen into a permanent wait for something it stopped checking.
   */
  it("reports a failed look and carries on", async () => {
    let calls = 0;
    const claimImpl = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("relay unreachable");
      return null;
    });

    render(
      <AwaitApproval
        server={server()}
        onApproved={() => undefined}
        claimImpl={claimImpl}
        pollMs={10}
      />,
    );

    expect(await screen.findByText("relay unreachable")).toBeTruthy();
    await waitFor(() => expect(calls).toBeGreaterThan(1));
  });

  // Nothing may fire after the screen is gone: a poll that outlived its tree would complete a
  // sign-in into a dialog the user has closed.
  it("stops looking once unmounted", async () => {
    const claimImpl = vi.fn(async () => null);
    const { unmount } = render(
      <AwaitApproval
        server={server()}
        onApproved={() => undefined}
        claimImpl={claimImpl}
        pollMs={10}
      />,
    );

    await waitFor(() => expect(claimImpl).toHaveBeenCalled());
    unmount();
    const seen = claimImpl.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(claimImpl.mock.calls.length).toBe(seen);
  });
});
