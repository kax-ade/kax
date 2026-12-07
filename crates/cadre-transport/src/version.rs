//! The protocol-version skew gate. Port of `packages/protocol/src/version.ts`.
//!
//! **This module is here under protest, and the protest is the documentation.** It belongs in
//! `cadre-protocol`, next to the types it versions. It is not there because that crate is
//! generated *mechanically from the JSON Schema artifact*, and `PROTOCOL_VERSION`,
//! `isProtocolCompatible` and `describeProtocolMismatch` are none of them expressible as a schema
//! keyword — they are policy over a string, and there is no `$def` for them to be derived from.
//! Adding a hand-written module to a crate whose whole claim is "nothing in here is hand-written"
//! would cost more than the duplication does.
//!
//! The consequence to watch: [`PROTOCOL_VERSION`] is a **second copy** of a constant whose first
//! copy is `packages/protocol/src/version.ts:1`. `the_pinned_constants_match_the_typescript_source`
//! reads the TypeScript source and compares, so the copy cannot drift silently — it is checked
//! against the file rather than against a memory of it. When `cadre-protocol` grows a home for
//! policy, this moves there and the test moves with it.

/// The protocol version this build speaks.
pub const PROTOCOL_VERSION: &str = "0.1.2";

/// WebSocket close code used when a daemon refuses a connection for protocol-version skew.
///
/// 4000-4999 is the range reserved for application use (RFC 6455 §7.4.2), and 4426 echoes HTTP 426
/// "Upgrade Required" so the number is readable in a packet capture. Its purpose is to make a
/// refusal **distinguishable from a network failure**: a dropped connection, a firewall, or a
/// non-CADRE listener never produces 4426, so a client seeing it knows the daemon spoke and said
/// no rather than never answering.
pub const PROTOCOL_MISMATCH_CLOSE_CODE: u16 = 4426;

/// The remediation half of a refusal.
pub const PROTOCOL_MISMATCH_HINT: &str =
    "update both sides to the same CADRE release, then `cadre daemon restart`";

