// @vitest-environment node
//
// Real argon2id, and it does not survive jsdom: the wasm hash comes back as a `Uint8Array` from a
// different realm, so tweetnacl's `instanceof Uint8Array` check rejects it with "unexpected type,
// use Uint8Array" from inside `secretboxSeal`. `src/crypto/recovery.test.ts` carries the same pragma
// for the same reason. Nothing here touches the DOM.
import { describe, expect, it, vi } from "vitest";
import { b64, generateSigningKeyPair, openWithRecoveryCode, type RecoveryCodeWrap } from "@cadre/crypto";
import { rotateRecoveryCode } from "./recovery-rotation.js";

/**
 * Real crypto, not a stubbed sealer.
 *
 * The claim worth testing is not "it called seal" but "the code it handed the user opens the wrap it
 * sent, and the previous code does not" -- which is the entire user-visible contract of rotation and
 * is invisible to a mock. It costs three argon2id derivations (~0.5s), and buys a test that fails if
 * the code, the salt or the ciphertext ever stop belonging to each other.
 */
const identity = (() => {
  const kp = generateSigningKeyPair();
  return { userId: "u-1", publicKey: kp.publicKey, secretKey: kp.secretKey };
})();

/** A USK-shaped secret. Its content is irrelevant; that it comes back out intact is not. */
const USK = b64(new Uint8Array(64).fill(7));

function fakeRelay(codeWrap: (init?: RequestInit) => { status?: number; body?: unknown }) {
  const calls: { method?: string; url: string; auth?: string; body?: string }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    }
    if (url.endsWith("/auth/verify")) {
      return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    }
    if (url.endsWith("/auth/recovery/code-wrap")) {
      calls.push({
        method: init?.method,
        url,
        auth: (init?.headers as Record<string, string>)?.authorization,
        body: init?.body as string,
      });
      const out = codeWrap(init);
      const status = out.status ?? 204;
      return { ok: status < 400, status, json: async () => out.body ?? {}, text: async () => "" };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls, raw: fetchImpl };
}

