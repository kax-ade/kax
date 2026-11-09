//! The generator behind [`crate::generated`].
//!
//! # Why a generator in the crate rather than hand-written types
//!
//! The artifact's `$defs` count is far past the point where hand-writing is a defensible choice:
//! the failure mode of
//! a hand-written port is not "it does not compile", it is "one optional field out of 1100 is
//! required, nobody notices for a year, and a peer's legitimate message is refused". A
//! generator makes that class of drift impossible to introduce silently, and
//! `tests/generated_fresh.rs` makes it impossible to introduce *by editing the output*.
//!
//! # Why not `typify`, `schemafy`, or another off-the-shelf crate
//!
//! Two reasons, both about this artifact specifically rather than about those crates' quality.
//! First, the unknown-key policy: the whole point of committing *two* artifacts is that the
//! permissive one records which objects zod treats as `.strict()` (exactly two) and the closed
//! one records which it treats as `.passthrough()` (exactly one). A generator that reads one
//! document cannot see that distinction, and would have to pick one policy for all 229 object
//! types — either breaking forward compatibility or losing `deny_unknown_fields` where the
//! protocol demands it. This generator reads *both* and derives the three-way policy; see
//! [`UnknownPolicy`].
//!
//! Second, `anyOf` dispatch. The artifact's 12 unions emit as `anyOf` with no `discriminator`
//! and no `oneOf`, so the obvious mapping is `#[serde(untagged)]` — and `untagged` is
//! *measurably wrong* here. Its arms are tried in order and the first that deserializes wins;
//! with unknown keys ignored (which is the policy for 226 of the 229 objects) a
//! `session.detach` frame deserializes cleanly as `SessionAttach`, whose only extra field is
//! optional. On the 48-arm `ClientCommand` that is a mis-dispatch waiting to happen, which is
//! why `schema/README.md` tells consumers to dispatch on the discriminant field instead. This
//! generator emits exactly that: a hand-rolled `Deserialize` that reads the discriminant once
//! and matches it, with the arm literals taken from the artifact.
//!
//! # The keyword allowlist is the fence
//!
//! [`STRUCTURAL_KEYWORDS`] and [`ANNOTATION_KEYWORDS`] together are a closed list, and any
//! other keyword appearing anywhere in the artifact **stops the generator**. That is the point:
//! an `allOf`, a `oneOf`, a `dependentRequired` or a `prefixItems` landing in a future emitter
//! release would otherwise be dropped in silence, and the generated types would describe a
//! protocol that no longer exists while every test stayed green.
//!
//! A closed list of keyword *names* is only half of it, because two of the allowed keywords carry
//! values this generator has no rendering for: a non-string `enum` and a non-string `const` both
//! pass a name check and both used to emit the wrong type in silence. [`check_literals`] closes
//! that, on the same principle and with the same refusal — including the case where a string
//! literal contradicts its own sibling `type`, which describes a schema no message can satisfy.
//!
//! # A `default` is checked against the field it defaults
//!
//! A generated default is *parsed* from the artifact's own bytes rather than transcribed into a
//! Rust literal, which is what keeps `"dead"` from being retyped as `"deed"` — and it also means
//! the compiler never sees the value. `{"type": "integer", "default": "unknown"}` emitted a
//! `fn default_x() -> i64` that builds cleanly and panics when serde reaches for it.
//! [`check_default`] refuses that at generation time instead; the emitted `default_selfcheck`
//! module remains as the second gate.
//!
//! # Names are the other silent failure
//!
//! Every Rust identifier here is derived from schema text by [`pascal`] or [`snake`], and neither
//! is injective: `a-b` and `a.b` are one variant, `sessionId` and `session_id` one field,
//! `Foo.barBaz` and `FooBar.baz` one default function. Each site that derives an identifier
//! therefore checks the *result* for collisions rather than trusting the input to be distinct —
//! [`render_enum`] for enum variants, [`Generator::union_arms`] for union variants,
//! [`Generator::render_struct`] for fields, [`Generator::render_field`] for default functions,
//! and [`Generator::insert`] for declarations. The freshness gate cannot stand in for any of
//! them: it byte-compares the output against a fresh run of the same generator, so broken output
//! matches broken output and the suite stays green while `generated.rs` does not compile — or, in
//! the default-function case, compiles and is quietly wrong.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use serde_json::{Map, Value};

/// Keywords that change the *shape* of a value, and so change the generated type.
const STRUCTURAL_KEYWORDS: &[&str] = &[
    "$ref",
    "additionalProperties",
    "anyOf",
    "const",
    "enum",
    "items",
    "not",
    "properties",
    "required",
    "type",
    // Structural, not annotative, and the distinction is the point: to a validator this is an
    // annotation on an ordinary `{"type": "string"}`, but to this generator it is what decides
    // between `pub type X = String` and an enum with an `Unknown(String)` arm. See
    // [`OPEN_ENUM_KEYWORD`].
    OPEN_ENUM_KEYWORD,
];

/// The emitter's marker for an enum whose value set a peer may extend, carrying the members
/// *this build* knows — `packages/protocol/schema/emit.ts`.
///
/// # Why the artifact can say this, when it cannot say `.catch()`
///
/// [`OPEN_ENUMS`] exists because `.catch()` is a zod combinator with no JSON Schema equivalent
/// and no trace in either artifact, so the list has to be transcribed per language and fenced
/// across them. `openEnum` is the opposite: it *is* an open `{"type": "string"}` in the
/// artifact, so the tolerance travels for free and the marker only has to carry the vocabulary.
/// That makes this the durable fix `packages/protocol/schema/README.md` gap 7 names and defers
/// — for the preserving mechanism, which is a different rule from the degrading one.
///
/// # What the two mechanisms mean, and why they must not merge
///
/// | | unknown value becomes | good for |
/// |---|---|---|
/// | [`OPEN_ENUMS`] (`.catch()`) | `None` — "the peer did not say" | a value this build cannot act on |
/// | this (`openEnum`) | `Unknown(String)` — the value itself | a value worth rendering, logging or echoing |
///
/// A `$def` in both would be a field that discards a value referencing a type built to keep it,
/// so [`check_preserving_enums`] refuses that.
pub const OPEN_ENUM_KEYWORD: &str = "x-open-enum";

/// Keywords that constrain or annotate a value without changing its shape.
///
/// The generator ignores these *deliberately*, and the crate documentation says so in one
/// place rather than repeating "this is not enforced" at 194 field sites: they are enforced by
/// validating against the artifact and by nothing in the type system. `if`/`then`/`else` are
/// here for the same reason and are the sharpest case — they carry the four cross-field
/// refinements, which no Rust type can express either; the generator surfaces their
/// `$comment` in the emitted doc comment so the gap is visible at the type, not only here.
const ANNOTATION_KEYWORDS: &[&str] = &[
    "$comment",
    "default",
    "description",
    "else",
    "exclusiveMaximum",
    "exclusiveMinimum",
    "format",
    "if",
    "maxItems",
    "maxLength",
    "maximum",
    "minItems",
    "minLength",
    "minimum",
    "multipleOf",
    "pattern",
    "then",
    "title",
    "uniqueItems",
];

/// Rust's keywords, including the reserved-but-unused ones.
///
/// `r#` handles all of these except `crate`, `self`, `Self` and `super`, which cannot be raw
/// identifiers at all; none of them is a property name in this artifact today, and
/// [`field_ident`] fails loudly rather than emitting something that will not compile if one
/// ever is.
const RUST_KEYWORDS: &[&str] = &[
    "abstract", "as", "async", "await", "become", "box", "break", "const", "continue", "crate",
    "do", "dyn", "else", "enum", "extern", "false", "final", "fn", "for", "if", "impl", "in",
    "let", "loop", "macro", "match", "mod", "move", "mut", "override", "priv", "pub", "ref",
    "return", "self", "static", "struct", "super", "trait", "true", "try", "type", "typeof",
    "unsafe", "unsized", "use", "virtual", "where", "while", "yield",
];

/// Raw identifiers cannot rescue these four.
const UNRESCUABLE_KEYWORDS: &[&str] = &["crate", "self", "Self", "super"];

/// One `$def` a peer is allowed to extend, and the reason it is allowed.
pub struct OpenEnum {
    /// The `$def` name. A field whose schema is `{"$ref": "#/$defs/<def>"}` degrades.
    pub def: &'static str,
    /// Why an unknown value still leaves this message usable. Rendered into `generated.rs`.
    pub reason: &'static str,
}

/// The `$defs` whose value set a newer peer may extend, **enumerated rather than inferred**.
///
/// # The rule
///
/// The deciding question for each of the 50 generated enums is: *if a peer sends a value we do
/// not know, can we still act correctly on the rest of this message?* For `pathStyle` the answer
/// is plainly yes — a client that cannot honour `plan9` still needs the capabilities, URL and
/// session list carried in the same `uplink.hello`, and `usesWindowsPaths`
/// (`packages/protocol/src/paths.ts`) already answers "the peer did not say" by reading the path
/// instead of the reader's own platform. For every other enum the answer today is no, and the
/// list is one entry long.
///
/// That is not a judgement made here. It is a *transcription* of where the TypeScript source
/// writes `.catch()`, which is the only place the protocol records the decision, and the whole
/// point is that the two implementations agree: `packages/protocol/schema/portability.test.ts`
/// enumerates the `.catch()` sites from the barrel at runtime and compares them against this
/// list, so adding a `.catch()` in TypeScript without adding an entry here — or the reverse —
/// turns the node suite red.
///
/// # Why this cannot be read off the artifact
///
/// It is the finding #108 asked for, and it is negative. `.catch()` is a zod combinator with no
/// JSON Schema equivalent (draft 2020-12 has no fallback keyword), and it leaves *no trace* in
/// either committed artifact. Measured: `PathStyle` emits as
/// `{"type":"string","enum":["windows","posix"]}` and `PathStyleField` — the `.catch(undefined)`
/// one — as `{"anyOf":[{"not":{}},{"$ref":"#/$defs/PathStyle"}]}`, which is byte-identical to
/// what a bare `.optional()` would emit. So a generator reading only the artifact sees an
/// optional enum and cannot tell it from a closed one; `SessionState` and `Vendor` look exactly
/// the same. There is no schema-side signal to key on, and inventing one — "enums with two
/// values are open", "enums named `*Field` are open" — would be a guess dressed as a rule.
///
/// The durable fix is therefore the option #108 lists first and defers: **mark open-vs-closed in
/// the protocol**, so the emitter writes the fallback into the artifact (an `x-`/`$comment`
/// marker, or an explicit `Unknown` member) and every generated peer derives it instead of
/// transcribing it. Until that lands, this list plus its cross-language fence is the honest
/// shape of the fix: a hand-maintained set of two entries — this one and the `.catch()` it
/// mirrors — with a test that fails when they disagree.
///
/// # Everything not in this list stays closed
///
/// Deliberately, and it is the more important half. `#[serde(other)]` applied blanket-wise would
/// loosen all 50 enums, including the 11 discriminated-union dispatchers (`ClientCommand`,
/// `DaemonEvent`, `UplinkMessage`, …) where an unknown `type` means the message *is* the thing
/// we cannot read: degrading it converts a loud `unknown \`type\`` into a silently ignored
/// command. The same holds for the value enums — a `SessionState` we do not recognise is a
/// liveness claim we must not paper over as `dead`, an `ApprovalResolvedData.decision` that is
/// neither `allow` nor `deny` is a permission answer nobody may guess at, and a `Vendor` on a
/// session is the adapter we would have to drive it with. In every one of those, dropping the
/// field to "did not say" would let the rest of the message be acted on *wrongly*, which is
/// worse than the rejection it replaces.
///
/// **And where that argument is weaker, parity still decides it.** `UplinkHello.capabilities` is
/// a `Vec<Vendor>`, and an unknown *element* there is a capability a peer could defensibly
/// ignore while keeping the ones it knows — the same shape of argument as `pathStyle`. It stays
/// closed anyway, because zod's `z.array(Vendor)` rejects it too: opening it here would create
/// a fresh asymmetry rather than close one, and it is the same divergence as #108 with the two
/// sides swapped. Per-element filtering is a protocol decision for both languages at once, not
/// something to introduce in the generated peer alone.
pub const OPEN_ENUMS: &[OpenEnum] = &[OpenEnum {
    def: "PathStyleField",
    reason: "`PathStyle.optional().catch(undefined)` (packages/protocol/src/paths.ts): a peer \
             that names a path style this build has never heard of still carries capabilities, \
             sessions and a URL in the same message, and `usesWindowsPaths` already answers the \
             `undefined` case by reading the path rather than the reader's own platform",
}];

fn open_enum(def: &str) -> Option<&'static OpenEnum> {
    OPEN_ENUMS.iter().find(|open| open.def == def)
}

/// The members of an [`OPEN_ENUM_KEYWORD`]-marked schema, or `None` when it carries no marker.
///
/// # Errors
///
/// A marker that is not a non-empty list of distinct strings. Every one of these would emit
/// *something* — an enum with no variants, a variant named after a number, two variants with
/// one name — and every one of those is worse than stopping, on the same principle as
/// [`check_literals`].
fn preserving_members(schema: &Value, path: &str) -> Result<Option<Vec<String>>> {
    let Some(marker) = schema.get(OPEN_ENUM_KEYWORD) else {
        return Ok(None);
    };
    let Some(values) = marker.as_array() else {
        return Err(format!(
            "{path}: `{OPEN_ENUM_KEYWORD}` is not an array ({marker})"
        ));
    };
    let members: Option<Vec<String>> = values
        .iter()
        .map(|v| v.as_str().map(ToOwned::to_owned))
        .collect();
    let Some(members) = members else {
        return Err(format!(
            "{path}: `{OPEN_ENUM_KEYWORD}` is not a list of strings ({marker}). The members become \
             Rust variants, and there is no rendering for a non-string one."
        ));
    };
    if members.is_empty() {
        return Err(format!(
            "{path}: `{OPEN_ENUM_KEYWORD}` is empty, so the generated enum would be `Unknown` and \
             nothing else — a `String` with extra steps, and a vocabulary a reader cannot match on."
        ));
    }
    if members.iter().any(String::is_empty) {
        return Err(format!(
            "{path}: `{OPEN_ENUM_KEYWORD}` has an empty member ({marker}). The generated decoder \
             refuses an empty string — matching the `minLength: 1` the emitter writes — so a \
             member spelled that way would be a variant no message could ever select."
        ));
    }
    let distinct: BTreeSet<&String> = members.iter().collect();
    if distinct.len() != members.len() {
        return Err(format!(
            "{path}: `{OPEN_ENUM_KEYWORD}` has a duplicate member ({marker})"
        ));
    }
    Ok(Some(members))
}

/// The only keywords a marked `$def` may carry.
///
/// The generated decoder is "any non-empty string, mapped to a variant when it matches", and it
/// enforces exactly `type: string` and `minLength: 1`. **Every other constraining keyword would
/// be silently ignored**, because [`Generator::declaration`] reaches
/// [`render_preserving_enum`] before anything that reads `pattern`, `maxLength`, `const` or a
/// composition keyword — so the artifact would say one thing and the Rust type another, in the
/// direction that makes Rust the permissive peer. (Raised by an independent review, which found
/// the `minLength` case already live.)
///
/// Refusing is the same decision the rest of this generator makes about a construct it has not
/// been told about: emitting *something* would compile and be quietly wrong.
const PRESERVING_ENUM_KEYWORDS: &[&str] = &["type", "minLength", OPEN_ENUM_KEYWORD];

/// Keep the preserving mechanism where it can actually be applied, and apart from the degrading
/// one.
///
/// Three refusals, each one a way the marker could be present and mean nothing:
///
/// - a `$def` that is **both** marked and in [`OPEN_ENUMS`]. The two rules contradict: a field
///   referencing it would degrade the value to `None` while the type it references exists to
///   keep it. Whichever won, the other would be a lie in the doc comment.
/// - a marker on a `$def` whose `type` is not `string`. Openness is about the *member set*; the
///   emitted schema still has to be the thing the members are values of.
/// - a marker anywhere other than the top level of a `$def` — inside `properties`, an `items`,
///   a union arm. [`Generator::declaration`] is the only site that reads it, so a marker
///   elsewhere would generate a plain `String` and silently be back to no vocabulary at all.
///   This is the same shape of trap [`check_open_enums`]'s `stray` check catches, and it is
///   checked here for the same reason: the failure is invisible in the output.
fn check_preserving_enums(defs: &Map<String, Value>) -> Result<()> {
    for (name, schema) in defs {
        if preserving_members(schema, name)?.is_some() {
            if open_enum(name).is_some() {
                return Err(format!(
                    "`{name}` is both marked `{OPEN_ENUM_KEYWORD}` and listed in OPEN_ENUMS. Those \
                     are opposite rules — preserve the peer's value, or degrade it to `None` — and \
                     a type cannot do both. Decide which the protocol means."
                ));
            }
            if schema.get("type").and_then(Value::as_str) != Some("string") {
                return Err(format!(
                    "`{name}` is marked `{OPEN_ENUM_KEYWORD}` but its `type` is not `string` \
                     ({}). The members are the values of a string; anything else is a marker on a \
                     schema it cannot describe.",
                    schema.get("type").unwrap_or(&Value::Null)
                ));
            }
            if schema.get("enum").is_some() {
                return Err(format!(
                    "`{name}` is marked `{OPEN_ENUM_KEYWORD}` and also carries a closed `enum`, so \
                     the artifact rejects exactly the values the marker says a peer may send."
                ));
            }
            let object = schema
                .as_object()
                .expect("checked: it has a `type` of `string`");
            let extra: Vec<&str> = object
                .keys()
                .map(String::as_str)
                .filter(|key| !PRESERVING_ENUM_KEYWORDS.contains(key))
                .collect();
            if !extra.is_empty() {
                return Err(format!(
                    "`{name}` is marked `{OPEN_ENUM_KEYWORD}` and also carries {extra:?}, which \
                     the generated decoder does not read. See PRESERVING_ENUM_KEYWORDS: an open \
                     enum decodes as any non-empty string, so any other constraint here would be \
                     enforced by the artifact and not by the type."
                ));
            }
            // The one constraint the decoder *does* port, checked rather than assumed: an
            // emitter that stopped writing `minLength: 1` would make the two disagree in the
            // other direction, with Rust the stricter peer.
            if object.get("minLength").and_then(Value::as_u64) != Some(1) {
                return Err(format!(
                    "`{name}` is marked `{OPEN_ENUM_KEYWORD}` but does not carry `minLength: 1`. \
                     The generated decoder refuses an empty member, so without it the artifact \
                     and the type disagree about the same value."
                ));
            }
        }
        let mut stray = Vec::new();
        find_nested_markers(schema, name, &mut stray);
        if !stray.is_empty() {
            return Err(format!(
                "`{OPEN_ENUM_KEYWORD}` appears at {stray:?}, which is not the top level of a $def. \
                 Only a $def's own schema is read for it, so a marker anywhere else generates a \
                 plain `String` and the vocabulary is lost in silence."
            ));
        }
    }
    Ok(())
}

/// The paths of every [`OPEN_ENUM_KEYWORD`] *strictly inside* `node`, i.e. not `node`'s own.
fn find_nested_markers(node: &Value, path: &str, found: &mut Vec<String>) {
    let children: Vec<(String, &Value)> = match node {
        Value::Object(object) => object
            .iter()
            .filter(|(key, _)| key.as_str() != OPEN_ENUM_KEYWORD)
            .map(|(key, child)| (format!("{path}/{key}"), child))
            .collect(),
        Value::Array(items) => items
            .iter()
            .enumerate()
            .map(|(index, item)| (format!("{path}[{index}]"), item))
            .collect(),
        _ => return,
    };
    for (child_path, child) in children {
        if child.get(OPEN_ENUM_KEYWORD).is_some() {
            found.push(child_path.clone());
        }
        find_nested_markers(child, &child_path, found);
    }
}

