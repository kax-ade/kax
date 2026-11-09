import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { EnrolmentDeps } from "../relay/enrolment.js";
import { PlatformProvider } from "../platform/context.js";
import { tauriPlatform, webPlatform, type Platform } from "../platform/index.js";
import { SignInDialog } from "./SignInDialog.js";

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
    adoptPasswordWrap: vi.fn(async () => undefined),
    certifySelf: vi.fn(async () => undefined),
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

function renderDialog(props: Partial<Parameters<typeof SignInDialog>[0]> = {}, platform?: Platform) {
  const store = createSessionStore();
  const controller = { switchContext: vi.fn(async () => {}) } as unknown as Controller;
  const onSignedIn = vi.fn();
  const onPersist = vi.fn();
  render(
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller }}>
        <SignInDialog
          onClose={() => {}}
          onSignedIn={onSignedIn}
          onPersist={onPersist}
          fetchImpl={relayFetch()}
          enrolmentDeps={enrolmentDeps()}
          {...props}
        />
      </AppProvider>
    </PlatformProvider>,
  );
  return { onSignedIn, onPersist, store };
}

async function signIn(): Promise<void> {
  fireEvent.change(screen.getByLabelText("invite link or address"), { target: { value: "https://relay.test" } });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
  fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
  fireEvent.change(screen.getByLabelText("password"), { target: { value: "correct-horse" } });
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
}

/**
 * Which relay, and how little the common path has to say about it.
 *
 * The chooser these cases replace was two radios and a `Continue`, in front of everybody, with
 * the official relay preselected — a screen whose only content was a decision already made. So
 * the official relay is now the dialog's first screen and a relay of your own is one small line
 * at the foot of it, and what follows pins the parts of that which are easy to get wrong: no
 * chooser in front of the common case, no dead end when the official relay is down, no way to
 * be signing in to one relay behind a warning about another, and nothing at all offered once
 * enrolment has committed state on the relay.
 *
 * Every case passes `officialRelayUrl`, because `CADRE_OFFICIAL_RELAY_URL` is a Vite define and
 * vitest does not apply it: without the prop this suite would only ever exercise the
 * self-hosted build, which is exactly the path that is *not* changing.
 */
const OFFICIAL = "https://official.test";