describe("rotateRecoveryCode", () => {
  it("returns a code that opens the wrap it sent, and leaves the previous code useless", async () => {
    const relay = fakeRelay(() => ({ status: 204 }));

    const first = await rotateRecoveryCode({ relayUrl: "https://relay.test", identity, usk: USK }, relay.fetchImpl);
    const second = await rotateRecoveryCode({ relayUrl: "https://relay.test", identity, usk: USK }, relay.fetchImpl);

    if (first.status !== "rotated" || second.status !== "rotated") throw new Error("expected both to rotate");
    expect(second.code).not.toBe(first.code);

    // The wrap the *second* rotation sent must open under the second code and not the first: this is
    // what "your old code stops working immediately" means, asserted rather than assumed.
    const sent = JSON.parse(relay.calls[1]!.body!) as { recoveryCodeWrap: string };
    const wrap = JSON.parse(sent.recoveryCodeWrap) as RecoveryCodeWrap;
    await expect(openWithRecoveryCode(wrap, second.code)).resolves.toBe(USK);
    await expect(openWithRecoveryCode(wrap, first.code)).resolves.toBeNull();
  });

  it("PUTs the wrap and nothing else", async () => {
    const relay = fakeRelay(() => ({ status: 204 }));

    await rotateRecoveryCode({ relayUrl: "https://relay.test", identity, usk: USK }, relay.fetchImpl);

    const call = relay.calls[0]!;
    expect(call.method).toBe("PUT");
    expect(call.url).toBe("https://relay.test/auth/recovery/code-wrap");
    expect(call.auth).toBe("Bearer tok-1");
    // The absent field is the safety property: a body that could carry recoveryPublicKey is a body
    // that can orphan every archive wrap this account owns. Pinned as an exact key list so adding
    // one fails here rather than in production.
    expect(Object.keys(JSON.parse(call.body!) as object)).toEqual(["recoveryCodeWrap"]);
  });

  it("refuses without a USK, and sends nothing at all", async () => {
    const relay = fakeRelay(() => ({ status: 204 }));

    await expect(rotateRecoveryCode({ relayUrl: "https://relay.test", identity }, relay.fetchImpl)).resolves.toEqual({
      status: "no-usk",
    });
    await expect(
      rotateRecoveryCode({ relayUrl: "https://relay.test", identity, usk: "" }, relay.fetchImpl),
    ).resolves.toEqual({ status: "no-usk" });

    // Not merely "no PUT": no handshake either. A device with nothing to re-wrap must not announce
    // itself to the relay, and an argon2id derivation over an absent secret must never be attempted.
    expect(relay.raw).not.toHaveBeenCalled();
  });

  it("refuses when the held key is not the account's recovery key, and sends nothing", async () => {
    // The failure this prevents is silent: sealing the wrong secret produces a wrap the new code
    // opens perfectly, so nothing downstream notices until an archive will not open.
    const wrong = generateSigningKeyPair();
    const account = generateSigningKeyPair();
    const relay = fakeRelay(() => ({ status: 204 }));

    await expect(
      rotateRecoveryCode(
        {
          relayUrl: "https://relay.test",
          identity,
          usk: wrong.secretKey,
          expectedRecoveryPublicKey: account.publicKey,
        },
        relay.fetchImpl,
      ),
    ).resolves.toEqual({ status: "usk-mismatch" });
    expect(relay.raw).not.toHaveBeenCalled();
  });

  it("proceeds when the held key is the account's recovery key", async () => {
    const account = generateSigningKeyPair();
    const relay = fakeRelay(() => ({ status: 204 }));

    const outcome = await rotateRecoveryCode(
      {
        relayUrl: "https://relay.test",
        identity,
        usk: account.secretKey,
        expectedRecoveryPublicKey: account.publicKey,
      },
      relay.fetchImpl,
    );

    expect(outcome.status).toBe("rotated");
  });

  it("shows the code when the write landed but its response was lost", async () => {
    /*
     * The ambiguous failure: the row commits, the 204 never arrives. Treating that as a failure tells
     * the user their old code still works when it is already dead -- so the wrap that was sent is
     * compared against what the account actually holds.
     */
    let sent = "";
    const relay = fakeRelay((init) => {
      if (init?.method === "PUT") {
        sent = JSON.parse(init.body as string).recoveryCodeWrap as string;
        return { status: 504, body: { error: "gateway timeout" } };
      }
      // The reconciling GET: the write did land, so the account holds exactly what was sent.
      return { status: 200, body: { recoveryPublicKey: "rpk", recoveryCodeWrap: sent } };
    });

    const outcome = await rotateRecoveryCode(
      { relayUrl: "https://relay.test", identity, usk: USK },
      relay.fetchImpl,
    );

    if (outcome.status !== "rotated") throw new Error(`expected rotated, got ${outcome.status}`);
    // And the code it hands back must be the one that opens the wrap the account now holds.
    await expect(openWithRecoveryCode(JSON.parse(sent) as RecoveryCodeWrap, outcome.code)).resolves.toBe(USK);
  });

  it("still throws when the write genuinely did not land", async () => {
    const relay = fakeRelay((init) =>
      init?.method === "PUT"
        ? { status: 504, body: { error: "gateway timeout" } }
        : // The account still holds somebody else's wrap, so nothing of ours landed.
          { status: 200, body: { recoveryPublicKey: "rpk", recoveryCodeWrap: "an-older-wrap" } },
    );

    await expect(
      rotateRecoveryCode({ relayUrl: "https://relay.test", identity, usk: USK }, relay.fetchImpl),
    ).rejects.toThrow(/replacing the recovery code/);
  });

  it("reports an un-provisioned account rather than throwing", async () => {
    const relay = fakeRelay(() => ({ status: 404 }));

    await expect(
      rotateRecoveryCode({ relayUrl: "https://relay.test", identity, usk: USK }, relay.fetchImpl),
    ).resolves.toEqual({ status: "not-provisioned" });
  });

  it("throws on a failed write, so no code is ever shown for a wrap that did not land", async () => {
    const relay = fakeRelay(() => ({ status: 500, body: { error: "boom" } }));

    await expect(
      rotateRecoveryCode({ relayUrl: "https://relay.test", identity, usk: USK }, relay.fetchImpl),
    ).rejects.toThrow(/replacing the recovery code/);
  });
});