/// The `$def` a schema node references, if it is a bare `#/$defs/...` reference.
fn ref_target(schema: &Value) -> Option<&str> {
    schema.get("$ref")?.as_str()?.strip_prefix("#/$defs/")
}

/// What a peer's unknown key means for one object type — the three-way split zod makes and
/// serde also makes, recovered from the *pair* of artifacts.
///
/// | permissive | codegen | zod | serde |
/// |---|---|---|---|
/// | `false` | `false` | `.strict()` | `#[serde(deny_unknown_fields)]` |
/// | `true` | `false` | `.strip()` (the default) | serde's default: ignore, and drop on round-trip |
/// | `true` | `true` | `.passthrough()` | `#[serde(flatten)]` into a map |
///
/// Neither artifact alone can tell you this. The permissive variant reports `false` only for
/// genuine `z.strictObject`s (2 of 229), and the codegen variant reports `true` only for
/// genuine `z.passthrough()`s (1 of 229) — so the policy is the *intersection*, and a
/// generator reading one file has to guess. Guessing `deny_unknown_fields` everywhere is the
/// expensive guess: it re-inverts the forward compatibility the permissive artifact exists to
/// preserve, and a Rust peer would reject every message from a newer TypeScript peer.
///
/// The `Strip` row is the interesting one, because serde's default is a *closer* match to zod
/// than Go's is. zod does not merely tolerate an unknown key, it removes it; a `map[string]any`
/// round-trip in Go echoes it back out (`schema/README.md` gap 4). Deserializing into one of
/// these structs drops it, exactly as zod does, and `tests/conformance.rs` measures that on the
/// one schema whose corpus vectors assert absence.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnknownPolicy {
    /// `z.strictObject` — reject the message.
    Strict,
    /// zod's default — accept, and drop the key.
    Strip,
    /// `z.passthrough()` — accept, and carry the key through untouched.
    Passthrough,
}

type Result<T> = std::result::Result<T, String>;

/// Generate the contents of `src/generated.rs` from the two committed artifacts.
///
/// # Errors
///
/// Returns a message describing the first construct the generator refuses to guess at: an
/// unknown keyword, a non-string `enum` or `const`, a union with no usable discriminant, a
/// declaration- or variant-name collision, a `default` the field's own type cannot hold, a
/// property named after one of the four unrescuable Rust keywords, or a structural difference
/// between the two artifacts. Every one of these is a case where emitting *something* would be
/// worse than emitting nothing, because the something would compile — or, in the
/// variant-collision case, because it would not.
///
/// # Ordering
///
/// The input is key-sorted first ([`key_sorted`]), so the output does not depend on how
/// `serde_json::Map` happens to be configured in this build. `preserve_order` is a feature any
/// crate in the workspace can turn on for everybody.
pub fn generate(codegen: &Value, permissive: &Value) -> Result<String> {
    // **Key order is normalised before anything reads the document**, because until it was, the
    // generator's output silently depended on a *cargo feature of a different crate*.
    //
    // `serde_json::Map` is a `BTreeMap` by default and an `IndexMap` under the `preserve_order`
    // feature, and features unify across a workspace build: `cadre-acp`'s ACP SDK asks for
    // `preserve_order`, so `cargo test --workspace` gave every `for (name, schema) in defs` in
    // this file *document* order where a single-crate build gave it *sorted* order. Same input,
    // different `generated.rs`, and the freshness gate failing for a reason nobody changed.
    //
    // Under the default feature this is a no-op; under `preserve_order` it restores the sorted
    // reading the committed artifact was generated with. Either way the generator now states its
    // own ordering instead of inheriting one.
    let codegen = &key_sorted(codegen);
    let permissive = &key_sorted(permissive);
    let codegen_defs = defs_of(codegen, CODEGEN_LABEL)?;
    let permissive_defs = defs_of(permissive, PERMISSIVE_LABEL)?;

    let codegen_names: BTreeSet<&str> = codegen_defs.keys().map(String::as_str).collect();
    let permissive_names: BTreeSet<&str> = permissive_defs.keys().map(String::as_str).collect();
    if codegen_names != permissive_names {
        return Err(format!(
            "the two artifacts declare different $defs: only in codegen {:?}, only in permissive {:?}",
            codegen_names.difference(&permissive_names).collect::<Vec<_>>(),
            permissive_names.difference(&codegen_names).collect::<Vec<_>>(),
        ));
    }

    let mut generator = Generator {
        codegen: codegen_defs,
        permissive: permissive_defs,
        decls: BTreeMap::new(),
        defaults: BTreeMap::new(),
    };

    // The fence runs over the whole document first, so an unknown keyword stops the generator
    // wherever it is rather than only where a type happens to be needed.
    for name in &codegen_names {
        check_keywords_deep(&codegen_defs[*name], name)?;
    }
    check_open_enums(codegen_defs)?;
    check_preserving_enums(codegen_defs)?;
    for name in &codegen_names {
        generator.emit_def(name)?;
    }
    Ok(generator.render())
}

/// Keep [`OPEN_ENUMS`] honest against the artifact it annotates.
///
/// The list is hand-maintained — it has to be, since the artifact carries no trace of `.catch()`
/// — so it is exactly the kind of side table that rots. Three ways it can rot, all refused here
/// rather than emitted:
///
/// - an entry naming a `$def` that no longer exists (a rename in the protocol), which would
///   otherwise open nothing at all and leave the crate silently back at the #108 behaviour;
/// - an entry naming something that is not an optional string enum, where "degrade to `None`"
///   is not a meaning the type has;
/// - an entry no field references, which is the same silence with a live `$def` in front of it.
///
/// And one way the *artifact* can outgrow the mechanism: the degrade is applied by
/// [`Generator::render_field`], so it only reaches a `$ref` sitting directly under
/// `properties`. A reference from an array's `items`, a record's `additionalProperties`, a union
/// arm or another `$def`'s body would generate a plain closed enum and quietly be back at #108,
/// so those are refused rather than emitted.
fn check_open_enums(defs: &Map<String, Value>) -> Result<()> {
    for open in OPEN_ENUMS {
        // The reason is the deliverable, not decoration: #108's decision is explicit that the
        // set of enums made open must be enumerated *with a reason*, and an entry whose reason
        // is blank has enumerated nothing. It is also rendered into `generated.rs`, where an
        // empty one would read as an unexplained tolerance.
        if open.reason.trim().is_empty() {
            return Err(format!(
                "OPEN_ENUMS entry `{}` has no reason. Opening an enum is a decision about what a \
                 peer may still act on, and an entry that does not say why is the blanket \
                 loosening this list exists to prevent.",
                open.def
            ));
        }
        let Some(schema) = defs.get(open.def) else {
            return Err(format!(
                "OPEN_ENUMS names `{}`, which is not a $def in the artifact. A rename in the \
                 protocol leaves this list pointing at nothing, and the field it was meant to \
                 open goes back to rejecting the whole message.",
                open.def
            ));
        };
        let arms = schema
            .get("anyOf")
            .and_then(Value::as_array)
            .map(|a| live_arms(a));
        let inner = match arms.as_deref() {
            // `X.optional()` at the top of a `$def`: `[{"not": {}}, X]`, one live arm.
            Some([(_, only)]) => *only,
            _ => schema,
        };
        let is_enum = string_enum(inner).is_some()
            || ref_target(inner)
                .and_then(|target| defs.get(target))
                .is_some_and(|target| string_enum(target).is_some());
        if !is_enum {
            return Err(format!(
                "OPEN_ENUMS names `{}`, which is not a string enum (nor an optional one): {inner}. \
                 Degrading to `None` is only a meaning an enum-valued field has.",
                open.def
            ));
        }
        let mut properties = 0usize;
        let mut stray: Vec<String> = Vec::new();
        for (name, def) in defs {
            find_open_refs(def, open.def, name, false, &mut properties, &mut stray);
        }
        if !stray.is_empty() {
            return Err(format!(
                "`{}` is in OPEN_ENUMS but is referenced from {stray:?}, which is not a property \
                 slot. The degrade is applied per field, so a reference from anywhere else \
                 generates a closed enum and is silently back to rejecting the whole message.",
                open.def
            ));
        }
        if properties == 0 {
            return Err(format!(
                "OPEN_ENUMS names `{}`, which no property references, so nothing degrades and \
                 the entry asserts a tolerance the generated types do not have.",
                open.def
            ));
        }
    }
    Ok(())
}

/// Count references to `target` that sit directly under a `properties` key, and collect the
/// paths of any that do not.
///
/// `in_property` is true when `node` is the schema of a declared property — the one position
/// [`Generator::render_field`] reaches, and so the only position the degrade is applied in.
fn find_open_refs(
    node: &Value,
    target: &str,
    path: &str,
    in_property: bool,
    properties: &mut usize,
    stray: &mut Vec<String>,
) {
    match node {
        Value::Object(object) => {
            if ref_target(node) == Some(target) {
                if in_property {
                    *properties += 1;
                } else {
                    stray.push(path.to_owned());
                }
                return;
            }
            // `.nullable()` wraps the property's schema in an `anyOf` without moving it out of
            // the property slot. Descending through it keeps the diagnostic where it belongs:
            // [`Generator::render_field`] says "this field is nullable and an open enum needs
            // somewhere to put `did not say`", which is the actual problem, rather than this
            // function reporting a reference in the wrong place.
            if in_property {
                if let Some(arms) = node.get("anyOf").and_then(Value::as_array) {
                    let live = live_arms(arms);
                    if let Some((index, inner)) = nullable_arm(&live) {
                        find_open_refs(
                            inner,
                            target,
                            &format!("{path}/anyOf[{index}]"),
                            true,
                            properties,
                            stray,
                        );
                        return;
                    }
                }
            }
            for (key, child) in object {
                if key == "properties" {
                    if let Some(declared) = child.as_object() {
                        for (name, schema) in declared {
                            find_open_refs(
                                schema,
                                target,
                                &format!("{path}.{name}"),
                                true,
                                properties,
                                stray,
                            );
                        }
                        continue;
                    }
                }
                find_open_refs(
                    child,
                    target,
                    &format!("{path}/{key}"),
                    false,
                    properties,
                    stray,
                );
            }
        }
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                find_open_refs(
                    item,
                    target,
                    &format!("{path}[{index}]"),
                    false,
                    properties,
                    stray,
                );
            }
        }
        _ => {}
    }
}

/// The same document with every object's keys in sorted order, at every depth.
///
/// A rebuild rather than a sort in place, because `serde_json::Map` exposes no reordering API —
/// which is the point: under `preserve_order` it is an `IndexMap` whose order is *insertion*
/// order, so the only way to impose one is to insert in the order you want. Under the default
/// `BTreeMap` this is a structural no-op that costs one clone of the artifact at generate time.
///
/// Arrays keep their order untouched. JSON Schema is order-significant inside `anyOf`/`oneOf` and
/// `required`, and the generator names union variants by index; sorting an array would rename
/// types.
fn key_sorted(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_unstable();
            let mut out = Map::with_capacity(map.len());
            for key in keys {
                out.insert(key.clone(), key_sorted(&map[key]));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(key_sorted).collect()),
        other => other.clone(),
    }
}

const CODEGEN_LABEL: &str = "protocol.codegen.schema.json";
const PERMISSIVE_LABEL: &str = "protocol.schema.json";

fn defs_of<'a>(artifact: &'a Value, label: &str) -> Result<&'a Map<String, Value>> {
    artifact
        .get("$defs")
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{label} has no $defs object"))
}

struct Generator<'a> {
    codegen: &'a Map<String, Value>,
    permissive: &'a Map<String, Value>,
    /// Declaration text keyed by type name. A `BTreeMap` rather than a `Vec` for two reasons:
    /// output order is then the name order rather than the order the walk happened to reach
    /// things (so adding a `$def` cannot churn the whole file), and a synthetic name colliding
    /// with a real one is caught at insert instead of producing two `pub struct Foo`s.
    decls: BTreeMap<String, String>,
    /// `fn` name -> the default function it names.
    defaults: BTreeMap<String, DefaultFn>,
}

/// One generated `default_*` function, kept as parts rather than as rendered text.
///
/// The fence over these is a *comparison* — two fields whose names collide may share a function
/// only if it would return the same thing for both — and the rendered text is the wrong thing to
/// compare, because it carries a doc comment naming the schema path. Two genuinely identical
/// defaults differ there and nowhere else, and comparing bodies refused them for their
/// provenance alone. So the comparison is over the executable part, [`Self::ty`] and
/// [`Self::literal`], and provenance is a set.
struct DefaultFn {
    /// The return type: the field's own Rust type.
    ty: String,
    /// The artifact's literal, verbatim, as it is handed to `serde_json::from_str`.
    literal: String,
    /// Every field this one function is the `#[serde(default = ...)]` for.
    paths: BTreeSet<String>,
}

impl DefaultFn {
    fn render(&self, name: &str) -> String {
        let Self { ty, literal, paths } = self;
        let mut out = match paths.iter().collect::<Vec<_>>().as_slice() {
            [only] => format!("/// `{only}`'s `default` in the artifact: `{literal}`.\n"),
            // Shared, so both fields stay traceable from the generated file alone.
            _ => format!(
                "/// The `default` in the artifact for {}, which is the same value for each: `{literal}`.\n",
                backticked(&paths.iter().cloned().collect::<Vec<_>>())
            ),
        };
        let _ = write!(
            out,
            "fn {name}() -> {ty} {{\n    \
             serde_json::from_str({literal:?}).expect(\"artifact default parses as its own field type\")\n}}\n"
        );
        out
    }
}

