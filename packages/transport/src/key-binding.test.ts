import { describe, expect, it } from "vitest";
import { signDetached, verifyDetached } from "@cadre/crypto";
import { KEY_BINDING_PREFIX, keyBindingTranscript, relayAuthenticate, relayChallengeNonce, relayKeyProof, withKeyBindingProof } from "./relay-client.js";
import { base64Encode } from "./binary-frame.js";

/**
 * The vector `services/api/internal/challenge/binding_test.go` and `crates/cadre-cli/src/verbs/pair.rs`
 * pin too (#995 §2): Ed25519 seed 0x00..0x1f, nonce 0xff..0xe0. Ed25519 is deterministic.
 */
const SECRET = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8DoQe/884Qvh1w3RjnS8CZZ+TWMJulDV8d3IZkElUxuA==";
const PUBLIC = "A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=";
const NONCE = "//79/Pv6+fj39vX08/Lx8O/u7ezr6uno5+bl5OPi4eA=";
const TRANSCRIPT = `cadre-key-binding:v1:enroll-machine:${PUBLIC}:${NONCE}`;
const SIGNATURE = "g+91IzaKSVQZPXifmGrNm6CkeN2f1OAwbk4RI13I3he6nP5B3yfF6SrcjNMK/Pf1W4gSBA/0m7lXmoqy4vA3DA==";

const utf8b64 = (text: string) => base64Encode(new TextEncoder().encode(text));

describe("the key-binding transcript (#995 §2)", () => {
  it("is the literal the Go relay and the Rust CLI pin", () => {
    expect(KEY_BINDING_PREFIX).toBe("cadre-key-binding:v1:");
    expect(keyBindingTranscript("enroll-machine", PUBLIC, NONCE)).toBe(TRANSCRIPT);
    expect(signDetached(utf8b64(TRANSCRIPT), SECRET)).toBe(SIGNATURE);
  });
});

function relay(answers: ((body: Record<string, unknown>) => Response)[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  let challenge = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url, body });
    if (url.endsWith("/auth/challenge")) {
      challenge += 1;
      return new Response(JSON.stringify({ challengeId: `ch-${challenge}`, nonce: NONCE }), { status: 200 });
    }
    return answers.shift()!(body);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const send = (fetchImpl: typeof fetch) => (proof: unknown) =>
  fetchImpl("https://r/auth/devices", { method: "POST", body: JSON.stringify({ proof }) });
const keys = { publicKey: PUBLIC, secretKey: SECRET };

describe("withKeyBindingProof", () => {
  it("signs the transcript for its purpose, not the bare nonce", async () => {
    const { calls, fetchImpl } = relay([() => new Response("{}", { status: 200 })]);
    const res = await withKeyBindingProof("https://r", keys, "device-register", fetchImpl, send(fetchImpl));
    expect(res.status).toBe(200);
    const proof = calls[1]!.body.proof as { signature: string };
    expect(verifyDetached(utf8b64(keyBindingTranscript("device-register", PUBLIC, NONCE)), proof.signature, PUBLIC)).toBe(true);
    expect(verifyDetached(NONCE, proof.signature, PUBLIC)).toBe(false);
  });

  it("retries once with the bare form when an older relay answers key proof invalid", async () => {
    const invalid = () => new Response(JSON.stringify({ error: "key proof invalid" }), { status: 400 });
    const { calls, fetchImpl } = relay([invalid, () => new Response("{}", { status: 200 })]);
    const res = await withKeyBindingProof("https://r", keys, "device-register", fetchImpl, send(fetchImpl));
    expect(res.status).toBe(200);
    const posts = calls.filter((c) => !c.url.endsWith("/auth/challenge"));
    expect(posts).toHaveLength(2);
    const retry = posts[1]!.body.proof as { challengeId: string; signature: string };
    expect(retry.challengeId).toBe("ch-2");
    expect(verifyDetached(NONCE, retry.signature, PUBLIC)).toBe(true);
  });

  it("does not retry on any other refusal, and retries at most once", async () => {
    for (const error of ["key proof required", "device key in use"]) {
      const { calls, fetchImpl } = relay([() => new Response(JSON.stringify({ error }), { status: 400 })]);
      const res = await withKeyBindingProof("https://r", keys, "device-register", fetchImpl, send(fetchImpl));
      expect(res.status).toBe(400);
      expect(calls.filter((c) => !c.url.endsWith("/auth/challenge"))).toHaveLength(1);
    }
    const invalid = () => new Response(JSON.stringify({ error: "key proof invalid" }), { status: 400 });
    const { calls, fetchImpl } = relay([invalid, invalid]);
    const res = await withKeyBindingProof("https://r", keys, "device-register", fetchImpl, send(fetchImpl));
    expect(res.status).toBe(400);
    expect(calls.filter((c) => !c.url.endsWith("/auth/challenge"))).toHaveLength(2);
  });

  it("relayKeyProof without a purpose still signs the bare nonce", async () => {
    const { fetchImpl } = relay([]);
    const proof = await relayKeyProof("https://r", PUBLIC, SECRET, fetchImpl);
    expect(verifyDetached(NONCE, proof.signature, PUBLIC)).toBe(true);
  });
});

// Review of #995 §2: a bare-nonce signature signs the nonce's bytes as they are, so a relay that sent
// the bytes of a binding transcript as its "nonce" would get a binding proof out of a sign-in or out
// of the bare-nonce retry. Only the 32 random bytes a relay issues are ever signed.
describe("relayChallengeNonce", () => {
  const forged = utf8b64(keyBindingTranscript("device-start", PUBLIC, NONCE));

  it("accepts the canonical base64 of 32 bytes and nothing else", () => {
    expect(relayChallengeNonce(NONCE)).toBe(NONCE);
    for (const bad of [forged, base64Encode(new Uint8Array(31)), base64Encode(new Uint8Array(33)), "not base64", "", 7]) {
      expect(() => relayChallengeNonce(bad), String(bad)).toThrow(/malformed challenge nonce/);
    }
  });

  it("keeps the bare-nonce retry from signing a forged transcript", async () => {
    let challenges = 0;
    const signatures: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/challenge")) {
        challenges += 1;
        return new Response(JSON.stringify({ challengeId: `ch-${challenges}`, nonce: challenges === 1 ? NONCE : forged }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as { proof: { signature: string } };
      signatures.push(body.proof.signature);
      return new Response(JSON.stringify({ error: "key proof invalid" }), { status: 400 });
    }) as unknown as typeof fetch;
    await expect(withKeyBindingProof("https://r", keys, "device-register", fetchImpl, send(fetchImpl)))
      .rejects.toThrow(/malformed challenge nonce/);
    expect(signatures).toHaveLength(1);
  });

  it("keeps a sign-in from signing a forged transcript", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ challengeId: "ch", nonce: forged }), { status: 200 })) as unknown as typeof fetch;
    await expect(relayAuthenticate("https://r", PUBLIC, SECRET, fetchImpl))
      .rejects.toThrow(/malformed challenge nonce/);
  });
});

