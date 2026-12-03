import nacl from "tweetnacl";
import ed2curve from "ed2curve";
import { argon2id } from "hash-wasm";
import { split, combine } from "shamir-secret-sharing";

// Browser-safe fast codecs: prefer native Uint8Array base64 / globalThis.Buffer when available,
// falling back to 32 KiB-chunked String.fromCharCode + btoa/atob (never byte-by-byte concat).
type Uint8ArrayWithBase64 = Uint8Array & { toBase64?: () => string };
type Uint8ArrayCtorWithBase64 = Uint8ArrayConstructor & { fromBase64?: (text: string) => Uint8Array };
type GlobalBufferLike = { from(input: Uint8Array): { toString(enc: "base64"): string } };

const HAS_NATIVE_TO_B64 = typeof (Uint8Array.prototype as Uint8ArrayWithBase64).toBase64 === "function";
const HAS_NATIVE_FROM_B64 = typeof (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64 === "function";
const GLOBAL_BUFFER = (globalThis as { Buffer?: GlobalBufferLike }).Buffer;
const B64_CHUNK_SIZE = 0x8000;

export const b64 = (bytes: Uint8Array): string => {
  if (HAS_NATIVE_TO_B64) return (bytes as Uint8ArrayWithBase64).toBase64!();
  if (GLOBAL_BUFFER !== undefined) return GLOBAL_BUFFER.from(bytes).toString("base64");
  if (bytes.length <= B64_CHUNK_SIZE) {
    return btoa(String.fromCharCode(...bytes));
  }
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += B64_CHUNK_SIZE) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + B64_CHUNK_SIZE)));
  }
  return btoa(chunks.join(""));
};

