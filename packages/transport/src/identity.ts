/**
 * The daemon identity challenge (#995 §1), client side: a local client makes the listener prove it
 * holds the loopback token **before** the client hands the token over.
 *
 * The twin of `crates/cadre-transport/src/identity.rs`; the transcript literal and the pinned
 * vector are the same in both. See
 * `docs/superpowers/specs/2026-10-26-daemon-identity-and-key-binding-proofs.md`.
 *
 * Browser-safe: WebCrypto (`crypto.subtle`) only, which the Tauri webview and Node both provide.
 */
import { DAEMON_INFO_REDACTED } from "@cadre/protocol";
import { base64Decode, base64Encode } from "./binary-frame.js";

/** The transcript's domain prefix. Pinned against the Rust (`IDENTITY_TRANSCRIPT_PREFIX`). */
export const IDENTITY_TRANSCRIPT_PREFIX = "cadre-daemon-identity:v1:";

/** How long a client waits for the listener to answer before refusing to send the token. */
export const IDENTITY_TIMEOUT_MS = 5_000;

/**
 * What a local client holds for this machine's daemon: the token, and the boot nonce `daemon.lock`
 * records (consulted only for an older daemon that cannot answer the challenge).
 */
export interface LoopbackCredentials {
  token: string;
  bootNonce?: string | undefined;
}

/** How the listener was accepted as the daemon. */
export type IdentityVerdict = "proven" | "legacy-nonce-matched";

/** `cadre-daemon-identity:v1:<port>:<nonce>`. */
export function identityTranscript(port: number, nonce: string): string {
  return `${IDENTITY_TRANSCRIPT_PREFIX}${port}:${nonce}`;
}

/**
 * The port of a `ws://127.0.0.1:<port>` URL; `undefined` for anything else. The same rule as the
 * Rust `loopback_port` and the host's `cadre_loopback_token`: no `localhost`, no `[::1]`, no
 * user-info, no `wss://`.
 */
export function loopbackPort(url: string): number | undefined {
  if (url.slice(0, 5).toLowerCase() !== "ws://") return undefined;
  const authority = url.slice(5).split(/[/?#]/, 1)[0] ?? "";
  const colon = authority.indexOf(":");
  if (colon < 0) return undefined;
  const host = authority.slice(0, colon);
  const port = authority.slice(colon + 1);
  if (host !== "127.0.0.1" || !/^[0-9]+$/.test(port)) return undefined;
  const value = Number(port);
  return value > 0 && value <= 65_535 ? value : undefined;
}

function subtle(): SubtleCrypto {
  const value = globalThis.crypto?.subtle;
  if (!value) throw new Error("WebCrypto is not available, so the daemon's identity cannot be checked");
  return value;
}

async function hmacKey(token: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return subtle().importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

/** The daemon's answer: base64 `HMAC-SHA256(key = token, message = transcript)`. */
export async function identityProof(token: string, port: number, nonce: string): Promise<string> {
  const tag = await subtle().sign("HMAC", await hmacKey(token, "sign"), new TextEncoder().encode(identityTranscript(port, nonce)));
  return base64Encode(new Uint8Array(tag));
}

/** Whether `proof` answers `nonce` on `port` under `token`. WebCrypto's `verify`, not a string compare. */
export async function identityProofMatches(token: string, port: number, nonce: string, proof: string): Promise<boolean> {
  const tag = base64Decode(proof);
  if (tag === null || tag.length !== 32) return false;
  // Copied into a fresh `ArrayBuffer`: `base64Decode` may hand back a Node `Buffer` view over a shared pool.
  return subtle().verify("HMAC", await hmacKey(token, "verify"), new Uint8Array(tag), new TextEncoder().encode(identityTranscript(port, nonce)));
}

/** 32 fresh random bytes, base64. One per connection. */
export function newChallengeNonce(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return base64Encode(bytes);
}

/** Constant-time string equality, for the boot nonce on the legacy path. */
function sameString(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/**
 * Decide from what the listener answered whether it is the daemon `credentials` belong to.
 *
 * `proof` is the `daemon.challenge.result` that arrived **before** the pre-auth `daemon.info.result`
 * (undefined when none did), and `infoNonce` that info's `nonce`. A listener that answered the
 * challenge is held to it: a wrong proof is never rescued by the legacy path, or an impostor would
 * answer garbage and fall through to it.
 */
export async function judgeIdentity(
  credentials: LoopbackCredentials,
  port: number,
  nonce: string,
  proof: string | undefined,
  infoNonce: string,
): Promise<IdentityVerdict | undefined> {
  if (proof !== undefined) {
    return (await identityProofMatches(credentials.token, port, nonce, proof)) ? "proven" : undefined;
  }
  const expected = credentials.bootNonce;
  if (expected && infoNonce !== DAEMON_INFO_REDACTED && sameString(expected, infoNonce)) return "legacy-nonce-matched";
  return undefined;
}

/** The refusal a dial reports when the listener did not prove itself. The token was not sent. */
export function notTheDaemon(url: string): Error {
  return new Error(`the process on ${url} could not prove it is the CADRE daemon; the loopback token was not sent`);
}

/** The refusal a dial reports when the listener did not answer in time. The token was not sent. */
export function noIdentityAnswer(url: string): Error {
  return new Error(`the process on ${url} did not answer the daemon identity challenge; the loopback token was not sent`);
}

/** The refusal for a URL that is not this machine's daemon address. The token is never sent there. */
export function notLoopback(url: string): Error {
  return new Error(`${url} is not a ws://127.0.0.1:<port> daemon address; the loopback token was not sent`);
}
