export const PROTOCOL_VERSION = "0.1.2";

/**
 * WebSocket close code used when a daemon refuses a connection for protocol-version skew.
 *
 * 4000-4999 is the range reserved for application use (RFC 6455 §7.4.2), and 4426 is chosen to
 * echo HTTP 426 "Upgrade Required" so the number is readable in a packet capture or a browser
 * console. Its purpose is to make a refusal **distinguishable from a network failure**: a dropped
 * connection, a firewall, or a non-CADRE listener never produces 4426, so a client seeing it knows
 * the daemon spoke and said no rather than never answering.
 */
export const PROTOCOL_MISMATCH_CLOSE_CODE = 4426;

export interface ParsedProtocolVersion {
  major: number;
  minor: number;
  patch: number;
}

/** `"0.1.0"` -> `{major:0,minor:1,patch:0}`. `null` for anything that is not exactly `X.Y.Z`. */
export function parseProtocolVersion(value: string): ParsedProtocolVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export type ProtocolCompatibility =
  /** Byte-identical versions. */
  | "same"
  /** Differs only in patch: additive/bug-fix changes only, both ends parse each other's frames. */
  | "patch-skew"
  /** A difference the wire cannot absorb. The connection is refused. */
  | "incompatible"
  /** At least one side is not `X.Y.Z`. Treated as incompatible: an unreadable version is not a
   *  version we can reason about, and guessing is how skew becomes an unrelated symptom later. */
  | "unparsable";

/**
 * The skew policy, in one function.
 *
 * **While the protocol is 0.x, a differing minor is incompatible; only patch may differ.** This is
 * semver's own 0.x rule — before 1.0.0 the minor field carries the breaking changes that major
 * carries afterwards — and it is the conservative reading, which is the right default for a wire
 * format whose failure mode is a command the peer silently cannot parse. From 1.0.0 onwards the
 * usual rule applies: same major is compatible, because minor becomes additive-only by contract
 * (see the compatibility policy in
 * `docs/superpowers/specs/2026-08-08-runtime-transport-distribution-decisions.md` §8).
 *
 * The alternative — accept any 0.x and let zod reject individual frames — was rejected because zod
 * failures are *silent drops* at the frame boundary: `decodeClientFrame` returns null and the
 * command evaporates. The user then sees a hung request, not a version problem. Refusing at the
 * handshake converts an unbounded set of confusing symptoms into one legible message.
 */
export function protocolCompatibility(a: string, b: string): ProtocolCompatibility {
  // Parse before the equality shortcut, or two peers reporting the *same* garbage string would be
  // called compatible — contradicting the rule one line down that an unreadable version is not one
  // we reason about. Unreachable in practice (one side is always PROTOCOL_VERSION), but a pure
  // function whose contract is true only for reachable inputs is a trap for the next caller.
  const left = parseProtocolVersion(a);
  const right = parseProtocolVersion(b);
  if (!left || !right) return "unparsable";
  if (a === b) return "same";
  if (left.major !== right.major) return "incompatible";
  if (left.major === 0) return left.minor === right.minor ? "patch-skew" : "incompatible";
  return "patch-skew";
}

/** True when two peers may talk to each other. See {@link protocolCompatibility}. */
export function isProtocolCompatible(a: string, b: string): boolean {
  const verdict = protocolCompatibility(a, b);
  return verdict === "same" || verdict === "patch-skew";
}

/**
 * Human-readable half of a refusal. Deliberately names **both** versions and what to do, because a
 * refusal that says only "incompatible" sends the reader back to the same guessing the gate exists
 * to end.
 */
export function describeProtocolMismatch(daemonVersion: string, clientVersion: string): string {
  const verdict = protocolCompatibility(daemonVersion, clientVersion);
  const rule = verdict === "unparsable"
    ? "one of these is not a semver X.Y.Z string"
    : "while the protocol is 0.x, a differing minor version is a breaking change";
  return `daemon speaks protocol ${daemonVersion}, this client speaks ${clientVersion} — ${rule}`;
}

/** The remediation half of a refusal. */
export const PROTOCOL_MISMATCH_HINT =
  "update both sides to the same CADRE release, then `cadre daemon restart`";
