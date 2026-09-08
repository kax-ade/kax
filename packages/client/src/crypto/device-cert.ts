import { b64, signDetached, utf8ToBytes, verifyDetached } from "@cadre/crypto";
import type { DeviceCertBody } from "@cadre/protocol";

/**
 * Device certificates: the account root's signature over a device key.
 *
 * # What problem this solves
 *
 * A key grant is sealed to a device public key that the **relay** supplied. So "which keys belong
 * to this user" was a question only the relay answered, and a relay that inserted a row into its
 * own device table would be sealed a grant by every daemon that read the list -- the session key,
 * to a key the relay holds. Nothing in the protocol contradicted it.
 *
 * A certificate makes the answer come from the account instead. The signature is made by the
 * user's root, whose public half is `User.recoveryPublicKey` and whose secret half the relay never
 * receives, so the relay can store and serve certificates and cannot forge one.
 *
 * # The canonical form is the format
 *
 * Both halves below build the signed bytes through {@link canonicalCertBytes} and neither
 * serialises a certificate any other way. Two implementations that order the members differently
 * produce different bytes, every verification fails, and the failure looks like a bad key rather
 * than a spelling disagreement -- so the ordering lives in exactly one function, and
 * `DeviceCertBody`'s declaration order is what it follows.
 *
 * **Member order is not the only thing a second implementation has to match**, and the rest is
 * written down here because it is invisible from the type. Raised in review:
 *
 * - The signed message is the **UTF-8 bytes of that JSON**, not a base64 of them.
 *   `signDetached` takes its message base64-encoded and decodes before signing, so the `b64(...)`
 *   below is a transport detail of that function and not part of the format.
 * - `JSON.stringify` escaping is the reference. Go's `json.Marshal` escapes `<`, `>` and `&` by
 *   default and would produce different bytes; a Go verifier needs an encoder with
 *   `SetEscapeHTML(false)`.
 *
 * That difference is unreachable for the values this body actually carries -- two cuids, two
 * base64 keys and an ISO-8601 timestamp, none of which can contain a character the two encoders
 * disagree about. So the format is safe today and would stop being safe the moment a member with a
 * free-text value is added, which is the change that should bring a shared canonicaliser with it.
 */
function canonicalCertBytes(body: DeviceCertBody): Uint8Array {
  // Written out member by member rather than `JSON.stringify(body)`: a caller passing an object
  // built in a different order, or carrying an extra property, would otherwise sign different
  // bytes from the ones a verifier reconstructs.
  return utf8ToBytes(
    JSON.stringify({
      userId: body.userId,
      deviceId: body.deviceId,
      devicePublicKey: body.devicePublicKey,
      upk: body.upk,
      issuedAt: body.issuedAt,
    }),
  );
}

/**
 * Sign a device key with the account root.
 *
 * `usk` is the root secret (`server.usk ?? server.recoverySecretKey`), the same 64-byte ed25519 key
 * `sealWithRecoveryCode` wraps -- so only a device that already holds the root can issue one, which
 * is the property the approval handshake is built on.
 */
export function issueDeviceCert(
  usk: string,
  body: DeviceCertBody,
): { cert: DeviceCertBody; sig: string } {
  return { cert: body, sig: signDetached(b64(canonicalCertBytes(body)), usk) };
}

/**
 * Verify a certificate against a **pinned** root, answering why rather than just whether.
 *
 * The distinct reasons are not decoration: a daemon logs them, and "this names a different root"
 * needs a different response from "the signature is wrong". The first is an account whose root was
 * reset -- expected, recoverable by re-enrolling that machine -- while the second is either
 * corruption or a forgery attempt, and treating them as one failure would bury the second in the
 * noise of the first.
 */
export type CertVerdict =
  | "ok"
  | "no-cert"
  | "wrong-account"
  | "wrong-root"
  | "wrong-device"
  | "bad-signature";

export function verifyDeviceCert(input: {
  /** The root this verifier trusts, pinned at enrolment. */
  pinnedUpk: string;
  /**
   * The account the certificate is supposed to belong to.
   *
   * Compared rather than merely signed over, and that is a correction: the first version signed
   * `userId` into the body, claimed here that doing so closed the cross-account substitution, and
   * never looked at it again. Raised in review. Signing a field binds it to the *signature*; it
   * takes a comparison to bind the certificate to the account being verified, and without one a
   * genuine certificate for `u-1` verifies inside `u-2`'s device listing whenever the two share a
   * root.
   */
  userId: string;
  /** The device the certificate is supposed to be about. */
  deviceId: string | undefined;
  devicePublicKey: string;
  cert?: DeviceCertBody;
  sig?: string;
}): CertVerdict {
  if (input.cert === undefined || input.sig === undefined) return "no-cert";
  if (input.cert.userId !== input.userId) return "wrong-account";
  // Before the signature check, because a certificate for a *different* root will also fail the
  // signature and the less specific answer would win the race to be reported.
  if (input.cert.upk !== input.pinnedUpk) return "wrong-root";
  /*
   * The certificate has to be about the key we are actually going to seal to. Without this, a
   * relay could serve device A's valid certificate beside device B's public key and a verifier
   * that only checked the signature would accept it -- which is the whole substitution the
   * certificate exists to prevent.
   *
   * `deviceId` is compared only when the caller has one: `DeviceKey.deviceId` is optional on the
   * wire, and refusing a certificate because the *listing* omitted an id would reject a valid one
   * for a reason that has nothing to do with the account.
   */
  if (input.cert.devicePublicKey !== input.devicePublicKey) return "wrong-device";
  if (input.deviceId !== undefined && input.cert.deviceId !== input.deviceId) return "wrong-device";

  return verifyDetached(b64(canonicalCertBytes(input.cert)), input.sig, input.pinnedUpk)
    ? "ok"
    : "bad-signature";
}
