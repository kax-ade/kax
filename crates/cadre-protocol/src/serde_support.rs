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
//!
//! [`optional_degrading`] is a fifth, and it is not a cell of that table: it is the one field
//! shape whose zod schema carries `.catch(undefined)`, where an *unparseable* value is not an
//! error at all. See [`crate::codegen::OPEN_ENUMS`].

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

/// The path [`crate::codegen`] writes for an optional field whose type a peer may extend.
pub const OPTIONAL_DEGRADING: &str = "crate::serde_support::optional_degrading";

/// Deserialize an optional field that **degrades** rather than failing: anything this build
/// cannot read becomes `None`, exactly as zod's `.catch(undefined)` does.
///
/// One field shape in the protocol, three sites: `pathStyle` on `DaemonInfoResult`,
/// `MachineInfo` and `UplinkHello`, all of them `PathStyleField`
/// (`packages/protocol/src/paths.ts`) — `PathStyle.optional().catch(undefined)`. The `.catch`
/// exists so a daemon naming a path style this build has never heard of cannot fail the *whole*
/// message and take a machine's row with it (the additive rule, DESIGN.md §8, decisions §8).
///
/// Without it the two implementations answer the same bytes differently, which is the bug this
/// helper closes (#108): TypeScript keeps the capabilities, URL and session list out of an
/// `uplink.hello` carrying `pathStyle: "plan9"`, while a generated peer built from the artifact
/// alone gets serde's `unknown variant` and rejects the message entire. The daemon then simply
/// looks broken.
///
/// # Why the degrade is "any unparseable value", not "an unknown enum string"
///
/// Because that is what zod does, measured against `packages/protocol/src`:
/// `PathStyleField.parse` answers `undefined` for `"plan9"`, for `null`, for `7` and for `{}`.
/// `.catch()` wraps the whole schema, so it swallows a type error as readily as an unknown
/// member. Restricting the degrade to unknown *strings* here would reintroduce the asymmetry
/// one input class at a time.
///
/// # Why not `#[serde(other)]`
///
/// It works — measured — on this crate's externally tagged unit-only enums, but it degrades to a
/// `PathStyle::Unknown` *value*, and serde then writes that value back out as the string
/// `"Unknown"`. That is a token no producer defines and no artifact accepts, and it is a second
/// divergence from TypeScript, which drops the key. `None` is the faithful rendering of
/// `undefined`, and `skip_serializing_if = "Option::is_none"` makes the round trip drop the key
/// the same way zod's strip does. It also keeps [`crate::generated::PathStyle`] itself closed,
/// so the openness stays a property of the *field* — which is where `.catch()` is written.
///
/// # Errors
///
/// Only if the value is not readable as JSON at all. A well-formed value that is not a `T` is
/// not an error here; that is the point.
pub fn optional_degrading<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    // Via `Value` rather than `T::deserialize(deserializer).ok()`: a failed `T::deserialize`
    // leaves the underlying deserializer part-way through the value, and serde gives no way to
    // rewind it. Buffering into `Value` first is what makes "try, and shrug on failure" sound.
    let raw = serde_json::Value::deserialize(deserializer)?;
    Ok(T::deserialize(raw).ok())
}

/// The payload of a generated open enum's `Unknown` arm — a member this build does not know.
///
/// # Why a newtype with a private field rather than a bare `String`
///
/// The first version was `Unknown(String)`, and it let a caller construct
/// `ToolKind::Unknown("read".into())`: a value that serialises exactly like `ToolKind::Read`,
/// compares unequal to it, hashes and orders differently, answers `false` to `is_known`, and —
/// where a projection matches on the named variant — takes the wrong branch. Documenting that
/// as a caller error did not contain it, because the invalid state was publicly constructible.
/// (Raised by an independent review.)
///
/// With the field private, the *only* construction outside this crate is decoding, and the
/// generated `From<String>` reaches this arm exclusively for a member no variant claimed. So
/// the invariant "an `Unknown` never holds a known member" holds by construction, and the
/// derived `PartialEq`/`Hash`/`Ord` on every generated open enum are sound.
///
/// Matching is unaffected: `ToolKind::Unknown(member) => member.as_str()` still works, because
/// the *variant* is public even though the field is not.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize)]
#[serde(transparent)]
pub struct UnknownMember(String);

impl UnknownMember {
    /// Construct one. `pub(crate)` so only the generated `From<String>` — which has already
    /// established that no known variant claims this value — can reach it.
    #[must_use]
    pub(crate) fn new(value: String) -> Self {
        Self(value)
    }