/// `"0.1.0"` -> `(0, 1, 0)`. `None` for anything that is not exactly `X.Y.Z`.
///
/// `u64` rather than `u32`, and parsed rather than regex-matched: the TypeScript's
/// `/^(\d+)\.(\d+)\.(\d+)$/` accepts an arbitrarily long run of digits and `Number()` then turns
/// `"99999999999999999999"` into a float. A `u32::from_str` would refuse that string where the
/// TypeScript accepts it, and a refusal reported as "unparsable" says the wrong thing about why
/// the peer was rejected. `u64` moves the boundary far past any version anybody will write, and
/// the overflow case still lands on `unparsable`, which is the same verdict.
#[must_use]
pub fn parse_protocol_version(value: &str) -> Option<(u64, u64, u64)> {
    // `.trim()` first, matching the TypeScript. Note it trims only the *ends*: `"0. 1.0"` is
    // unparsable in both.
    let mut parts = value.trim().split('.');
    let major = parse_digits(parts.next()?)?;
    let minor = parse_digits(parts.next()?)?;
    let patch = parse_digits(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// `\d+` exactly: non-empty, all ASCII digits, no sign and no whitespace.
///
/// `u64::from_str` alone would accept `"+1"`, which `/^\d+$/` refuses.
fn parse_digits(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

/// The verdict of [`protocol_compatibility`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProtocolCompatibility {
    /// Byte-identical versions.
    Same,
    /// Differs only in patch: additive/bug-fix changes only, both ends parse each other's frames.
    PatchSkew,
    /// A difference the wire cannot absorb. The connection is refused.
    Incompatible,
    /// At least one side is not `X.Y.Z`. Treated as incompatible: an unreadable version is not a
    /// version we can reason about, and guessing is how skew becomes an unrelated symptom later.
    Unparsable,
}

/// The skew policy, in one function.
///
/// **While the protocol is 0.x, a differing minor is incompatible; only patch may differ.** This
/// is semver's own 0.x rule — before 1.0.0 the minor field carries the breaking changes that major
/// carries afterwards — and it is the conservative reading, which is the right default for a wire
/// format whose failure mode is a command the peer silently cannot parse. From 1.0.0 onwards the
/// usual rule applies: same major is compatible, because minor becomes additive-only by contract.
///
/// The alternative — accept any 0.x and let the decoder reject individual frames — was rejected
/// because decode failures are *silent drops* at the frame boundary:
/// [`crate::frame::decode_client_frame`] returns `None` and the command evaporates. The user then
/// sees a hung request, not a version problem.
#[must_use]
pub fn protocol_compatibility(a: &str, b: &str) -> ProtocolCompatibility {
    // Parse before the equality shortcut, or two peers reporting the *same* garbage string would
    // be called compatible — contradicting the rule one line down that an unreadable version is
    // not one we reason about.
    let (Some(left), Some(right)) = (parse_protocol_version(a), parse_protocol_version(b)) else {
        return ProtocolCompatibility::Unparsable;
    };
    if a == b {
        return ProtocolCompatibility::Same;
    }
    if left.0 != right.0 {
        return ProtocolCompatibility::Incompatible;
    }
    if left.0 == 0 {
        if left.1 == right.1 {
            return ProtocolCompatibility::PatchSkew;
        }
        return ProtocolCompatibility::Incompatible;
    }
    ProtocolCompatibility::PatchSkew
}

/// True when two peers may talk to each other. See [`protocol_compatibility`].
#[must_use]
pub fn is_protocol_compatible(a: &str, b: &str) -> bool {
    matches!(
        protocol_compatibility(a, b),
        ProtocolCompatibility::Same | ProtocolCompatibility::PatchSkew
    )
}

/// Human-readable half of a refusal. Deliberately names **both** versions and what to do, because
/// a refusal that says only "incompatible" sends the reader back to the same guessing the gate
/// exists to end.
///
/// The em dash is not decoration: this string is compared byte-for-byte against the TypeScript's
/// in `the_refusal_text_names_both_versions_and_the_rule`, and it is also the string that gets truncated to
/// 123 UTF-8 bytes for the close reason — so a multi-byte character in it is load-bearing for
/// that test too.
#[must_use]
pub fn describe_protocol_mismatch(daemon_version: &str, client_version: &str) -> String {
    let rule = if protocol_compatibility(daemon_version, client_version)
        == ProtocolCompatibility::Unparsable
    {
        "one of these is not a semver X.Y.Z string"
    } else {
        "while the protocol is 0.x, a differing minor version is a breaking change"
    };
    format!("daemon speaks protocol {daemon_version}, this client speaks {client_version} — {rule}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The version policy's own table, from `version.compat.test.ts`.
    #[test]
    fn the_skew_policy_matches_the_typescripts_table() {
        use ProtocolCompatibility::{Incompatible, PatchSkew, Same, Unparsable};
        let cases = [
            ("0.1.0", "0.1.0", Same),
            ("0.1.0", "0.1.9", PatchSkew),
            ("0.1.9", "0.1.0", PatchSkew),
            // While 0.x, a differing minor is a breaking change — semver's own 0.x rule.
            ("0.1.0", "0.2.0", Incompatible),
            ("0.2.0", "0.1.0", Incompatible),
            ("0.1.0", "1.1.0", Incompatible),
            // From 1.0.0 the usual rule applies: same major is compatible.
            ("1.1.0", "1.2.0", PatchSkew),
            ("1.0.0", "2.0.0", Incompatible),
            ("0.1.0", "nonsense", Unparsable),
            ("", "0.1.0", Unparsable),
            ("0.1", "0.1.0", Unparsable),
            ("0.1.0.0", "0.1.0", Unparsable),
            // Parsed *before* the equality shortcut, so two peers reporting the same garbage are
            // not called compatible.
            ("garbage", "garbage", Unparsable),
        ];
        for (a, b, want) in cases {
            assert_eq!(protocol_compatibility(a, b), want, "{a} vs {b}");
            assert_eq!(
                is_protocol_compatible(a, b),
                matches!(want, Same | PatchSkew),
                "{a} vs {b}"
            );
        }
    }

    /// `/^(\d+)\.(\d+)\.(\d+)$/` after a `.trim()`, and nothing looser.
    ///
    /// `u64::from_str` on its own would accept `"+1"` and `" 1"`, both of which the regex refuses;
    /// this is the test that says the hand-rolled parser is the regex and not merely near it.
    #[test]
    fn the_parser_is_the_typescripts_regex() {
        assert_eq!(parse_protocol_version("0.1.0"), Some((0, 1, 0)));
        assert_eq!(
            parse_protocol_version("  0.1.0  "),
            Some((0, 1, 0)),
            "trimmed at the ends"
        );
        assert_eq!(parse_protocol_version("10.20.30"), Some((10, 20, 30)));
        assert_eq!(
            parse_protocol_version("00.01.00"),
            Some((0, 1, 0)),
            "leading zeroes are digits"
        );
        for bad in [
            "",
            "0.1",
            "0.1.0.0",
            "0.1.x",
            "v0.1.0",
            "0.1.0-rc1",
            "+0.1.0",
            "0.+1.0",
            "0. 1.0",
            "0.1.0 beta",
            "-1.0.0",
            "0..0",
            ".1.0",
        ] {
            assert_eq!(parse_protocol_version(bad), None, "{bad:?}");
        }
    }

    /// A refusal names both versions and the remedy, and says *which rule* it applied.
    #[test]
    fn the_refusal_text_names_both_versions_and_the_rule() {
        let skew = describe_protocol_mismatch("0.1.0", "0.2.0");
        assert_eq!(
            skew,
            "daemon speaks protocol 0.1.0, this client speaks 0.2.0 — while the protocol is 0.x, a differing minor version is a breaking change"
        );
        let garbage = describe_protocol_mismatch("0.1.0", "wat");
        assert_eq!(
            garbage,
            "daemon speaks protocol 0.1.0, this client speaks wat — one of these is not a semver X.Y.Z string"
        );
    }

    /// The three constants and the two refusal strings are a **second copy** of
    /// `packages/protocol/src/version.ts`. This reads that file and compares, so the copy cannot
    /// drift silently — the failure mode a duplicated constant otherwise has.
    #[test]
    fn the_pinned_constants_match_the_typescript_source() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/src/version.ts");
        let source = std::fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("reading {}: {err}", path.display()));

        assert!(
            source.contains(&format!(
                "export const PROTOCOL_VERSION = \"{PROTOCOL_VERSION}\";"
            )),
            "PROTOCOL_VERSION has drifted from {}",
            path.display()
        );
        assert!(
            source.contains(&format!(
                "export const PROTOCOL_MISMATCH_CLOSE_CODE = {PROTOCOL_MISMATCH_CLOSE_CODE};"
            )),
            "the close code has drifted"
        );
        assert!(
            source.contains(PROTOCOL_MISMATCH_HINT),
            "the remediation hint has drifted"
        );
        // The two halves of the reason string, which a template literal splits across lines here
        // and does not there.
        assert!(source.contains("one of these is not a semver X.Y.Z string"));
        assert!(source
            .contains("while the protocol is 0.x, a differing minor version is a breaking change"));
        assert!(
            source.contains("daemon speaks protocol ${daemonVersion}, this client speaks ${clientVersion} — ${rule}"),
            "the reason template has drifted, em dash included"
        );
    }
}
