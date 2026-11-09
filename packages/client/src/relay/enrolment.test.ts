import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair, verifyDetached } from "@cadre/crypto";
import { approveDevice, defaultDeps, deviceKindFor, enrolDevice, ROOT_ALREADY_HELD, type EnrolmentDeps } from "./enrolment.js";
import type { JoinedServer } from "../store/context.js";

/**
 * These tests exist for one reason, and it is worth stating plainly.
 *
 * Sign-in used to be a device flow, and the code that ran *after* the token arrived -- register
 * the device key, provision recovery, show the one-time recovery code, fill in missing wraps --
 * lived in the middle of `LoginPanel`. Replacing the device flow with a password form means
 * rewriting the part around that chain, and the easy mistake is to lose a step of it. Nothing
 * would look wrong: sign-in would work, sessions would open, and the server would simply have
 * no recovery material, which nobody discovers until they lose a device.
 *
 * So the chain is a module with its own tests, and each test names the step it is guarding.
 */

const KEYS = { publicKey: "dev-pub", secretKey: "dev-sec" };

/*
 * A **real** account keypair, not the string "USK".
 *
 * `enrolDevice` now discards a carried-over root that does not match the account's
 * `recoveryPublicKey`, so a fixture using placeholder strings describes a state production cannot
 * reach: an unparseable root would be dropped, and every test that supplied one would be exercising
 * the dead-end branch while claiming to test the holding-a-root one. Adding that check turned seven
 * of these red, which is the check working.
 */
const ACCOUNT = generateSigningKeyPair();
const USK = ACCOUNT.secretKey;
const UPK = ACCOUNT.publicKey;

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
    // Default to "this account has no password wrap", which is every account before slice 2 and
    // keeps the pre-existing tests describing the behaviour they were written for.
    unlockWithPassword: vi.fn(async () => null),
    adoptPasswordWrap: vi.fn(async () => undefined),
    certifySelf: vi.fn(async () => undefined),
    certifyDevice: vi.fn(async () => undefined),
    // No approval waiting, which is every device that nobody has approved.
    claimApproval: vi.fn(async () => null),
    ...overrides,
  } as EnrolmentDeps;
}

const BASE = { relayUrl: "https://relay.example.com", token: "tok", userId: "u1", displayName: "Ada", keys: KEYS };

