import { describe, expect, it, vi } from "vitest";
import { generateSigningKeyPair } from "@cadre/crypto";
import { approveDevice, defaultDeps } from "./enrolment.js";
import { sealUskForDevice } from "../crypto/recovery.js";
import type { JoinedServer } from "../store/context.js";

/**
 * The two halves of the approval handshake, with **real crypto** rather than stubbed seams.
 *
 * `enrolment.test.ts` replaces every dependency wholesale, which is right for what it tests -- the
 * order of the chain and where it stops -- and blind to the thing that matters most here: whether
 * the root a device accepts is the account's. Both defects fixed in this file's cases were invisible
 * to a stubbed suite, because a stub can be made to agree with itself.
 *
 * Runs under node for the reason `recovery-tier.test.ts` gives: jsdom's `TextEncoder` hands
 * tweetnacl a foreign-realm `Uint8Array` and its `instanceof` check rejects it, so a sealed box
 * cannot be opened under jsdom at all.
 *
 * @vitest-environment node
 */

const ACCOUNT = generateSigningKeyPair();
const DEVICE = generateSigningKeyPair();

function server(over: Partial<JoinedServer> = {}): JoinedServer {
  return {
    serverId: "http://relay.test#u-1",
    relayUrl: "http://relay.test",
    userId: "u-1",
    publicKey: DEVICE.publicKey,
    secretKey: DEVICE.secretKey,
    displayName: "tester",
    deviceId: "d-2",
    ...over,
  };
}

/**
 * A relay that answers the handshake and serves one device wrap.
 *
 * `wrapRoot` is the keypair the wrap is *actually* sealed under, and `reportedUpk` is what the relay
 * claims alongside it. Separating them is the whole point: a hostile relay controls both, so a check
 * that compares one against the other checks nothing.
 */
function relayWith(wrapRoot: typeof ACCOUNT, reportedUpk: string) {
  const wrap = sealUskForDevice(
    wrapRoot.secretKey,
    wrapRoot.secretKey,
    "d-2",
    DEVICE.publicKey,
    wrapRoot.publicKey,
  );
  return vi.fn(async (url: string) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    }
    if (url.includes("/auth/recovery/wrap/")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          recoveryPublicKey: reportedUpk,
          boxed: wrap.boxed,
          nonce: wrap.nonce,
          senderPublicKey: wrap.senderPublicKey,
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  }) as unknown as typeof fetch;
}

describe("claimApproval", () => {
  it("accepts a wrap sealed under this account's root", async () => {
    const fetchImpl = relayWith(ACCOUNT, ACCOUNT.publicKey);

    const claimed = await defaultDeps(fetchImpl).claimApproval(
      server({ recoveryPublicKey: ACCOUNT.publicKey }),
      fetchImpl,
    );

    expect(claimed?.usk).toBe(ACCOUNT.secretKey);
    expect(claimed?.recoveryPublicKey).toBe(ACCOUNT.publicKey);
  });

  /*
   * **The defect this file was added for.** Raised in review.
   *
   * The check used to compare the opened root against the `recoveryPublicKey` carried *in the wrap
   * response* -- so it asked the relay whether it agreed with itself, and a relay that sealed an
   * attacker root and reported that root's public half answered yes. The device would then adopt the
   * attacker's root, certify itself under it, and look completely successful right up until nothing
   * it stored could be opened by the real account.
   *
   * The comparison is now against the membership's own `recoveryPublicKey`, which came from
   * `GET /auth/recovery/status` and is the value everything else -- `dropAStaleInheritedRoot`, the
   * certificate body, the daemon's pin -- is already committed to.
   */
  it("refuses a wrap sealed under a root that is not the account's", async () => {
    const attacker = generateSigningKeyPair();
    // Internally consistent and entirely wrong: the wrap really is sealed under `attacker`, and the
    // relay really does report `attacker.publicKey` beside it.
    const fetchImpl = relayWith(attacker, attacker.publicKey);

    const claimed = await defaultDeps(fetchImpl).claimApproval(
      server({ recoveryPublicKey: ACCOUNT.publicKey }),
      fetchImpl,
    );

    expect(claimed).toBeNull();
  });

  // With no root recorded on the membership there is nothing better to compare against, so the
  // wrap's own field is used -- the pre-status path, and the behaviour that was there before.
  it("falls back to the wrap's own key when the membership records none", async () => {
    const fetchImpl = relayWith(ACCOUNT, ACCOUNT.publicKey);

    const claimed = await defaultDeps(fetchImpl).claimApproval(server(), fetchImpl);

    expect(claimed?.usk).toBe(ACCOUNT.secretKey);
  });
});

describe("approveDevice", () => {
  /*
   * **The second defect from the same review.** The guard required `usk` *and* `recoverySecretKey`,
   * while every other reader in the codebase -- including the `AccountSettings` arm that decides
   * whether to render the Approve button -- treats `usk ?? recoverySecretKey` as holding the root.
   * A membership carrying only `usk` was therefore offered a button that threw before sealing
   * anything: a root holder stranded by a check about which field its root sat in.
   */
  it("approves from a membership that carries only usk", async () => {
    const posted: unknown[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=" }) };
      }
      if (url.endsWith("/auth/verify")) {
        return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      }
      if (url.endsWith("/auth/recovery/wrap")) {
        posted.push(JSON.parse(init?.body as string));
        return { ok: true, status: 204, json: async () => ({}) };
      }
      // The certificate write.
      return { ok: true, status: 204, json: async () => ({}) };
    }) as unknown as typeof fetch;

    const joiner = generateSigningKeyPair();
    await approveDevice(
      server({
        userId: "u-1",
        usk: ACCOUNT.secretKey,
        recoverySecretKey: undefined,
        recoveryPublicKey: ACCOUNT.publicKey,
      }),
      { deviceId: "d-3", publicKey: joiner.publicKey },
      defaultDeps(fetchImpl),
      fetchImpl,
    );

    // Not merely "it did not throw": the wrap has to name the device and be openable by it, which
    // is what a mistaken second argument to `sealUskForDevice` would break silently.
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ deviceId: "d-3", senderPublicKey: ACCOUNT.publicKey });
  });
});