export const b64decode = (text: string): Uint8Array => {
  if (HAS_NATIVE_FROM_B64) return (Uint8Array as Uint8ArrayCtorWithBase64).fromBase64!(text);
  const bin = atob(text);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export const utf8ToBytes = (text: string): Uint8Array => TEXT_ENCODER.encode(text);
export const bytesToUtf8 = (bytes: Uint8Array): string => TEXT_DECODER.decode(bytes);

export interface Sealed {
  nonce: string;
  ciphertext: string;
}

export function generateSigningKeyPair(): { publicKey: string; secretKey: string } {
  const pair = nacl.sign.keyPair();
  return { publicKey: b64(pair.publicKey), secretKey: b64(pair.secretKey) };
}

/**
 * Sign with a **64-byte** tweetnacl secret key (`seed ‖ publicKey`), or throw.
 *
 * The consistency check is the point. `nacl.sign.detached` derives the signing scalar from
 * `sk[0..32]` but copies `sk[32..64]` verbatim into the challenge hash `SHA-512(R ‖ A ‖ M)`, so
 * a key whose halves disagree produces a signature that verifies under **neither** key — `R` is
 * right, `s` is not. Measured on a key spliced from two real pairs: `verifyDetached` is `false`
 * against the seed's own public key and `false` against the stored one, and nothing threw. A
 * caller gets a 64-byte string that looks exactly like a signature and is not one, and finds out
 * at the peer.
 *
 * So the halves are compared here and a mismatch is refused, matching `cadre-crypto`'s
 * `CryptoError::SecretKeyMismatch` (issue #144 C1). The alternative — ignore `sk[32..64]` and
 * sign under the key the seed really derives — was rejected twice over: it would open a *new*
 * divergence (Rust errors where TypeScript would silently succeed), and the resulting signature
 * verifies only under a public key that no peer has registered, so it trades an unverifiable
 * signature for an unverifiable signature plus a silent lie about the identity file being fine.
 *
 * The cost is one key derivation per signature: measured at 1.84 ms against 2.11 ms for the sign
 * itself (tweetnacl, 2000 iterations), i.e. +87%. That is affordable because this is not a hot
 * path — `signDetached` has two production callers, `relay-client.ts`'s challenge response and
 * `relay/registry.ts`'s machine registration, both once per token rather than per frame.
 *
 * Throwing rather than returning `null` keeps the existing contract: an undecodable base64 key
 * already threw out of `b64decode`, and a wrong-length one already threw out of tweetnacl.
 */
export function signDetached(messageB64: string, secretKeyB64: string): string {
  const secretKey = b64decode(secretKeyB64);
  if (secretKey.length !== 64) {
    throw new Error(`ed25519 secret key must be 64 bytes, got ${secretKey.length}`);
  }
  const derived = nacl.sign.keyPair.fromSeed(secretKey.subarray(0, 32)).publicKey;
  // `nacl.verify` is tweetnacl's constant-time comparison. Both operands are public here (the
  // trailing half *is* the public key, and it is derivable from the seed anyway); it is used
  // because a plain loop over key material reads identically to one that does leak.
  if (!nacl.verify(derived, secretKey.subarray(32))) {
    throw new Error("64-byte secret key's trailing public key does not match its seed");
  }
  return b64(nacl.sign.detached(b64decode(messageB64), secretKey));
}

export function verifyDetached(messageB64: string, signatureB64: string, publicKeyB64: string): boolean {
  try {
    return nacl.sign.detached.verify(b64decode(messageB64), b64decode(signatureB64), b64decode(publicKeyB64));
  } catch {
    return false;
  }
}

/**
 * Does this persisted 64-byte ed25519 secret key really belong to `expectedPublicKeyB64`?
 *
 * The one authentication available to a caller holding a secret key it did not watch being
 * generated — and the reason Shamir recovery can fail loudly at all (issue #143). `combineShares`
 * cannot check its own output; a recovery call site that already knows *whose* key it is
 * reconstructing can, by re-deriving the public key and comparing.
 *
 * **Both halves are checked, and checking one is not enough.** `nacl.sign.keyPair()` returns
 * `secretKey = seed ‖ publicKey`, and `nacl.sign.keyPair.fromSecretKey` *copies* `sk[32..64]`
 * rather than re-deriving it — so comparing only that half passes a key whose seed is wrong,
 * which is exactly the common corruption: `shamir-secret-sharing` interpolates each byte of the
 * secret under its own polynomial, so a flipped bit in share byte *i* corrupts recovered byte
 * *i* and nothing else. A bit flipped in the seed half leaves the trailing public key pristine.
 * Deriving from the seed catches that; comparing the trailing half catches the mirror case.
 * Together they pin all 64 bytes.
 *
 * Returns `false` — never throws — for undecodable base64, a wrong length, or an invalid point,
 * because every caller is asking one question and a malformed key is not a different answer.
 * A bare 32-byte seed is refused rather than accepted-and-derived, matching `cadre-crypto`'s
 * `signing_key_from_64`, which the golden vectors pin.
 */
export function signingKeyMatchesPublicKey(secretKeyB64: string, expectedPublicKeyB64: string): boolean {
  let secret: Uint8Array;
  let expected: Uint8Array;
  try {
    secret = b64decode(secretKeyB64);
    expected = b64decode(expectedPublicKeyB64);
  } catch {
    return false;
  }
  if (secret.length !== 64 || expected.length !== 32) return false;

  let derived: Uint8Array;
  try {
    derived = nacl.sign.keyPair.fromSeed(secret.subarray(0, 32)).publicKey;
  } catch {
    return false;
  }
  // `nacl.verify` is the constant-time comparison. Both operands are public here (the trailing
  // half of the key *is* the public key), so this is habit rather than necessity — the same
  // reasoning `cadre-crypto` records on its `ct_eq`.
  return nacl.verify(derived, expected) && nacl.verify(secret.subarray(32), expected);
}

/**
 * A curve25519 public key of small order produces a shared secret that does not depend on either
 * party's secret, so anyone can derive it. Sealing to such a key looks like encryption and is not:
 * verified here, a box sealed to the point below is opened by an unrelated third party.
 *
 * `ed2curve` only rejects points that are not on the curve, and the ed25519 identity (`y = 1`) is a
 * perfectly valid point that maps to the all-zero curve25519 key. That matters because recipient
 * public keys arrive from outside — grantee keys in key grants, `senderPublicKey` on an archive key
 * wrap — so a grantee could choose one and have the session key wrapped in a box anyone can open.
 *
 * Detected generically rather than by matching a table of known encodings: multiply by a clamped
 * scalar and reject an all-zero result, which is exactly the set of points whose order divides the
 * cofactor. Checked against libsodium's published blacklist, it refuses all seven entries.
 *
 * Two callers, on purpose: {@link convertPublicKey} so a bad key is refused where it enters and a
 * caller can branch on `null`, and {@link boxSeal} so a call site that never converted still
 * cannot seal to one.
 */
const LOW_ORDER_SCALAR = (() => {
  const scalar = new Uint8Array(32).fill(0x11);
  // Standard X25519 clamping, so the scalar is a valid multiple of 8 in the right range.
  scalar[0] &= 248;
  scalar[31] &= 127;
  scalar[31] |= 64;
  return scalar;
})();

function isLowOrder(curvePublicKey: Uint8Array): boolean {
  const shared = nacl.scalarMult(LOW_ORDER_SCALAR, curvePublicKey);
  let bits = 0;
  for (const byte of shared) bits |= byte;
  return bits === 0;
}

/**
 * ed25519 -> curve25519 public key; `null` when the input is not a decodable 32-byte key, when the
 * ed25519 point is invalid, **or** when it converts to a key that cannot carry a secret (see
 * {@link isLowOrder}). Callers already branch on `null`, so an unusable key is refused on the same
 * path as a malformed one.
 *
 * The length check and the `try` are not decoration. `ed2curve` reads 32 bytes with no length
 * check at all, so a 33-byte key was silently truncated and converted as though the trailing bytes
 * had never been sent, and a short one fed `NaN` through the field arithmetic; and `b64decode`
 * throws on undecodable base64, so `convertPublicKey("!!!")` raised a `DOMException` at a caller
 * that had been told to expect `null`. Recipient keys arrive from outside — grantee keys in key
 * grants, `senderPublicKey` on an archive key wrap — so "outside" is exactly where they come from.
 * `cadre-crypto` (the Rust port) already refuses all three; this is the TypeScript catching up, so
 * the two implementations can be compared as one contract.
 */
export function convertPublicKey(edPublicKeyB64: string): string | null {
  let decoded: Uint8Array;
  try {
    decoded = b64decode(edPublicKeyB64);
  } catch {
    return null;
  }
  if (decoded.length !== 32) return null;

  const converted = ed2curve.convertPublicKey(decoded);
  if (!converted) return null;
  if (isLowOrder(converted)) return null;
  return b64(converted);
}

/**
 * ed25519 -> curve25519 secret key. Accepts the 64-byte tweetnacl form *or* a bare 32-byte seed,
 * because `ed2curve` hashes `sk[0..32]` and ignores the rest — a property archives already on disk
 * depend on, so it is preserved rather than "fixed".
 *
 * Anything shorter than 32 bytes throws instead of returning a key: `ed2curve` would hash a short
 * array and effectively zero-pad it, minting a plausible-looking curve secret for a key that was
 * never valid. Matches `cadre-crypto`'s `convert_secret_key`.
 */
export function convertSecretKey(edSecretKeyB64: string): string {
  const decoded = b64decode(edSecretKeyB64);
  if (decoded.length < 32) {
    throw new Error(`ed25519 secret key must be at least 32 bytes, got ${decoded.length}`);
  }
  return b64(ed2curve.convertSecretKey(decoded));
}

export function generateSymmetricKey(): string {
  return b64(nacl.randomBytes(nacl.secretbox.keyLength));
}

/** Split a 32-byte secret (b64) into total shares, any threshold of which can reconstruct it. */
export async function splitShares(secretB64: string, threshold: number, total: number): Promise<string[]> {
  const shares = await split(b64decode(secretB64), total, threshold);
  return shares.map((share) => b64(share));
}

/**
 * Combine shares (b64) into a secret (b64) — **unauthenticated, and unable to count**.
 *
 * Two properties the old one-line comment ("combine threshold or more shares") read as though it
 * had checked, and does not:
 *
 * - **No integrity check.** One flipped bit in one share yields a *different* 32-byte value with
 *   no error. The share format carries no MAC, so nothing here can tell a corrupted share from a
 *   genuine one; a caller must treat the result as unverified until something else authenticates
 *   it (opening a wrap, checking a derived public key).
 * - **Fewer than `threshold` shares does not fail.** The format carries no threshold either, so
 *   interpolating an under-determined polynomial simply returns garbage of the right length.
 *
 * Both are inherited from the format, not from this wrapper, and `cadre-crypto`'s `combine_shares`
 * records them identically — diverging would break interchange. See DESIGN.md §10.
 *
 * **Do not "fix" this by adding a check here** (issue #143). It cannot be done without changing
 * the share format, and shares are already held by guardians and admins: a MAC or a threshold
 * field would invalidate every one of them. The check belongs one layer up, at the recovery call
 * sites, which know *what* they are reconstructing and can therefore authenticate the result
 * against something they already hold — the user's recovery public key (via
 * {@link signingKeyMatchesPublicKey}) or the archive's own org wrap. See
 * `packages/client/src/crypto/shamir.ts` and `archive-reader.ts`.
 */
export async function combineShares(shareBytesB64: string[]): Promise<string> {
  const shares = shareBytesB64.map((share) => b64decode(share));
  return b64(await combine(shares));
}

export function secretboxSealRaw(plaintextUtf8: string, key: Uint8Array): Sealed {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const ciphertext = nacl.secretbox(utf8ToBytes(plaintextUtf8), nonce, key);
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

export function secretboxOpenRaw(sealed: Sealed, key: Uint8Array): string | null {
  try {
    const opened = nacl.secretbox.open(b64decode(sealed.ciphertext), b64decode(sealed.nonce), key);
    return opened ? bytesToUtf8(opened) : null;
  } catch {
    return null;
  }
}

export function secretboxSeal(plaintextUtf8: string, keyB64: string): Sealed {
  return secretboxSealRaw(plaintextUtf8, b64decode(keyB64));
}

export function secretboxOpen(sealed: Sealed, keyB64: string): string | null {
  try {
    return secretboxOpenRaw(sealed, b64decode(keyB64));
  } catch {
    return null;
  }
}

/**
 * Seal base64 message bytes (a symmetric key) from sender to recipient (curve25519 keys), or
 * throw when the recipient key cannot carry a secret.
 *
 * **The low-order guard lives here, not only in the caller** (issue #144 C7). It used to live
 * only in {@link convertPublicKey}, which every production call site happened to reach first —
 * so the security property of the whole system was a fact about callers rather than a property
 * of this function. Measured before the guard moved: sealing a session key to the curve key
 * `ed2curve` produces for the ed25519 identity (all zeroes) returned a perfectly normal-looking
 * `Sealed`, and a stranger holding **no secret at all** opened it by naming the all-zero point
 * as the sender's public key, because `X25519(anything, 0) = 0` on both sides.
 *
 * Checking the key rather than its provenance is deliberate. A "validated public key" branded
 * type that only `convertPublicKey` can mint would stop a forgetful *TypeScript* call site, but
 * the brand is erased at runtime, it needs an escape hatch for fixtures and wire-sourced keys,
 * and that hatch is the hole again. Testing the property directly also catches a curve key that
 * reached this function without passing through `convertPublicKey` at all.
 *
 * `convertPublicKey` keeps its own copy of the check: it must still return `null` so callers can
 * skip an unusable recipient rather than catch. Defence in depth, and the two agree by
 * construction because they call the same predicate.
 *
 * **No stored or wire format changes.** This is a write-path refusal only — nothing already
 * sealed is reinterpreted, and {@link boxOpen} is deliberately untouched, so every box any
 * version of this code ever wrote still opens.
 */
export function boxSeal(messageB64: string, recipientCurvePublicKeyB64: string, senderCurveSecretKeyB64: string): Sealed {
  const recipient = b64decode(recipientCurvePublicKeyB64);
  // Length-checked here rather than left to `nacl.box`, so that the two implementations reject
  // the same inputs *in the same order*. `cadre-crypto` decodes the recipient key first (its
  // guard has to, before it can test the point), so if this threw later than that — as it did
  // while the length check was `nacl.box`'s job — then a call with a short recipient key *and* a
  // malformed message would report the message in one language and the key in the other. Same
  // wording as `CryptoError::BadLength` for the same reason. A curve25519 public key is always
  // 32 bytes, so this only sharpens a path that already threw.
  if (recipient.length !== 32) {
    throw new Error(`curve public key must be 32 bytes, got ${recipient.length}`);
  }
  if (isLowOrder(recipient)) {
    throw new Error("recipient curve25519 public key is low order and cannot carry a secret");
  }
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const ciphertext = nacl.box(
    b64decode(messageB64), nonce,
    recipient, b64decode(senderCurveSecretKeyB64),
  );
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

export function boxOpen(sealed: Sealed, senderCurvePublicKeyB64: string, recipientCurveSecretKeyB64: string): string | null {
  try {
    const opened = nacl.box.open(
      b64decode(sealed.ciphertext), b64decode(sealed.nonce),
      b64decode(senderCurvePublicKeyB64), b64decode(recipientCurveSecretKeyB64),
    );
    return opened ? b64(opened) : null;
  } catch {
    return null;
  }
}

/**
 * Precompute the X25519 shared key (`nacl.box.before`) for repeated box open/seal operations
 * against the same peer public key (such as opening a batch of key grants from one machine).
 * Returns `null` when either key cannot be decoded, has the wrong length, or the peer public key
 * is low-order.
 */
export function boxBefore(peerCurvePublicKeyB64: string, ownCurveSecretKeyB64: string): Uint8Array | null {
  try {
    const pub = b64decode(peerCurvePublicKeyB64);
    const sec = b64decode(ownCurveSecretKeyB64);
    if (pub.length !== 32 || sec.length !== 32) return null;
    if (isLowOrder(pub)) return null;
    return nacl.box.before(pub, sec);
  } catch {
    return null;
  }
}

/** Open a box using a shared key precomputed by {@link boxBefore}. */
export function boxOpenAfter(sealed: Sealed, sharedKey: Uint8Array): string | null {
  try {
    const opened = nacl.box.open.after(b64decode(sealed.ciphertext), b64decode(sealed.nonce), sharedKey);
    return opened ? b64(opened) : null;
  } catch {
    return null;
  }
}

/** Seal base64 message bytes using a shared key precomputed by {@link boxBefore}. */
export function boxSealAfter(messageB64: string, sharedKey: Uint8Array): Sealed {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const ciphertext = nacl.box.after(b64decode(messageB64), nonce, sharedKey);
  return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

/**
 * SHA-512 over raw bytes.
 *
 * Exported because `tweetnacl` is a dependency of *this* package and not of its consumers, and the
 * alternative — adding it to the client too — would put a second copy of the primitive one version
 * bump away from disagreeing with this one. Callers that need a digest ask here, as they already do
 * for every other primitive.
 *
 * Raw bytes in and out: a caller that wants base64 has {@link b64} beside it, and encoding inside
 * would make the return value the wrong thing to feed a second hash.
 */
export function sha512(bytes: Uint8Array): Uint8Array {
  return nacl.hash(bytes);
}

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const RECOVERY_GROUPS = 4;
const RECOVERY_GROUP_LEN = 4;

export interface RecoveryCodeWrap {
  salt: string;
  nonce: string;
  ciphertext: string;
}

export function generateRecoveryCode(): string {
  const need = RECOVERY_GROUPS * RECOVERY_GROUP_LEN;
  const bytes = nacl.randomBytes(need);
  let out = "";
  for (let i = 0; i < need; i += 1) {
    if (i > 0 && i % RECOVERY_GROUP_LEN === 0) out += "-";
    out += RECOVERY_ALPHABET[bytes[i]! % RECOVERY_ALPHABET.length];
  }
  return out;
}

export async function deriveRecoveryKey(code: string, saltB64: string): Promise<string> {
  const hash = await argon2id({
    password: code.replace(/-/g, ""),
    salt: b64decode(saltB64),
    parallelism: 1,
    iterations: 3,
    memorySize: 65536,
    hashLength: nacl.secretbox.keyLength,
    outputType: "binary",
  });
  return b64(hash);
}

export async function sealWithRecoveryCode(secretB64: string, code: string): Promise<RecoveryCodeWrap> {
  const saltB64 = b64(nacl.randomBytes(16));
  const key = await deriveRecoveryKey(code, saltB64);
  const sealed = secretboxSeal(secretB64, key);
  return { salt: saltB64, nonce: sealed.nonce, ciphertext: sealed.ciphertext };
}

/**
 * Open a recovery wrap, or `null` — including when the wrap itself is malformed.
 *
 * The key derivation used to sit outside any `try`, so an undecodable `wrap.salt` *rejected* the
 * returned promise instead of resolving to `null`: a caller that only branched on `null` got an
 * unhandled rejection from a value it read off disk. Folded in on the same reasoning
 * `secretboxOpen` already applies one line later — a holder of a corrupt wrap can do nothing with
 * the distinction.
 *
 * The `catch` is deliberately broad, and the cost is worth stating: an *operational* failure of
 * Argon2 (a wasm module that will not instantiate) becomes `null` too, so the user is told
 * "wrong recovery code" when the truth is "this browser could not hash". Narrowing it to a salt
 * check would diverge from `cadre-crypto`'s `open_with_recovery_code`, which folds every
 * `derive_recovery_key` error into `None` — and the two implementations must answer identically
 * for a wrap either of them may have written. The write path is the compensating control:
 * `sealWithRecoveryCode` does *not* swallow, so a machine that cannot run Argon2 fails loudly
 * when it mints the wrap rather than only when someone tries to use it.
 */
export async function openWithRecoveryCode(wrap: RecoveryCodeWrap, code: string): Promise<string | null> {
  let key: string;
  try {
    key = await deriveRecoveryKey(code, wrap.salt);
  } catch {
    return null;
  }
  return secretboxOpen({ nonce: wrap.nonce, ciphertext: wrap.ciphertext }, key);
}

/**
 * Domain tag for the password derivation, keeping it a different function from the code one.
 *
 * Cheap insurance rather than a response to a real attack: a password that happened to equal a
 * recovery code would otherwise derive the same key, and the two wraps are stored side by side in
 * `UserRootWrap`. With the tag, a wrap of one kind is not openable by a passphrase of the other
 * even when the strings match, so a confused caller gets `null` instead of a plausible-looking
 * success on the wrong key.
 *
 * A NUL (`\u0000`) separates it from the password so no password can spell the boundary itself. Note the
 * separator is *inside* the argon2 password input, not the salt — the salt has to stay the random
 * per-wrap value that makes two accounts with the same password derive different keys.
 */
const ROOT_PASSWORD_DOMAIN = "cadre-root-password\u0000";

/**
 * Derive the key that wraps a user's root under their account password.
 *
 * # Why this is not `deriveRecoveryKey`
 *
 * **`deriveRecoveryKey` strips hyphens** (`code.replace(/-/g, "")`), because a recovery code is
 * rendered in hyphenated groups and a user retyping it should not have to reproduce the grouping.
 * A *password* is an exact string, so passing one through that function silently derives the key
 * for a different password — every password containing `-` would seal under a wrap it cannot
 * reopen, and the user would be told their correct password was wrong. That is the whole reason
 * this function exists rather than a `kind` parameter on the existing one.
 *
 * The Argon2id parameters are deliberately identical to `deriveRecoveryKey`'s (t=3, m=64 MiB,
 * p=1): they already exceed the OWASP argon2id floor, they are proven to run in this webview, and
 * one set of cost parameters is one thing to re-tune rather than two that can drift.
 *
 * # There is no Rust twin, on purpose
 *
 * `cadre-crypto` mirrors this package for everything the *daemon* needs, and the daemon never
 * derives a root from a password: it holds the root in `~/.cadre/accounts/<id>.json`, written by
 * the desktop app's enrolment. Only the client derives, so a Rust twin here would be speculative
 * code with no caller — and a golden vector pinning two implementations that agree because only
 * one of them is ever exercised.
 *
 * If a headless `cadre login` ever needs to unlock a root from a password, that is the point to
 * add the twin **and** a golden-vector section, in the same change, so the agreement is fenced
 * from the first commit rather than asserted.
 */
export async function deriveRootKeyFromPassword(password: string, saltB64: string): Promise<string> {
  const hash = await argon2id({
    password: ROOT_PASSWORD_DOMAIN + password,
    salt: b64decode(saltB64),
    parallelism: 1,
    iterations: 3,
    memorySize: 65536,
    hashLength: nacl.secretbox.keyLength,
    outputType: "binary",
  });
  return b64(hash);
}

/**
 * Seal a root key under an account password. Same wrap shape as the recovery-code one, so the
 * `UserRootWrap.wrap` column holds one document format whatever opened it.
 */
export async function sealRootWithPassword(secretB64: string, password: string): Promise<RecoveryCodeWrap> {
  const saltB64 = b64(nacl.randomBytes(16));
  const key = await deriveRootKeyFromPassword(password, saltB64);
  const sealed = secretboxSeal(secretB64, key);
  return { salt: saltB64, nonce: sealed.nonce, ciphertext: sealed.ciphertext };
}

/**
 * Open a password-sealed root, or `null` for the wrong password or a malformed wrap.
 *
 * Folds a derivation failure into `null` exactly as {@link openWithRecoveryCode} does, and for the
 * same reason: a holder of a corrupt wrap can do nothing with the distinction. The cost is the
 * same too — a webview that cannot instantiate the Argon2 wasm reports "wrong password" — and the
 * same compensating control applies, `sealRootWithPassword` not swallowing, so a machine that
 * cannot hash fails when it *writes* the wrap rather than only when someone tries to use it.
 *
 * **A `null` here is not proof the password is wrong.** It is also what a stale wrap returns — one
 * sealed under a previous password, which is the ordinary state after an email password reset. The
 * caller has to distinguish those by whether authentication succeeded, and only the client knows
 * that; see the stale-wrap rule in the identity design.
 */
export async function openRootWithPassword(wrap: RecoveryCodeWrap, password: string): Promise<string | null> {
  let key: string;
  try {
    key = await deriveRootKeyFromPassword(password, wrap.salt);
  } catch {
    return null;
  }
  return secretboxOpen({ nonce: wrap.nonce, ciphertext: wrap.ciphertext }, key);
}
