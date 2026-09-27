import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { generateSigningKeyPair } from "@cadre/crypto";
import { DeviceApprovals, type DeviceApprovalsProps } from "./DeviceApprovals.js";
import { deviceSas } from "../../crypto/device-sas.js";
import type { DeviceInfoResponse } from "../../relay/recovery.js";
import type { JoinedServer } from "../../store/context.js";

/**
 * What this owns: **which devices are offered, and what is sealed when one is approved.**
 *
 * The crypto is proved elsewhere -- `relay/enrolment.test.ts` under node covers `approveDevice`
 * refusing a device when this machine holds the wrong root, because argon2id and tweetnacl need a
 * realm jsdom does not give them. What is left here is the part a screenshot cannot check: that a
 * revoked device is not offered, that this machine is not offered to itself, and that the code on
 * screen is the fingerprint of the key that would actually be sealed to.
 *
 * That last one is the whole security property of the surface. A screen that showed *a* code beside
 * *a* device would pass a screenshot review and defeat the mechanism entirely, because the user
 * would be comparing digits that are not about the key being approved.
 */
const ACCOUNT = generateSigningKeyPair();

function server(over: Partial<JoinedServer> = {}): JoinedServer {
  return {
    serverId: "https://relay.test#u-1",
    relayUrl: "https://relay.test",
    userId: "u-1",
    publicKey: "self-pub",
    secretKey: "self-sec",
    displayName: "tester",
    deviceId: "d-self",
    usk: ACCOUNT.secretKey,
    recoverySecretKey: ACCOUNT.secretKey,
    recoveryPublicKey: ACCOUNT.publicKey,
    ...over,
  };
}

/** A real base64 key, because `deviceSas` decodes it. */
const JOINER = generateSigningKeyPair().publicKey;
const OTHER = generateSigningKeyPair().publicKey;

function device(over: Partial<DeviceInfoResponse> = {}): DeviceInfoResponse {
  return { deviceId: "d-2", publicKey: JOINER, name: "Laptop", revokedAt: null, ...over };
}

function renderPanel(over: Partial<DeviceApprovalsProps> = {}) {
  // Typed against the real signature, not `async () => undefined`: an inferred zero-arity mock
  // makes `mock.calls[0][1]` a tuple index error, and the argument is the thing worth asserting.
  const approveImpl = vi.fn<
    Parameters<NonNullable<DeviceApprovalsProps["approveImpl"]>>,
    Promise<void>
  >(async () => undefined);
  const listImpl = vi.fn(async () => [device()]);
  const props: DeviceApprovalsProps = {
    server: server(),
    token: "tok",
    devicesMissingWrap: ["d-2"],
    selfDeviceId: "d-self",
    listImpl: listImpl as unknown as DeviceApprovalsProps["listImpl"],
    approveImpl: approveImpl as unknown as DeviceApprovalsProps["approveImpl"],
    ...over,
  };
  return { ...render(<DeviceApprovals {...props} />), approveImpl, listImpl, props };
}

describe("DeviceApprovals", () => {
  it("shows the code derived from the key it would seal to", async () => {
    renderPanel();

    // Asserted against `deviceSas` of the *listed device's* key, not merely against "some digits":
    // a panel that showed this machine's own code, or a constant, is the failure that would still
    // look right in a screenshot while making the comparison meaningless.
    expect(await screen.findByText(deviceSas("u-1", JOINER))).toBeTruthy();
  });

  it("seals to the device the user pressed approve on", async () => {
    const { approveImpl } = renderPanel({
      listImpl: (async () => [
        device({ deviceId: "d-2", publicKey: JOINER }),
        device({ deviceId: "d-3", publicKey: OTHER, name: "Desktop" }),
      ]) as unknown as DeviceApprovalsProps["listImpl"],
      devicesMissingWrap: ["d-3"],
    });

    fireEvent.click(await screen.findByLabelText("Approve this machine"));

    await waitFor(() => expect(approveImpl).toHaveBeenCalled());
    expect(approveImpl.mock.calls[0]?.[1]).toMatchObject({ deviceId: "d-3", publicKey: OTHER });
  });

  /*
   * A revoked device must not be offered. It is still in the relay's listing -- `listDevices`
   * deliberately does not filter, so the two screens agree about what exists -- and approving one
   * would seal the account root to a key whose access was withdrawn on purpose.
   */
  it("does not offer a revoked device", async () => {
    renderPanel({
      listImpl: (async () => [
        device({ revokedAt: "2026-09-01T00:00:00.000Z" }),
      ]) as unknown as DeviceApprovalsProps["listImpl"],
    });

    expect(await screen.findByText(/None\./)).toBeTruthy();
    expect(screen.queryByLabelText("Approve this machine")).toBeNull();
  });

  // This row only renders because this device holds the root, so it cannot be missing a wrap for a
  // reason worth acting on -- and offering it would invite approving the machine already in use.
  it("does not offer this machine to itself", async () => {
    renderPanel({
      listImpl: (async () => [
        device({ deviceId: "d-self", publicKey: JOINER }),
      ]) as unknown as DeviceApprovalsProps["listImpl"],
      devicesMissingWrap: ["d-self"],
    });

    expect(await screen.findByText(/None\./)).toBeTruthy();
  });

  // A device the relay lists but does not report as missing a wrap already has one. Offering it
  // would be a second seal of the same key, which is noise at best.
  it("offers only devices the relay says hold no wrap", async () => {
    renderPanel({ devicesMissingWrap: [] });

    expect(await screen.findByText(/None\./)).toBeTruthy();
  });

  /*
   * A failed approval leaves the row where it was. Hiding it on failure would tell the user a
   * machine had been let in that in fact cannot decrypt anything -- the half-state that is hardest
   * to debug, because the joiner's screen says "waiting" forever with no explanation.
   */
  it("keeps the device listed when the approval fails", async () => {
    renderPanel({
      approveImpl: (async () => {
        throw new Error("relay said no");
      }) as unknown as DeviceApprovalsProps["approveImpl"],
    });

    fireEvent.click(await screen.findByLabelText("Approve this machine"));

    expect(await screen.findByText("relay said no")).toBeTruthy();
    expect(screen.getByLabelText("Approve this machine")).toBeTruthy();
  });

  it("says nothing can be listed when this membership is not signed in", () => {
    const { listImpl } = renderPanel({ token: undefined });

    expect(screen.getByText(/Sign in on this server/)).toBeTruthy();
    expect(listImpl).not.toHaveBeenCalled();
  });
});