    /// The wire string, verbatim.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Display for UnknownMember {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for UnknownMember {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

/// Extract a top-level string `"sessionId"` field from a serializable protocol message without
/// allocating a `serde_json::Value` tree.
///
/// Designed for CADRE's generated untagged protocol unions (`DaemonEvent`, `ClientCommand`) and
/// flat structs/maps without duplicate `"sessionId"` keys. Short-circuits as soon as `"sessionId"`
/// is observed so large payload fields are never traversed, and ignores externally tagged enum
/// variants whose inner fields are nested rather than top-level.
#[must_use]
pub fn extract_top_level_session_id<T: serde::Serialize + ?Sized>(value: &T) -> Option<String> {
    match value.serialize(TopLevelSessionIdSerializer) {
        Ok(()) => None,
        Err(ExtractStop::Found(id)) => Some(id),
        Err(ExtractStop::MatchedKey | ExtractStop::Other) => None,
    }
}

#[derive(Debug)]
enum ExtractStop {
    Found(String),
    MatchedKey,
    Other,
}

impl std::fmt::Display for ExtractStop {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("session id extraction stopped")
    }
}

impl std::error::Error for ExtractStop {}

impl serde::ser::Error for ExtractStop {
    fn custom<T: std::fmt::Display>(_msg: T) -> Self {
        Self::Other
    }
}

struct TopLevelSessionIdSerializer;

impl serde::Serializer for TopLevelSessionIdSerializer {
    type Ok = ();
    type Error = ExtractStop;
    type SerializeSeq = IgnoreCompound;
    type SerializeTuple = IgnoreCompound;
    type SerializeTupleStruct = IgnoreCompound;
    type SerializeTupleVariant = IgnoreCompound;
    type SerializeMap = TopLevelMap;
    type SerializeStruct = TopLevelStruct;
    type SerializeStructVariant = IgnoreCompound;

