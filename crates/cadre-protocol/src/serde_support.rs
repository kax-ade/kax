//! The one serde helper the generated code needs.

use serde::{Deserialize, Deserializer};

/// The path [`crate::codegen`] writes into `#[serde(deserialize_with = ...)]`.
///
/// A constant rather than a literal in the generator's format string so that moving this
/// function is a compile error in the generator instead of a broken attribute in the generated
/// file, which would only surface as a `cargo build` failure after regeneration.
pub const REQUIRED_NULLABLE: &str = "crate::serde_support::required_nullable";

/// Deserialize a field that must be *present* and may be `null`.
///
/// serde's derive treats a plain `Option<T>` field as optional — measured: `{}` deserialises to
/// `None` with no attribute at all — so `Option<T>` alone cannot say "required, nullable". Four
/// fields in the artifact are exactly that (`AuthKeyInfo.revokedAt`, `DeviceInfo.revokedAt`,
/// `Turn.holder`, `Turn.expiresAt`): they are in `required` and their schema is
/// `anyOf: [X, {"type": "null"}]`.
///
/// Naming a `deserialize_with` restores the requirement, because serde has nothing to call when
/// the key is absent and reports the missing field. The distinction matters: a peer that omits
/// `revokedAt` is not saying "not revoked", it is speaking a different protocol.
///
/// # Errors
///
/// Propagates the deserializer's error for a value that is neither `null` nor a `T`.
pub fn required_nullable<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer)
}

/// The path [`crate::codegen`] writes for a field that may be absent *or* `null`.
pub const NULLABLE_OPTIONAL: &str = "crate::serde_support::nullable_optional";

/// Deserialize a `.nullable().optional()` field, keeping absent and `null` apart.
///
/// Two sites: `EnrollMachineWithKeyResponse.membership` (`relay.ts:565`) and
/// `WorkspaceArchiveSettingsRequest.orgRecoveryPublicKey` (`relay.ts:888`). Both are
/// `.nullable().optional()`, and **zod keeps the difference**: parsing `{"x": null}` yields an
/// object with `x: null`, parsing `{}` yields one with no `x` at all. A plain `Option<T>`
/// collapses the two — serde reads a `null` as `None`, and `skip_serializing_if` then omits the
/// key — so a Rust peer would silently rewrite a peer's explicit `null` into an absent field on
/// the way back out. That is `schema/README.md` gap 4's failure mode (a value crossing a trust
/// boundary in a shape the TypeScript would not have produced), reached by a different route.
///
/// Hence `Option<Option<T>>`: the outer layer is presence, the inner is nullness. The `default`
/// supplies the outer `None` for an absent key; this function is only ever called when the key
/// *is* present, so it can wrap unconditionally.
///
/// # Errors
///
/// Propagates the deserializer's error for a value that is neither `null` nor a `T`.
pub fn nullable_optional<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    #[derive(Debug, Deserialize)]
    struct Probe {
        #[serde(deserialize_with = "super::required_nullable")]
        value: Option<bool>,
    }

    #[derive(Debug, Deserialize)]
    struct Bare {
        #[allow(dead_code)]
        value: Option<bool>,
    }

    #[derive(Debug, serde::Serialize, Deserialize)]
    struct Nullish {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "super::nullable_optional"
        )]
        value: Option<Option<bool>>,
    }

    /// Absent, `null` and a value are three outcomes, and they survive a round trip as three.
    #[test]
    fn nullable_optional_keeps_absent_and_null_apart() {
        let cases = [("{}", "{}"), (r#"{"value":null}"#, r#"{"value":null}"#), (r#"{"value":true}"#, r#"{"value":true}"#)];
        for (input, want) in cases {
            let parsed: Nullish = serde_json::from_str(input).unwrap();
            assert_eq!(serde_json::to_string(&parsed).unwrap(), want, "round trip of {input}");
        }
        assert!(serde_json::from_str::<Nullish>("{}").unwrap().value.is_none());
        assert_eq!(serde_json::from_str::<Nullish>(r#"{"value":null}"#).unwrap().value, Some(None));
    }

    /// The measurement the helper exists for, pinned: a bare `Option` accepts an absent key and
    /// the helper does not. If a future serde release changes either half, this says so.
    #[test]
    fn a_bare_option_is_optional_and_the_helper_is_not() {
        assert!(serde_json::from_str::<Bare>("{}").is_ok());
        assert!(serde_json::from_str::<Probe>("{}").is_err());
        assert!(serde_json::from_str::<Probe>(r#"{"value": null}"#).unwrap().value.is_none());
        assert_eq!(
            serde_json::from_str::<Probe>(r#"{"value": true}"#).unwrap().value,
            Some(true)
        );
    }
}
