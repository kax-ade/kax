import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { EnrolmentDeps } from "../relay/enrolment.js";
import { SignInDialog } from "./SignInDialog.js";

/**
 * These cover the two orderings that are the difference between a working account and a
 * locked-out one. Both were wrong in the first version of this component and neither was
 * caught by a screenshot, because both look identical on screen.
 */

const KEYS = { publicKey: "dev-pub", secretKey: "dev-sec" };

function enrolmentDeps(overrides: Partial<EnrolmentDeps> = {}): EnrolmentDeps {
  return {
    registerDevice: vi.fn(async () => ({ deviceId: "d1", publicKey: KEYS.publicKey })),
    getRecoveryStatus: vi.fn(async () => ({ provisioned: false, recoveryPublicKey: "", devicesMissingWrap: [] })),
    buildProvisioning: vi.fn(async () => ({
      usk: "USK",
      recoverySecretKey: "RSK",
      recoveryPublicKey: "RPK",
      recoveryCode: "ABCD-EFGH-JKLM-NPQR",
      recoveryCodeWrap: { wrap: "code" },
      deviceWrap: { wrap: "device" },
    })),
    provisionRecovery: vi.fn(async () => undefined),
    fetchDevices: vi.fn(async () => []),
    sealUskForDevice: vi.fn(() => ({ wrap: "sealed" })),
    postRecoveryWrap: vi.fn(async () => undefined),
    ...overrides,
  } as EnrolmentDeps;
}

/** A fetch that answers the probe and the credential routes. */
function relayFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    const bodies: Record<string, unknown> = {
      "/version": { product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" },
      "/auth/login": { token: "tok", refreshToken: "rt", userId: "u1", displayName: "Ada" },
    };
    return {
      ok: path in bodies,
      status: path in bodies ? 200 : 404,
      url: String(input),
      json: async () => bodies[path],
      text: async () => "{}",
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

function renderDialog(props: Partial<Parameters<typeof SignInDialog>[0]> = {}) {
  const store = createSessionStore();
  const controller = { switchContext: vi.fn(async () => {}) } as unknown as Controller;
  const onSignedIn = vi.fn();
  const onPersist = vi.fn();
  render(
    <AppProvider value={{ store, controller }}>
      <SignInDialog
        onClose={() => {}}
        onSignedIn={onSignedIn}
        onPersist={onPersist}
        fetchImpl={relayFetch()}
        enrolmentDeps={enrolmentDeps()}
        {...props}
      />
    </AppProvider>,
  );
  return { onSignedIn, onPersist, store };
}

async function signIn(): Promise<void> {
  const { fireEvent } = await import("@testing-library/react");
  fireEvent.change(screen.getByLabelText("relay url"), { target: { value: "https://relay.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
  fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
  fireEvent.change(screen.getByLabelText("password"), { target: { value: "correct-horse" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("SignInDialog", () => {
  it("saves the account before showing the one-time recovery code", async () => {
    /*
     * The relay has already committed the provisioning by the time this screen appears. If the
     * account is only written down after "I saved it", closing the dialog here loses the device
     * key and the USK while the server still believes recovery is set up -- so the next sign-in
     * asks for a code that was never recorded. A dismissed dialog must not be able to do that.
     */
    const { onPersist, onSignedIn } = renderDialog();

    await signIn();

    await waitFor(() => expect(screen.getByText("ABCD-EFGH-JKLM-NPQR")).toBeDefined());
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(onPersist.mock.calls[0][0]).toMatchObject({ usk: "USK", recoverySecretKey: "RSK" });
    // Not yet finished: the code is still on screen and unacknowledged.
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("hands the enrolment chain the key material this device already holds", async () => {
    /*
     * Without this the "already provisioned, and this device has the USK" branch is unreachable
     * in production: re-authenticating an account whose token merely expired would demand the
     * recovery code from someone who has lost nothing, and "Continue without recovery" would
     * then persist an account with the USK dropped.
     */
    const deps = enrolmentDeps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: "RPK",
        devicesMissingWrap: [],
      })),
    });
    const store = createSessionStore();
    store.getState().addRelayAccount({
      relayUrl: "https://relay.test",
      userId: "u1",
      publicKey: "old-pub",
      secretKey: "old-sec",
      displayName: "Ada",
      usk: "USK",
      recoverySecretKey: "RSK",
    });
    const controller = { switchContext: vi.fn(async () => {}) } as unknown as Controller;
    const onSignedIn = vi.fn();
    render(
      <AppProvider value={{ store, controller }}>
        <SignInDialog
          onClose={() => {}}
          onSignedIn={onSignedIn}
          fetchImpl={relayFetch()}
          enrolmentDeps={deps}
        />
      </AppProvider>,
    );

    await signIn();

    // Straight through: no recovery-code prompt, because this device already has what it needs.
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(screen.queryByText(/Recover this device/i)).toBeNull();
    expect(onSignedIn.mock.calls[0][0]).toMatchObject({ usk: "USK", recoverySecretKey: "RSK" });
  });

  it("ignores a completion that lands after the dialog is dismissed", async () => {
    /*
     * The guard LoginDialog held, then AddWorkspaceDialog, and now this. Enrolment is four
     * awaits deep; any of them can resolve after the user has closed the window, and without
     * the check that still adds the account and switches context under someone who cancelled.
     */
    let release: (() => void) | undefined;
    const deps = enrolmentDeps({
      registerDevice: vi.fn(async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { deviceId: "d1", publicKey: KEYS.publicKey };
      }),
    });
    const store = createSessionStore();
    const controller = { switchContext: vi.fn(async () => {}) } as unknown as Controller;
    const onSignedIn = vi.fn();
    const onPersist = vi.fn();
    const view = render(
      <AppProvider value={{ store, controller }}>
        <SignInDialog
          onClose={() => {}}
          onSignedIn={onSignedIn}
          onPersist={onPersist}
          fetchImpl={relayFetch()}
          enrolmentDeps={deps}
        />
      </AppProvider>,
    );

    await signIn();
    await waitFor(() => expect(release).toBeDefined());

    // The user gives up and closes it, while device registration is still in flight.
    view.unmount();
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onPersist).not.toHaveBeenCalled();
    expect(onSignedIn).not.toHaveBeenCalled();
  });
});
