import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { EnrolmentDeps } from "../relay/enrolment.js";
import { SignInDialog } from "./SignInDialog.js";
import type { Credentials } from "./signin/CredentialsStep.js";

/**
 * These cover the two orderings that are the difference between a working server and a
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
  fireEvent.change(screen.getByLabelText("invite link or address"), { target: { value: "https://relay.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
  fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
  fireEvent.change(screen.getByLabelText("password"), { target: { value: "correct-horse" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

describe("SignInDialog", () => {
  it("saves the server before showing the one-time recovery code", async () => {
    /*
     * The relay has already committed the provisioning by the time this screen appears. If the
     * server is only written down after "I saved it", closing the dialog here loses the device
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
     * in production: re-authenticating an server whose token merely expired would demand the
     * recovery code from someone who has lost nothing, and "Continue without recovery" would
     * then persist an server with the USK dropped.
     */
    const deps = enrolmentDeps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: "RPK",
        devicesMissingWrap: [],
      })),
    });
    const store = createSessionStore();
    store.getState().addServer({
      serverId: "https://relay.test#u1",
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

  it("saves the material but does not sign in when the dialog is dismissed mid-enrolment", async () => {
    /*
     * Both halves matter, and an earlier version of this test asserted the wrong one.
     *
     * It checked that *nothing* happened after dismissal, which enforced the very lockout the
     * persist-ordering fix was for: by the time enrolDevice returns, the relay has registered
     * the device and committed recovery provisioning, so discarding the result locally leaves
     * the server holding material this machine no longer has.
     *
     * So the rule is split. Writing it down is unconditional -- it only records what the
     * server already did. Selecting the relay and completing the sign-in is what the user
     * cancelled, and that is what the guard suppresses.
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
    await waitFor(() => expect(onPersist).toHaveBeenCalledTimes(1));

    expect(onPersist.mock.calls[0][0]).toMatchObject({ usk: "USK", recoverySecretKey: "RSK" });
    // Saved, not signed in.
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("does not start enrolment at all once the dialog is gone", async () => {
    // Suppressing the *result* is not enough on its own: enrolment registers a device and
    // provisions recovery on the server, and doing that for a sign-in the user cancelled is
    // how the server ends up holding material no client has. So the login response landing
    // late must not start the chain either.
    let releaseLogin: (() => void) | undefined;
    const hangingLogin = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/auth/login") {
        await new Promise<void>((resolve) => { releaseLogin = resolve; });
      }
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

    const deps = enrolmentDeps();
    const store = createSessionStore();
    const controller = { switchContext: vi.fn(async () => {}) } as unknown as Controller;
    const view = render(
      <AppProvider value={{ store, controller }}>
        <SignInDialog
          onClose={() => {}}
          onSignedIn={vi.fn()}
          onPersist={vi.fn()}
          fetchImpl={hangingLogin}
          enrolmentDeps={deps}
        />
      </AppProvider>,
    );

    await signIn();
    await waitFor(() => expect(releaseLogin).toBeDefined());

    // Closed while the password is still in flight; the relay answers afterwards.
    view.unmount();
    releaseLogin?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(deps.registerDevice).not.toHaveBeenCalled();
  });

  it("still enrols after StrictMode has rehearsed the unmount", async () => {
    /*
     * Every other case in this file renders bare, and that is why the guard above shipped
     * inverted: StrictMode mounts twice in development -- effect, cleanup, effect -- so its
     * rehearsal ran the cleanup that clears `live` and nothing ever set it back. `useRef(true)`
     * is not the same as "true on mount"; the ref outlives the replay, which is the point of it
     * and also the trap.
     *
     * Failing, this looks like nothing at all: login succeeds and `enrol` returns at its first
     * line, before the "Setting up this device..." step, so the form sits there spinning with
     * no error and no server. That is exactly how it reached a user -- `POST /auth/login`
     * answered 200 and no `POST /auth/devices` ever followed. So the assertion is that the
     * chain *starts*, not that some message appears.
     */
    const deps = enrolmentDeps();
    const store = createSessionStore();
    const controller = { switchContext: vi.fn(async () => {}) } as unknown as Controller;
    render(
      <React.StrictMode>
        <AppProvider value={{ store, controller }}>
          <SignInDialog
            onClose={() => {}}
            onSignedIn={vi.fn()}
            onPersist={vi.fn()}
            fetchImpl={relayFetch()}
            enrolmentDeps={deps}
          />
        </AppProvider>
      </React.StrictMode>,
    );

    await signIn();

    await waitFor(() => expect(deps.registerDevice).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText("ABCD-EFGH-JKLM-NPQR")).toBeDefined());
  });
});