impl Generator<'_> {
    fn render(&self) -> String {
        let mut out = String::new();
        out.push_str(HEADER);
        out.push_str(&render_open_enum_defs());
        out.push_str(&self.render_preserving_enum_defs());
        for decl in self.decls.values() {
            out.push_str(decl);
            out.push('\n');
        }
        if !self.defaults.is_empty() {
            out.push_str(DEFAULTS_HEADER);
            for (name, default) in &self.defaults {
                out.push_str(&default.render(name));
                out.push('\n');
            }
            out.push_str("#[cfg(test)]\nmod default_selfcheck {\n");
            out.push_str(SELFCHECK_DOC);
            out.push_str("    #[test]\n    fn every_default_parses_as_its_field_type() {\n");
            for name in self.defaults.keys() {
                let _ = writeln!(out, "        let _ = super::{name}();");
            }
            out.push_str("    }\n}\n");
        }
        out
    }

    /// The `$defs` that preserve an unknown member, re-emitted as data.
    ///
    /// The counterpart of [`render_open_enum_defs`], and read for the same reason: "which of
    /// these types tolerate a value I do not know, and what do they do with it" is not
    /// answerable from the declarations alone. Unlike that one it is **derived from the
    /// artifact** rather than transcribed, so there is no cross-language list to keep honest —
    /// which is the whole advantage of the marker over a hand-maintained side table.
    fn render_preserving_enum_defs(&self) -> String {
        let mut names = Vec::new();
        for (name, schema) in self.codegen {
            if schema.get(OPEN_ENUM_KEYWORD).is_some() {
                names.push(format!("{name:?}"));
            }
        }
        format!(
            "/// The `$defs` a peer may extend where the unknown value is **kept**: each generates\n\
             /// an enum with an `Unknown(String)` arm that round-trips. Derived from the\n\
             /// artifact's `x-open-enum` marker, not transcribed. Contrast [`OPEN_ENUM_DEFS`],\n\
             /// where an unrecognised value degrades to `None` instead.\n\
             pub const PRESERVING_ENUM_DEFS: &[&str] = &[{}];\n\n",
            names.join(", ")
        )
    }

    fn insert(&mut self, name: &str, decl: String) -> Result<()> {
        if let Some(existing) = self.decls.get(name) {
            if *existing == decl {
                return Ok(());
            }
            return Err(format!(
                "two different types would both be called `{name}`; the synthetic-name scheme \
                 collided with a real $def name"
            ));
        }
        self.decls.insert(name.to_owned(), decl);
        Ok(())
    }

    fn emit_def(&mut self, name: &str) -> Result<()> {
        let codegen = &self.codegen[name];
        let permissive = &self.permissive[name];
        lockstep(codegen, permissive, name)?;
        let ident = type_ident(name)?;
        let doc = format!(
            "/// `#/$defs/{name}`\n{}{}",
            open_note(name),
            refinement_note(codegen)
        );

        // A `$def` is a named declaration when its schema needs one — an object with
        // properties, a string enum, a discriminated union — and a plain alias otherwise. The
        // alias arm is not a shortcut: `pub type MachineId = String` is the honest rendering of
        // `z.string().min(1)`, because the bound lives in the artifact and a newtype here would
        // imply the type checks something it does not.
        let decl = self.declaration(codegen, permissive, &ident, &doc, name)?;
        self.insert(&ident, decl)
    }

    /// The named declaration for one schema, or an alias to whatever [`Self::type_of`] makes of
    /// it.
    fn declaration(
        &mut self,
        codegen: &Value,
        permissive: &Value,
        ident: &str,
        doc: &str,
        path: &str,
    ) -> Result<String> {
        check_keywords(codegen, path)?;
        // Before the closed-enum arm, though the two cannot both apply: `check_preserving_enums`
        // refuses a `$def` carrying both, and reading the marker first is what makes that refusal
        // the only way to reach the ambiguity.
        if let Some(members) = preserving_members(codegen, path)? {
            return render_preserving_enum(ident, doc, &members);
        }
        if let Some(values) = string_enum(codegen) {
            return render_enum(ident, doc, &values);
        }
        if codegen.get("properties").is_some() {
            return self.render_struct(codegen, permissive, ident, doc, path);
        }
        if let Some(arms) = codegen.get("anyOf").and_then(Value::as_array) {
            if let Some(union) = self.union_arms(arms, permissive, ident, path)? {
                return render_union(ident, doc, &union, path);
            }
        }
        let ty = self.type_of(codegen, permissive, ident, path)?;
        Ok(format!("{doc}pub type {ident} = {ty};\n"))
    }

    /// The Rust type for a schema node, registering any named type it needs along the way.
    ///
    /// `hint` is the name a synthetic type gets: the parent type's name with the property (or
    /// the arm's discriminant literal) appended, so `AuthVerifyResponse.principal` becomes
    /// `AuthVerifyResponsePrincipal`. Derived from the artifact's own structure, so it is
    /// stable under everything except a rename in the protocol itself.
    fn type_of(
        &mut self,
        codegen: &Value,
        permissive: &Value,
        hint: &str,
        path: &str,
    ) -> Result<String> {
        check_keywords(codegen, path)?;

        if let Some(reference) = codegen.get("$ref") {
            let target = reference
                .as_str()
                .and_then(|r| r.strip_prefix("#/$defs/"))
                .ok_or_else(|| {
                    format!("{path}: only intra-artifact `#/$defs/...` refs are supported, got {reference}")
                })?;
            if !self.codegen.contains_key(target) {
                return Err(format!(
                    "{path}: $ref to a $def that does not exist: {target}"
                ));
            }
            return type_ident(target);
        }

        if let Some(arms) = codegen.get("anyOf").and_then(Value::as_array) {
            return self.anyof_type(arms, permissive, hint, path);
        }

        if string_enum(codegen).is_some() {
            let values = string_enum(codegen).expect("checked");
            let decl = render_enum(hint, &format!("/// `{path}`\n"), &values)?;
            self.insert(hint, decl)?;
            return Ok(hint.to_owned());
        }

        // A `const` is a string literal the validator pins and the type does not. Rendering it
        // as a unit type would make the field unconstructible from a peer's message; rendering
        // it as `String` keeps the round-trip exact and leaves the pinning where every other
        // constraint already lives. The literal is re-exported as an associated const so a
        // caller building a message does not have to copy it out of the schema by hand.
        if codegen.get("const").is_some() {
            return Ok("String".to_owned());
        }

        let Some(ty) = codegen.get("type") else {
            // `{}` — `z.unknown()`. Two sites: `SessionEvent.event.data` and
            // `VcsDescriptor.config`.
            if codegen.as_object().is_some_and(Map::is_empty) {
                return Ok("serde_json::Value".to_owned());
            }
            return Err(format!(
                "{path}: schema has neither `type`, `$ref` nor `anyOf`"
            ));
        };

        let ty = ty.as_str().ok_or_else(|| {
            format!(
                "{path}: `type` is not a string ({ty}); nullable unions are \
                                    stripped before this point, so an array here is new"
            )
        })?;
        match ty {
            "string" => Ok("String".to_owned()),
            "integer" => Ok("i64".to_owned()),
            "number" => Ok("f64".to_owned()),
            "boolean" => Ok("bool".to_owned()),
            "null" => Ok("()".to_owned()),
            "array" => {
                let items = codegen
                    .get("items")
                    .ok_or_else(|| format!("{path}: array without `items`"))?;
                let permissive_items = permissive.get("items").unwrap_or(&Value::Null);
                let inner = self.type_of(
                    items,
                    permissive_items,
                    &format!("{hint}Item"),
                    &format!("{path}[]"),
                )?;
                Ok(format!("Vec<{inner}>"))
            }
            "object" => self.object_type(codegen, permissive, hint, path),
            other => Err(format!("{path}: unsupported `type`: {other}")),
        }
    }

    fn object_type(
        &mut self,
        codegen: &Value,
        permissive: &Value,
        hint: &str,
        path: &str,
    ) -> Result<String> {
        if codegen.get("properties").is_some() {
            let decl =
                self.render_struct(codegen, permissive, hint, &format!("/// `{path}`\n"), path)?;
            self.insert(hint, decl)?;
            return Ok(hint.to_owned());
        }
        // `z.record(V)`: `additionalProperties` is the value schema rather than a boolean.
        match codegen.get("additionalProperties") {
            Some(Value::Object(_)) => {
                let value_schema = &codegen["additionalProperties"];
                let permissive_value = permissive
                    .get("additionalProperties")
                    .unwrap_or(&Value::Null);
                let inner = self.type_of(
                    value_schema,
                    permissive_value,
                    &format!("{hint}Value"),
                    &format!("{path}{{}}"),
                )?;
                // `BTreeMap`, not `HashMap`: `serde_json`'s own `Map` is a `BTreeMap` unless
                // the `preserve_order` feature is on, so this keeps a round-tripped record in
                // the same key order the validator saw.
                Ok(format!("std::collections::BTreeMap<String, {inner}>"))
            }
            _ => Ok("serde_json::Map<String, serde_json::Value>".to_owned()),
        }
    }

    fn anyof_type(
        &mut self,
        arms: &[Value],
        permissive: &Value,
        hint: &str,
        path: &str,
    ) -> Result<String> {
        let permissive_arms = permissive.get("anyOf").and_then(Value::as_array);
        let live = live_arms(arms);
        match live.as_slice() {
            [] => Err(format!("{path}: anyOf with no inhabited arm")),
            [(index, only)] => {
                let permissive_arm = permissive_arms
                    .and_then(|a| a.get(*index))
                    .unwrap_or(&Value::Null);
                self.type_of(only, permissive_arm, hint, path)
            }
            _ => {
                if let Some((index, inner)) = nullable_arm(&live) {
                    let permissive_arm = permissive_arms
                        .and_then(|a| a.get(index))
                        .unwrap_or(&Value::Null);
                    let ty = self.type_of(inner, permissive_arm, hint, path)?;
                    return Ok(format!("Option<{ty}>"));
                }
                let union = self.union_arms(arms, permissive, hint, path)?.ok_or_else(|| {
                    // A nested `anyOf` is the one shape whose failure here is not obvious from
                    // the message, so it is named. Flattening it would be a guess about
                    // *semantics*, not just about names: `anyOf` is not `oneOf`, so an inner
                    // union's arms are not necessarily mutually exclusive with the outer's, and
                    // this generator's whole dispatch story is that exactly one arm claims each
                    // discriminant literal. The artifact has no nested `anyOf` today (measured:
                    // 18 `anyOf` sites, none with an `anyOf` arm), and a future one should be a
                    // decision rather than a flattening.
                    let nested = live
                        .iter()
                        .any(|(_, arm)| arm.get("anyOf").and_then(Value::as_array).is_some());
                    let why = if nested {
                        " — one of its arms is itself an `anyOf`, which this generator does not \
                         flatten, because `anyOf` arms are not required to be mutually exclusive \
                         and the dispatcher assumes exactly one arm per discriminant literal"
                    } else {
                        ""
                    };
                    format!("{path}: anyOf is neither nullable nor discriminated{why}")
                })?;
                let decl = render_union(hint, &format!("/// `{path}`\n"), &union, path)?;
                self.insert(hint, decl)?;
                Ok(hint.to_owned())
            }
        }
    }

    fn render_struct(
        &mut self,
        codegen: &Value,
        permissive: &Value,
        ident: &str,
        doc: &str,
        path: &str,
    ) -> Result<String> {
        let policy = unknown_policy(codegen, permissive, path)?;
        let properties = codegen["properties"]
            .as_object()
            .ok_or_else(|| format!("{path}: `properties` is not an object"))?;
        let permissive_properties = permissive
            .get("properties")
            .and_then(Value::as_object)
            .ok_or_else(|| format!("{path}: the permissive artifact has no `properties` here"))?;
        let required: BTreeSet<&str> = codegen
            .get("required")
            .and_then(Value::as_array)
            .map(|r| r.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();

        let mut body = String::new();
        let mut consts = String::new();
        // Two property names that snake-case to one Rust field. The artifact's names are
        // case-sensitive and may contain separators, so `sessionId` and `session_id` are two
        // distinct keys on the wire and one `pub session_id` here — a struct with the same field
        // twice, which does not compile, from a generator run that reported success. The union
        // variant collision below has the same shape and the same reason for existing; the
        // freshness gate cannot see either, because the file it compares against is the broken
        // one. `const_ident` is `snake` uppercased, so a duplicate associated const implies a
        // duplicate field and this one check fences both.
        let mut seen_fields: BTreeMap<String, &String> = BTreeMap::new();
        for (property, schema) in properties {
            let permissive_schema = permissive_properties.get(property).ok_or_else(|| {
                format!("{path}.{property}: missing from the permissive artifact")
            })?;
            if let Some(previous) = seen_fields.insert(field_ident(property)?, property) {
                return Err(format!(
                    "{path}: properties `{previous}` and `{property}` both map to the Rust field \
                     `{}`; the generated struct would not compile. One of them needs an explicit \
                     rename here and a decision about what to call it.",
                    field_ident(property)?
                ));
            }
            let field = self.render_field(
                schema,
                permissive_schema,
                property,
                required.contains(property.as_str()),
                ident,
                &format!("{path}.{property}"),
            )?;
            body.push_str(&field);
            if let Some(literal) = schema.get("const").and_then(Value::as_str) {
                let _ = writeln!(
                    consts,
                    "    /// The value the artifact pins `{property}` to.\n    pub const {}: &'static str = {literal:?};",
                    const_ident(property)
                );
            }
        }

        let mut out = String::new();
        out.push_str(doc);
        out.push_str(&policy_doc(policy));
        out.push_str("#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]\n");
        if policy == UnknownPolicy::Strict {
            out.push_str("#[serde(deny_unknown_fields)]\n");
        }
        let _ = writeln!(out, "pub struct {ident} {{");
        out.push_str(&body);
        if policy == UnknownPolicy::Passthrough {
            out.push_str(PASSTHROUGH_FIELD);
        }
        out.push_str("}\n");
        if !consts.is_empty() {
            let _ = writeln!(out, "\nimpl {ident} {{\n{consts}}}");
        }
        Ok(out)
    }

    fn render_field(
        &mut self,
        codegen: &Value,
        permissive: &Value,
        property: &str,
        required: bool,
        parent: &str,
        path: &str,
    ) -> Result<String> {
        let (stripped, nullable) = strip_null(codegen);
        let (permissive_stripped, _) = strip_null(permissive);
        let hint = format!("{parent}{}", pascal(property));
        let ty = self.type_of(&stripped, &permissive_stripped, &hint, path)?;

        // An open enum degrades to "the peer did not say", so it needs a place to put that, and
        // the only cell of the presence x nullness table that has one is optional-and-not-null.
        // Refusing the other three is not pedantry: `.catch(undefined)` in zod *is*
        // `.optional()` plus a fallback, so a required or defaulted site would be a shape the
        // TypeScript side cannot produce, and guessing a degrade target for it here is exactly
        // the blanket loosening #108 says not to do.
        let open = ref_target(&stripped).and_then(open_enum);
        if let Some(open) = open {
            let why = |what: &str| {
                Err(format!(
                    "{path}: `{}` is in OPEN_ENUMS, so an unrecognised value degrades to \"did \
                     not say\" — but this field is {what}, which has nowhere to put that. Either \
                     the field is optional in zod and the artifact disagrees, or the entry is \
                     wrong.",
                    open.def
                ))
            };
            if codegen.get("default").is_some() {
                return why("defaulted");
            }
            if required {
                return why("required");
            }
            if nullable {
                return why("nullable");
            }
        }

        let mut attrs = Vec::new();
        let ident = field_ident(property)?;
        if ident.trim_start_matches("r#") != property {
            attrs.push(format!("rename = {property:?}"));
        }

        let declared;
        if let Some(default) = codegen.get("default") {
            // zod's `.default()` makes the field optional on the wire and present in the parse
            // output, which is `#[serde(default = ...)]` exactly. The ordering trap in
            // `schema/README.md` gap 1 is worth naming here: applying a default is the *last*
            // step, after the legacy preprocess, because `state: "dead"` applied first makes
            // `state` present and the migration then declines to run.
            if required {
                return Err(format!(
                    "{path}: has both a `default` and a place in `required`"
                ));
            }
            if nullable {
                return Err(format!("{path}: nullable with a `default` is not modelled"));
            }
            check_default(
                Artifacts {
                    codegen: self.codegen,
                    permissive: self.permissive,
                },
                &stripped,
                &permissive_stripped,
                default,
                path,
            )?;
            let function = default_fn_name(parent, property);
            let literal = serde_json::to_string(default)
                .map_err(|e| format!("{path}: default is not serialisable: {e}"))?;
            // The name is `default_{snake(parent)}_{snake(property)}` and that join is not
            // injective: `Foo.barBaz` and `FooBar.baz` both give `default_foo_bar_baz`. A plain
            // `insert` let the second silently overwrite the first, so one field kept its
            // attribute and got the *other* field's default value — output that compiles, passes
            // the freshness gate, and is wrong, which is the failure this crate exists to make
            // impossible. What makes a collision *harmful* is the two sites disagreeing about
            // what the function returns, so that is what is compared; when they agree, one
            // function serves both and its doc names both fields. Comparing the rendered bodies
            // instead refused the agreeing case too, on the schema path in the doc comment alone.
            match self.defaults.get_mut(&function) {
                Some(existing) if existing.ty == ty && existing.literal == literal => {
                    existing.paths.insert(path.to_owned());
                }
                Some(existing) => {
                    return Err(format!(
                        "{path}: two fields would both need the default function `{function}`, and \
                         one would silently take the other's value: it already returns `{}` from \
                         `{}`, and this field needs `{ty}` from `{literal}`. The name is derived \
                         from the type and property names, so one of the two needs a different one.",
                        existing.ty, existing.literal
                    ));
                }
                None => {
                    self.defaults.insert(
                        function.clone(),
                        DefaultFn {
                            ty: ty.clone(),
                            literal,
                            paths: std::iter::once(path.to_owned()).collect(),
                        },
                    );
                }
            }
            attrs.push(format!("default = {function:?}"));
            declared = ty;
        } else if required && nullable {
            // Present, and allowed to be `null`. Plain `Option<T>` will not do: serde treats a
            // missing `Option` field as `None`, so the required-ness would evaporate. Measured,
            // not assumed — `Option<T>` with no attribute accepts `{}`.
            attrs.push(format!(
                "deserialize_with = {:?}",
                crate::serde_support::REQUIRED_NULLABLE
            ));
            declared = format!("Option<{ty}>");
        } else if required {
            declared = ty;
        } else if nullable {
            // `.nullable().optional()`, and the two layers are *not* redundant: zod keeps an
            // explicit `null` as `null` in its output and an absent key absent, so a plain
            // `Option<T>` would silently rewrite one into the other on the way back out. See
            // [`crate::serde_support::nullable_optional`] — outer is presence, inner is nullness.
            attrs.push("default".to_owned());
            attrs.push("skip_serializing_if = \"Option::is_none\"".to_owned());
            attrs.push(format!(
                "deserialize_with = {:?}",
                crate::serde_support::NULLABLE_OPTIONAL
            ));
            declared = format!("Option<Option<{ty}>>");
        } else {
            // Optional and not nullable — the fourth cell, and the one that looks like it needs
            // no help. `#[serde(default)] Option<T>` reads an explicit `"field": null` as `None`
            // and `skip_serializing_if` then omits the key, so the type accepted a message both
            // zod and the artifact reject and echoed it back absent. Not the `minLength` case:
            // the type already refuses `"field": 7` for a string, and `null` was the one wrong
            // *type* that got through, because of `Option`'s serde semantics rather than any
            // decision. See [`crate::serde_support::optional_non_null`].
            attrs.push("default".to_owned());
            attrs.push("skip_serializing_if = \"Option::is_none\"".to_owned());
            let helper = if open.is_some() {
                // …unless the field's type is one a peer may extend, where zod's `.catch()` turns
                // *every* unreadable value — an unknown member, a `null`, a number — into
                // `undefined` rather than an error. See [`OPEN_ENUMS`] and
                // [`crate::serde_support::optional_degrading`].
                crate::serde_support::OPTIONAL_DEGRADING
            } else {
                crate::serde_support::OPTIONAL_NON_NULL
            };
            attrs.push(format!("deserialize_with = {helper:?}"));
            declared = format!("Option<{ty}>");
        }

        let mut out = String::new();
        if let Some(open) = open {
            out.push_str(
                "    /// **Degrades instead of failing.** An unrecognised value reads as `None` \
                 rather than\n    /// rejecting the enclosing message, matching zod. See \
                 `OPEN_ENUMS` in `codegen.rs`.\n    ///\n",
            );
            let _ = writeln!(out, "    /// Open because: {}.", open.reason);
        }
        if let Some(format) = codegen.get("format").and_then(Value::as_str) {
            // Named at the site because `format` is annotation-only in draft 2020-12 and no
            // runner in this repository asserts it: this field is a `String` that nothing has
            // checked is a `date-time`/`uri`/`email`. See README gap 3.
            let _ = writeln!(
                out,
                "    /// `format: {format}` in the artifact — asserted by nobody."
            );
        }
        if !attrs.is_empty() {
            let _ = writeln!(out, "    #[serde({})]", attrs.join(", "));
        }
        let _ = writeln!(out, "    pub {ident}: {declared},");
        Ok(out)
    }

    /// Resolve an `anyOf` into dispatchable arms, or `None` when it is not a union of objects.
    fn union_arms(
        &mut self,
        arms: &[Value],
        permissive: &Value,
        hint: &str,
        path: &str,
    ) -> Result<Option<Union>> {
        let live = live_arms(arms);
        if live.len() < 2 || nullable_arm(&live).is_some() {
            return Ok(None);
        }
        let permissive_arms = permissive.get("anyOf").and_then(Value::as_array);

        // Resolve each arm to the object schema that actually carries the discriminant, so a
        // `$ref` arm and an inline arm are treated identically from here on.
        let mut resolved = Vec::new();
        for (index, arm) in &live {
            let permissive_arm = permissive_arms
                .and_then(|a| a.get(*index))
                .unwrap_or(&Value::Null);
            let (schema, permissive_schema) = match arm.get("$ref").and_then(Value::as_str) {
                Some(reference) => {
                    let target = reference.strip_prefix("#/$defs/").ok_or_else(|| {
                        format!("{path}: union arm has a non-local $ref: {reference}")
                    })?;
                    let codegen = self.codegen.get(target).ok_or_else(|| {
                        format!("{path}: union arm refs a missing $def: {target}")
                    })?;
                    (codegen, &self.permissive[target])
                }
                None => (*arm, permissive_arm),
            };
            resolved.push((*index, *arm, schema, permissive_schema));
        }

        let Some(discriminant) = discriminant_of(&resolved) else {
            return Ok(None);
        };

        let mut variants = Vec::new();
        let mut fallback = None;
        let mut seen = BTreeSet::new();
        // Variant names, tracked separately from [`Self::insert`]'s declaration names. `insert`
        // catches two inline arms colliding, because their *structs* collide too — but a `$ref`
        // arm's variant is the target's own ident while an inline arm's is only the pascalised
        // literal, so `{"$ref": "#/$defs/SessionSpawn"}` alongside an inline arm tagged
        // `session.spawn` produced `enum { SessionSpawn(SessionSpawn), SessionSpawn(XSessionSpawn) }`:
        // two same-named variants, two distinct types, no error, and a `generated.rs` that does
        // not compile. The freshness gate cannot catch that either, since the file it compares
        // against is the broken one.
        let mut seen_variants = BTreeSet::new();
        for (index, arm, schema, permissive_schema) in resolved {
            let literals = discriminant_literals(schema, &discriminant).unwrap_or_default();
            for literal in &literals {
                if !seen.insert(literal.clone()) {
                    return Err(format!(
                        "{path}: two arms both claim {discriminant}={literal:?}; dispatch would be ambiguous"
                    ));
                }
            }
            let (variant, ty) = if let Some(reference) = arm.get("$ref").and_then(Value::as_str) {
                let target = reference.strip_prefix("#/$defs/").expect("checked above");
                let ident = type_ident(target)?;
                (ident.clone(), ident)
            } else {
                // An inline arm needs a name. Derived from every literal it accepts, joined
                // — `McpServerConfig`'s second arm covers `sse` *and* `http`, and naming it
                // after the first would hide the second from anyone reading the type.
                let suffix = if literals.is_empty() {
                    format!("Variant{}", index + 1)
                } else {
                    literals
                        .iter()
                        .map(|literal| pascal(literal))
                        .collect::<String>()
                };
                let ident = format!("{hint}{suffix}");
                let decl = self.render_struct(
                    arm,
                    permissive_schema,
                    &ident,
                    &format!(
                        "/// `{path}` arm {}, where `{discriminant}` is {}\n",
                        index + 1,
                        backticked(&literals)
                    ),
                    &format!("{path}|{}", index + 1),
                )?;
                self.insert(&ident, decl)?;
                (suffix, ident)
            };
            if !seen_variants.insert(variant.clone()) {
                return Err(format!(
                    "{path}: two arms both produce the enum variant `{variant}`; the generated \
                     enum would not compile. One of them needs a different name than its \
                     $def/discriminant gives it."
                ));
            }
            let optional = !schema
                .get("required")
                .and_then(Value::as_array)
                .is_some_and(|r| r.iter().any(|v| v.as_str() == Some(discriminant.as_str())));
            if optional {
                if fallback.is_some() {
                    return Err(format!(
                        "{path}: two arms leave `{discriminant}` optional, so an untagged value \
                         could be either"
                    ));
                }
                fallback = Some(variant.clone());
            }
            variants.push(UnionArm {
                variant,
                ty,
                literals,
            });
        }
        Ok(Some(Union {
            discriminant,
            variants,
            fallback,
        }))
    }
}