describe("enrolDevice", () => {
  it("registers this device's public key before anything else", async () => {
    // Without this the server has a token and no device, and every keypair-authenticated
    // route refuses it.
    const d = deps();
    const result = await enrolDevice(BASE, d);

    expect(d.registerDevice).toHaveBeenCalledWith(
      "https://relay.example.com", "tok", expect.objectContaining({ publicKey: "dev-pub" }), expect.anything(), undefined,
    );
    // "before anything else", asserted rather than implied: called-at-all passes just as well
    // when the recovery calls run first, and the order is the point -- recovery status for a
    // device the relay has not been told about yet reports the wrong thing.
    const registerOrder = (d.registerDevice as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const statusOrder = (d.getRecoveryStatus as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(registerOrder).toBeLessThan(statusOrder);
    expect(result.server.deviceId).toBe("d1");
    expect(result.server.publicKey).toBe("dev-pub");
    expect(result.server.secretKey).toBe("dev-sec");
  });

  // #980: the root is still provisioned -- certificates and archive wraps need it -- but no code is
  // shown. The sign-in completes, and the root is sealed to the password so the next machine unlocks.
  it("provisions recovery on a first sign-in, seals it to the password, and shows no code", async () => {
    const d = deps();
    const result = await enrolDevice({ ...BASE, password: "pw" }, d);

    expect(d.buildProvisioning).toHaveBeenCalled();
    expect(d.provisionRecovery).toHaveBeenCalled();
    expect(result.kind).toBe("complete");
    expect(result).not.toHaveProperty("recoveryCode");
    expect(result.server).toMatchObject({ usk: "USK", recoverySecretKey: "RSK", recoveryPublicKey: "RPK" });
    expect(d.adoptPasswordWrap).toHaveBeenCalledWith(expect.objectContaining({ usk: "USK" }), "pw", expect.anything());
  });

  // The root must not end up on this device alone: if the password cannot unlock it, the code is
  // the only other copy and has to be shown.
  it("falls back to showing the code when sealing the password wrap fails", async () => {
    const d = deps({
      adoptPasswordWrap: vi.fn(async () => {
        throw new Error("this relay has no root-wrap route");
      }),
    });
    const result = await enrolDevice({ ...BASE, password: "pw" }, d);
    expect(result).toMatchObject({ kind: "show-recovery-code", recoveryCode: "ABCD-EFGH-JKLM-NPQR" });
    expect(d.certifySelf).toHaveBeenCalled();
  });

  it("falls back to showing the code when there is no password to seal to", async () => {
    const d = deps();
    const result = await enrolDevice(BASE, d);
    expect(result).toMatchObject({ kind: "show-recovery-code", recoveryCode: "ABCD-EFGH-JKLM-NPQR" });
    expect(d.adoptPasswordWrap).not.toHaveBeenCalled();
  });

  it("does not re-provision a server that already has recovery", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [],
      })),
    });

    const result = await enrolDevice({ ...BASE, existing: { usk: USK, recoverySecretKey: USK } }, d);

    expect(d.buildProvisioning).not.toHaveBeenCalled();
    expect(result.kind).toBe("complete");
  });

  it("refuses to mint a new root when this device already holds one (#882)", async () => {
    // The relay says "never provisioned", but the root here says otherwise. Minting would replace
    // the root that older archives are sealed to, on nothing but the relay's word.
    const d = deps();

    await expect(
      enrolDevice({ ...BASE, existing: { usk: USK, recoverySecretKey: USK } }, d),
    ).rejects.toThrow(ROOT_ALREADY_HELD);
    expect(d.buildProvisioning).not.toHaveBeenCalled();
    expect(d.provisionRecovery).not.toHaveBeenCalled();
  });

  it("asks for the recovery code when this device has no key material", async () => {
    // A second machine on an existing server. It cannot mint new material -- that would
    // orphan the first machine's -- so the only way forward is the user's code.
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [],
      })),
    });

    const result = await enrolDevice(BASE, d);

    expect(result.kind).toBe("needs-recovery-code");
    expect(result.server.recoveryPublicKey).toBe(UPK);
  });

  /*
   * **This inverts a test, and the inversion is the point of slice 4.**
   *
   * `fulfilMissingWraps` used to seal the account root to every device the relay listed as missing
   * a wrap, on every sign-in by a root holder, with no consent anywhere. Two tests here asserted it
   * did exactly that -- "fills in wraps for devices that are missing one" and "never seals a wrap
   * for a revoked device" -- and they were faithful descriptions of an auto-escrow: a relay that
   * inserted a device row of its own would be handed the root the next time the real user signed
   * in.
   *
   * It was harmless only by accident, because the *consuming* half was dead code. Wiring that half
   * without removing this would have turned an inert bug into a live one, so the removal and the
   * wiring are one change -- and the property to assert is the opposite of what was asserted here.
   */
  it("seals the account root to no other device at sign-in", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: ["d2"],
      })),
      fetchDevices: vi.fn(async () => [{ deviceId: "d2", publicKey: "d2-pub", revokedAt: null }]),
    });

    await enrolDevice({ ...BASE, existing: { usk: USK, recoverySecretKey: USK } }, d);

    expect(d.sealUskForDevice).not.toHaveBeenCalled();
    expect(d.postRecoveryWrap).not.toHaveBeenCalled();
  });

  it("carries the refresh token onto the server", async () => {
    const d = deps();
    const result = await enrolDevice({ ...BASE, refreshToken: "rt" }, d);
    expect(result.server.refreshToken).toBe("rt");
  });

  /*
   * The reported defect, as a test.
   *
   * A second machine used to reach `needs-recovery-code` here and stop. Whoever dismissed that
   * prompt kept a permanent half-identity: sessions worked (key grants are sealed per *device*,
   * independent of the root) while archives, healing another device and acting as a recovery
   * source did not. Three such devices existed on one real account, only the oldest holding the
   * root -- and the wrap-consumption half of enrolment was dead code, so a recovery code was the
   * only way in.
   */
  it("completes with the account password instead of demanding a recovery code", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["password" as const],
      })),
      unlockWithPassword: vi.fn(async (server) => ({ ...server, usk: USK, recoverySecretKey: USK })),
    });

    const result = await enrolDevice({ ...BASE, password: "pw" }, d);

    expect(result.kind).toBe("complete");
    expect(result.server.usk).toBe(USK);
    expect(d.unlockWithPassword).toHaveBeenCalled();
  });

  // A wrong or stale password must not fail the sign-in: it falls through to the code prompt,
  // which is the right destination for "the wrap did not open" whatever the reason.
  it("falls through to the recovery code when the password does not open the wrap", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["password" as const],
      })),
      unlockWithPassword: vi.fn(async () => null),
    });

    const result = await enrolDevice({ ...BASE, password: "wrong" }, d);

    expect(result.kind).toBe("needs-recovery-code");
  });

  // No password in hand -- a refresh-token re-auth or the device flow -- must behave exactly as
  // before, which is what makes this slice additive.
  it("does not attempt a password unlock when no password was supplied", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["password" as const],
      })),
    });

    const result = await enrolDevice(BASE, d);

    expect(result.kind).toBe("needs-recovery-code");
    expect(d.unlockWithPassword).not.toHaveBeenCalled();
  });

  /*
   * The migration to normal tier: a root-holding device that signs in with a password and finds
   * no password wrap adds one, so the *next* machine needs neither a code nor this machine.
   */
  it("adopts normal tier when a root holder signs in and no password wrap exists", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
      })),
    });

    await enrolDevice(
      { ...BASE, password: "pw", existing: { usk: USK, recoverySecretKey: USK } },
      d,
    );

    expect(d.adoptPasswordWrap).toHaveBeenCalled();
  });

  // #872: an account that *chose* secure tier looks exactly like one that never adopted normal
  // tier -- no password wrap -- and must stay secure across a password sign-in on any machine.
  it("keeps a secure-tier account secure across a password sign-in", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
        secure: true,
        secureTierChosen: true,
      })),
    });

    await enrolDevice(
      { ...BASE, password: "pw", existing: { usk: USK, recoverySecretKey: USK } },
      d,
    );

    expect(d.adoptPasswordWrap).not.toHaveBeenCalled();
  });

  it("does not re-seal a password wrap the current password already opens", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const, "password" as const],
      })),
      // The existing wrap opens with this password, so there is nothing to heal.
      unlockWithPassword: vi.fn(async (server) => server),
    });

    await enrolDevice(
      { ...BASE, password: "pw", existing: { usk: USK, recoverySecretKey: USK } },
      d,
    );

    expect(d.adoptPasswordWrap).not.toHaveBeenCalled();
  });

  /*
   * An older relay omits `rootWrapKinds`, and an absent field means "unknown" -- never "no password
   * wrap". Raised in review, because reading it the other way silently moves an account from secure
   * to normal tier without consent, which is reachable in a mixed deployment where the status GET
   * is served by an old instance and the write by a new one.
   */
  it("adopts nothing when the relay did not report the wrap kinds", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
      })),
    });

    await enrolDevice(
      { ...BASE, password: "pw", existing: { usk: USK, recoverySecretKey: USK } },
      d,
    );

    expect(d.adoptPasswordWrap).not.toHaveBeenCalled();
  });

  /*
   * The stale-wrap heal. Without it an email password reset is a one-way door: the wrap stays
   * sealed under the forgotten password, this device signs in with the new one and skips because a
   * wrap "exists", and every other machine then fails to unlock while the settings screen still
   * reports normal tier.
   */
  it("re-seals a password wrap that the current password does not open", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const, "password" as const],
      })),
      // The wrap exists, but is sealed under a previous password.
      unlockWithPassword: vi.fn(async () => null),
    });

    await enrolDevice(
      { ...BASE, password: "new-pw", existing: { usk: USK, recoverySecretKey: USK } },
      d,
    );

    expect(d.adoptPasswordWrap).toHaveBeenCalled();
  });

  /*
   * A carried-over root that is not this account's is dropped before anything is sealed with it.
   *
   * Raised in review. Two things make one stale: a root reset leaves every local membership holding
   * the previous generation, and the cross-URL inheritance matches on locally recorded values
   * rather than against the relay's current answer. The consequence is not a failed sign-in but a
   * successful one that spreads the wrong key -- `fulfilMissingWraps` seals it to every other
   * device, and the account ends up with wraps that agree with each other and open none of its
   * archives.
   */
  it("drops an inherited root that is not the account's", async () => {
    const account = generateSigningKeyPair();
    const stale = generateSigningKeyPair();
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: account.publicKey,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
      })),
    });

    const result = await enrolDevice(
      { ...BASE, existing: { usk: stale.secretKey, recoverySecretKey: stale.secretKey } },
      d,
    );

    // The dead end rather than a confident wrong answer: with the stale root discarded this is an
    // ordinary "holds nothing" enrolment, which is what it is.
    expect(result.kind).toBe("needs-recovery-code");
    expect(d.sealUskForDevice).not.toHaveBeenCalled();
  });

  it("keeps an inherited root that matches the account", async () => {
    const account = generateSigningKeyPair();
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: account.publicKey,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
      })),
    });

    const result = await enrolDevice(
      { ...BASE, existing: { usk: account.secretKey, recoverySecretKey: account.secretKey } },
      d,
    );

    expect(result.kind).toBe("complete");
  });

  /*
   * A device that holds the root certifies itself, at every exit that has one.
   *
   * Without a certificate the device key means only what the relay says it means, which is the
   * substitution the whole mechanism exists to close -- and a device silently missing one is the
   * half-identity this slice is about.
   */
  it.each([
    ["first provisioning", { rootWrapKinds: [] as const, existing: undefined }],
    ["a sign-in that already holds the root", { rootWrapKinds: ["code"] as const, existing: { usk: USK, recoverySecretKey: USK } }],
  ])("certifies this device on %s", async (_name, shape) => {
    const provisioned = shape.existing !== undefined;
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned,
        recoveryPublicKey: provisioned ? UPK : "",
        devicesMissingWrap: [] as string[],
        rootWrapKinds: [...shape.rootWrapKinds],
      })),
    });

    await enrolDevice({ ...BASE, existing: shape.existing }, d);

    expect(d.certifySelf).toHaveBeenCalled();
  });

  // A device that reached the dead end holds nothing to sign with, so there is nothing to assert
  // and nothing to send.
  it("does not certify a device that holds no root", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
      })),
    });

    const result = await enrolDevice(BASE, d);

    expect(result.kind).toBe("needs-recovery-code");
    expect(d.certifySelf).not.toHaveBeenCalled();
  });

  // Certifying is a convenience like adopting a tier: a relay too old to know the route must not
  // turn a working sign-in into a failed one.
  it("completes the sign-in even when certifying fails", async () => {
    const d = deps({
      certifySelf: vi.fn(async () => {
        throw new Error("this relay has no cert route");
      }),
    });

    const result = await enrolDevice({ ...BASE, password: "pw" }, d);

    expect(result.kind).toBe("complete");
  });

  // Adopting the tier is a convenience, never a reason to fail a sign-in that already worked.
  it("completes the sign-in even when adopting normal tier fails", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
      })),
      adoptPasswordWrap: vi.fn(async () => {
        throw new Error("this relay has no root-wrap route");
      }),
    });

    const result = await enrolDevice(
      { ...BASE, password: "pw", existing: { usk: USK, recoverySecretKey: USK } },
      d,
    );

    expect(result.kind).toBe("complete");
  });

  /*
   * The joiner's half, and the reported defect in its second form: a device that had been approved
   * still demanded a recovery code, because the wrap-consuming half of enrolment was dead code --
   * `getRecoveryWrap` and `openUskFromDeviceWrap` had no production caller at all.
   */
  it("completes from an approval already waiting for this device", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
      })),
      claimApproval: vi.fn(async (server) => ({ ...server, usk: USK, recoverySecretKey: USK })),
    });

    const result = await enrolDevice(BASE, d);

    expect(result.kind).toBe("complete");
    expect(result.server.usk).toBe(USK);
  });

  // No approval waiting is the ordinary state of a machine nobody has approved, and it must land on
  // the prompt rather than fail: the code and an approval are two ways through, not a fallback.
  it("asks for the recovery code when no approval is waiting", async () => {
    const d = deps({
      getRecoveryStatus: vi.fn(async () => ({
        provisioned: true,
        recoveryPublicKey: UPK,
        devicesMissingWrap: [] as string[],
        rootWrapKinds: ["code" as const],
      })),
    });

    const result = await enrolDevice(BASE, d);

    expect(result.kind).toBe("needs-recovery-code");
    expect(d.claimApproval).toHaveBeenCalled();
  });
});

