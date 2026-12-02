//! A second-language consumer of the CADRE protocol's committed JSON Schema artifact.
//!
//! The claim under test is the same one `packages/protocol/go/conformance_test.go` makes, and
//! this crate is its second independent witness: a language that has never seen the zod source
//! reads only `packages/protocol/schema/generated/*.json` and reproduces the TypeScript
//! verdicts. Two witnesses are worth more than twice one — a single foreign consumer can agree
//! with the artifact by accident (the same misreading baked into both the emitter and the
//! reader), and only a second, independently written one makes that coincidence unlikely.
//!
//! # What is derived from the artifact, and what is not
//!
//! Everything in [`generated`] is mechanically derived, by [`codegen`], from the two committed
//! artifacts. Nothing in it is hand-written, and `tests/generated_fresh.rs` re-runs the
//! generator and byte-compares, so a stale `generated.rs` fails the suite exactly the way a
//! stale artifact fails `generated.test.ts` on the TypeScript side.
//!
//! [`legacy`], [`binding`] and [`acp`] are the deliberate exceptions, and they are exceptions
//! for the same reason: the artifact describes message *shapes*, and neither a preprocess
//! transform, a table of vendor CLI flags, nor a mapping onto a *foreign* protocol is a shape.
//!
//! [`legacy`] is where this crate goes further than the Go runner. `stateFromLegacyClass`
//! (`packages/protocol/src/events.ts:219`) is a `z.preprocess` transform that no JSON Schema
//! construct can express; Go therefore skips the 15 corpus vectors whose verdict depends on it.
//! Here it is hand-ported and those 15 vectors are executed rather than skipped.
//!
//! [`acp`] is the D7 projection: which of CADRE's event kinds map onto ACP v1 `SessionUpdate`,
//! which are excluded by design, and what each projected kind loses. It is here rather than in
//! `cadre-adapter` because it is a property of the *vocabulary* — putting it beside a driver
//! would let one adapter's convenience decide what the boundary means — and it is hand-written
//! because it maps onto a foreign schema the generator has never read. Its exhaustive `match`
//! over [`generated::EventKind`] is what makes a new event kind a compile error until somebody
//! classifies it.
//!
//! [`lifecycle`] is §3b's session state machine — the transition table that replaced the turn-
//! timing heuristics, and the only thing in this crate that holds state across messages. It is
//! here for [`acp`]'s reason and one more: `cadre-daemon` depends on no adapter by design and
//! `cadre-adapter` depends on this crate, so this is the only place both halves of the boundary
//! can share one reducer instead of drifting into two.
//!
//! [`binding`] is `packages/protocol/src/binding.ts`'s *arithmetic and tables* — rebind tiers,
//! the per-vendor mode table, the reserved-flag namespace, endpoint redaction. Its schemas are
//! in [`generated`] like everything else and are not redefined there. It exists because a
//! consumer of this crate needs more than a parser: `cadre-daemon`'s spawn could not refuse a
//! `--session-id` smuggled through `cliArgs` while the function that decides that had no Rust
//! spelling. See both modules for what a second implementation costs.
//!
//! # What the types do and do not enforce
//!
//! **The types carry shape. The artifact carries constraints.** A `$def` of
//! `z.string().min(1)` becomes `pub type MachineId = String`, not a validating newtype: the
//! artifact's 133 `minLength`, 36 `minimum`, 11 `exclusiveMinimum`, 7 `maxLength`, 4 `pattern`
//! and 3 `minItems` keywords are enforced by *validating against the artifact*, and by nothing
//! in the type system. A newtype whose constructor checked `minLength` would enforce 133
//! constraints and silently not enforce the other 61, which is worse than enforcing none — it
//! would read as a guarantee. So the division of labour is explicit: validate first,
//! deserialize second, and the conformance runner is written in that order.
//!
//! The same applies to the four cross-field refinements and to the `format` keyword. See
//! `README.md` for the full list of what does not survive the trip.

pub mod acp;
pub mod binding;
pub mod builtin_models;
pub mod codegen;
// Skipped by rustfmt because `tests/generated_fresh.rs` byte-compares this file against a fresh
// run of the generator: formatting it would make the committed file disagree with its own source.
// Style changes belong in `codegen.rs`, as that file's header says.
#[rustfmt::skip]
// `large_enum_variant` is about the protocol's shape, which the generator transcribes rather than
// chooses -- the same reason `generated.rs` allows its own four style lints.
#[allow(clippy::large_enum_variant)]
pub mod generated;
pub mod legacy;
pub mod lifecycle;
pub mod plugin_anchors;
pub mod plugin_roster;
pub mod providers;
pub mod serde_support;
pub mod spawn_source;

use std::path::{Path, PathBuf};

/// Opt-in to newest-first round index pages and chunked text replies over WebRTC.
pub const RECENT_ROUND_INDEX_CURSOR: &str = "recent:";