    fn serialize_bool(self, _: bool) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i8(self, _: i8) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i16(self, _: i16) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i32(self, _: i32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i64(self, _: i64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u8(self, _: u8) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u16(self, _: u16) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u32(self, _: u32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u64(self, _: u64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_f32(self, _: f32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_f64(self, _: f64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_char(self, _: char) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_str(self, _: &str) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_bytes(self, _: &[u8]) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_none(self) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_some<T: serde::Serialize + ?Sized>(self, v: &T) -> Result<(), ExtractStop> {
        v.serialize(self)
    }
    fn serialize_unit(self) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_unit_struct(self, _: &'static str) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_unit_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_newtype_struct<T: serde::Serialize + ?Sized>(
        self,
        _: &'static str,
        v: &T,
    ) -> Result<(), ExtractStop> {
        v.serialize(self)
    }
    fn serialize_newtype_variant<T: serde::Serialize + ?Sized>(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: &T,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_seq(self, _: Option<usize>) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple(self, _: usize) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_map(self, _: Option<usize>) -> Result<TopLevelMap, ExtractStop> {
        Ok(TopLevelMap { match_next: false })
    }
    fn serialize_struct(self, _: &'static str, _: usize) -> Result<TopLevelStruct, ExtractStop> {
        Ok(TopLevelStruct)
    }
    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
}

struct TopLevelStruct;

impl serde::ser::SerializeStruct for TopLevelStruct {
    type Ok = ();
    type Error = ExtractStop;

    fn serialize_field<T: serde::Serialize + ?Sized>(
        &mut self,
        key: &'static str,
        value: &T,
    ) -> Result<(), ExtractStop> {
        if key == "sessionId" {
            value.serialize(CaptureStringSerializer)
        } else {
            Ok(())
        }
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}

impl serde::ser::SerializeStructVariant for TopLevelStruct {
    type Ok = ();
    type Error = ExtractStop;

    fn serialize_field<T: serde::Serialize + ?Sized>(
        &mut self,
        key: &'static str,
        value: &T,
    ) -> Result<(), ExtractStop> {
        if key == "sessionId" {
            value.serialize(CaptureStringSerializer)
        } else {
            Ok(())
        }
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}

struct TopLevelMap {
    match_next: bool,
}

impl serde::ser::SerializeMap for TopLevelMap {
    type Ok = ();
    type Error = ExtractStop;

    fn serialize_key<T: serde::Serialize + ?Sized>(&mut self, key: &T) -> Result<(), ExtractStop> {
        self.match_next = matches!(
            key.serialize(IsSessionIdKeySerializer),
            Err(ExtractStop::MatchedKey)
        );
        Ok(())
    }

    fn serialize_value<T: serde::Serialize + ?Sized>(
        &mut self,
        value: &T,
    ) -> Result<(), ExtractStop> {
        if self.match_next {
            self.match_next = false;
            value.serialize(CaptureStringSerializer)
        } else {
            Ok(())
        }
    }

    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}

struct IsSessionIdKeySerializer;

impl serde::Serializer for IsSessionIdKeySerializer {
    type Ok = ();
    type Error = ExtractStop;
    type SerializeSeq = IgnoreCompound;
    type SerializeTuple = IgnoreCompound;
    type SerializeTupleStruct = IgnoreCompound;
    type SerializeTupleVariant = IgnoreCompound;
    type SerializeMap = IgnoreCompound;
    type SerializeStruct = IgnoreCompound;
    type SerializeStructVariant = IgnoreCompound;

    fn serialize_bool(self, _: bool) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i8(self, _: i8) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i16(self, _: i16) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i32(self, _: i32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i64(self, _: i64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u8(self, _: u8) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u16(self, _: u16) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u32(self, _: u32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u64(self, _: u64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_f32(self, _: f32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_f64(self, _: f64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_char(self, _: char) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_str(self, v: &str) -> Result<(), ExtractStop> {
        if v == "sessionId" {
            Err(ExtractStop::MatchedKey)
        } else {
            Ok(())
        }
    }
    fn serialize_bytes(self, _: &[u8]) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_none(self) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_some<T: serde::Serialize + ?Sized>(self, v: &T) -> Result<(), ExtractStop> {
        v.serialize(self)
    }
    fn serialize_unit(self) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_unit_struct(self, _: &'static str) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_unit_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_newtype_struct<T: serde::Serialize + ?Sized>(
        self,
        _: &'static str,
        v: &T,
    ) -> Result<(), ExtractStop> {
        v.serialize(self)
    }
    fn serialize_newtype_variant<T: serde::Serialize + ?Sized>(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: &T,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_seq(self, _: Option<usize>) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple(self, _: usize) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_map(self, _: Option<usize>) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_struct(self, _: &'static str, _: usize) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
}

struct CaptureStringSerializer;

impl serde::Serializer for CaptureStringSerializer {
    type Ok = ();
    type Error = ExtractStop;
    type SerializeSeq = IgnoreCompound;
    type SerializeTuple = IgnoreCompound;
    type SerializeTupleStruct = IgnoreCompound;
    type SerializeTupleVariant = IgnoreCompound;
    type SerializeMap = IgnoreCompound;
    type SerializeStruct = IgnoreCompound;
    type SerializeStructVariant = IgnoreCompound;

    fn serialize_bool(self, _: bool) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i8(self, _: i8) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i16(self, _: i16) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i32(self, _: i32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_i64(self, _: i64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u8(self, _: u8) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u16(self, _: u16) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u32(self, _: u32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_u64(self, _: u64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_f32(self, _: f32) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_f64(self, _: f64) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_char(self, _: char) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_str(self, v: &str) -> Result<(), ExtractStop> {
        Err(ExtractStop::Found(v.to_owned()))
    }
    fn serialize_bytes(self, _: &[u8]) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_none(self) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_some<T: serde::Serialize + ?Sized>(self, v: &T) -> Result<(), ExtractStop> {
        v.serialize(self)
    }
    fn serialize_unit(self) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_unit_struct(self, _: &'static str) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_unit_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_newtype_struct<T: serde::Serialize + ?Sized>(
        self,
        _: &'static str,
        v: &T,
    ) -> Result<(), ExtractStop> {
        v.serialize(self)
    }
    fn serialize_newtype_variant<T: serde::Serialize + ?Sized>(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: &T,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_seq(self, _: Option<usize>) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple(self, _: usize) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_map(self, _: Option<usize>) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_struct(self, _: &'static str, _: usize) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<IgnoreCompound, ExtractStop> {
        Ok(IgnoreCompound)
    }
}

struct IgnoreCompound;

impl serde::ser::SerializeSeq for IgnoreCompound {
    type Ok = ();
    type Error = ExtractStop;
    fn serialize_element<T: serde::Serialize + ?Sized>(
        &mut self,
        _: &T,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}
impl serde::ser::SerializeTuple for IgnoreCompound {
    type Ok = ();
    type Error = ExtractStop;
    fn serialize_element<T: serde::Serialize + ?Sized>(
        &mut self,
        _: &T,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}
impl serde::ser::SerializeTupleStruct for IgnoreCompound {
    type Ok = ();
    type Error = ExtractStop;
    fn serialize_field<T: serde::Serialize + ?Sized>(&mut self, _: &T) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}
impl serde::ser::SerializeTupleVariant for IgnoreCompound {
    type Ok = ();
    type Error = ExtractStop;
    fn serialize_field<T: serde::Serialize + ?Sized>(&mut self, _: &T) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}
impl serde::ser::SerializeMap for IgnoreCompound {
    type Ok = ();
    type Error = ExtractStop;
    fn serialize_key<T: serde::Serialize + ?Sized>(&mut self, _: &T) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn serialize_value<T: serde::Serialize + ?Sized>(&mut self, _: &T) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}
impl serde::ser::SerializeStruct for IgnoreCompound {
    type Ok = ();
    type Error = ExtractStop;
    fn serialize_field<T: serde::Serialize + ?Sized>(
        &mut self,
        _: &'static str,
        _: &T,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
}
impl serde::ser::SerializeStructVariant for IgnoreCompound {
    type Ok = ();
    type Error = ExtractStop;
    fn serialize_field<T: serde::Serialize + ?Sized>(
        &mut self,
        _: &'static str,
        _: &T,
    ) -> Result<(), ExtractStop> {
        Ok(())
    }
    fn end(self) -> Result<(), ExtractStop> {
        Ok(())
    }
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
        let cases = [
            ("{}", "{}"),
            (r#"{"value":null}"#, r#"{"value":null}"#),
            (r#"{"value":true}"#, r#"{"value":true}"#),
        ];
        for (input, want) in cases {
            let parsed: Nullish = serde_json::from_str(input).unwrap();
            assert_eq!(
                serde_json::to_string(&parsed).unwrap(),
                want,
                "round trip of {input}"
            );
        }
        assert!(serde_json::from_str::<Nullish>("{}")
            .unwrap()
            .value
            .is_none());
        assert_eq!(
            serde_json::from_str::<Nullish>(r#"{"value":null}"#)
                .unwrap()
                .value,
            Some(None)
        );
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
        assert_eq!(
            serde_json::to_string(&present).unwrap(),
            r#"{"value":true}"#
        );

        let error = serde_json::from_str::<Optional>(r#"{"value":null}"#)
            .expect_err("zod and the artifact both reject a present null here");
        assert!(error.to_string().contains("null"), "{error}");

        // What the field would do without the helper, so the difference is on the record.
        let collapsed: Bare = serde_json::from_str(r#"{"value":null}"#).expect("serde is lenient");
        assert!(
            collapsed.value.is_none(),
            "a bare Option reads null as absent"
        );
    }

    #[derive(Debug, PartialEq, Eq, serde::Serialize, Deserialize)]
    enum Style {
        #[serde(rename = "windows")]
        Windows,
        #[serde(rename = "posix")]
        Posix,
    }

    #[derive(Debug, PartialEq, serde::Serialize, Deserialize)]
    struct Degrading {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "super::optional_degrading"
        )]
        style: Option<Style>,
    }

    #[derive(Debug, PartialEq, serde::Serialize, Deserialize)]
    struct Closed {
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            deserialize_with = "super::optional_non_null"
        )]
        style: Option<Style>,
    }

    /// The four inputs `PathStyleField.parse` answers `undefined` for, and the one it keeps.
    ///
    /// `Closed` is the measurement, not decoration: it is the shape every optional enum field
    /// had before #108, and it fails on all four — which is the whole asymmetry, since zod
    /// accepts all four and carries the rest of the message.
    #[test]
    fn optional_degrading_swallows_everything_zod_catches() {
        for input in [
            r#"{"style":"plan9"}"#,
            r#"{"style":null}"#,
            r#"{"style":7}"#,
            r#"{"style":{}}"#,
        ] {
            let degraded: Degrading =
                serde_json::from_str(input).unwrap_or_else(|e| panic!("{input}: {e}"));
            assert_eq!(degraded.style, None, "{input} should degrade to None");
            // And the key is gone on the way back out, as zod's strip leaves it.
            assert_eq!(serde_json::to_string(&degraded).unwrap(), "{}", "{input}");
            assert!(
                serde_json::from_str::<Closed>(input).is_err(),
                "{input}: the pre-#108 shape accepted it, so this test proves nothing"
            );
        }
    }

    /// Degrading is not "accept anything": a value this build *does* know still arrives whole,
    /// and an absent key is still absent rather than a value nobody sent.
    #[test]
    fn optional_degrading_keeps_a_value_it_understands() {
        let known: Degrading = serde_json::from_str(r#"{"style":"windows"}"#).unwrap();
        assert_eq!(known.style, Some(Style::Windows));
        assert_eq!(
            serde_json::to_string(&known).unwrap(),
            r#"{"style":"windows"}"#
        );

        let absent: Degrading = serde_json::from_str("{}").unwrap();
        assert_eq!(absent.style, None);
    }

    /// The measurement the helper exists for, pinned: a bare `Option` accepts an absent key and
    /// the helper does not. If a future serde release changes either half, this says so.
    #[test]
    fn a_bare_option_is_optional_and_the_helper_is_not() {
        assert!(serde_json::from_str::<Bare>("{}").is_ok());
        assert!(serde_json::from_str::<Probe>("{}").is_err());
        assert!(serde_json::from_str::<Probe>(r#"{"value": null}"#)
            .unwrap()
            .value
            .is_none());
        assert_eq!(
            serde_json::from_str::<Probe>(r#"{"value": true}"#)
                .unwrap()
                .value,
            Some(true)
        );
    }
}
