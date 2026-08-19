import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { AccountSettings, type AccountSettingsProps } from "./AccountSettings.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { JoinedServer } from "../../store/context.js";

/**
 * What these own, and what they deliberately do not.
 *
 * The crypto -- that the new code opens the wrap and the old one stops working -- is proved in
 * `relay/recovery-rotation.test.ts`, which runs under node because argon2id and jsdom's `TextEncoder`
 * produce `Uint8Array`s from a realm tweetnacl refuses. What is left here is the part a screenshot
 * cannot check and the crypto test cannot see: that nothing is sent before the user consents, and
 * that a failed write never puts a code on screen.
 */
const noop = () => ({}) as unknown as Controller;

function server(over: Partial<JoinedServer> = {}): JoinedServer {
  return {
    serverId: "https://relay.test#u-1",
    relayUrl: "https://relay.test",
    userId: "u-1",
    publicKey: "pk",
    secretKey: "sk",
    displayName: "tester",
    usk: "usk-held",
    ...over,
  };
}

function renderSection(servers: JoinedServer[], injected: AccountSettingsProps = {}) {
  const store = createSessionStore();
  store.setState({ servers });
  render(
    <AppProvider value={{ store, controller: noop() }}>
      <AccountSettings {...injected} />
    </AppProvider>,
  );
}

/** The status probe, injected: see `Injected` in the component for why not via `fetchImpl`. */
/*
 * `recoveryPublicKey: null` on purpose in the shared helper: these cases are about the three-way row
 * state and the consent machine, not about key matching, and a placeholder like "rpk" is not a real
 * ed25519 public key -- so once the match check landed it would have pushed every one of them into
 * the mismatch row. Null is the relay saying nothing about which key, which the component treats as
 * "no check possible". The match itself has its own two tests, with real keypairs.
 */
function statusImpl(provisioned: boolean) {
  return vi.fn(async () => ({
    provisioned,
    recoveryPublicKey: null,
    devicesMissingWrap: [],
  }));
}

/** A probe that fails, for the unreachable-relay row. */
function failingStatus(detail: string) {
  return vi.fn(async () => {
    throw new Error(detail);
  });
}

describe("AccountSettings", () => {
  it("offers regeneration only when the account is provisioned and this device holds the key", async () => {
    renderSection([server()], { statusImpl: statusImpl(true) });
    expect(await screen.findByText("Recovery code: configured")).toBeDefined();
    expect(screen.getByRole("button", { name: "Regenerate recovery code" })).toBeDefined();
  });

  it("explains, without offering a button, when this device holds no key", async () => {
    renderSection([server({ usk: undefined, recoverySecretKey: undefined })], { statusImpl: statusImpl(true) });
    expect(await screen.findByText("Recovery code: configured, but not on this device")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
  });

  it("explains, without offering a button, when recovery was never set up", async () => {
    renderSection([server()], { statusImpl: statusImpl(false) });
    expect(await screen.findByText("Recovery code: never set up")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
  });

  it("offers no button when the key held here is not the account's, and says which it is", async () => {
    // Raised in review: this device holds *a* key, so the old two-way test called it rotatable, and
    // rotating would have replaced a working wrap with one sealed to the wrong secret.
    const account = generateSigningKeyPair();
    const somethingElse = generateSigningKeyPair();
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "NEVER-SHOWN" }));
    renderSection([server({ usk: somethingElse.secretKey })], {
      statusImpl: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: account.publicKey,
        devicesMissingWrap: [],
      })),
      rotateImpl,
    });

    expect(await screen.findByText("Recovery code: configured, with a different key")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
    expect(rotateImpl).not.toHaveBeenCalled();
  });

  it("offers the button when the key held here is the account's", async () => {
    const account = generateSigningKeyPair();
    renderSection([server({ usk: account.secretKey })], {
      statusImpl: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: account.publicKey,
        devicesMissingWrap: [],
      })),
    });

    expect(await screen.findByRole("button", { name: "Regenerate recovery code" })).toBeDefined();
  });

  it("says the status could not be checked rather than calling it un-provisioned", async () => {
    // The distinction matters: "never set up" beside an unreachable relay would invite someone to
    // provision a second key over a first one they still hold.
    renderSection([server()], { statusImpl: failingStatus("getting recovery status failed (503).") });
    expect(await screen.findByText("Recovery code: could not be checked")).toBeDefined();
    expect(screen.getByText(/503/)).toBeDefined();
    expect(screen.queryByText("Recovery code: never set up")).toBeNull();
    expect(screen.queryByRole("button", { name: "Regenerate recovery code" })).toBeNull();
  });

  it("sends nothing until the named consent button is pressed", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "AAAA-BBBB-CCCC-DDDD" }));
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));

    // The consent screen is up and the warning is on it. Nothing has been sent.
    expect(screen.getByText(/This does not help if your old code leaked/)).toBeDefined();
    expect(rotateImpl).not.toHaveBeenCalled();
    expect(screen.queryByText("AAAA-BBBB-CCCC-DDDD")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));
    await waitFor(() => expect(rotateImpl).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("AAAA-BBBB-CCCC-DDDD")).toBeDefined();
  });

  it("cancelling consent sends nothing and returns to the button", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "NEVER-SHOWN" }));
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(rotateImpl).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Regenerate recovery code" })).toBeDefined();
  });

  it("shows no code when the write fails, and says the old one still works", async () => {
    const rotateImpl = vi.fn(async () => {
      throw new Error("replacing the recovery code failed (503).");
    });
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));

    expect(await screen.findByText(/Your old code still works/)).toBeDefined();
    // The one thing that must never happen: a code written down for a wrap that never landed.
    expect(screen.queryByText(/^[A-Z0-9]{4}-/)).toBeNull();
  });

  it("reports an un-provisioned account from the write without claiming success", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "not-provisioned" as const }));
    renderSection([server()], { statusImpl: statusImpl(true), rotateImpl });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));

    expect(await screen.findByText(/no recovery key to replace/)).toBeDefined();
  });

  it("saves the shown code to a file with the code and the caveat in it", async () => {
    const rotateImpl = vi.fn(async () => ({ status: "rotated" as const, code: "QRST-7HJK-2WXY-4MNP" }));
    const saveImpl = vi.fn(async () => "saved" as const);
    renderSection([server()], {
      statusImpl: statusImpl(true),
      rotateImpl,
      saveImpl,
      now: new Date("2026-08-19T10:00:00Z"),
    });

    fireEvent.click(await screen.findByRole("button", { name: "Regenerate recovery code" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate a new code" }));
    fireEvent.click(await screen.findByLabelText("save recovery code to a file"));

    await waitFor(() => expect(saveImpl).toHaveBeenCalledTimes(1));
    const [contents, filename] = saveImpl.mock.calls[0] as unknown as [string, string];
    expect(contents).toContain("QRST-7HJK-2WXY-4MNP");
    expect(filename).toBe("cadre-recovery-code-relay.test-2026-08-19.txt");
    // Exact, not /saved/: that also matches the "I saved it" button and would pass without a status.
    expect(await screen.findByText("saved")).toBeDefined();
  });
});