/// The permissive artifact — `additionalProperties: true` everywhere but the two
/// `z.strictObject`s. **This is the one to validate traffic against.** Rejecting an unknown key
/// would break forward compatibility with a newer TypeScript peer, which strips rather than
/// rejects.
pub const PERMISSIVE_ARTIFACT: &str = "protocol.schema.json";

/// The closed artifact, `additionalProperties: false`. For code generation only. Validating
/// real traffic against it rejects legitimate messages — and, specifically, rejects every
/// legacy row the [`legacy`] transform exists to migrate.
pub const CODEGEN_ARTIFACT: &str = "protocol.codegen.schema.json";

/// The built-in model floor, emitted verbatim from `packages/protocol/src/binding.ts`.
///
/// **Not a JSON Schema**, and it sits beside the two that are because it is emitted by the same
/// writer and read by the same fence: `tests/builtin_models_fresh.rs` compares
/// [`builtin_models::BUILTIN_MODELS`] against these bytes. A data table cannot ride the
/// zod → JSON Schema → Rust pipeline, so this is what stops the two hand-maintained copies
/// drifting apart.
pub const BUILTIN_MODELS_ARTIFACT: &str = "builtin-models.json";

/// The built-in provider descriptors, emitted verbatim from `packages/protocol/src/providers.ts`.
///
/// Not a JSON Schema, for the reason [`BUILTIN_MODELS_ARTIFACT`] is not: `tests/providers_fresh.rs`
/// compares [`providers::descriptor`] for every vendor against these bytes.
pub const PROVIDERS_ARTIFACT: &str = "providers.json";

/// `daemon.info.result`'s `nodeVersion` when the daemon spawns no Node at all.
///
/// The field means *the Node interpreter this daemon spawns Node-based adapters with* — never the
/// daemon's own runtime, which is what `cadreVersion` reports. `cadred` is a static Rust binary
/// that spawns the `claude` and `codex` executables directly, so it has no Node to name and says
/// so with this sentinel rather than inventing a version.
///
/// A sentinel rather than an absent field because the schema has required `nodeVersion` since
/// protocol 0.1.0: making it optional would make every message a new daemon sends unparseable to
/// a client built before the change, and `daemon.info.result` is the message a client needs most
/// when the two halves are mismatched. Readers hide the value, matching it as a **prefix**: before
/// this became a sentinel `cadred` answered `none (rust cadred <version>)`, and a reader talks to
/// whatever daemon is already running. No Node version begins with `none`. See
/// `packages/protocol/src/events.ts` for the same statement on the zod side.
pub const DAEMON_NODE_VERSION_NONE: &str = "none";

/// What a daemon sends in place of `nonce`, `stateDir` and `logFile` on a `daemon.info.result`
/// answered before authentication (#995 §1). The fields stay required so an older client's strict
/// decode still accepts the message. Mirrors `DAEMON_INFO_REDACTED` in
/// `packages/protocol/src/events.ts`; `tests/generated_types.rs` pins the two together.
pub const DAEMON_INFO_REDACTED: &str = "(redacted before authentication)";

/// Absolute path to a committed artifact, resolved from this crate's manifest directory.
///
/// `CARGO_MANIFEST_DIR` rather than the process's current directory: `cargo test` runs a test
/// binary with the crate root as its cwd but `cargo run` uses the workspace root, so a
/// relative path that works under one silently reads nothing under the other.
///
/// The artifact lives outside this crate on purpose. Copying it in would fork the single
/// source of truth into two files that drift, which is the failure the artifact exists to
/// prevent; and `include_str!`ing it would bake it into the binary at *compile* time. Both
/// runners here read it from disk, at run time, every time — see `tests/conformance.rs` for
/// why that detail decides whether an edit to the corpus can be trusted to turn the suite red.
#[must_use]
pub fn artifact_path(file: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/protocol/schema/generated")
        .join(file)
}

/// Absolute path to the conformance vector corpus directory.
#[must_use]
pub fn vectors_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/protocol/schema/vectors")
}

/// How *this* machine spells its paths, for the messages that declare it.
///
/// The field exists because a client may be on a different machine than the daemon, so reading the
/// reader's own platform is the bug rather than the answer (issue #33). Every message this daemon
/// sends that carries the field should fill it from here rather than leaving it `None`: absent is
/// a defined value meaning "did not say", and it puts the far side back on the shape-guessing
/// fallback this field exists to retire.
///
/// The compile-time `cfg!` is the whole rule — a daemon cannot change which OS it is running on,
/// and this mirrors `pathStyleForPlatform` in `packages/protocol/src/paths.ts`.
#[must_use]
pub fn host_path_style() -> generated::PathStyle {
    if cfg!(windows) {
        generated::PathStyle::Windows
    } else {
        generated::PathStyle::Posix
    }
}