it("carries the browser-approved key into enrollment and shows a passwordless recovery code", async () => {
 let approvedKey = "";
 const fetchImpl: typeof fetch = async (input, init) => {
  const path = new URL(String(input)).pathname;
  if (path === "/auth/device/start") approvedKey = JSON.parse(String(init?.body)).devicePublicKey;
  const bodies: Record<string, unknown> = {
   "/version": { product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" },
   "/auth/config": { emailVerificationRequired: false, localLoginEnabled: false, clerkEnabled: true },
   "/auth/challenge": { challengeId: "proof", nonce: Buffer.alloc(32, 7).toString("base64") },
   "/auth/device/start": { deviceCode: "device-secret", userCode: "ABCD1234", verificationUrl: OFFICIAL+"/device?user_code=ABCD1234", interval: 1, expiresAt: new Date(Date.now()+60000).toISOString() },
   "/auth/device/poll": { status: "ok", token: "tok", refreshToken: "rt", userId: "u1", deviceId: "d1" },
  };
  if (!(path in bodies)) throw new Error("unexpected request: "+path);
  return new Response(JSON.stringify(bodies[path]));
 };
 const deps = enrolmentDeps();
 const openExternal = vi.fn(async () => {});
 const { onPersist } = renderDialog({ officialRelayUrl: OFFICIAL, fetchImpl, enrolmentDeps: deps }, { ...webPlatform, openExternal });
 fireEvent.click(await screen.findByRole("button", { name: "Continue with AlayaLab account" }));
 await waitFor(() => expect(onPersist).toHaveBeenCalled(), { timeout: 3000 });
 expect(openExternal).toHaveBeenCalledWith(OFFICIAL+"/device?user_code=ABCD1234");
 expect(approvedKey).not.toBe("");
 expect(vi.mocked(deps.registerDevice).mock.calls[0]?.[2].publicKey).toBe(approvedKey);
 expect(onPersist.mock.calls[0]?.[0].publicKey).toBe(approvedKey);
 expect(screen.getByText("ABCD-EFGH-JKLM-NPQR")).toBeTruthy();
 expect(deps.adoptPasswordWrap).not.toHaveBeenCalled();
});

describe("SignInDialog relay choice", () => {
  it("opens on the official relay's own sign-in, with no chooser in front of it", async () => {
    renderDialog({ officialRelayUrl: OFFICIAL });

    // The password form, reached without a click: the probe runs on mount.
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
    expect(screen.queryByLabelText("invite link or address")).toBeNull();
  });

  it("goes straight to the password form for a relay it was handed", async () => {
    // `RelayAuthRequired` passes a relay already in the store. Asking for a `Continue` click on
    // an address the user never typed was the old behaviour, and there was nothing to decide.
    renderDialog({ initialRelayUrl: "https://known.test", officialRelayUrl: OFFICIAL });

    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
    expect(screen.queryByLabelText("invite link or address")).toBeNull();
    // Not the official relay, so the footer offers that rather than offering a custom one twice.
    expect(screen.getByRole("button", { name: "Sign in with the official relay" })).toBeDefined();
  });

  it("leads to an address box and back again", async () => {
    renderDialog({ officialRelayUrl: OFFICIAL });
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Use a custom relay" }));
    expect(screen.getByLabelText("invite link or address")).toBeDefined();

    // The way back, which is the half a one-way link would have missed: someone who followed the
    // line by accident has to be able to undo it without closing the dialog.
    fireEvent.click(screen.getByRole("button", { name: "Sign in with the official relay" }));
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
  });

  it("still offers the official relay from a custom relay's password form", async () => {
    renderDialog({ officialRelayUrl: OFFICIAL });
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Use a custom relay" }));

    fireEvent.change(screen.getByLabelText("invite link or address"), {
      target: { value: "https://relay.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
    expect(screen.getByRole("button", { name: "Sign in with the official relay" })).toBeDefined();
  });

  /*
   * The rule the old radio group held: consent is about the address on screen.
   *
   * It used to be possible to raise the cleartext warning for `http://relay.test` and then select
   * the official radio, leaving a live "Continue anyway" for a host the form no longer showed.
   * The radios are gone, so the same mistake now has to be impossible through the footer.
   */
  it("cannot leave a cleartext warning standing over a different relay", async () => {
    const cleartext = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return {
        ok: url.pathname === "/version",
        status: url.pathname === "/version" ? 200 : 404,
        url: url.toString(),
        json: async () => ({ product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" }),
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    renderDialog({ officialRelayUrl: OFFICIAL, fetchImpl: cleartext });
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Use a custom relay" }));
    fireEvent.change(screen.getByLabelText("invite link or address"), {
      target: { value: "http://relay.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("This connection is not encrypted");

    fireEvent.click(screen.getByRole("button", { name: "Sign in with the official relay" }));

    expect(screen.queryByRole("button", { name: "Continue anyway" })).toBeNull();
    expect(screen.queryByText("This connection is not encrypted")).toBeNull();
  });

  /*
   * A probe that answers after the user has moved on, which a review found and which nothing
   * here would have caught.
   *
   * `onResolved` is this component's `setStep`, and it outlives the screen that called it -- so
   * the official probe landing late replaces the address box the user is typing in with the
   * official relay's password form. The other direction is the one that matters more: an
   * in-flight cleartext consent would reinstate a relay they had just navigated away from.
   */
  it("ignores a probe that lands after the footer changed relay", async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slowOfficial = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.host === "official.test") await held;
      return {
        ok: url.pathname === "/version",
        status: url.pathname === "/version" ? 200 : 404,
        url: url.toString(),
        json: async () => ({ product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" }),
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    renderDialog({ officialRelayUrl: OFFICIAL, fetchImpl: slowOfficial });

    // Still contacting the official relay: the footer is on screen from the first frame.
    fireEvent.click(await screen.findByRole("button", { name: "Use a custom relay" }));
    expect(screen.getByLabelText("invite link or address")).toBeDefined();

    release();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Still the box. Without the unmount disown this is the official relay's password form.
    expect(screen.getByLabelText("invite link or address")).toBeDefined();
    expect(screen.queryByLabelText("email")).toBeNull();
  });

  it("offers nothing at all from the box in a build with no official relay", async () => {
    // Every self-hosted fork, and every release until a distribution sets the variable. There is
    // no official screen, so the address box is the front door rather than a detour from it --
    // and a footer line here would be a link to `""`.
    renderDialog({ officialRelayUrl: "" });

    expect(screen.getByLabelText("invite link or address")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Sign in with the official relay" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Use a custom relay" })).toBeNull();
  });

  /*
   * The one state the footer's `!official` suppression used to strand, found by review.
   *
   * A self-hosted build re-authenticating a persisted relay that has stopped answering opens on
   * the probe, whose only control is "Try again" -- and with no official relay there was no line
   * either, so there was no way to reach the box and *correct the address*. The dialog had to be
   * closed and the entry point found again.
   */
  it("still offers the box when a handed-in relay dies and there is no official relay", async () => {
    const dead = (async (input: RequestInfo | URL) => {
      throw new Error(`nothing is listening on ${String(input)}`);
    }) as unknown as typeof fetch;
    renderDialog({ officialRelayUrl: "", initialRelayUrl: "https://old.test", fetchImpl: dead });

    await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(screen.getByRole("button", { name: "Use a custom relay" }));

    // And the address comes with it: a way out that emptied the box would be a way to lose the
    // address rather than a way to fix it.
    expect(screen.getByLabelText<HTMLInputElement>("invite link or address").value).toBe(
      "https://old.test",
    );
  });

  /*
   * Which relay counts as "the official one", by origin rather than by host.
   *
   * Comparing hosts made `http://official.test` and `https://official.test` the same relay, so a
   * user who typed the official host over cleartext and clicked through the warning was told
   * they were already on the official relay -- and offered no way back to the encrypted one. The
   * difference between those two origins is the entire subject of the warning they dismissed.
   */
  it("does not mistake a cleartext lookalike for the official relay", async () => {
    const anything = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      return {
        ok: url.pathname === "/version",
        status: url.pathname === "/version" ? 200 : 404,
        url: url.toString(),
        json: async () => ({ product: "cadre", apiVersion: "0.1.0", minClientVersion: "0.1.0" }),
        text: async () => "{}",
      } as unknown as Response;
    }) as unknown as typeof fetch;
    renderDialog({ officialRelayUrl: OFFICIAL, fetchImpl: anything });
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "Use a custom relay" }));
    fireEvent.change(screen.getByLabelText("invite link or address"), {
      target: { value: "http://official.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue anyway" }));

    await waitFor(() => expect(screen.getByText("Signing in to official.test")).toBeDefined());
    // The way back to https, still offered.
    expect(screen.getByRole("button", { name: "Sign in with the official relay" })).toBeDefined();
  });

  /*
   * "Start again" after a failed enrolment, and which relay it starts again *at*.
   *
   * The button predates this change, when the only screen to go back to was the chooser. Sending
   * the user to the front door now would send somebody who chose their own relay to the official
   * one, discarding the one decision they had made -- and doing it under a button that says
   * nothing about changing relay.
   */
  it("starts again at the relay that failed, not at the official one", async () => {
    // Enrolment, not login: a rejected password is CredentialsStep's own message, and the step
    // this button lives on is only reached once the relay has been talked to successfully.
    renderDialog({
      officialRelayUrl: OFFICIAL,
      enrolmentDeps: enrolmentDeps({
        registerDevice: vi.fn(async () => {
          throw new Error("the relay would not register this device");
        }),
      }),
    });
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Use a custom relay" }));
    fireEvent.change(screen.getByLabelText("invite link or address"), {
      target: { value: "https://mine.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
    fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("password"), { target: { value: "correct-horse" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    fireEvent.click(await screen.findByRole("button", { name: "Start again" }));

    // Back on `mine.test`: the footer offers the official relay, which it would not do if this had
    // landed there, and the form names the host it is signing in to.
    await waitFor(() => expect(screen.getByText("Signing in to mine.test")).toBeDefined());
    expect(screen.getByRole("button", { name: "Sign in with the official relay" })).toBeDefined();
  });

  it("withdraws the line once enrolment has started", async () => {
    /*
     * From `enrolling` on, the relay holds a registered device and, on a first sign-in, a
     * provisioned recovery. Offering a different relay under that would be offering to abandon
     * material only this machine has.
     *
     * Held *inside* enrolment rather than asserted after it, which is a review's correction: the
     * first version waited for the recovery code and then looked, so it would have passed with
     * the line visible throughout the enrolling state and gone only at `show-code`. That state is
     * a network round trip long, which is exactly long enough to click something.
     */
    let release: (() => void) | undefined;
    const { onSignedIn } = renderDialog({
      officialRelayUrl: OFFICIAL,
      enrolmentDeps: enrolmentDeps({
        registerDevice: vi.fn(async () => {
          await new Promise<void>((resolve) => { release = resolve; });
          return { deviceId: "d1", publicKey: KEYS.publicKey };
        }),
      }),
    });
    await waitFor(() => expect(screen.getByLabelText("email")).toBeDefined());
    fireEvent.change(screen.getByLabelText("email"), { target: { value: "ada@example.com" } });
    fireEvent.change(screen.getByLabelText("password"), { target: { value: "correct-horse" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    // Mid-enrolment, with the device registration still in flight.
    await screen.findByText("Setting up this device...");
    expect(screen.queryByRole("button", { name: "Use a custom relay" })).toBeNull();

    release?.();
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Use a custom relay" })).toBeNull();
  });
});

describe("SignInDialog", () => {
  /*
   * Each case starts with no joined servers. A server an earlier case persisted is a root this device
   * "already holds", and enrolment refuses to mint over one (#882), so without this the cases would
   * depend on their order.
   */
  beforeEach(() => localStorage.clear());

  it("finishes a first sign-in without showing a recovery code, keeping the root", async () => {
    /*
     * #980: the root is still provisioned and persisted -- certificates and archive wraps need it
     * -- but there is no "save your recovery code" screen. The server is persisted before the
     * sign-in completes, for the reason the persist ordering has always had.
     */
    const { onPersist, onSignedIn } = renderDialog();

    await signIn();

    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(onPersist.mock.calls[0][0]).toMatchObject({ usk: "USK", recoverySecretKey: "RSK" });
    // Persisted *before* the sign-in completes, so a dismissed dialog cannot lose the root.
    expect(onPersist.mock.invocationCallOrder[0]).toBeLessThan(onSignedIn.mock.invocationCallOrder[0]!);
    expect(screen.queryByText("ABCD-EFGH-JKLM-NPQR")).toBeNull();
    expect(screen.queryByText("Save your recovery code")).toBeNull();
  });

  it.each([
    { name: "the browser build", platform: webPlatform, kind: "web" },
    { name: "the desktop app", platform: tauriPlatform, kind: "desktop" },
  ] as const)("registers $name as a $kind device", async ({ platform, kind }) => {
    // The device list shows `name || kind`, so a browser tab registered as "desktop" reads as a
    // second desktop the user does not recognise. The kind comes from the page's platform.
    const deps = enrolmentDeps();
    const { onSignedIn } = renderDialog({ officialRelayUrl: "", enrolmentDeps: deps }, platform);

    await signIn();

    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
    expect(deps.registerDevice).toHaveBeenCalledWith(
      "https://relay.test", "tok", expect.anything(), expect.anything(), kind,
    );
  });

  it("shows the recovery code when the password could not be made to unlock the root", async () => {
    const { onPersist, onSignedIn } = renderDialog({
      enrolmentDeps: enrolmentDeps({
        adoptPasswordWrap: vi.fn(async () => { throw new Error("no root-wrap route"); }),
      }),
    });
    await signIn();
    await waitFor(() => expect(screen.getByText("ABCD-EFGH-JKLM-NPQR")).toBeDefined());
    expect(onPersist).toHaveBeenCalledTimes(1);
    expect(onSignedIn).not.toHaveBeenCalled();
  });

  it("hands the enrolment chain the key material this device already holds", async () => {
    /*
     * Without this the "already provisioned, and this device has the USK" branch is unreachable
     * in production: re-authenticating an server whose token merely expired would demand the
     * recovery code from someone who has lost nothing, and "Continue without recovery" would
     * then persist an server with the USK dropped.
     */
    /*
     * A **real** keypair, not the string "USK". `enrolDevice` discards a carried-over root that
     * does not match the account's `recoveryPublicKey`, so a placeholder describes a state
     * production cannot reach -- and this test would then exercise the dead-end branch while
     * claiming to cover the holding-a-root one.
     */
    const account = generateSigningKeyPair();
    const deps = enrolmentDeps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: account.publicKey,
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
      usk: account.secretKey,
      recoverySecretKey: account.secretKey,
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
    expect(onSignedIn.mock.calls[0][0]).toMatchObject({
      usk: account.secretKey,
      recoverySecretKey: account.secretKey,
    });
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
    const onSignedIn = vi.fn();
    render(
      <React.StrictMode>
        <AppProvider value={{ store, controller }}>
          <SignInDialog
            onClose={() => {}}
            onSignedIn={onSignedIn}
            onPersist={vi.fn()}
            fetchImpl={relayFetch()}
            enrolmentDeps={deps}
          />
        </AppProvider>
      </React.StrictMode>,
    );

    await signIn();

    await waitFor(() => expect(deps.registerDevice).toHaveBeenCalled());
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled());
  });
});
