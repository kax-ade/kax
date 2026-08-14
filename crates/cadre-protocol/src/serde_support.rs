//! The serde helpers the generated code needs — one per cell of presence x nullness that
//! `Option<T>` alone gets wrong.
//!
//! | in `required` | `.nullable()` | generated | helper |
//! |---|---|---|---|
//! | yes | no | `T` | none needed |
//! | yes | yes | `Option<T>` | [`required_nullable`] |
//! | no | yes | `Option<Option<T>>` | [`nullable_optional`] |
//! | no | no | `Option<T>` | [`optional_non_null`] |
//!
//! Three of the four need one because serde's `Option` conflates absence with `null` in both
//! directions, and zod does not.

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

/// The path [`crate::codegen`] writes for a field that may be absent but may not be `null`.
pub const OPTIONAL_NON_NULL: &str = "crate::serde_support::optional_non_null";

/// Deserialize an optional, non-nullable field: absent is fine, present-and-`null` is not.
///
/// The largest of the four cases — 101 fields — and the one that looks like it needs no help.
/// It does. `#[serde(default)] value: Option<T>` reads `{"value": null}` as `None`, and
/// `skip_serializing_if` then omits the key, so a Rust peer accepted a message that zod and the
/// artifact both reject and echoed it back in a shape the TypeScript would never have produced.
/// That is the same failure `schema/README.md` gap 4 describes, reached by a third route.
///
/// This is *not* the `minLength` case, which the crate deliberately leaves to the validator. The
/// type system already rejects `{"value": 7}` for a `String` field — `null` was the one wrong
/// *type* that got through, because of `Option`'s serde semantics rather than any decision. And
/// "validate first" cannot contain it here: `jsonschema` is a dev-dependency, so a consumer of
/// this crate has no validator to run from it and will reach for `from_value` directly.
///
/// Deserializing `T` rather than `Option<T>` is the whole mechanism: `T::deserialize` rejects a
/// `null` with serde's own "invalid type: null" message, and the `Some` is unconditional because
/// serde only calls this when the key is present.
///
/// # Errors
///
/// Propagates the deserializer's error, including for an explicit `null`.
pub fn optional_non_null<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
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
        value: Option<bool>,
    }

    /// `clippy::pedantic`'s `option_option` says to use a custom enum "if you need to
    /// distinguish all 3 cases". Distinguishing all three cases is the entire point here, and
    /// the generated types use `Option<Option<T>>` for exactly that — the lint does not fire on
    /// them only because `avoid_breaking_exported_api` skips `pub` items. This local mirror of
    /// the generated shape has to say so out loud rather than diverge from what it mirrors.
    #[allow(clippy::option_option)]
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

    #[derive(Debug, PartialEq, serde::Serialize, Deserialize)]
    struct Optional {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "super::optional_non_null"
        )]
        value: Option<bool>,
    }

    /// Absent is a value's absence; `null` is a type error. The two must not be the same answer.
    ///
    /// The `Bare` comparison is the measurement, not decoration: without the helper both inputs
    /// parse, and both serialise back to `{}`.
    #[test]
    fn optional_non_null_accepts_absence_and_refuses_null() {
        let absent: Optional = serde_json::from_str("{}").expect("absent is what optional means");
        assert_eq!(absent.value, None);
        assert_eq!(serde_json::to_string(&absent).unwrap(), "{}");

        let present: Optional = serde_json::from_str(r#"{"value":true}"#).expect("a value");
        assert_eq!(present.value, Some(true));
        assert_eq!(serde_json::to_string(&present).unwrap(), r#"{"value":true}"#);

        let error = serde_json::from_str::<Optional>(r#"{"value":null}"#)
            .expect_err("zod and the artifact both reject a present null here");
        assert!(error.to_string().contains("null"), "{error}");

        // What the field would do without the helper, so the difference is on the record.
        let collapsed: Bare = serde_json::from_str(r#"{"value":null}"#).expect("serde is lenient");
        assert!(collapsed.value.is_none(), "a bare Option reads null as absent");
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
