import { describe, expect, it, vi } from "vitest";
import { enrolDevice, type EnrolmentDeps } from "./enrolment.js";

/**
 * These tests exist for one reason, and it is worth stating plainly.
 *
 * Sign-in used to be a device flow, and the code that ran *after* the token arrived -- register
 * the device key, provision recovery, show the one-time recovery code, fill in missing wraps --
 * lived in the middle of `LoginPanel`. Replacing the device flow with a password form means
 * rewriting the part around that chain, and the easy mistake is to lose a step of it. Nothing
 * would look wrong: sign-in would work, sessions would open, and the account would simply have
 * no recovery material, which nobody discovers until they lose a device.
 *
 * So the chain is a module with its own tests, and each test names the step it is guarding.
 */

const KEYS = { publicKey: "dev-pub", secretKey: "dev-sec" };

function deps(overrides: Partial<EnrolmentDeps> = {}): EnrolmentDeps {
  return {
    registerDevice: vi.fn(async () => ({ deviceId: "d1", publicKey: KEYS.publicKey })),
    getRecoveryStatus: vi.fn(async () => ({
      provisioned: false,
      recoveryPublicKey: "",
      devicesMissingWrap: [] as string[],
    })),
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

const BASE = { relayUrl: "https://relay.example.com", token: "tok", userId: "u1", displayName: "Ada", keys: KEYS };

describe("enrolDevice", () => {
  it("registers this device's public key before anything else", async () => {
    // Without this the account has a token and no device, and every keypair-authenticated
    // route refuses it.
    const d = deps();
    const result = await enrolDevice(BASE, d);

    expect(d.registerDevice).toHaveBeenCalledWith("https://relay.example.com", "tok", "dev-pub", expect.anything());
    // "before anything else", asserted rather than implied: called-at-all passes just as well
    // when the recovery calls run first, and the order is the point -- recovery status for a
    // device the relay has not been told about yet reports the wrong thing.
    const registerOrder = (d.registerDevice as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const statusOrder = (d.getRecoveryStatus as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(registerOrder).toBeLessThan(statusOrder);
    expect(result.account.deviceId).toBe("d1");
    expect(result.account.publicKey).toBe("dev-pub");
    expect(result.account.secretKey).toBe("dev-sec");
  });

  it("provisions recovery on a first sign-in and hands back the one-time code", async () => {
    // The code is shown once and never recoverable. Dropping this step is the failure that
    // stays invisible until someone loses every device.
    const d = deps();
    const result = await enrolDevice(BASE, d);

    expect(d.buildProvisioning).toHaveBeenCalled();
    expect(d.provisionRecovery).toHaveBeenCalled();
    expect(result).toMatchObject({ kind: "show-recovery-code", recoveryCode: "ABCD-EFGH-JKLM-NPQR" });
    expect(result.account).toMatchObject({ usk: "USK", recoverySecretKey: "RSK", recoveryPublicKey: "RPK" });
  });

  it("does not re-provision an account that already has recovery", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: "RPK",
        devicesMissingWrap: [],
      })),
    });

    const result = await enrolDevice({ ...BASE, existing: { usk: "USK", recoverySecretKey: "RSK" } }, d);

    expect(d.buildProvisioning).not.toHaveBeenCalled();
    expect(result.kind).toBe("complete");
  });

  it("asks for the recovery code when this device has no key material", async () => {
    // A second machine on an existing account. It cannot mint new material -- that would
    // orphan the first machine's -- so the only way forward is the user's code.
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: "RPK",
        devicesMissingWrap: [],
      })),
    });

    const result = await enrolDevice(BASE, d);

    expect(result.kind).toBe("needs-recovery-code");
    expect(result.account.recoveryPublicKey).toBe("RPK");
  });

  it("fills in wraps for devices that are missing one", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: "RPK",
        devicesMissingWrap: ["d2"],
      })),
      fetchDevices: vi.fn(async () => [{ deviceId: "d2", publicKey: "d2-pub", revokedAt: null }]),
    });

    await enrolDevice({ ...BASE, existing: { usk: "USK", recoverySecretKey: "RSK" } }, d);

    expect(d.sealUskForDevice).toHaveBeenCalledWith("USK", "RSK", "d2", "d2-pub", "RPK");
    expect(d.postRecoveryWrap).toHaveBeenCalled();
  });

  it("never seals a wrap for a revoked device", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: "RPK",
        devicesMissingWrap: ["d2"],
      })),
      fetchDevices: vi.fn(async () => [{ deviceId: "d2", publicKey: "d2-pub", revokedAt: "2026-01-01" }]),
    });

    await expect(
      enrolDevice({ ...BASE, existing: { usk: "USK", recoverySecretKey: "RSK" } }, d),
    ).rejects.toThrow(/d2/);
    expect(d.sealUskForDevice).not.toHaveBeenCalled();
  });

  it("carries the refresh token onto the account", async () => {
    const d = deps();
    const result = await enrolDevice({ ...BASE, refreshToken: "rt" }, d);
    expect(result.account.refreshToken).toBe("rt");
  });
});