/// Emit the enum and the discriminant-reading `Deserialize` impl for one union.
///
/// A free function rather than a method: it needs nothing from the artifact, only the resolved
/// [`Union`], which is what makes the dispatch table auditable against the schema in one place.
fn render_union(ident: &str, doc: &str, union: &Union, path: &str) -> Result<String> {
    let Union {
        discriminant,
        variants,
        fallback,
    } = union;
    let mut out = String::new();
    out.push_str(doc);
    let _ = write!(
        out,
        "///\n/// Dispatched on `{discriminant}`. `#[serde(untagged)]` would be the obvious\n\
         /// mapping and is the wrong one: its arms are tried in order and unknown keys are\n\
         /// ignored, so a narrower message deserialises as a wider sibling. The\n\
         /// `Deserialize` impl below reads `{discriminant}` once and matches it.\n"
    );
    out.push_str("#[derive(Clone, Debug, PartialEq, serde::Serialize)]\n#[serde(untagged)]\n");
    let _ = writeln!(out, "pub enum {ident} {{");
    for arm in variants {
        let _ = writeln!(
            out,
            "    /// `{discriminant}`: {}",
            backticked(&arm.literals)
        );
        let _ = writeln!(out, "    {}({}),", arm.variant, arm.ty);
    }
    out.push_str("}\n\n");

    // `None` must mean *absent*, not "present and unreadable". `.and_then(as_str)` would fold
    // `"type": null` and `"type": 7` into the same `None` as an omitted key, and where an arm
    // leaves the discriminant optional (`McpServerConfig`'s `stdio`) that fold dispatches a value
    // both schema arms reject straight into a struct that happily accepts it.
    let _ = writeln!(
        out,
        "impl<'de> serde::Deserialize<'de> for {ident} {{\n    \
         fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {{\n        \
         use serde::de::Error as _;\n        \
         let value = serde_json::Value::deserialize(deserializer)?;\n        \
         let tag = match value.get({discriminant:?}) {{\n            \
         None => None,\n            \
         Some(serde_json::Value::String(tag)) => Some(tag.as_str()),\n            \
         Some(other) => {{\n                \
         return Err(D::Error::custom(format!(\n                    \
         \"{ident}: `{discriminant}` must be a string, got {{other}}\"\n                \
         )))\n            \
         }}\n        \
         }};\n        \
         match tag {{"
    );
    for arm in variants {
        let mut patterns: Vec<String> = Vec::new();
        if !arm.literals.is_empty() {
            // One nested or-pattern — `Some("sse" | "http")` — rather than two `Some(..)` arms,
            // which is both what rustc prefers and shorter to read on the 48-arm unions.
            let alternatives: Vec<String> = arm
                .literals
                .iter()
                .map(|literal| format!("{literal:?}"))
                .collect();
            patterns.push(format!("Some({})", alternatives.join(" | ")));
        }
        if fallback.as_deref() == Some(arm.variant.as_str()) {
            patterns.push("None".to_owned());
        }
        if patterns.is_empty() {
            return Err(format!(
                "{path}: arm {} has no discriminant literal",
                arm.variant
            ));
        }
        let _ = writeln!(
            out,
            "            {} => serde_json::from_value(value)\n                \
             .map(Self::{})\n                .map_err(D::Error::custom),",
            patterns.join(" | "),
            arm.variant
        );
    }
    let _ = writeln!(
        out,
        "            Some(other) => Err(D::Error::custom(format!(\n                \
         \"{ident}: unknown `{discriminant}` {{other:?}}\"\n            ))),"
    );
    if fallback.is_none() {
        let _ = writeln!(
            out,
            "            None => Err(D::Error::custom(\"{ident}: missing string `{discriminant}`\")),"
        );
    }
    out.push_str("        }\n    }\n}\n");
    Ok(out)
}

/// `["sse", "http"]` -> ``` `sse`, `http` ```.
///
/// Backticks rather than `{:?}`: a doc comment containing `"sse"` reads to rustdoc as a possible
/// intra-doc link written with the wrong punctuation, and 115 of those warnings across the
/// generated file would drown anything worth reading in a `clippy::pedantic` run.
fn backticked(literals: &[String]) -> String {
    literals
        .iter()
        .map(|literal| format!("`{literal}`"))
        .collect::<Vec<_>>()
        .join(", ")
}

struct Union {
    discriminant: String,
    variants: Vec<UnionArm>,
    /// The one arm, if any, whose discriminant is optional; it takes a value with no tag.
    fallback: Option<String>,
}

struct UnionArm {
    variant: String,
    ty: String,
    literals: Vec<String>,
}

/// Assert that the two artifacts differ *only* at `additionalProperties`.
///
/// Measured: they differ at exactly 226 sites and every one of them is
/// `additionalProperties: true -> false`. That is the documented contract of the emitter
/// (`schema/emit.ts` flips one option), and this generator depends on it — it reads structure
/// from the codegen variant and policy from the permissive one, which is only sound if the
/// structures are identical. If a future emitter change makes the two artifacts disagree about
/// a `required` list or a property's type, this fails at the first differing pointer instead of
/// producing types that describe one artifact and a policy that describes the other.
fn lockstep(codegen: &Value, permissive: &Value, path: &str) -> Result<()> {
    match (codegen, permissive) {
        (Value::Object(c), Value::Object(p)) => {
            let c_keys: BTreeSet<&str> = c.keys().map(String::as_str).collect();
            let p_keys: BTreeSet<&str> = p.keys().map(String::as_str).collect();
            if c_keys != p_keys {
                return Err(format!(
                    "{path}: the two artifacts have different keywords here: {c_keys:?} vs {p_keys:?}"
                ));
            }
            for (key, c_value) in c {
                let p_value = &p[key];
                if key == "additionalProperties" {
                    // The permitted difference, in the permitted direction only: the codegen
                    // artifact closes what the permissive one leaves open, never the reverse.
                    match (c_value, p_value) {
                        (Value::Bool(false), Value::Bool(true | false))
                        | (Value::Bool(true), Value::Bool(true)) => continue,
                        (Value::Object(_), Value::Object(_)) => {}
                        _ => {
                            return Err(format!(
                                "{path}.additionalProperties: unexpected pair codegen={c_value} \
                                 permissive={p_value}"
                            ))
                        }
                    }
                }
                lockstep(c_value, p_value, &format!("{path}/{key}"))?;
            }
            Ok(())
        }
        (Value::Array(c), Value::Array(p)) => {
            if c.len() != p.len() {
                return Err(format!(
                    "{path}: array length differs, {} vs {}",
                    c.len(),
                    p.len()
                ));
            }
            for (index, (c_item, p_item)) in c.iter().zip(p).enumerate() {
                lockstep(c_item, p_item, &format!("{path}/{index}"))?;
            }
            Ok(())
        }
        _ if codegen == permissive => Ok(()),
        _ => Err(format!(
            "{path}: the two artifacts differ: {codegen} vs {permissive}"
        )),
    }
}

/// Apply [`check_keywords`] to every schema node reachable from `schema`.
///
/// Necessary because the generator only *visits* the nodes it needs a type for, and three kinds
/// of node it never visits still carry schema keywords: the `if`/`then`/`else` bodies of the four
/// refinements, the `{"not": {}}` and `{"type": "null"}` arms it discards, and an inline union
/// arm's own root. A `unevaluatedProperties` or `dependentSchemas` landing inside a `then` would
/// otherwise sail past the fence the module documentation claims is closed.
///
/// The walk has to be schema-aware rather than a blind recursion: the keys under `properties` are
/// *property names*, and a protocol field called `title` or `not` is not a keyword.
fn check_keywords_deep(schema: &Value, path: &str) -> Result<()> {
    let Some(object) = schema.as_object() else {
        return Ok(());
    };
    check_keywords(schema, path)?;
    for (key, value) in object {
        match key.as_str() {
            "properties" => {
                if let Some(properties) = value.as_object() {
                    for (name, sub) in properties {
                        check_keywords_deep(sub, &format!("{path}.{name}"))?;
                    }
                }
            }
            "anyOf" => {
                if let Some(arms) = value.as_array() {
                    for (index, arm) in arms.iter().enumerate() {
                        check_keywords_deep(arm, &format!("{path}|{}", index + 1))?;
                    }
                }
            }
            // `additionalProperties` is a boolean at 234 sites and a value schema at 3; the
            // boolean is not a schema node and `as_object` skips it.
            "additionalProperties" | "items" | "if" | "then" | "else" | "not" => {
                check_keywords_deep(value, &format!("{path}/{key}"))?;
            }
            _ => {}
        }
    }
    Ok(())
}

fn check_keywords(schema: &Value, path: &str) -> Result<()> {
    let Some(object) = schema.as_object() else {
        return Ok(());
    };
    for key in object.keys() {
        if !STRUCTURAL_KEYWORDS.contains(&key.as_str())
            && !ANNOTATION_KEYWORDS.contains(&key.as_str())
        {
            return Err(format!(
                "{path}: keyword `{key}` is not on the generator's allowlist. Adding it to \
                 STRUCTURAL_KEYWORDS or ANNOTATION_KEYWORDS is a decision about whether it \
                 changes the generated type; dropping it in silence is not."
            ));
        }
    }
    check_literals(object, path)
}

/// The second half of the fence: `enum` and `const` are on the allowlist, but only their
/// *string* spellings have a rendering here.
///
/// The keyword allowlist stops a new **keyword** and would have waved these through, because the
/// keyword is one it already knows. Both failures are silent and neither is caught downstream:
///
/// - a non-string `enum` makes [`string_enum`] return `None`, after which the walk falls through
///   to the plain `type` mapping and emits `i64` for `{"type": "integer", "enum": [1, 2]}` — a
///   type that accepts `3`, which the artifact rejects;
/// - a non-string `const` is consulted before `type` in [`Generator::type_of`] and rendered as
///   `String`, so `{"const": 1}` emits a field that cannot hold the one value the artifact
///   permits. That one is not merely loose, it is the wrong type, and a legitimate message would
///   fail to deserialise.
///
/// The protocol has neither today — every `const` is a `z.literal("…")` discriminant and every
/// `enum` a `z.enum`/`z.nativeEnum` over strings, measured at 0 non-string sites across both
/// artifacts. So this is a fence against a future `z.literal(1)` or numeric `z.nativeEnum`
/// rather than a live bug, and it is deliberately a *refusal*: rendering `i64` for a numeric
/// enum or picking a Rust type from the literal's JSON type would both be guesses, and the whole
/// design of this generator is that a construct it has not been told about stops it.
///
/// The third case is a string literal whose *sibling* `type` forbids strings.
/// `{"type": "integer", "enum": ["a"]}` and `{"type": "integer", "const": "x"}` are both valid
/// JSON Schema and both accept nothing at all, yet a check that reads only the literal waves
/// them through: the first takes the string-enum path and the second the `const`-as-`String`
/// path, so an uninhabited schema emits an inhabited Rust type. Measured at 0 sites — all 158
/// literal sites in both artifacts carry `type: "string"` or no `type` at all — so this too is a
/// fence rather than a live bug, and refusing is the same decision: a type that describes a
/// protocol no message can speak is worse than no type.
fn check_literals(object: &Map<String, Value>, path: &str) -> Result<()> {
    if let Some(values) = object.get("enum") {
        let all_strings = values
            .as_array()
            .is_some_and(|values| values.iter().all(Value::is_string));
        if !all_strings {
            return Err(format!(
                "{path}: `enum` is not a list of strings ({values}). Only a string enum has a \
                 rendering here — a Rust enum with one variant per value. Emitting the underlying \
                 `type` instead would drop the constraint in silence, so decide what a non-string \
                 enum should generate before adding one."
            ));
        }
        if let Some(ty) = incompatible_string_type(object) {
            return Err(format!(
                "{path}: `enum` is a list of strings but `type` is {ty}, so the schema accepts no \
                 value at all. Generating the string enum anyway would emit an inhabited Rust type \
                 for an uninhabited schema; fix the artifact, or decide what this should generate."
            ));
        }
    }
    if let Some(literal) = object.get("const") {
        if !literal.is_string() {
            return Err(format!(
                "{path}: `const` is not a string ({literal}). A string const renders as `String` \
                 and is pinned by the artifact; anything else would have to pick a Rust type from \
                 the literal, which is a decision rather than a mapping."
            ));
        }
        if let Some(ty) = incompatible_string_type(object) {
            return Err(format!(
                "{path}: `const` is a string but `type` is {ty}, so the schema accepts no value at \
                 all. `const` is consulted before `type`, so this would have emitted `String` — an \
                 inhabited Rust type for an uninhabited schema."
            ));
        }
    }
    Ok(())
}

/// The sibling `type`, when it is one no string can satisfy.
///
/// `None` for the two spellings the artifact uses — no `type` at all, or `type: "string"` — and
/// for `.nullable()`'s `["string", "null"]`, which [`strip_null`] would peel down to `"string"`
/// anyway. A `type` that is neither a string nor an array is malformed rather than merely
/// conflicting, and is reported here because this is the earlier fence.
fn incompatible_string_type(object: &Map<String, Value>) -> Option<&Value> {
    let ty = object.get("type")?;
    let compatible = match ty {
        Value::String(name) => name == "string",
        Value::Array(names) => names.iter().any(|name| name.as_str() == Some("string")),
        _ => false,
    };
    (!compatible).then_some(ty)
}

/// A `default` has to be a value of the field's own type, and nothing else checked that.
///
/// This is the one member of the "compiles and is wrong" family that *compiles*. A generated
/// default is not transcribed into a Rust literal, it is parsed from the artifact's own bytes by
/// the field's own `Deserialize` impl — which is the right call, and which means the compiler
/// sees `serde_json::from_str("\"unknown\"")` returning `i64` and has no complaint. So
/// `{"type": "integer", "default": "unknown"}` generated a `fn default_probe_count() -> i64`
/// that builds cleanly and panics the first time a peer omits the key, and the freshness gate is
/// structurally blind to it: it byte-compares the output against a fresh run of the same
/// generator, and a deterministic generator reproduces the bad function exactly.
///
/// The emitted `default_selfcheck` module calls every one of these functions, so in *this* crate
/// the panic is already a named test failure. That is a second gate, not a first one — `cargo run
/// --bin generate` still reported success and still wrote the file — and the generator's whole
/// stance is that a construct it cannot render stops it. Four shapes reach it: a default of the
/// wrong JSON type, an integer too large for the `i64` an `integer` renders as, a `null` on a
/// field that is not `.nullable()` (the value [`crate::serde_support::optional_non_null`] exists
/// to refuse from the wire), and a string that is not one of its enum's values.
///
/// Measured against the real artifact: 20 `default` keywords, all 20 accepted.
fn check_default(
    artifacts: Artifacts<'_>,
    schema: &Value,
    permissive: &Value,
    value: &Value,
    path: &str,
) -> Result<()> {
    fits(
        artifacts,
        schema,
        permissive,
        value,
        &mut BTreeSet::new(),
        0,
    )
    .map_err(|reason| {
        let literal = serde_json::to_string(value).unwrap_or_else(|_| value.to_string());
        format!(
            "{path}: the `default` {literal} is not a value this field's own type can hold — \
             {reason}. The generated `default_*` function parses that literal with the field's \
             `Deserialize` impl, so it would compile and panic the first time a peer omits the key."
        )
    })
}

/// How deep [`fits`] will follow a schema before it gives up.
///
/// A robustness fence, not a correctness one: what it stops is a *crash*, not wrong output. Past
/// this depth the walk would keep recursing until the thread's stack ran out, and a stack
/// overflow aborts the process — no message, no exit code the caller can act on, and none of the
/// "refuse rather than guess" reporting the rest of this module is built on.
///
/// Measured, on the real artifact:
///
/// - the deepest of the 20 `default` sites takes **2** [`fits`] frames (`AuthKeyCreateRequest`'s
///   `role`, `WorkspaceInviteRequest`'s `role` and three others: one `$ref` hop into a string
///   enum);
/// - the deepest node anywhere in the `$defs` — i.e. the most any *future* default could
///   need, wherever it were put — is **12** (`DaemonEvent`);
/// - the document's own JSON nesting is **9**, and `serde_json` refuses outright to parse
///   anything nested past **127** (`recursion limit exceeded`, measured against
///   `serde_json` 1.0.151, which is how both artifacts are read);
/// - the walk crashes a debug test thread's 2 MiB stack somewhere between **600** and **650**
///   frames.
///
/// So 128: an order of magnitude over the deepest node the `$defs` graph has (12) and 64x the
/// deepest a real default reaches (2), while sitting ~5x below the measured crash floor. It is
/// also exactly the ceiling `serde_json` already imposes on nesting, which is the number this
/// walk would inherit for free if it only ever descended the document.
///
/// It does not, and that is the whole gap. Every other recursive walker here —
/// [`Generator::type_of`] and the [`Generator::object_type`]/[`Generator::anyof_type`]/
/// [`Generator::render_struct`]/[`Generator::render_field`] cycle it drives, plus
/// [`check_keywords_deep`] and [`lockstep`] — descends only into `properties`, `items`, `anyOf`
/// and `additionalProperties`, so its depth is bounded by the document's own nesting and
/// `serde_json` has already refused anything past 127 before the generator is handed a `Value`.
/// [`Generator::type_of`] in particular does **not** follow a `$ref`: it returns the target's
/// identifier and stops. [`fits`] is the only walk that resolves refs, and a `$ref` chain is
/// *flat* in the document — `A0 -> A1 -> ... -> A20000` is 20001 sibling `$defs`, JSON nesting
/// depth 3, which parses fine and then recurses 20001 deep. Hence the bound lives here and
/// nowhere else.
///
/// **The counter is total frames, not `$ref` hops, and it has to be.** A hop lands on a `$def`'s
/// own root, from which the walk descends that document again — so a hop-only bound of `n`
/// permits `n` × 127 frames, ~16 000 at this constant, which is 25x past the crash floor and
/// stops nothing. Counting every frame is the only thing that bounds the stack.
///
/// The price is a false positive that no bound below the crash floor can avoid: a schema whose
/// *structural* nesting and `$ref` chain together exceed 128 — say 90 levels of nested properties
/// plus a 40-hop chain — parses fine and is refused here. Both halves are far outside anything
/// this emitter produces (9 and 0 respectively; the artifact has no `$ref`-to-`$ref` chain at
/// all), the combination is what would be needed rather than either alone, and the failure is a
/// named error naming this constant rather than a wrong type. Raising the constant moves the line
/// without removing it; only a walk that did not recurse would.
const MAX_FITS_DEPTH: usize = 128;

/// [`MAX_FITS_DEPTH`], enforced. A function rather than eight lines inline so [`fits`] stays
/// under `clippy::too_many_lines`, which this crate runs with `-W clippy::pedantic`.
fn check_depth(depth: usize) -> Result<()> {
    if depth > MAX_FITS_DEPTH {
        return Err(format!(
            "checking it means following more than {MAX_FITS_DEPTH} levels of schema, which is \
             deeper than anything in this artifact goes, so whether it fits cannot be decided \
             here. Raising `MAX_FITS_DEPTH` is a decision about how much stack this walk may \
             have; recursing past it is a crash rather than an answer."
        ));
    }
    Ok(())
}