describe("approveDevice", () => {
  const account = generateSigningKeyPair();
  const server = {
    serverId: "s-1",
    relayUrl: "https://relay.test",
    userId: "u-1",
    publicKey: "dev-pub",
    secretKey: "dev-sec",
    displayName: "Ada",
    deviceId: "d-1",
    usk: account.secretKey,
    recoverySecretKey: account.secretKey,
    recoveryPublicKey: account.publicKey,
  } as JoinedServer;

  // The wrap is what lets the new machine decrypt; the certificate is what lets a daemon tell an
  // approved device from one the relay merely listed. Both, or the device is in a half-state.
  it("seals the root to the one named device and certifies it", async () => {
    const d = deps();

    await approveDevice(server, { deviceId: "d-2", publicKey: "d2-pub" }, d);

    expect(d.sealUskForDevice).toHaveBeenCalledWith(
      account.secretKey,
      account.secretKey,
      "d-2",
      "d2-pub",
      account.publicKey,
    );
    expect(d.postRecoveryWrap).toHaveBeenCalled();
    expect(d.certifyDevice).toHaveBeenCalled();
  });

  // A device that holds no root has nothing to seal, and an approval that silently did nothing
  // would leave the joiner waiting forever on a screen that said it had been let in.
  it("refuses when this device does not hold the account key", async () => {
    const d = deps();
    const empty = { ...server, usk: undefined, recoverySecretKey: undefined } as JoinedServer;

    await expect(approveDevice(empty, { deviceId: "d-2", publicKey: "d2-pub" }, d)).rejects.toThrow(
      /does not hold the account key/,
    );
    expect(d.postRecoveryWrap).not.toHaveBeenCalled();
  });

  /*
   * A stale root still produces a wrap the recipient can open, so the approval would look
   * successful while handing the new machine a key that opens none of the account's archives --
   * the same failure `dropAStaleInheritedRoot` exists to prevent, on the other side of the wire.
   */
  it("refuses when the key held here is not this account's", async () => {
    const d = deps();
    const other = generateSigningKeyPair();
    const wrong = { ...server, usk: other.secretKey, recoverySecretKey: other.secretKey } as JoinedServer;

    await expect(approveDevice(wrong, { deviceId: "d-2", publicKey: "d2-pub" }, d)).rejects.toThrow(
      /not this account's/,
    );
    expect(d.postRecoveryWrap).not.toHaveBeenCalled();
  });
});