/// The two artifacts, walked together by [`fits`].
///
/// A struct rather than two more parameters because the reason they travel together is a single
/// fact: a generated struct's unknown-key policy is recoverable only from the *pair* (see
/// [`UnknownPolicy`]), so a fence that must be exactly as strict as the generated Rust cannot
/// read the codegen artifact alone. [`Generator::type_of`] threads the same pair for the same
/// reason.
#[derive(Clone, Copy)]
struct Artifacts<'a> {
    codegen: &'a Map<String, Value>,
    permissive: &'a Map<String, Value>,
}

/// Whether `value` deserialises as the Rust type [`Generator::type_of`] renders for `schema`.
///
/// Exactly as strict as that type — no more, because a fence that refuses valid input is worse
/// than the hole it closes, and no less, because a hole here is a `default_*` function that
/// compiles and panics. Three consequences worth stating, since all three look like omissions:
///
/// - an unknown key in an object default is *accepted* where the generated struct is
///   [`UnknownPolicy::Strip`] (226 of the 229 object nodes) or [`UnknownPolicy::Passthrough`]
///   (1), and *refused* for the two [`UnknownPolicy::Strict`] ones, which carry
///   `#[serde(deny_unknown_fields)]`. The codegen artifact's `additionalProperties: false` alone
///   does not distinguish those cases — 226 of its 228 `false`s mean "drop the key" — which is
///   why this walks both artifacts;
/// - a `required` property missing from an object default is refused, with no exception for a
///   property that carries its own `default`: [`Generator::render_field`] refuses `required`
///   alongside `default` outright, so no generated struct has a field that is both required and
///   serde-defaulted, and an exception here would be one for a type that cannot exist;
/// - `minLength`, `minimum` and the rest are not consulted, for the reason the crate
///   documentation gives everywhere else: the types carry shape, the artifact carries
///   constraints, and a default that violates one is caught by validating the artifact.
///
/// The one check that is not about the Rust type is `const`, and it is therefore the first thing
/// here and the only one that does not return: a default that contradicts its own sibling literal
/// describes a value the artifact rejects, which is [`check_literals`]'s uninhabited-schema case
/// wearing a different hat, and no message can ever carry it. Checked last it was silently
/// skipped, because a sibling `enum`, `$ref`, `anyOf` or `.nullable()` wrapper all returned
/// first.
///
/// One divergence remains, deliberately. A multi-arm `anyOf` is accepted when *any* arm accepts,
/// while the generated `Deserialize` reads the discriminant and tries only the arm that names it
/// — so a value the dispatcher would route to a different arm than the one that accepted here is
/// waved through. Closing it means reproducing the dispatch table, which lives in
/// [`Generator::union_arms`] and needs `&mut self` to render inline arms; a second copy of the
/// dispatch rule is its own drift hazard. Measured: 11 unions, of which exactly one
/// (`McpServerConfig`) has an arm that leaves the discriminant optional and could diverge, and 0
/// of the artifact's 20 defaults sit on a union-typed field, so nothing reaches it today.
///
/// `refs` and `depth` are two different fences and neither subsumes the other: `refs` catches a
/// `$ref` *cycle*, which never terminates and whose message can name the culprit, and `depth`
/// catches an acyclic chain long enough to exhaust the stack. See [`MAX_FITS_DEPTH`].
fn fits(
    artifacts: Artifacts<'_>,
    schema: &Value,
    permissive: &Value,
    value: &Value,
    refs: &mut BTreeSet<String>,
    depth: usize,
) -> Result<()> {
    check_depth(depth)?;

    // Before `strip_null`, which drops the siblings of an `anyOf` it peels, and before every
    // early return below. `const` is conjunctive with all of them.
    if let Some(literal) = schema.get("const") {
        if value != literal {
            return Err(format!(
                "the artifact pins this field to the `const` {literal}, so no message can carry \
                 the default either"
            ));
        }
    }

    let (schema, nullable) = strip_null(schema);
    let (permissive, _) = strip_null(permissive);
    // `Option<T>`, and `None` is what a `null` becomes. The *top-level* nullable-with-a-default
    // case is refused before this is ever called; this arm is for a nullable property inside an
    // object default.
    if nullable && value.is_null() {
        return Ok(());
    }

    if let Some(reference) = schema.get("$ref").and_then(Value::as_str) {
        let target = reference
            .strip_prefix("#/$defs/")
            .ok_or_else(|| format!("`{reference}` is not a local `#/$defs/...` ref"))?;
        let resolved = artifacts
            .codegen
            .get(target)
            .ok_or_else(|| format!("it refs a $def that does not exist: `{target}`"))?;
        let resolved_permissive = artifacts.permissive.get(target).ok_or_else(|| {
            format!(
                "the permissive artifact has no `{target}`, so the unknown-key policy of the type \
                 this defaults to cannot be read"
            )
        })?;
        // A `$ref` does not consume any of the value, so a cycle of them would not terminate.
        // The set is reset at every step that *does* consume one, below.
        if !refs.insert(target.to_owned()) {
            return Err(format!(
                "`{target}` refers to itself without consuming any of the value, so whether the \
                 default fits it cannot be decided here"
            ));
        }
        return fits(
            artifacts,
            resolved,
            resolved_permissive,
            value,
            refs,
            depth + 1,
        );
    }

    if let Some(arms) = schema.get("anyOf").and_then(Value::as_array) {
        let live = live_arms(arms);
        let permissive_arms = permissive.get("anyOf").and_then(Value::as_array);
        // `anyOf` is a union, so one arm accepting the value is enough — modulo the discriminant
        // the arms themselves pin, which is the divergence the doc comment above measures.
        let mut reasons = Vec::new();
        for (index, arm) in &live {
            let permissive_arm = permissive_arms
                .and_then(|arms| arms.get(*index))
                .unwrap_or(&Value::Null);
            match fits(
                artifacts,
                arm,
                permissive_arm,
                value,
                &mut refs.clone(),
                depth + 1,
            ) {
                Ok(()) => return Ok(()),
                Err(reason) => reasons.push(format!("arm {}: {reason}", index + 1)),
            }
        }
        return Err(format!(
            "no arm of the union accepts it ({})",
            reasons.join("; ")
        ));
    }

    if let Some(values) = string_enum(&schema) {
        let Some(text) = value.as_str() else {
            return Err(format!(
                "the field is a string enum and this is {}",
                json_kind(value)
            ));
        };
        return if values.iter().any(|v| v == text) {
            Ok(())
        } else {
            Err(format!("it is not one of the enum's values {values:?}"))
        };
    }

    let Some(ty) = schema.get("type") else {
        // `{}` — `serde_json::Value`, which holds anything — or a bare `const`, which renders as
        // `String` and was matched above. Every other type-less schema is refused by `type_of`
        // before a default on it could be reached.
        return Ok(());
    };
    let Some(ty) = ty.as_str() else {
        return Err(format!("its `type` is not a string ({ty})"));
    };
    match ty {
        "string" if value.is_string() => Ok(()),
        "boolean" if value.is_boolean() => Ok(()),
        "null" if value.is_null() => Ok(()),
        "number" if value.is_number() => Ok(()),
        // `integer` renders as `i64`, so JSON's wider numbers do not all fit: `1.5` is not one,
        // and neither is 2^63, which is a perfectly good JSON integer.
        "integer" if value.as_i64().is_some() => Ok(()),
        "integer" if value.is_number() => Err(format!(
            "{value} is an `integer` in the artifact and does not fit the `i64` that renders as"
        )),
        "array" => {
            let Some(items) = value.as_array() else {
                return Err(format!(
                    "the field is an array and this is {}",
                    json_kind(value)
                ));
            };
            let Some(item_schema) = schema.get("items") else {
                return Ok(());
            };
            let permissive_items = permissive.get("items").unwrap_or(&Value::Null);
            for (index, item) in items.iter().enumerate() {
                fits(
                    artifacts,
                    item_schema,
                    permissive_items,
                    item,
                    &mut BTreeSet::new(),
                    depth + 1,
                )
                .map_err(|reason| format!("at index {index}: {reason}"))?;
            }
            Ok(())
        }
        "object" => fits_object(artifacts, &schema, &permissive, value, depth),
        // The remaining scalars, and the mismatches for them. An unsupported `type` cannot reach
        // here: `type_of` has already refused it.
        "string" | "boolean" | "null" | "number" | "integer" => Err(format!(
            "the field is {}`{ty}` and this is {}",
            if ty == "integer" { "an " } else { "a " },
            json_kind(value)
        )),
        other => Err(format!(
            "this generator has no rendering for `type: {other}`"
        )),
    }
}

/// [`fits`] for an `object`, which is a struct when it has `properties` and a record otherwise.
fn fits_object(
    artifacts: Artifacts<'_>,
    schema: &Value,
    permissive: &Value,
    value: &Value,
    depth: usize,
) -> Result<()> {
    let Some(object) = value.as_object() else {
        return Err(format!(
            "the field is an object and this is {}",
            json_kind(value)
        ));
    };
    if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
        let permissive_properties = permissive.get("properties").and_then(Value::as_object);
        let required: BTreeSet<&str> = schema
            .get("required")
            .and_then(Value::as_array)
            .map(|r| r.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        for name in &required {
            // A `required` name with no `properties` entry generates no field, so the type does
            // not miss it and neither does this. A `required` name that *does* have one is a
            // field with no `#[serde(default)]` — `render_field` refuses `required` alongside
            // `default` — so serde reports it missing and the generated function panics.
            if properties.contains_key(*name) && !object.contains_key(*name) {
                return Err(format!("the required property `{name}` is missing"));
            }
        }
        // An unknown key, and only then the policy that decides what the generated struct does
        // with it. That order matters: an object default made only of declared properties is
        // accepted by all three policies, so demanding a readable one first would refuse a
        // default over a fact that cannot change the answer.
        if let Some(unknown) = object.keys().find(|name| !properties.contains_key(*name)) {
            // Read from the same pair `render_struct` reads it from. Only `Strict` rejects the
            // key; `Strip` drops it and `Passthrough` keeps it in `extra`, and refusing either
            // would be the fence firing on a default the generated type accepts.
            let policy = policy_of(schema, permissive).ok_or_else(|| {
                format!(
                    "the key `{unknown}` is not one of this object's properties, and the two \
                     artifacts do not agree on an unknown-key policy here (codegen={:?}, \
                     permissive={:?}), so whether its type would reject the key cannot be decided",
                    schema.get("additionalProperties"),
                    permissive.get("additionalProperties"),
                )
            })?;
            if policy == UnknownPolicy::Strict {
                return Err(format!(
                    "the key `{unknown}` is not one of this object's properties and its type is \
                     `#[serde(deny_unknown_fields)]` (`additionalProperties: false` in *both* \
                     artifacts), so it rejects the key rather than dropping it"
                ));
            }
        }
        for (name, sub) in properties {
            if let Some(child) = object.get(name) {
                let permissive_sub = permissive_properties
                    .and_then(|p| p.get(name))
                    .unwrap_or(&Value::Null);
                fits(
                    artifacts,
                    sub,
                    permissive_sub,
                    child,
                    &mut BTreeSet::new(),
                    depth + 1,
                )
                .map_err(|reason| format!("at `{name}`: {reason}"))?;
            }
        }
        return Ok(());
    }
    // `z.record(V)`: every value is a `V`. Anything else is a
    // `serde_json::Map<String, serde_json::Value>`, which holds any object at all.
    if let Some(value_schema @ Value::Object(_)) = schema.get("additionalProperties") {
        let permissive_value = permissive
            .get("additionalProperties")
            .unwrap_or(&Value::Null);
        for (name, child) in object {
            fits(
                artifacts,
                value_schema,
                permissive_value,
                child,
                &mut BTreeSet::new(),
                depth + 1,
            )
            .map_err(|reason| format!("at `{name}`: {reason}"))?;
        }
    }
    Ok(())
}

fn json_kind(value: &Value) -> &'static str {
    match value {
        Value::Null => "`null`",
        Value::Bool(_) => "a boolean",
        Value::Number(_) => "a number",
        Value::String(_) => "a string",
        Value::Array(_) => "an array",
        Value::Object(_) => "an object",
    }
}

/// Determine the unknown-key policy for one object node. See [`UnknownPolicy`].
fn unknown_policy(codegen: &Value, permissive: &Value, path: &str) -> Result<UnknownPolicy> {
    policy_of(codegen, permissive).ok_or_else(|| {
        format!(
            "{path}: cannot read an unknown-key policy from codegen={:?} permissive={:?}",
            codegen.get("additionalProperties"),
            permissive.get("additionalProperties"),
        )
    })
}

/// [`unknown_policy`] without the path, for [`fits_object`], whose messages are relative to the
/// default it is checking and get their anchor from [`check_default`].
///
/// `None` for a pair no emitter can produce — open for codegen and closed for traffic, or an
/// `additionalProperties` that is absent or not a boolean. Both callers refuse rather than
/// guess: assuming `Strip` here is what let an object default carry a key its own type rejects.
fn policy_of(codegen: &Value, permissive: &Value) -> Option<UnknownPolicy> {
    match (
        codegen.get("additionalProperties"),
        permissive.get("additionalProperties"),
    ) {
        (Some(Value::Bool(false)), Some(Value::Bool(false))) => Some(UnknownPolicy::Strict),
        (Some(Value::Bool(false)), Some(Value::Bool(true))) => Some(UnknownPolicy::Strip),
        (Some(Value::Bool(true)), Some(Value::Bool(true))) => Some(UnknownPolicy::Passthrough),
        _ => None,
    }
}

fn policy_doc(policy: UnknownPolicy) -> String {
    match policy {
        UnknownPolicy::Strict => {
            "///\n/// Unknown keys are **rejected** (`z.strictObject`, `additionalProperties: false`\n\
             /// in both artifacts).\n"
        }
        UnknownPolicy::Strip => {
            "///\n/// Unknown keys are accepted and **dropped**, as zod's `.strip()` does.\n"
        }
        UnknownPolicy::Passthrough => {
            "///\n/// Unknown keys are accepted and **kept** (`z.passthrough()`); see `extra`.\n"
        }
    }
    .to_owned()
}

/// Arms that can match something, paired with their index in the original `anyOf`.
///
/// `{"not": {}}` is the artifact's rendering of an arm that accepts nothing — it is what a
/// top-level `.optional()` leaves behind, as on `MachineCapabilitiesField` (`zod-to-json-schema`'s
/// form, which `emit.ts` keeps on zod 4). Keeping it
/// would produce a `()` variant nothing can ever deserialise into.
fn live_arms(arms: &[Value]) -> Vec<(usize, &Value)> {
    arms.iter()
        .enumerate()
        .filter(|(_, arm)| !matches!(arm.get("not"), Some(Value::Object(o)) if o.is_empty()))
        .collect()
}

/// `[X, {"type": "null"}]` — the shape zod's `.nullable()` emits.
fn nullable_arm<'a>(live: &[(usize, &'a Value)]) -> Option<(usize, &'a Value)> {
    if live.len() != 2 {
        return None;
    }
    let is_null = |arm: &Value| arm.get("type").and_then(Value::as_str) == Some("null");
    match (is_null(live[0].1), is_null(live[1].1)) {
        (false, true) => Some(live[0]),
        (true, false) => Some(live[1]),
        _ => None,
    }
}

/// Split `.nullable()` off a property schema, in both spellings the emitter uses.
fn strip_null(schema: &Value) -> (Value, bool) {
    if let Some(arms) = schema.get("anyOf").and_then(Value::as_array) {
        let live = live_arms(arms);
        if let Some((_, inner)) = nullable_arm(&live) {
            return (inner.clone(), true);
        }
    }
    // `{"type": ["string", "null"]}` — five sites, all `z.string().nullable()` on a schema with
    // no other keyword to hang an `anyOf` off.
    if let Some(types) = schema.get("type").and_then(Value::as_array) {
        let names: Vec<&str> = types.iter().filter_map(Value::as_str).collect();
        if names.len() == 2 && names.contains(&"null") {
            let other = names.iter().find(|n| **n != "null").expect("checked");
            let mut rest = schema.as_object().cloned().unwrap_or_default();
            rest.insert("type".to_owned(), Value::String((*other).to_owned()));
            return (Value::Object(rest), true);
        }
    }
    (schema.clone(), false)
}

fn string_enum(schema: &Value) -> Option<Vec<String>> {
    let values = schema.get("enum")?.as_array()?;
    values
        .iter()
        .map(|v| v.as_str().map(ToOwned::to_owned))
        .collect::<Option<Vec<_>>>()
}

/// The discriminant field for a union: one that every arm pins to a literal.
///
/// `type`, `kind` and `status` are tried in that order because they are the three the protocol
/// actually uses (`schema/README.md`), and only then anything else — a union whose arms happen
/// to share two constant fields must not have its dispatch key decided by map ordering.
fn discriminant_of(arms: &[(usize, &Value, &Value, &Value)]) -> Option<String> {
    let mut common: Option<BTreeSet<String>> = None;
    for (_, _, schema, _) in arms {
        let fields: BTreeSet<String> = schema
            .get("properties")
            .and_then(Value::as_object)
            .map(|properties| {
                properties
                    .iter()
                    .filter(|(_, s)| {
                        s.get("const").and_then(Value::as_str).is_some() || string_enum(s).is_some()
                    })
                    .map(|(name, _)| name.clone())
                    .collect()
            })
            .unwrap_or_default();
        common = Some(match common {
            None => fields,
            Some(previous) => previous.intersection(&fields).cloned().collect(),
        });
    }
    let common = common?;
    for preferred in ["type", "kind", "status"] {
        if common.contains(preferred) {
            return Some(preferred.to_owned());
        }
    }
    common.into_iter().next()
}

fn discriminant_literals(schema: &Value, discriminant: &str) -> Option<Vec<String>> {
    let property = schema.get("properties")?.get(discriminant)?;
    if let Some(literal) = property.get("const").and_then(Value::as_str) {
        return Some(vec![literal.to_owned()]);
    }
    string_enum(property)
}

/// The `$defs` a peer may extend, re-emitted into `generated.rs` as data.
///
/// Two reasons it goes into the *output* rather than staying a generator-private list. It is
/// part of the contract a consumer of this crate reads — "which of these types tolerate a value
/// I do not know" is not answerable from the enum declarations, since the tolerance lives on the
/// fields. And it is what `packages/protocol/schema/portability.test.ts` compares against the
/// barrel's `z.ZodCatch` exports: reading [`OPEN_ENUMS`] out of `codegen.rs` by regex would
/// count a *commented-out* entry, which the compiler does not, so the cross-language fence would
/// go green on a list Rust never built. `generated.rs` is byte-compared against a fresh run
/// (`tests/generated_fresh.rs`), so what that test reads is what the generator actually emitted.
fn render_open_enum_defs() -> String {
    let names: Vec<String> = OPEN_ENUMS
        .iter()
        .map(|open| format!("{:?}", open.def))
        .collect();
    format!(
        "/// The `$defs` a peer may extend: every field referencing one of these degrades an\n\
         /// unrecognised value to `None` instead of rejecting the message, matching zod's\n\
         /// `.catch()`. Enumerated in `codegen.rs`'s `OPEN_ENUMS`, with a reason each; the\n\
         /// artifact carries no trace of the fallback, so it cannot be derived from there.\n\
         pub const OPEN_ENUM_DEFS: &[&str] = &[{}];\n\n",
        names.join(", ")
    )
}