// #871: the real registration proves it holds the key it registers -- a challenge issued for that
// key, signed with its secret half -- so a relay can refuse to bind a key the caller does not hold.
describe("defaultDeps().registerDevice", () => {
  it("sends a proof of possession for the key it registers", async () => {
    const keys = generateSigningKeyPair();
    const nonce = "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=";
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ url, body });
      if (url.endsWith("/auth/challenge")) {
        return new Response(JSON.stringify({ challengeId: "ch-1", nonce }), { status: 200 });
      }
      return new Response(JSON.stringify({ deviceId: "d1", publicKey: keys.publicKey }), { status: 200 });
    }) as unknown as typeof fetch;

    await defaultDeps(fetchImpl).registerDevice("https://relay.example.com", "tok", keys, fetchImpl);

    expect(calls[0]).toEqual({ url: "https://relay.example.com/auth/challenge", body: { publicKey: keys.publicKey } });
    const registration = calls[1];
    expect(registration.url).toBe("https://relay.example.com/auth/devices");
    expect(registration.body.publicKey).toBe(keys.publicKey);
    const proof = registration.body.proof as { challengeId: string; signature: string };
    expect(proof.challengeId).toBe("ch-1");
    // #995 §2: over the device-register key-binding transcript, never the bare nonce.
    const transcript = `cadre-key-binding:v1:device-register:${keys.publicKey}:${nonce}`;
    expect(verifyDetached(Buffer.from(transcript, "utf8").toString("base64"), proof.signature, keys.publicKey)).toBe(true);
    expect(verifyDetached(nonce, proof.signature, keys.publicKey)).toBe(false);
  });

  it("registers as the kind it is given, named after it, and as a desktop when given none", async () => {
    const keys = generateSigningKeyPair();
    const sent: Record<string, unknown>[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/challenge")) {
        return new Response(JSON.stringify({ challengeId: "ch-1", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }), { status: 200 });
      }
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ deviceId: "d1", publicKey: keys.publicKey }), { status: 200 });
    }) as unknown as typeof fetch;
    const register = defaultDeps(fetchImpl).registerDevice;

    await register("https://relay.example.com", "tok", keys, fetchImpl, "web");
    await register("https://relay.example.com", "tok", keys, fetchImpl, "mobile");
    await register("https://relay.example.com", "tok", keys, fetchImpl);

    expect(sent.map((body) => [body.kind, body.name])).toEqual([["web", "web"], ["mobile", "mobile"], ["desktop", "desktop"]]);
  });
});

describe("deviceKindFor", () => {
  it("maps each GUI platform to the device kind the relay records", () => {
    // The browser build and the phone shell's PWA are both `web`; only the native phone app is `mobile`.
    expect(deviceKindFor("tauri")).toBe("desktop");
    expect(deviceKindFor("web")).toBe("web");
    expect(deviceKindFor("capacitor")).toBe("mobile");
  });
});

describe("enrolDevice's device kind", () => {
  it("hands the input's kind to registerDevice", async () => {
    const d = deps();
    await enrolDevice({ ...BASE, deviceKind: "web" }, d);
    expect(d.registerDevice).toHaveBeenCalledWith(
      "https://relay.example.com", "tok", expect.anything(), expect.anything(), "web",
    );
  });
});