/// The openness note for a `$def` in [`OPEN_ENUMS`], surfaced on the generated alias.
///
/// The alias itself is an ordinary closed enum — the tolerance lives in the *fields* that
/// reference it, so that a future non-degrading use of the same enum stays strict. Saying so at
/// the type is what stops a reader concluding from `pub type PathStyleField = PathStyle` that
/// nothing was done here.
fn open_note(name: &str) -> String {
    match open_enum(name) {
        Some(open) => format!(
            "///\n/// **A peer may extend this set.** Every field that references it degrades an\n\
             /// unrecognised value to `None` instead of rejecting the message; the enum itself\n\
             /// stays closed. Open because: {}.\n",
            open.reason
        ),
        None => String::new(),
    }
}

/// The `$comment` the emitter splices in alongside a cross-field refinement, surfaced on the
/// generated type. There is no way to express these four rules in Rust's type system either, so
/// the least this crate can do is say where the rule lives.
fn refinement_note(schema: &Value) -> String {
    match schema.get("$comment").and_then(Value::as_str) {
        Some(comment) => format!(
            "///\n/// **Cross-field constraint the type cannot express**, enforced only by\n\
             /// validating against the artifact: {comment}\n"
        ),
        None => String::new(),
    }
}

/// An enum that preserves a value it does not know — the rendering of [`OPEN_ENUM_KEYWORD`].
///
/// # Why `Serialize`/`Deserialize` are hand-rolled rather than derived
///
/// The obvious derive is `#[serde(untagged)]` with an `Unknown(String)` last arm, and it is
/// wrong in a way that only shows up under round-trip: untagged tries arms in order, so
/// `Unknown` catches nothing a named variant matched, but `Serialize` on an untagged enum emits
/// the *variant payload*, and a unit variant has none. Going through `as_str` and `String` in
/// both directions is the only shape where what came in is what goes out, which is the whole
/// claim of the mechanism.
///
/// `Unknown` is public because a caller has to be able to `match` on it. Constructing one
/// holding a *known* member is possible and is a caller error rather than a decode outcome —
/// [`Self::from`] never produces it — so it is documented at the variant rather than prevented,
/// which would cost the ability to match.
fn render_preserving_enum(ident: &str, doc: &str, members: &[String]) -> Result<String> {
    let mut out = String::new();
    out.push_str(doc);
    out.push_str(
        "///\n/// **Open: a peer may send a member this build does not know**, and it is\n\
         /// preserved rather than rejected or degraded — see `x-open-enum` in `codegen.rs`.\n\
         /// Match exhaustively only through [`Self::Unknown`]; the known set is what *this*\n\
         /// build knows, never what the protocol permits.\n",
    );
    out.push_str("#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]\n");
    let _ = writeln!(out, "pub enum {ident} {{");
    let mut seen = BTreeSet::new();
    let mut variants = Vec::new();
    for member in members {
        let variant = pascal(member);
        if variant == "Unknown" {
            return Err(format!(
                "{ident}: member {member:?} pascal-cases to `Unknown`, which collides with the arm \
                 that carries a value this build does not know"
            ));
        }
        if !seen.insert(variant.clone()) {
            return Err(format!(
                "{ident}: open-enum members {members:?} produce the duplicate variant `{variant}`"
            ));
        }
        let _ = writeln!(out, "    /// `{member}`");
        let _ = writeln!(out, "    {variant},");
        variants.push((variant, member));
    }
    out.push_str(
        "    /// A member this build does not know, kept verbatim so it survives a re-encode.\n    \
         ///\n    /// The payload's field is private ([`crate::serde_support::UnknownMember`]),\n    \
         /// so the only way to reach this arm from outside the crate is by decoding — and the\n    \
         /// generated `From<String>` reaches it only for a member no named variant claimed.\n    \
         /// That is what makes the derived `PartialEq`/`Hash`/`Ord` sound: an `Unknown` cannot\n    \
         /// hold a value that also has a variant, so two spellings of one member cannot exist.\n",
    );
    out.push_str("    Unknown(crate::serde_support::UnknownMember),\n}\n\n");

    let _ = writeln!(out, "impl {ident} {{");
    out.push_str("    /// The members this build knows, in artifact order.\n");
    let known: Vec<String> = members.iter().map(|m| format!("{m:?}")).collect();
    let _ = writeln!(
        out,
        "    pub const KNOWN: &'static [&'static str] = &[{}];\n",
        known.join(", ")
    );
    out.push_str("    /// The wire spelling, for a known member and an unknown one alike.\n");
    out.push_str("    #[must_use]\n    pub fn as_str(&self) -> &str {\n        match self {\n");
    for (variant, member) in &variants {
        let _ = writeln!(out, "            Self::{variant} => {member:?},");
    }
    out.push_str("            Self::Unknown(member) => member.as_str(),\n        }\n    }\n\n");
    out.push_str("    /// Whether this build recognises the member.\n");
    out.push_str(
        "    #[must_use]\n    pub fn is_known(&self) -> bool {\n        !matches!(self, Self::Unknown(_))\n    }\n}\n\n",
    );

    let _ = writeln!(out, "impl From<String> for {ident} {{");
    out.push_str("    fn from(value: String) -> Self {\n        match value.as_str() {\n");
    for (variant, member) in &variants {
        let _ = writeln!(out, "            {member:?} => Self::{variant},");
    }
    out.push_str(
        "            _ => Self::Unknown(crate::serde_support::UnknownMember::new(value)),\n        \
         }\n    }\n}\n\n",
    );

    let _ = writeln!(
        out,
        "impl std::fmt::Display for {ident} {{\n    \
         fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {{\n        \
         f.write_str(self.as_str())\n    }}\n}}\n"
    );
    let _ = writeln!(
        out,
        "impl serde::Serialize for {ident} {{\n    \
         fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {{\n        \
         serializer.serialize_str(self.as_str())\n    }}\n}}\n"
    );
    let _ = writeln!(
        out,
        "impl<'de> serde::Deserialize<'de> for {ident} {{\n    \
         fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {{\n        \
         use serde::de::Error as _;\n        \
         // A `String` rather than a `&str`: an escaped JSON string has no borrowable\n        \
         // representation in the input, and `&str` would refuse `\"read\\u002dmany\"`.\n        \
         let value = <String as serde::Deserialize>::deserialize(deserializer)?;\n        \
         // The artifact's `minLength: 1`, enforced here rather than left to a validator. zod\n        \
         // and both artifacts refuse an empty member, so a type that accepted one would make\n        \
         // Rust the only peer that does — and it would erase the distinction between \"the\n        \
         // peer sent nothing\" and \"the peer sent a member we do not know\", which is the\n        \
         // whole reason the members are non-empty. (Raised by an independent review.)\n        \
         if value.is_empty() {{\n            \
         return Err(D::Error::invalid_length(0, &\"a non-empty open-enum member\"));\n        \
         }}\n        \
         Ok(Self::from(value))\n    }}\n}}\n"
    );
    Ok(out)
}

fn render_enum(ident: &str, doc: &str, values: &[String]) -> Result<String> {
    let mut out = String::new();
    out.push_str(doc);
    out.push_str(
        "#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]\n",
    );
    let _ = writeln!(out, "pub enum {ident} {{");
    let mut seen = BTreeSet::new();
    for value in values {
        let variant = pascal(value);
        if !seen.insert(variant.clone()) {
            return Err(format!(
                "{ident}: enum values {values:?} produce the duplicate variant `{variant}`"
            ));
        }
        let _ = writeln!(out, "    #[serde(rename = {value:?})]\n    {variant},");
    }
    out.push_str("}\n");
    Ok(out)
}

/// `Shared_cols_2` -> `SharedCols2`; every other `$def` name is already Pascal-cased.
fn type_ident(name: &str) -> Result<String> {
    let ident = pascal(name);
    if ident.is_empty() || ident.starts_with(|c: char| c.is_ascii_digit()) {
        return Err(format!(
            "$def name `{name}` does not yield a Rust identifier"
        ));
    }
    Ok(ident)
}

fn field_ident(property: &str) -> Result<String> {
    let snake = snake(property);
    if UNRESCUABLE_KEYWORDS.contains(&snake.as_str()) {
        return Err(format!(
            "property `{property}` maps to `{snake}`, which cannot be a raw identifier; it needs \
             an explicit rename here and a decision about what to call it"
        ));
    }
    if RUST_KEYWORDS.contains(&snake.as_str()) {
        return Ok(format!("r#{snake}"));
    }
    Ok(snake)
}

fn const_ident(property: &str) -> String {
    snake(property).to_uppercase()
}

fn default_fn_name(parent: &str, property: &str) -> String {
    format!("default_{}_{}", snake(parent), snake(property))
}

/// `session.spawn` / `assistant_text` / `T0` -> `SessionSpawn` / `AssistantText` / `T0`.
///
/// The tail of each segment is left alone rather than lowercased, so `T0` survives and
/// `SessionSummary` is not mangled into `Sessionsummary`.
fn pascal(value: &str) -> String {
    value
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|segment| !segment.is_empty())
        .map(|segment| {
            let mut chars = segment.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => String::new(),
            }
        })
        .collect()
}

/// `sessionId` -> `session_id`, `dataB64` -> `data_b64`, `sdpMLineIndex` -> `sdp_m_line_index`.
///
/// The `(None, _)` arm below duplicates the wildcard's `false` on purpose — "the first character
/// is never a word boundary" is the rule most easily got wrong here (it would emit `_session_id`),
/// so it is stated rather than left to fall through.
#[allow(clippy::match_same_arms)]
fn snake(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut out = String::with_capacity(value.len() + 4);
    for (index, ch) in chars.iter().enumerate() {
        if !ch.is_ascii_alphanumeric() {
            if !out.ends_with('_') && !out.is_empty() {
                out.push('_');
            }
            continue;
        }
        let previous = index.checked_sub(1).map(|i| chars[i]);
        let next = chars.get(index + 1).copied();
        let boundary = ch.is_ascii_uppercase()
            && match (previous, next) {
                (None, _) => false,
                (Some(previous), _)
                    if previous.is_ascii_lowercase() || previous.is_ascii_digit() =>
                {
                    true
                }
                (Some(_), Some(next)) if next.is_ascii_lowercase() => true,
                _ => false,
            };
        if boundary && !out.ends_with('_') {
            out.push('_');
        }
        out.push(ch.to_ascii_lowercase());
    }
    out
}

const HEADER: &str = "\
// @generated by `cargo run -p cadre-protocol --bin generate`. DO NOT EDIT.
//
// Source: packages/protocol/schema/generated/protocol.codegen.schema.json for the shapes,
// protocol.schema.json for the unknown-key policy. Regenerate after any change to either;
// `tests/generated_fresh.rs` byte-compares this file against a fresh run and fails if it is
// stale, which is the Rust half of the freshness gate `schema/generated.test.ts` applies to the
// artifacts themselves.
//
// The types carry shape only. `minLength`, `minimum`, `pattern`, `format` and the four
// cross-field refinements are in the artifact and are enforced by validating against it — see
// the crate documentation for why no constraint is re-implemented here.
//
// The four `allow`s are style lints about the *protocol's* shape, which is not this file's to
// change: `ClientCommand` has 48 arms so its dispatcher is 153 lines, `DaemonEvent`'s arms
// genuinely share a body, and `VcsCapabilities` genuinely has five booleans. Silencing them here
// rather than in the generator's own code keeps `cargo clippy -- -W clippy::pedantic` usable on
// the hand-written half.
#![allow(
    clippy::doc_markdown,
    clippy::match_same_arms,
    clippy::struct_excessive_bools,
    clippy::too_many_lines
)]

";

const DEFAULTS_HEADER: &str = "\
// ---- `.default()` values, copied verbatim from the artifact ----
//
// Parsed rather than transcribed into Rust literals: a transcription is a second chance to get
// `\"dead\"` wrong, and parsing the artifact's own bytes with the field's own `Deserialize` impl
// makes a default that does not fit its type a *test* failure (see `default_selfcheck` below)
// instead of a value that quietly deserialises as something else.

";

const SELFCHECK_DOC: &str = "    //! Every generated default, exercised.
    //!
    //! Each `default_*` function `expect`s that the artifact's literal parses as the field's
    //! type. Calling all of them here converts every one of those panics into a test failure
    //! with a name, so a `default` that stops matching its schema is caught by `cargo test`
    //! rather than by a peer's message at run time.

";

const PASSTHROUGH_FIELD: &str = concat!(
    "    /// Keys the protocol does not model, carried through untouched (`z.passthrough()`).\n",
    "    #[serde(flatten)]\n",
    "    pub extra: std::collections::BTreeMap<String, serde_json::Value>,\n",
);

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The generator's output must not depend on `serde_json`'s `preserve_order` feature, which
    /// any crate in the workspace can turn on for every crate in the workspace — and one does
    /// (`cadre-acp`'s ACP SDK). Before [`key_sorted`], `cargo test --workspace` emitted struct
    /// fields in *document* order while `cargo test -p cadre-protocol` emitted them sorted, and
    /// the freshness gate failed on a file nobody had touched.
    ///
    /// **Honest about its own strength**: under the default `BTreeMap` this passes trivially,
    /// because the map sorts on the way in. It is a real assertion only in a build where
    /// `preserve_order` is on — which is the build that broke — so it is written to be run in
    /// both rather than to look impressive in one.
    #[test]
    fn key_sorting_is_independent_of_how_serde_json_orders_a_map() {
        let mut inner = Map::new();
        inner.insert("zeta".into(), json!(1));
        inner.insert("alpha".into(), json!(2));
        let mut outer = Map::new();
        outer.insert("second".into(), Value::Object(inner));
        outer.insert("first".into(), json!([{"b": 1, "a": 2}]));
        assert_eq!(
            serde_json::to_string(&key_sorted(&Value::Object(outer))).unwrap(),
            r#"{"first":[{"a":2,"b":1}],"second":{"alpha":2,"zeta":1}}"#
        );
    }

    /// Arrays keep their order, and that is load-bearing rather than an omission: the generator
    /// names union variants by their index in `anyOf`, so sorting an array would rename types.
    #[test]
    fn key_sorting_leaves_array_order_alone() {
        let document = json!({"anyOf": [{"const": "z"}, {"const": "a"}]});
        assert_eq!(
            serde_json::to_string(&key_sorted(&document)).unwrap(),
            r#"{"anyOf":[{"const":"z"},{"const":"a"}]}"#
        );
    }

    #[test]
    fn snake_case_handles_the_artifacts_awkward_names() {
        assert_eq!(snake("sessionId"), "session_id");
        assert_eq!(snake("dataB64"), "data_b64");
        assert_eq!(snake("sdpMLineIndex"), "sdp_m_line_index");
        assert_eq!(snake("isDir"), "is_dir");
        assert_eq!(snake("type"), "type");
        assert_eq!(snake("Shared_cols_2"), "shared_cols_2");
    }

    #[test]
    fn pascal_case_preserves_an_uppercase_tail() {
        assert_eq!(pascal("session.spawn"), "SessionSpawn");
        assert_eq!(pascal("assistant_text"), "AssistantText");
        assert_eq!(pascal("daemon-stopping"), "DaemonStopping");
        assert_eq!(pascal("T0"), "T0");
        assert_eq!(pascal("Shared_cols_2"), "SharedCols2");
    }

    #[test]
    fn rust_keywords_become_raw_identifiers() {
        assert_eq!(field_ident("type").unwrap(), "r#type");
        assert_eq!(field_ident("ref").unwrap(), "r#ref");
        assert_eq!(field_ident("final").unwrap(), "r#final");
        assert!(field_ident("self").is_err());
    }

    /// The three-way policy is the crate's most consequential derived fact, so it is asserted
    /// against handmade pairs as well as against the real artifacts in `tests/`.
    #[test]
    fn unknown_policy_needs_both_artifacts() {
        let strict = unknown_policy(
            &json!({"additionalProperties": false}),
            &json!({"additionalProperties": false}),
            "t",
        );
        assert_eq!(strict.unwrap(), UnknownPolicy::Strict);
        let strip = unknown_policy(
            &json!({"additionalProperties": false}),
            &json!({"additionalProperties": true}),
            "t",
        );
        assert_eq!(strip.unwrap(), UnknownPolicy::Strip);
        let passthrough = unknown_policy(
            &json!({"additionalProperties": true}),
            &json!({"additionalProperties": true}),
            "t",
        );
        assert_eq!(passthrough.unwrap(), UnknownPolicy::Passthrough);
        // The impossible pair: open for codegen, closed for traffic. Nothing the emitter can
        // produce, and a silent `Strip` here would be a guess.
        assert!(unknown_policy(
            &json!({"additionalProperties": true}),
            &json!({"additionalProperties": false}),
            "t"
        )
        .is_err());
    }

    #[test]
    fn an_unknown_keyword_stops_the_generator() {
        let error = check_keywords(&json!({"type": "object", "allOf": []}), "X").unwrap_err();
        assert!(error.contains("allOf"), "{error}");
    }

    /// The fence has to reach the places the *type* generator never visits, which is where a new
    /// keyword would otherwise hide: inside a refinement's `then`, and inside a union arm that
    /// gets discarded before it is ever turned into a type.
    #[test]
    fn the_keyword_fence_reaches_nodes_no_type_is_generated_for() {
        let inside_then = json!({
            "type": "object",
            "properties": {"a": {"type": "string"}},
            "if": {"required": ["a"]},
            "then": {"unevaluatedProperties": false},
        });
        let error = check_keywords_deep(&inside_then, "X").unwrap_err();
        assert!(error.contains("unevaluatedProperties"), "{error}");

        // A property *named* `not` is a protocol field, not a keyword, and must not trip it.
        let property_named_like_a_keyword = json!({"type": "object", "properties": {"not": {"type": "string"}, "title": {"type": "string"}}});
        assert!(check_keywords_deep(&property_named_like_a_keyword, "X").is_ok());
    }

    /// The permissive twin of a handmade codegen artifact: every closed object opened.
    ///
    /// [`generate`] reads structure from one document and policy from the other and
    /// [`lockstep`] insists they differ nowhere else, so a test that wants to exercise the
    /// *generator* rather than the pair has to build the twin the emitter would have.
    fn permissive_twin(value: &Value) -> Value {
        match value {
            Value::Object(object) => Value::Object(
                object
                    .iter()
                    .map(|(key, child)| {
                        if key == "additionalProperties" && child == &Value::Bool(false) {
                            (key.clone(), Value::Bool(true))
                        } else {
                            (key.clone(), permissive_twin(child))
                        }
                    })
                    .collect(),
            ),
            Value::Array(items) => Value::Array(items.iter().map(permissive_twin).collect()),
            other => other.clone(),
        }
    }

    /// The `$defs` every [`OPEN_ENUMS`] entry needs to exist, so that [`check_open_enums`] can
    /// be a hard precondition of [`generate`] rather than a check only the real artifact runs.
    ///
    /// A handmade document is not the protocol, and the fence is deliberately unforgiving —
    /// an entry naming a missing `$def` stops the generator — so every fixture has to carry the
    /// entry's `$def`, its enum, and a property referencing it. Built from [`OPEN_ENUMS`] rather
    /// than hard-coded, so adding an entry does not silently exempt itself from every unit test
    /// here.
    fn open_enum_fixture() -> Value {
        let mut defs = serde_json::Map::new();
        let mut properties = serde_json::Map::new();
        for (index, open) in OPEN_ENUMS.iter().enumerate() {
            let enum_name = format!("OpenEnumFixtureValues{index}");
            defs.insert(
                enum_name.clone(),
                json!({"type": "string", "enum": ["a", "b"]}),
            );
            defs.insert(
                open.def.to_owned(),
                json!({"anyOf": [{"not": {}}, {"$ref": format!("#/$defs/{enum_name}")}]}),
            );
            properties.insert(
                format!("open{index}"),
                json!({"$ref": format!("#/$defs/{}", open.def)}),
            );
        }
        defs.insert(
            "OpenEnumFixtureHolder".to_owned(),
            json!({"type": "object", "properties": properties, "additionalProperties": false}),
        );
        Value::Object(defs)
    }

    /// `defs` on top of [`open_enum_fixture`], as a whole codegen artifact.
    fn artifact_with(defs: &Value) -> Value {
        let mut all = open_enum_fixture();
        let object = all.as_object_mut().expect("built as an object");
        for (name, schema) in defs.as_object().expect("defs is an object") {
            object.insert(name.clone(), schema.clone());
        }
        json!({"$defs": all})
    }

    fn generate_defs(defs: &Value) -> Result<String> {
        let codegen = artifact_with(defs);
        let permissive = permissive_twin(&codegen);
        generate(&codegen, &permissive)
    }

    /// A field referencing an [`OPEN_ENUMS`] entry gets the degrading deserializer, and one
    /// referencing anything else does not.
    ///
    /// The second half is the point: `#[serde(other)]` — or any blanket loosening — would open
    /// all 50 generated enums, including the eleven union dispatchers where an unknown `type` is
    /// a message we cannot act on at all. So this asserts the *closed* neighbour in the same
    /// generated struct, not only the open one.
    #[test]
    fn only_the_listed_enums_degrade() {
        let out = generate_defs(&json!({
            "Closed": {"type": "string", "enum": ["a", "b"]},
            "Probe": {"type": "object", "additionalProperties": false, "properties": {
                "closed": {"$ref": "#/$defs/Closed"},
            }},
        }))
        .expect("generates");
        assert!(
            out.contains(&format!("pub open0: Option<{}>", pascal(OPEN_ENUMS[0].def))),
            "the open field should still be a plain Option: {out}"
        );
        let open_field = out
            .split("pub open0:")
            .next()
            .expect("split always yields one")
            .rsplit("#[serde(")
            .next()
            .expect("the field carries a serde attribute");
        assert!(
            open_field.contains(crate::serde_support::OPTIONAL_DEGRADING),
            "the open field must degrade: {open_field}"
        );
        let closed_field = out
            .split("pub closed:")
            .next()
            .expect("split always yields one")
            .rsplit("#[serde(")
            .next()
            .expect("the field carries a serde attribute");
        assert!(
            closed_field.contains(crate::serde_support::OPTIONAL_NON_NULL),
            "a closed enum must keep rejecting: {closed_field}"
        );
        assert!(
            !closed_field.contains(crate::serde_support::OPTIONAL_DEGRADING),
            "a closed enum must not have been opened too: {closed_field}"
        );
        // And nothing in the file loosens an enum's own declaration: the tolerance is on the
        // field, so `PathStyle` is still two variants and serde still refuses a third.
        assert!(
            !out.contains("serde(other)"),
            "no enum should have been opened wholesale"
        );
    }

    /// The list is refused when it names something the artifact does not have, does not shape
    /// the way an optional enum does, or nothing references.
    ///
    /// Each is a way for a hand-maintained side table to rot into silence — the crate would go
    /// back to #108's behaviour with every test still green — and the artifact carries no
    /// `.catch()` marker that could have caught it instead.
    #[test]
    fn a_stale_open_enum_entry_stops_the_generator() {
        let open = OPEN_ENUMS[0].def;

        // Missing entirely.
        let bare = json!({"$defs": {"Probe": {"type": "string"}}});
        let error = generate(&bare, &permissive_twin(&bare)).expect_err("the $def is not there");
        assert!(
            error.contains(open),
            "the message must name the entry: {error}"
        );
        assert!(error.contains("not a $def"), "{error}");

        // Present, but not an enum: degrading to `None` is not a meaning a string has.
        let mut wrong = artifact_with(&json!({}));
        wrong["$defs"][open] = json!({"type": "string"});
        let error =
            generate(&wrong, &permissive_twin(&wrong)).expect_err("a plain string is not an enum");
        assert!(error.contains("not a string enum"), "{error}");

        // An enum, but nothing references it, so nothing actually degrades.
        let mut orphan = artifact_with(&json!({}));
        orphan["$defs"]
            .as_object_mut()
            .expect("defs")
            .remove("OpenEnumFixtureHolder");
        let error = generate(&orphan, &permissive_twin(&orphan))
            .expect_err("an entry no property references asserts a tolerance nothing has");
        assert!(error.contains("no property references"), "{error}");

        // Referenced from somewhere the per-field degrade cannot reach. `render_field` is where
        // the tolerance is applied, so an array element — or a union arm, or another `$def`'s
        // body — would generate the plain closed enum and be back at #108 with no diagnostic.
        let error = generate_defs(&json!({
            "Probe": {"type": "object", "additionalProperties": false, "properties": {
                "styles": {"type": "array", "items": {"$ref": format!("#/$defs/{open}")}},
            }},
        }))
        .expect_err("an array element is not a field, so nothing would degrade it");
        assert!(error.contains("not a property slot"), "{error}");
    }

    /// An open enum in a required, defaulted or nullable position stops the generator.
    ///
    /// `.catch(undefined)` is `.optional()` plus a fallback, so those three shapes cannot come
    /// from the TypeScript this list mirrors. Picking a degrade target for them anyway — the
    /// first variant? the default? `null`? — is precisely the guessing #108 forbids.
    #[test]
    fn an_open_enum_needs_somewhere_to_put_did_not_say() {
        let open = OPEN_ENUMS[0].def;
        let probe = |property: Value, required: Value| {
            generate_defs(&json!({
                "Probe": {"type": "object", "additionalProperties": false,
                          "required": required, "properties": {"style": property}},
            }))
        };
        let reference = json!({"$ref": format!("#/$defs/{open}")});

        let error = probe(reference.clone(), json!(["style"])).expect_err("required");
        assert!(error.contains("required"), "{error}");

        let mut defaulted = reference.as_object().expect("object").clone();
        defaulted.insert("default".to_owned(), json!("a"));
        let error = probe(Value::Object(defaulted), json!([])).expect_err("defaulted");
        assert!(error.contains("defaulted"), "{error}");

        let error = probe(json!({"anyOf": [reference, {"type": "null"}]}), json!([]))
            .expect_err("nullable");
        assert!(error.contains("nullable"), "{error}");
    }

    /// An `enum` whose values are not all strings is refused, not quietly widened.
    ///
    /// `string_enum` returns `None` for `[1, 2]` and the walk then falls through to the plain
    /// `type` mapping, which emitted `pub type X = i64` — a type that accepts `3`, which the
    /// artifact rejects. Nothing in the keyword fence catches it, because `enum` *is* on the
    /// allowlist; only the values are new. The protocol has no such enum today
    /// (`z.enum`/`z.nativeEnum` over strings at every site), so this is a fence against a
    /// future `z.literal(1)` rather than a live bug — and a fence is only worth having if it
    /// stops the generator instead of guessing.
    #[test]
    fn a_non_string_enum_stops_the_generator() {
        let error = generate_defs(&json!({"Probe": {"type": "integer", "enum": [1, 2]}}))
            .expect_err("a numeric enum has no string-enum rendering");
        assert!(error.contains("enum"), "{error}");
        assert!(
            error.contains("[1,2]"),
            "the message must show the values: {error}"
        );

        // A mixed enum is the same case and must not be half-rendered either.
        let error = generate_defs(&json!({"Probe": {"enum": ["a", 2]}}))
            .expect_err("a mixed enum is not a string enum");
        assert!(error.contains("enum"), "{error}");

        // The all-string case still works, or the fence has been set too wide.
        let ok = generate_defs(&json!({"Probe": {"type": "string", "enum": ["a", "b"]}}))
            .expect("a string enum is the supported case");
        assert!(ok.contains("pub enum Probe"), "{ok}");
    }

    /// A `const` that is not a string is refused rather than rendered as `String`.
    ///
    /// `type_of` returned `"String"` for *any* `const`, so `{"const": 1}` produced a `String`
    /// field that cannot hold the one value the artifact permits, and `{"const": null}` the
    /// same. Unlike the enum case this is not merely loose, it is the wrong type: a peer's
    /// legitimate message would fail to deserialise.
    #[test]
    fn a_non_string_const_stops_the_generator() {
        for probe in [
            json!({"const": 1}),
            json!({"const": null}),
            json!({"const": true}),
        ] {
            let error = generate_defs(&json!({"Probe": probe.clone()}))
                .expect_err("only a string const has a rendering here");
            assert!(error.contains("const"), "{probe}: {error}");
        }

        // Including the case where `type` says what it is: `const` is consulted before `type`,
        // so a declared integer const rendered as `String` too.
        let error = generate_defs(&json!({"Probe": {"type": "integer", "const": 7}}))
            .expect_err("a typed integer const is still not a string");
        assert!(error.contains("const"), "{error}");

        let ok = generate_defs(&json!({"Probe": {"type": "string", "const": "x"}}))
            .expect("a string const is the supported case");
        assert!(ok.contains("pub type Probe = String;"), "{ok}");
    }

    /// Two union arms may not produce the same Rust enum variant name.
    ///
    /// [`Generator::insert`] catches a collision between two *declarations*, which covers two
    /// inline arms (their struct types collide too). It does not see the enum's variant list,
    /// and a `$ref` arm's variant is the target's own ident while an inline arm's is just the
    /// pascalised literal — so a union mixing `{"$ref": "#/$defs/Ab"}` with an inline arm
    /// tagged `ab` emitted `enum { Ab(Ab), Ab(ProbeAb) }`: two same-named variants, distinct
    /// types, no error, and a `generated.rs` that does not compile. The freshness gate cannot
    /// help, because the file it compares against is the broken one.
    #[test]
    fn two_union_arms_may_not_share_a_variant_name() {
        let arm = |literal: &str| {
            json!({
                "type": "object", "additionalProperties": false, "required": ["kind"],
                "properties": {"kind": {"type": "string", "const": literal}},
            })
        };
        let error = generate_defs(&json!({
            "Ab": arm("a.b"),
            "Probe": {"anyOf": [{"$ref": "#/$defs/Ab"}, arm("ab")]},
        }))
        .expect_err("`Ab` and pascal(\"ab\") are the same identifier");
        assert!(error.contains("Ab"), "{error}");
        assert!(error.contains("variant"), "{error}");

        // Distinct names still generate, or the check has been set too wide.
        let ok = generate_defs(&json!({
            "Ab": arm("a.b"),
            "Probe": {"anyOf": [{"$ref": "#/$defs/Ab"}, arm("cd")]},
        }))
        .expect("distinct variant names are fine");
        assert!(ok.contains("Ab(Ab),"), "{ok}");
        assert!(ok.contains("Cd(ProbeCd),"), "{ok}");
    }

    /// Two values of one string `enum` may not pascalise to the same variant.
    ///
    /// `render_enum` has carried this check since the type generator was written, but nothing
    /// exercised it, so a refactor could have dropped it without turning anything red — and the
    /// freshness gate could not have noticed, because it byte-compares the broken output against
    /// the same broken fresh output. `a-b` and `a.b` are the shortest witness: `pascal` drops
    /// every non-alphanumeric character, so both become `AB`.
    #[test]
    fn a_string_enum_may_not_produce_duplicate_variants() {
        let error = generate_defs(&json!({"Probe": {"type": "string", "enum": ["a-b", "a.b"]}}))
            .expect_err("`a-b` and `a.b` both pascalise to `AB`");
        assert!(error.contains("AB"), "{error}");
        assert!(error.contains("duplicate variant"), "{error}");

        // Not every pair that looks alike collides: a separator is a *word boundary*, so `a_b`
        // is `AB` while `ab` is `Ab`, and the check must not refuse those.
        assert!(
            generate_defs(&json!({"Probe": {"type": "string", "enum": ["ab", "a_b"]}})).is_ok()
        );
        let ok = generate_defs(&json!({"Probe": {"type": "string", "enum": ["a-b", "a.c"]}}))
            .expect("distinct variant names are fine");
        assert!(ok.contains("AB,"), "{ok}");
        assert!(ok.contains("AC,"), "{ok}");
    }

    /// A `type` that no value of the literal can satisfy stops the generator.
    ///
    /// `{"type": "integer", "enum": ["a"]}` and `{"type": "integer", "const": "x"}` are both
    /// valid JSON Schema and both accept *nothing*: the literal is a string and the `type`
    /// forbids strings. [`check_literals`] used to look only at the literal, so the first took
    /// the string-enum path and the second the `const`-as-`String` path, and each emitted an
    /// inhabited Rust type for a schema no message can satisfy. Refusing is the same decision as
    /// everywhere else here: a construct the generator was not told about stops it rather than
    /// producing types that describe a protocol that cannot exist.
    #[test]
    fn a_literal_that_contradicts_its_type_stops_the_generator() {
        let error = generate_defs(&json!({"Probe": {"type": "integer", "enum": ["a"]}}))
            .expect_err("no value is both an integer and \"a\"");
        assert!(error.contains("enum"), "{error}");
        assert!(
            error.contains("integer"),
            "the message must name the conflict: {error}"
        );

        let error = generate_defs(&json!({"Probe": {"type": "integer", "const": "x"}}))
            .expect_err("no value is both an integer and \"x\"");
        assert!(error.contains("const"), "{error}");
        assert!(
            error.contains("integer"),
            "the message must name the conflict: {error}"
        );

        // The two spellings the artifact does use are unaffected: `type: "string"` alongside the
        // literal (158 sites), and no `type` at all (3 `const` sites).
        assert!(generate_defs(&json!({"Probe": {"type": "string", "enum": ["a"]}})).is_ok());
        assert!(generate_defs(&json!({"Probe": {"const": "x"}})).is_ok());
        // And `.nullable()`'s array spelling, which is a string type too.
        assert!(
            generate_defs(&json!({"Probe": {"type": ["string", "null"], "const": "x"}})).is_ok()
        );
    }

    /// Two properties of one object may not map to the same Rust field.
    ///
    /// The third member of the same family as the two collision checks above, and found by
    /// auditing for it rather than by anything going wrong: `snake` is not injective, so the
    /// distinct wire keys `sessionId` and `session_id` both became `pub session_id: String` in
    /// one struct. Measured before the fix — generation returned `Ok` with the field emitted
    /// twice, so the failure was a `rustc` error in a file no test compiles standalone, and the
    /// freshness gate compared the broken output against the same broken fresh output.
    #[test]
    fn two_properties_may_not_map_to_one_field() {
        let object = |properties: Value| json!({"type": "object", "additionalProperties": false, "properties": properties});
        let error = generate_defs(&json!({
            "Probe": object(json!({"sessionId": {"type": "string"}, "session_id": {"type": "string"}})),
        }))
        .expect_err("`sessionId` and `session_id` are one Rust field");
        assert!(error.contains("session_id"), "{error}");
        assert!(
            error.contains("sessionId"),
            "the message must name both properties: {error}"
        );

        // Distinct fields still generate, or the check has been set too wide.
        let ok = generate_defs(&json!({
            "Probe": object(json!({"sessionId": {"type": "string"}, "machineId": {"type": "string"}})),
        }))
        .expect("distinct field names are fine");
        assert!(ok.contains("pub session_id: Option<String>"), "{ok}");
        assert!(ok.contains("pub machine_id: Option<String>"), "{ok}");
    }

    /// Two `.default()` fields may not share a default function.
    ///
    /// The sharpest of the collision family, because it is the one that *compiles*. The function
    /// name joins the parent type and the property with an underscore, which is not injective:
    /// `Foo.barBaz` and `FooBar.baz` both give `default_foo_bar_baz`. The map insert let the
    /// second body overwrite the first, so `Foo.bar_baz` kept its `#[serde(default =
    /// "default_foo_bar_baz")]` and silently acquired `FooBar.baz`'s value — measured before the
    /// fix: the emitted file carried one function, documented as `FooBar.baz`, and both fields
    /// pointed at it. Exactly the "one field out of 1100 is quietly wrong" failure the module
    /// documentation claims a generator makes impossible.
    #[test]
    fn two_defaults_may_not_share_a_default_function() {
        let error = generate_defs(&json!({
            "Foo": {"type": "object", "additionalProperties": false,
                    "properties": {"barBaz": {"type": "string", "default": "y"}}},
            "FooBar": {"type": "object", "additionalProperties": false,
                       "properties": {"baz": {"type": "string", "default": "x"}}},
        }))
        .expect_err("both fields want `default_foo_bar_baz`, with different values");
        assert!(error.contains("default_foo_bar_baz"), "{error}");

        // The same *literal* under two types, which is the case a literal-only comparison would
        // wave through: `1` is both an `f64` and an `i64`, the two fields are declared
        // differently, and whichever function survived would be the wrong return type for one of
        // them — a `generated.rs` that does not compile.
        let error = generate_defs(&json!({
            "Foo": {"type": "object", "additionalProperties": false,
                    "properties": {"barBaz": {"type": "number", "default": 1}}},
            "FooBar": {"type": "object", "additionalProperties": false,
                       "properties": {"baz": {"type": "integer", "default": 1}}},
        }))
        .expect_err("`f64` and `i64` cannot share one function");
        assert!(error.contains("default_foo_bar_baz"), "{error}");
        assert!(
            error.contains("f64"),
            "the message must name the disagreement: {error}"
        );

        // Two defaults that do not collide still generate one function each.
        let ok = generate_defs(&json!({
            "Foo": {"type": "object", "additionalProperties": false,
                    "properties": {"barBaz": {"type": "string", "default": "y"}}},
            "Qux": {"type": "object", "additionalProperties": false,
                    "properties": {"baz": {"type": "string", "default": "x"}}},
        }))
        .expect("distinct default functions are fine");
        assert!(ok.contains("fn default_foo_bar_baz() -> String"), "{ok}");
        assert!(ok.contains("fn default_qux_baz() -> String"), "{ok}");
    }

    /// Two fields whose default functions collide but whose *defaults are the same* share one.
    ///
    /// The collision check above is about a field silently acquiring another field's value, and
    /// that cannot happen when the two values and the two types are identical: `Foo.bar_baz` and
    /// `FooBar.baz` both want `fn default_foo_bar_baz() -> String` returning `"same"`, and one
    /// function serves both correctly. Comparing the whole rendered body refused it anyway,
    /// because the body carries the schema path in its doc comment and the two paths differ — a
    /// fence firing on output that was already right. The comparison is therefore over the
    /// executable part (return type and literal) and provenance is a *set*, so the emitted doc
    /// names both fields.
    #[test]
    fn two_identical_defaults_share_one_function() {
        let ok = generate_defs(&json!({
            "Foo": {"type": "object", "additionalProperties": false,
                    "properties": {"barBaz": {"type": "string", "default": "same"}}},
            "FooBar": {"type": "object", "additionalProperties": false,
                       "properties": {"baz": {"type": "string", "default": "same"}}},
        }))
        .expect("one function serves both fields correctly");
        assert_eq!(
            ok.matches("fn default_foo_bar_baz() -> String").count(),
            1,
            "exactly one function, not two: {ok}"
        );
        assert_eq!(
            ok.matches("default = \"default_foo_bar_baz\"").count(),
            2,
            "both fields point at it: {ok}"
        );
        // Provenance is not lost to the merge: the doc names both fields, so the function is
        // still traceable to the artifact from the generated file alone.
        assert!(ok.contains("`Foo.barBaz`"), "{ok}");
        assert!(ok.contains("`FooBar.baz`"), "{ok}");
    }

    /// A nested `anyOf` stops the generator, and says why.
    ///
    /// The limitation is real and deliberate, not an oversight: flattening
    /// `anyOf: [anyOf: [A, B], C]` into a three-arm dispatch assumes the inner arms are mutually
    /// exclusive with the outer one, which `anyOf` (unlike `oneOf`) does not promise. This test
    /// pins the boundary so it is documented behaviour rather than a puzzling message, and so
    /// that a future decision to support it has something to change.
    #[test]
    fn a_nested_any_of_is_refused_by_name() {
        let arm = |literal: &str| {
            json!({
                "type": "object", "additionalProperties": false, "required": ["kind"],
                "properties": {"kind": {"type": "string", "const": literal}},
            })
        };
        let error = generate_defs(&json!({
            "A": arm("a"), "B": arm("b"), "C": arm("c"),
            "Probe": {"anyOf": [
                {"anyOf": [{"$ref": "#/$defs/A"}, {"$ref": "#/$defs/B"}]},
                {"$ref": "#/$defs/C"},
            ]},
        }))
        .expect_err("the generator does not flatten a nested anyOf");
        assert!(error.contains("anyOf"), "{error}");
        assert!(
            error.contains("flatten"),
            "the message must name the cause: {error}"
        );
    }

    /// A `default` the field's own type cannot hold stops the generator.
    ///
    /// The one member of the collision/rendering family that *compiles*: `default_probe_count`
    /// is emitted with the right signature and a body that `expect`s a parse which can never
    /// succeed, so `cargo build` is green and the panic waits for the first message that omits
    /// the field. The freshness gate is structurally blind to it — it byte-compares the output
    /// against a fresh run of the same generator, and a deterministic generator reproduces the
    /// bad function exactly. The emitted `default_selfcheck` module turns the panic into a named
    /// test failure *in this crate*, which is a second gate rather than a first one: `cargo run
    /// --bin generate` still reports success and still writes the file. Refusing at generation
    /// time is the same decision as everywhere else here.
    #[test]
    fn a_default_that_cannot_be_its_field_type_stops_the_generator() {
        let probe = |property: Value| {
            json!({
                "Role": {"type": "string", "enum": ["admin", "member"]},
                "Probe": {"type": "object", "additionalProperties": false, "properties": property},
            })
        };

        // The wrong JSON type entirely: `serde_json::from_str::<i64>("\"unknown\"")` fails.
        let error = generate_defs(&probe(
            json!({"count": {"type": "integer", "default": "unknown"}}),
        ))
        .expect_err("a string is not an integer");
        assert!(
            error.contains("Probe.count"),
            "the message must name the field: {error}"
        );
        assert!(
            error.contains("\"unknown\""),
            "the message must show the default: {error}"
        );

        // In range for JSON, out of range for the `i64` the generator picked for `integer`.
        let error = generate_defs(&probe(
            json!({"count": {"type": "integer", "default": 9_223_372_036_854_775_808_u64}}),
        ))
        .expect_err("2^63 does not fit the i64 this field generates");
        assert!(error.contains("Probe.count"), "{error}");

        // `null` on a field that is not `.nullable()`. The declared type is `i64`, not
        // `Option<i64>`, so the default is unparseable — and `null` is exactly the value
        // `optional_non_null` exists to refuse from the wire.
        let error = generate_defs(&probe(
            json!({"count": {"type": "integer", "default": null}}),
        ))
        .expect_err("a non-nullable field has no null default");
        assert!(error.contains("Probe.count"), "{error}");

        // A `1.5` for an `integer`, which JSON allows and `i64` does not.
        let error = generate_defs(&probe(
            json!({"count": {"type": "integer", "default": 1.5}}),
        ))
        .expect_err("1.5 is not an i64");
        assert!(error.contains("Probe.count"), "{error}");

        // An enum default that is not one of the enum's values. The generated `Role` refuses
        // `"nope"` on the wire and refuses it here too, but only at run time.
        let error = generate_defs(&probe(
            json!({"role": {"$ref": "#/$defs/Role", "default": "nope"}}),
        ))
        .expect_err("`nope` is not an `admin` or a `member`");
        assert!(error.contains("Probe.role"), "{error}");
        assert!(
            error.contains("admin"),
            "the message must show the permitted values: {error}"
        );

        // A nested object default missing a required property of the type it defaults.
        let error = generate_defs(&json!({
            "Inner": {"type": "object", "additionalProperties": false, "required": ["a"],
                      "properties": {"a": {"type": "string"}}},
            "Probe": {"type": "object", "additionalProperties": false,
                      "properties": {"inner": {"$ref": "#/$defs/Inner", "default": {}}}},
        }))
        .expect_err("`Inner` requires `a`, so `{}` is not an `Inner`");
        assert!(error.contains("Probe.inner"), "{error}");

        // An array default whose element is the wrong type.
        let error = generate_defs(&probe(
            json!({"tags": {"type": "array", "items": {"type": "string"}, "default": [1]}}),
        ))
        .expect_err("`[1]` is not a `Vec<String>`");
        assert!(error.contains("Probe.tags"), "{error}");
    }

    /// Every shape of `default` the real artifact uses still generates.
    ///
    /// The fence above is only worth having if it is not also a refusal of the 20 defaults the
    /// protocol actually carries, so each of their shapes is pinned here: a scalar, a `number`
    /// holding an integer literal, an empty array, a `$ref` to a string enum, and a `$ref` to an
    /// object with no required properties.
    #[test]
    fn the_shapes_of_default_the_artifact_uses_still_generate() {
        let ok = generate_defs(&json!({
            "Role": {"type": "string", "enum": ["admin", "member"]},
            "Args": {"type": "object", "additionalProperties": true,
                     "properties": {"model": {"type": "string"}}},
            "Probe": {"type": "object", "additionalProperties": false, "properties": {
                "name": {"type": "string", "default": ""},
                "fromSeq": {"type": "integer", "default": 0},
                "currentKeyId": {"type": "number", "default": 0},
                "truncated": {"type": "boolean", "default": false},
                "lost": {"type": "array", "items": {"type": "string"}, "default": []},
                "role": {"$ref": "#/$defs/Role", "default": "member"},
                "args": {"$ref": "#/$defs/Args", "default": {}},
            }},
        }))
        .expect("these are the artifact's own default shapes");
        assert!(ok.contains("fn default_probe_name() -> String"), "{ok}");
        assert!(
            ok.contains("fn default_probe_current_key_id() -> f64"),
            "{ok}"
        );
        assert!(ok.contains("fn default_probe_role() -> Role"), "{ok}");
        assert!(ok.contains("fn default_probe_args() -> Args"), "{ok}");
    }

    /// A `$ref` chain too long to walk stops the generator instead of exhausting the stack.
    ///
    /// [`fits`]'s `refs` set records only *cycles*, so an acyclic `A0 -> A1 -> ... -> An` was
    /// followed to the end however long it was. The chain is flat in the document — `n + 1`
    /// sibling `$defs`, JSON nesting depth 3 — so `serde_json`'s own 127-deep parse ceiling,
    /// which is what bounds every other walker in this module, does not touch it. Measured: the
    /// walk overflows a debug test thread's 2 MiB stack somewhere between 600 and 650 hops, and
    /// a stack overflow aborts the process rather than returning an error anyone can read.
    ///
    /// Nothing reaches this today — the deepest of the artifact's 20 defaults takes 2 frames and
    /// the deepest node in its `$defs` is 12 — so this is a robustness fence against an
    /// artifact no emitter writes, not a live bug. It is asserted below the crash floor rather
    /// than at it: a fence that fires only once the stack is already gone is not a fence.
    #[test]
    fn a_ref_chain_deeper_than_the_walk_allows_stops_the_generator() {
        // The other walkers' bound, asserted rather than assumed: both artifacts are read with
        // `serde_json::from_str`, so a document-tree recursion can never be handed more nesting
        // than this. A `$ref` chain is the one shape that escapes it.
        let brackets = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        let error = serde_json::from_str::<Value>(&brackets(200))
            .expect_err("serde_json bounds document nesting, which is why only `fits` needs this");
        assert!(
            error.to_string().contains("recursion limit exceeded"),
            "{error}"
        );
        assert!(
            serde_json::from_str::<Value>(&brackets(127)).is_ok(),
            "127 is the last it takes"
        );

        // `$defs` for `Probe.deep -> A0 -> A1 -> ... -> A{links} -> string`, which is `links + 1`
        // hops from the field, i.e. terminal depth `links + 1`.
        let probe = json!({"type": "object", "additionalProperties": false,
                           "properties": {"deep": {"$ref": "#/$defs/A0", "default": "x"}}});
        let chain = |links: usize| {
            let mut defs = Map::new();
            for i in 0..links {
                defs.insert(
                    format!("A{i}"),
                    json!({"$ref": format!("#/$defs/A{}", i + 1)}),
                );
            }
            defs.insert(format!("A{links}"), json!({"type": "string"}));
            defs.insert("Probe".to_owned(), probe.clone());
            Value::Object(defs)
        };

        // Over the limit, and still well under the 600-650 crash floor — so the *red* form of
        // this test is a plain `Ok(_)` where an error was expected, not an aborted test binary.
        let error = generate_defs(&chain(MAX_FITS_DEPTH + 40))
            .expect_err("a chain this long is a stack overflow waiting to happen, not an answer");
        assert!(
            error.contains("Probe.deep"),
            "the message must name the field: {error}"
        );
        assert!(
            error.contains(&MAX_FITS_DEPTH.to_string()),
            "the message must name the limit that fired: {error}"
        );

        // And the fence is not also a refusal of an ordinary chain: the longest one that still
        // fits generates, which pins where the boundary is rather than only that there is one.
        generate_defs(&chain(MAX_FITS_DEPTH - 1))
            .expect("a chain that lands exactly on the limit is checked, not refused");
        generate_defs(&chain(MAX_FITS_DEPTH)).expect_err("one link further is one frame past it");
    }

    /// An object `default` may not carry a key the type it defaults would reject.
    ///
    /// The mirror of the required-property check, and the one direction this fence was too
    /// *lenient* in. Unknown keys were ignored unconditionally, on the true-but-incomplete
    /// reasoning that 226 of the 229 object nodes are [`UnknownPolicy::Strip`] and drop them.
    /// The two [`UnknownPolicy::Strict`] ones (`AgentPtyTarget`, `ShellPtyTarget`) carry
    /// `#[serde(deny_unknown_fields)]`, so the generated `default_*` function's
    /// `serde_json::from_str` refuses the key and panics — "compiles and is wrong" again, and
    /// the freshness gate is blind to it for the same reason as ever. The policy is only
    /// readable from the *pair* of artifacts, which is why [`check_default`] now receives both.
    #[test]
    fn an_object_default_may_not_carry_a_key_a_strict_type_rejects() {
        // `permissive_twin` opens every closed object, so the permissive `Inner` is re-closed by
        // hand to make the pair a `z.strictObject`.
        let pair = |default: Value, permissive_inner: Value| {
            let codegen = artifact_with(&json!({
                "Inner": {"type": "object", "additionalProperties": false,
                          "properties": {"a": {"type": "string"}}},
                "Probe": {"type": "object", "additionalProperties": false,
                          "properties": {"inner": {"$ref": "#/$defs/Inner", "default": default}}},
            }));
            let mut permissive = permissive_twin(&codegen);
            permissive["$defs"]["Inner"]["additionalProperties"] = permissive_inner;
            generate(&codegen, &permissive)
        };

        let error = pair(json!({"unexpected": 1}), json!(false))
            .expect_err("`Inner` is `deny_unknown_fields`, so this default panics it");
        assert!(
            error.contains("Probe.inner"),
            "the message must name the field: {error}"
        );
        assert!(
            error.contains("unexpected"),
            "the message must name the key: {error}"
        );

        // The same default against a `Strip` `Inner` still generates. 226 of the 229 object
        // nodes drop an unknown key exactly as zod does, and refusing there would be the fence
        // firing on a default the generated type accepts.
        let ok = pair(json!({"unexpected": 1}), json!(true))
            .expect("a `Strip` struct drops the key rather than rejecting it");
        assert!(ok.contains("fn default_probe_inner() -> Inner"), "{ok}");

        // A `Strict` `Inner` with only known keys is fine, or the check has been set too wide.
        let ok = pair(json!({"a": "x"}), json!(false)).expect("`a` is one of `Inner`'s properties");
        assert!(ok.contains("deny_unknown_fields"), "{ok}");

        // And `Passthrough` — the third policy, and the one the artifact's only object default
        // actually lands on (`SessionSpawn.args` -> `SpawnArgs`). The key is kept in `extra`.
        let codegen = artifact_with(&json!({
            "Inner": {"type": "object", "additionalProperties": true,
                      "properties": {"a": {"type": "string"}}},
            "Probe": {"type": "object", "additionalProperties": false, "properties": {
                "inner": {"$ref": "#/$defs/Inner", "default": {"unexpected": 1}}}},
        }));
        let permissive = permissive_twin(&codegen);
        let ok =
            generate(&codegen, &permissive).expect("`z.passthrough()` carries the key through");
        assert!(ok.contains("pub extra:"), "{ok}");
    }

    /// The unknown-key policy is consulted only when there *is* an unknown key.
    ///
    /// An object default made only of declared properties is accepted by all three policies, so
    /// an unreadable policy cannot change the answer and must not become a refusal. [`fits_object`]
    /// is called directly because the ordering is not observable through [`generate`] today —
    /// every object node the fence walks is also rendered by [`Generator::render_struct`], which
    /// refuses an unreadable policy on its own account. Pinned at this level so the fence does not
    /// silently acquire a refusal it cannot justify if that ever stops being true.
    #[test]
    fn an_object_default_needs_a_policy_only_when_it_carries_an_unknown_key() {
        let empty = Map::new();
        let artifacts = Artifacts {
            codegen: &empty,
            permissive: &empty,
        };

        // No `additionalProperties` in either artifact: the policy is unreadable.
        let unreadable = json!({"type": "object", "properties": {"a": {"type": "string"}}});
        fits_object(artifacts, &unreadable, &unreadable, &json!({"a": "x"}), 0)
            .expect("a declared-only default does not depend on the policy");
        let error = fits_object(artifacts, &unreadable, &unreadable, &json!({"b": 1}), 0)
            .expect_err("an unknown key does depend on it");
        assert!(error.contains("unknown-key policy"), "{error}");

        // With a readable `Strict` pair the key itself is the refusal.
        let strict = json!({"type": "object", "additionalProperties": false,
                            "properties": {"a": {"type": "string"}}});
        let error = fits_object(artifacts, &strict, &strict, &json!({"b": 1}), 0)
            .expect_err("`Strict` rejects the key");
        assert!(error.contains("deny_unknown_fields"), "{error}");
        fits_object(artifacts, &strict, &strict, &json!({"a": "x"}), 0)
            .expect("`a` is a declared property");
    }

    /// A `default` that contradicts a `const` is refused however the type gets rendered.
    ///
    /// `const` is the one check in [`fits`] that is about the *artifact* rather than the Rust
    /// type: a default contradicting its own sibling literal is a value no message can carry, so
    /// a peer that omits the key ends up holding something the validator rejects. It was checked
    /// last, which meant any sibling keyword that rendered the type first silently skipped it.
    #[test]
    fn a_const_is_checked_whichever_sibling_renders_the_type() {
        // `enum` beside `const`: the type generator renders `enum Mode { A, B }` — it consults
        // `enum` first too — so `"b"` deserialises cleanly and only the artifact objects.
        let with_enum = |default: Value| {
            generate_defs(&json!({
                "Mode": {"type": "string", "enum": ["a", "b"], "const": "a"},
                "Probe": {"type": "object", "additionalProperties": false, "properties": {
                    "mode": {"$ref": "#/$defs/Mode", "default": default}}},
            }))
        };
        let error = with_enum(json!("b")).expect_err("the artifact pins `Mode` to `a`");
        assert!(error.contains("Probe.mode"), "{error}");
        assert!(error.contains("const"), "{error}");
        with_enum(json!("a")).expect("`a` is both an enum value and the pinned one");

        // `$ref` beside `const`, which returned before it.
        let error = generate_defs(&json!({
            "Str": {"type": "string"},
            "Probe": {"type": "object", "additionalProperties": false, "properties": {
                "mode": {"$ref": "#/$defs/Str", "const": "a", "default": "b"}}},
        }))
        .expect_err("`b` is a `String` and is not the pinned value");
        assert!(error.contains("Probe.mode"), "{error}");
        assert!(error.contains("const"), "{error}");

        // And a `.nullable()` wrapper, whose `anyOf` spelling `strip_null` peels *along with*
        // the `const` hanging off it — which is why the check runs before the peel.
        let error = generate_defs(&json!({
            "Wrap": {"type": "object", "additionalProperties": false, "properties": {
                "mode": {"anyOf": [{"type": "string"}, {"type": "null"}], "const": "a"}}},
            "Probe": {"type": "object", "additionalProperties": false, "properties": {
                "wrap": {"$ref": "#/$defs/Wrap", "default": {"mode": "b"}}}},
        }))
        .expect_err("`strip_null` drops the `const` sibling, so it must be read before it");
        assert!(error.contains("Probe.wrap"), "{error}");
        assert!(error.contains("const"), "{error}");
    }

    /// A property may not be both `required` and `default`.
    ///
    /// The premise behind [`fits_object`]'s required-property check being *exactly* as strict as
    /// the generated Rust, rather than a false positive. Codex round 4 read it as one: a
    /// `required` property carrying its own `default` deserialises from `{}` through its
    /// generated `default_*` function, so refusing the outer default looked wrong. Measured, the
    /// struct that would need is not generatable — [`Generator::render_field`] refuses the pair
    /// outright, and did so before this fence existed. Pinned here so the reasoning is testable
    /// rather than argued; if that refusal is ever relaxed, this test goes red and the required
    /// check has to learn about defaults on the same day.
    #[test]
    fn a_required_property_may_not_also_carry_a_default() {
        let error = generate_defs(&json!({
            "Inner": {"type": "object", "additionalProperties": false, "required": ["count"],
                      "properties": {"count": {"type": "integer", "default": 1}}},
        }))
        .expect_err("`required` and `default` together are not modelled");
        assert!(error.contains("Inner.count"), "{error}");
        assert!(error.contains("required"), "{error}");

        // So the only shape that reaches the required check is the one it describes: a field
        // serde has no default to reach for, which it reports missing.
        let error = generate_defs(&json!({
            "Inner": {"type": "object", "additionalProperties": false, "required": ["count"],
                      "properties": {"count": {"type": "integer"}}},
            "Probe": {"type": "object", "additionalProperties": false, "properties": {
                "inner": {"$ref": "#/$defs/Inner", "default": {}}}},
        }))
        .expect_err("`Inner.count` has no default to fall back on");
        assert!(error.contains("Probe.inner"), "{error}");
        assert!(error.contains("count"), "{error}");
    }

    #[test]
    fn lockstep_permits_only_the_closing_of_additional_properties() {
        let codegen = json!({"type": "object", "additionalProperties": false});
        let permissive = json!({"type": "object", "additionalProperties": true});
        assert!(lockstep(&codegen, &permissive, "X").is_ok());
        // A real structural difference is not waved through.
        let drifted = json!({"type": "object", "additionalProperties": true, "required": ["a"]});
        assert!(lockstep(&codegen, &drifted, "X").is_err());
    }
}
