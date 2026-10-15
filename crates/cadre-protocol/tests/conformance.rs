//! The Rust conformance runner over the committed JSON Schema artifact.
//!
//! Counterpart of `packages/protocol/go/conformance_test.go`, `schema/vectors.test.ts` and
//! `schema/compile.test.ts`, over the same artifact and the same corpus. The claim under test is
//! theirs: a standard draft 2020-12 validator, in a language that has never seen the zod source,
//! reads only `schema/generated/protocol.schema.json` and reproduces the TypeScript verdicts —
//! including the four cross-field constraints that exist in TypeScript only inside `.refine()`
//! closures and that `zod-to-json-schema` drops. Those are spliced into the artifact as
//! `if`/`then`/`else`, so no predicate is ported per language; the validator enforces them.
//!
//! # The two traps the Go runner documents, and how they land in Rust
//!
//! **Test-result caching: not a hazard here, measured rather than assumed.** `go test ./...`
//! served a cached PASS after the corpus was mutated to contradict the artifact, because Go's
//! test cache keys on the package's own files and both inputs live outside the package
//! directory. Cargo has no test-result cache — it re-executes the test binary on every
//! `cargo test` — and both inputs are read from disk at run time rather than `include_str!`ed,
//! so nothing is baked in at compile time either. Verified the same way the Go comment was:
//! by editing `vectors/refinements.json` to contradict the artifact and confirming a plain
//! `cargo test` turns red. There is no `-count=1` equivalent to remember.
//!
//! **The transform-dependent vectors are executed here, not skipped.** `stateFromLegacyClass`
//! (`src/events.ts:219`) is a `z.preprocess` transform no JSON Schema construct can express, so
//! a runner that only validates cannot decide its 15 vectors. This crate hand-ports the
//! transform ([`cadre_protocol::legacy`]) and runs them: the input is migrated first, then
//! validated, then deserialised — which is the order `schema/README.md` gap 1 spells out, and
//! getting it wrong reproduces the bug the transform exists to prevent. Two pinned label sets
//! below record which vectors take which path, for the same reason Go pins its two: a count
//! admits a compensating swap, a label set names the movement.
//!
//! # What this runner deliberately does not do
//!
//! `format` assertion is left off. It is annotation-only in draft 2020-12 and neither the
//! TypeScript nor the Go runner asserts it; turning it on here would make the three disagree by
//! construction. [`this_runner_does_not_assert_format`] measures that rather than trusting
//! it, because "off by default" is a property of this validator's version, not of the artifact.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use cadre_protocol::generated::{
    BinaryFrameHeader, ClientCommand, DaemonEvent, DaemonInfoResult, DeviceAuthPollResponse,
    FsError, FsListDirResult, MachineInfo, PlanEntry, PluginScope, PtyInput, PtyOutput, PtyTarget,
    RelayFrame, SessionErrorData, SessionOccupant, SessionSummary, ToolCallData, UplinkHello,
    WorkspaceArchiveSettingsRequest,
};
use cadre_protocol::{artifact_path, legacy, vectors_dir, CODEGEN_ARTIFACT, PERMISSIVE_ARTIFACT};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

/// Schemas whose corpus verdict depends on the `stateFromLegacyClass` preprocess transform.
///
/// The same two sites `conformance_test.go` lists — `SessionSummary` (`src/events.ts:278`) and
/// `RegistrySession` (`src/relay.ts:127`) — and for the same reason: only the first has vectors
/// today, and the second is named so that adding vectors for it cannot silently start asserting
/// a verdict through the wrong path. Both this runner and Go's migrate them first. The
/// classification is still by schema *name*, so a rename on both sides moves vectors across the
/// boundary and the pinned sets below say which ones.
const TRANSFORM_DEPENDENT: &[&str] = &["RegistrySession", "SessionSummary"];

/// Schemas whose corpus verdict depends on zod's `.catch()` fallback — #108.
///
/// The three messages carrying `PathStyleField`
/// (`PathStyle.optional().catch(undefined)`, `src/paths.ts`). The fallback has no JSON Schema
/// equivalent, so *both* artifacts describe the strict two-value enum and reject a `pathStyle`
/// they do not know, while zod degrades the field and keeps the message. The Go runner skips
/// these for the same reason it skips the transform ones — no generated types — and this runner
/// takes them down [`degrade_path`], which asserts the divergence rather than validating around
/// it.
///
/// By schema name, like [`TRANSFORM_DEPENDENT`], so a rename moves vectors across the boundary
/// and the pinned label sets below say which ones.
const DEGRADE_DEPENDENT: &[&str] = &["DaemonInfoResult", "MachineInfo", "UplinkHello"];

/// The consumers `expect.rejectedBy` may name — closed, and matching `REJECTORS` in
/// `schema/vectors.test.ts` and `rejectors` in `conformance_test.go`.
///
/// `rust-serde` is the only one, and **this** runner is the only one that can enforce it: it means
/// "deserialise the input into the type [`cadre_protocol::generated`] declares for this `$def`",
/// which is not something a JSON Schema validator can do. The other two runners still refuse to
/// load a vector naming a consumer outside this list, so a future member meant for one of them
/// cannot slip through here as somebody else's obligation.
const REJECTORS: &[&str] = &["rust-serde"];

/// Every vector this runner validates directly, with no transform.
///
/// They are the four cross-field constraints, which are the whole point of the artifact: they
/// exist in TypeScript only inside `.refine()` closures and are enforced here from the emitted
/// JSON alone, by a validator that has never seen CADRE. Identical to the Go runner's `wantRan`
/// — the two lists agreeing is itself part of the portability claim.
const WANT_DIRECT: &[&str] = &[
    "ClientCommand/Codex daemon restart dispatch preserves the addressed machine and request",
    "ClientCommand/Codex daemon restart requires a request for its correlated completion",
    "DaemonEvent/Codex daemon completion dispatch preserves the machine and request",
    "DaemonEvent/Codex daemon completion cannot omit the machine it restarted",
    "FsError/a denial reason from a newer daemon is preserved, not dropped and not refused",
    "FsError/a denial reason this build knows survives unchanged",
    "FsError/an underscore-namespaced extension value is nothing special to the parser",
    "FsError/and so is the empty string, which would make 'unset' and 'unknown' the same value",
    "FsError/openness is about the member set, not the type: a number is still wrong",
    "PlanEntry/an ACP taxonomy accepts a status ACP has not standardised yet",
    "SessionErrorData/a mode refusal reason this build knows survives unchanged",
    "SessionErrorData/a refusal reason invented after this build shipped is preserved verbatim",
    "SessionErrorData/an absent reason stays absent: 'did not classify' is not a reason of its own",
    "ToolCallData/an unknown tool kind does not cost the caller the rest of the tool call",
    "BinaryFrameHeader/pty frame may carry sessionId",
    "BinaryFrameHeader/shell frame may not carry sessionId",
    "BinaryFrameHeader/shell frame without sessionId is fine",
    "BinaryFrameHeader/the delimiter is part of the prefix: 'shellish.x' is not a shell frame",
    "BinaryFrameHeader/the prefix is anchored: 'x.shell.y' is not a shell frame",
    "BinaryFrameHeader/the prefix is case-sensitive: 'Shell.output' is not a shell frame",
    "RelayFrame/machine scope does not require sessionId",
    "RelayFrame/machine scope may still carry sessionId: the rule is one-way",
    "RelayFrame/session scope requires sessionId",
    "RelayFrame/session scope with sessionId",
    "PluginScope/min may equal max",
    "PluginScope/app may reach up to session",
    "PluginScope/session may not stop at project",
    "PluginScope/machine may not stop at app",
    "SessionOccupant/process requires pid",
    "SessionOccupant/process with pid",
    "SessionOccupant/unnamed forbids pid",
    "SessionOccupant/unnamed without pid",
    "WorkspaceArchiveSettingsRequest/guardians accepts a non-blank key too: the rule is scoped to org-key, not to the key",
    "WorkspaceArchiveSettingsRequest/guardians ignores a blank key",
    "WorkspaceArchiveSettingsRequest/no recoveryMode at all",
    "WorkspaceArchiveSettingsRequest/org-key requires a non-blank key",
    "WorkspaceArchiveSettingsRequest/org-key with a key",
    "WorkspaceArchiveSettingsRequest/org-key with an absent key",
    "PtyInput/padded base64 crosses unchanged",
    "PtyInput/two padding characters are as valid as one",
    "PtyInput/the empty string is an empty payload, not a missing one",
    "PtyInput/prose is refused rather than decoded to whatever prefix is legal",
    "PtyInput/a trailing newline is not ignored: the pattern is anchored at both ends",
    "PtyInput/unpadded base64 is refused: the grammar is RFC 4648 with padding",
    "PtyInput/one character cannot be a base64 quantum",
    "PtyOutput/zero is inside the bound: `minimum` is inclusive",
    "PtyOutput/and minus one is outside it",
    "PtyOutput/an `integer` is not a `number`: a fractional sequence number is refused by all three",
    "PtyOutput/JavaScript's largest exact integer crosses all three parsers unchanged",
    "PtyTarget/inside a union the same duplication is accepted, because dispatch buffers first",
    "PtyTarget/the agent arm carries a sessionId",
    "PtyTarget/an arm is closed: the other arm's key is not an extra, it is wrong",
    "PtyTarget/a payload shaped like one arm does not make another arm's discriminant fit",
    "PtyTarget/a discriminant no build knows is refused: a union is not an open enum",
    "DeviceAuthPollResponse/an arm may be nothing but its discriminant",
    "DeviceAuthPollResponse/and a status invented by the server is still refused, so a poller cannot guess",
    "FsListDirResult/a required nullable field may be null: no parent is an answer",
    "FsListDirResult/and it may carry its type: null is a value, not a spelling of absent",
    "FsListDirResult/but it may not be absent, which is the cell a bare Option gets wrong",
    "FsListDirResult/an optional field's absence is not an explicit null: a present null is a type error",
    "FsListDirResult/an optional field present with a value is kept, false included",
    "FsListDirResult/a bound broken inside an array element costs the whole message",
    "FsListDirResult/and so does a wrong type inside one, however well-formed the envelope is",
];

/// Every vector whose generated type must **refuse** an input the artifact and zod admit — the
/// `expect.rejectedBy` set, pinned for the same reason as the other four.
///
/// Two today, and they are the two mechanisms the corpus format was extended for: a duplicate JSON
/// key, which serde's derive reports as `duplicate field` where every other reader takes last-wins,
/// and 2^63, which is an `integer` to every validator and out of range for the `i64` the generator
/// renders. A vector leaving this set means the divergence has closed, which is a change to what a
/// Rust peer can be handed and has to be an explicit edit.
const WANT_REJECTED: &[&str] = &[
    "PtyOutput/2^63 satisfies every validator and does not fit the i64 the Rust type renders",
    "PtyOutput/a repeated key is last-wins to zod and to a validator, and a refusal to serde",
];

/// Every vector this runner migrates before validating — the same 15 the Go runner migrates.
///
/// A vector moving between this list and [`WANT_DIRECT`] is a change in what the artifact alone
/// can decide, and has to be an explicit edit in the same commit.
const WANT_TRANSFORMED: &[&str] = &[
    "SessionSummary/a missing required field is still rejected after the transform",
    "SessionSummary/an explicit name is preserved, not overwritten by the default",
    "SessionSummary/explicit dead wins even though the legacy pair computes occupied",
    "SessionSummary/explicit occupied wins even though the legacy pair computes dead",
    "SessionSummary/explicit state wins over any default",
    "SessionSummary/legacy app-managed + ended",
    "SessionSummary/legacy app-managed + error is dead",
    "SessionSummary/legacy app-managed + running is alive, not occupied",
    "SessionSummary/legacy human-started + ended is dead, not occupied",
    "SessionSummary/legacy human-started + error is dead: the test is status===running, not status!==ended",
    "SessionSummary/legacy human-started + running",
    "SessionSummary/name defaults to the empty string",
    "SessionSummary/no class and no state defaults to dead",
    "SessionSummary/unrecognised legacy class + ended is dead, not alive",
    "SessionSummary/unrecognised legacy class falls to the app-managed branch",
];

/// Every vector this runner takes down the degrade path — the ones the Go runner skips as
/// `.catch()`-dependent.
///
/// Pinned as labels for the same reason as the other two sets: a vector moving between paths is
/// a change in what the artifact alone can decide, and has to be an explicit edit.
const WANT_DEGRADING: &[&str] = &[
    "DaemonInfoResult/a non-string style degrades rather than being a type error",
    "DaemonInfoResult/a null style degrades too: .catch() wraps the whole schema, not just the enum",
    "DaemonInfoResult/a structured style degrades too, so the claim covers every JSON type",
    "DaemonInfoResult/a style this build knows is kept, not degraded",
    "DaemonInfoResult/an unknown style degrades and the rest of the result survives",
    "DaemonInfoResult/degrading is scoped to pathStyle: a closed enum elsewhere still rejects",
    "MachineInfo/the relay's copy degrades the same way the uplink's does",
    "UplinkHello/a known style crosses the uplink unchanged",
    "UplinkHello/an unknown style does not cost the machine its session list",
];

/// The degrade vectors zod accepts and the artifact rejects — the #108 gap itself, pinned per
/// vector rather than counted.
///
/// A floor of "at least one diverged" is satisfied by one surviving case: four of the five could
/// stop measuring anything and the run would stay green. This set names them, so a vector that
/// stops diverging — because the emitter learned to carry the fallback, or because the vector
/// was weakened — has to be an explicit edit. Its complement within [`WANT_DEGRADING`] is the
/// three vectors the artifact decides on its own, which are exactly the three the Go runner
/// executes.
const WANT_ARTIFACT_REJECTS: &[&str] = &[
    "DaemonInfoResult/a non-string style degrades rather than being a type error",
    "DaemonInfoResult/a null style degrades too: .catch() wraps the whole schema, not just the enum",
    "DaemonInfoResult/a structured style degrades too, so the claim covers every JSON type",
    "DaemonInfoResult/an unknown style degrades and the rest of the result survives",
    "MachineInfo/the relay's copy degrades the same way the uplink's does",
    "UplinkHello/an unknown style does not cost the machine its session list",
];

/// One corpus entry.
///
/// `deny_unknown_fields` mirrors `vectors.test.ts`'s `strictObject` and Go's
/// `DisallowUnknownFields` for the same reason: every assertion here is opt-in through a key
/// name, so a corpus read loosely degrades in silence. A typo that removes a constraint has to
/// be a load error.
///
/// `ok: Option<bool>` is the Rust spelling of Go's `*bool`, and it is load-bearing. serde treats
/// a missing `Option` field as `None` (measured in `src/serde_support.rs`), so a missing `ok`, a
/// missing `expect` or `"ok": null` would all arrive as `None` — and a plain `bool` would have
/// turned all three into `false`, leaving the vector asserting a verdict nobody wrote.
/// [`collect_vectors`] rejects `None`.
///
/// `output`/`absent` are the post-transform assertions. Go checks them only for the migrated
/// vectors, after a strip and the artifact's defaults; this runner checks them everywhere.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Vector {
    schema: String,
    label: String,
    input: Value,
    /// The input as an ordered key/value list, for the one input class `input` cannot carry: an
    /// object with the same key twice.
    ///
    /// `serde_json` collapses a duplicate on the way in like every other JSON parser here, so the
    /// duplication has to be described rather than written. Each runner serialises these pairs
    /// into text itself; this one is the only one that then feeds the *text* to a deserialiser,
    /// which is where the divergence lives — `from_str` reports `duplicate field`, and
    /// `from_value` on the same document's parse does not.
    #[serde(rename = "inputPairs")]
    input_pairs: Option<Vec<Vec<Value>>>,
    expect: Expect,
    #[serde(skip)]
    file: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Expect {
    ok: Option<bool>,
    #[serde(default)]
    output: BTreeMap<String, Value>,
    #[serde(default)]
    absent: Vec<String>,
    /// Consumers that must **refuse** an input `ok` says zod and the artifact accept, mapped to a
    /// substring their refusal has to contain.
    ///
    /// The corpus's one per-language expectation. `ok` alone can only say "every reader agrees",
    /// and two conforming readers of the same artifact can still disagree about whether a document
    /// is admissible: a duplicate key is last-wins to `JSON.parse` and a `duplicate field` error to
    /// serde's derive, and 2^63 is an `integer` to every validator and out of range for the `i64`
    /// the generated Rust renders. The substring is what makes the assertion specific — "it
    /// errored" is satisfied by a runner that could not read the input at all.
    #[serde(rename = "rejectedBy")]
    rejected_by: Option<BTreeMap<String, String>>,
    /// Keys a fallback answered "the peer did not say" for — `None` here, present-but-undefined
    /// in zod, and gone from the wire in both. Distinct from `absent`, which is zod's strip
    /// *deleting* a key; see `vectors.test.ts`, where the two are observably different.
    #[serde(default)]
    degraded: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Corpus {
    #[allow(dead_code)]
    note: Option<String>,
    vectors: Vec<Vector>,
}

impl Vector {
    fn key(&self) -> String {
        format!("{}/{}", self.schema, self.label)
    }

    fn at(&self) -> String {
        format!("{} :: {}/{}", self.file, self.schema, self.label)
    }
}

/// Every vector in every `*.json` under the corpus directory, tagged with its file.
///
/// An empty corpus, or an empty file, is an error rather than a vacuous pass: a runner whose
/// whole job is to keep a second-language implementation honest and which quietly finds no
/// files reports green forever.
fn collect_vectors() -> Result<Vec<Vector>, String> {
    collect_vectors_in(&vectors_dir())
}

fn collect_vectors_in(dir: &Path) -> Result<Vec<Vector>, String> {
    let mut files: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("reading {}: {e}", dir.display()))?
        .map(|entry| entry.map(|e| e.path()).map_err(|e| e.to_string()))
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|path| path.extension().is_some_and(|e| e == "json"))
        .collect();
    files.sort();

    let mut out: Vec<Vector> = Vec::new();
    for path in &files {
        let name = file_name(path);
        let text = fs::read_to_string(path).map_err(|e| format!("reading {name}: {e}"))?;
        // `serde_json::from_str` requires the whole input to be consumed, so a second JSON value
        // appended after the corpus object is an error here as it is in TypeScript. Go needed an
        // explicit second `Decode` to get the same guarantee.
        let corpus: Corpus = serde_json::from_str(&text)
            .map_err(|e| format!("{name} is not a valid corpus: {e}"))?;
        if corpus.vectors.is_empty() {
            return Err(format!("{name} holds no vectors"));
        }
        for mut vector in corpus.vectors {
            if vector.schema.is_empty() {
                return Err(format!("{name}: vector missing schema"));
            }
            if vector.label.is_empty() {
                return Err(format!("{name}: vector {} missing label", vector.schema));
            }
            if vector.input.is_null() {
                return Err(format!("{name}: vector {} missing input", vector.key()));
            }
            if vector.expect.ok.is_none() {
                return Err(format!("{name}: vector {} has no expect.ok", vector.key()));
            }
            check_vector(&name, &vector)?;
            vector.file.clone_from(&name);
            out.push(vector);
        }
    }
    if out.is_empty() {
        return Err(format!("no vectors found under {}", dir.display()));
    }
    Ok(out)
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

/// The load-time rules the derives cannot state.
///
/// All three are ways to write a vector that looks like a constraint and is not: an `inputPairs`
/// that repeats no key is `input` in a costlier spelling, a `rejectedBy` beside `ok: false` asserts
/// a refusal every reader already agrees on, and a consumer name outside [`REJECTORS`] is an
/// expectation nobody enforces. The Go and TypeScript loaders apply the same three, because a
/// corpus that loads in one runner and not another would mean the three test different things.
fn check_vector(file: &str, vector: &Vector) -> Result<(), String> {
    let at = format!("{file}: vector {}", vector.key());
    if let Some(pairs) = &vector.input_pairs {
        if pairs.is_empty() {
            return Err(format!("{at} has an empty inputPairs"));
        }
        // Keyed by name, collecting the *values* seen for it: a repeated key alone is not enough.
        // `[["seq", 7], ["seq", 7]]` repeats and still cannot tell first-wins from last-wins, so the
        // corpus would claim to pin a divergence it no longer observes. (Raised by an independent
        // review.)
        let mut seen: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
        for pair in pairs {
            let [key, value] = pair.as_slice() else {
                return Err(format!(
                    "{at}: an inputPairs entry has {} elements, want 2",
                    pair.len()
                ));
            };
            let key = match key.as_str() {
                Some(key) if !key.is_empty() => key,
                _ => {
                    return Err(format!(
                        "{at}: an inputPairs key must be a non-empty string, got {key}"
                    ))
                }
            };
            seen.entry(key).or_default().push(value);
        }
        let shadowing = seen
            .values()
            .any(|values| values.iter().any(|value| *value != values[0]));
        if !shadowing {
            return Err(format!(
                "{at} uses inputPairs and no key occurs twice with different values, so nothing \
                 here tells first-wins from last-wins"
            ));
        }
    }
    if let Some(rejected_by) = &vector.expect.rejected_by {
        if rejected_by.is_empty() {
            return Err(format!("{at} has an empty rejectedBy"));
        }
        if vector.expect.ok != Some(true) {
            return Err(format!(
                "{at} is rejectedBy something and `ok` is false — a rejection every reader agrees \
                 on is an ordinary vector, not a divergence"
            ));
        }
        for (who, because) in rejected_by {
            if !REJECTORS.contains(&who.as_str()) {
                return Err(format!(
                    "{at}: rejectedBy names {who:?}, which the corpus format does not know"
                ));
            }
            if because.is_empty() {
                return Err(format!(
                    "{at}: rejectedBy[{who:?}] must say what the refusal looks like"
                ));
            }
        }
    }
    Ok(())
}

/// The JSON text an `inputPairs` vector describes: the pairs, in order, with no reordering and no
/// de-duplication.
///
/// Built here rather than read out of the corpus as a string, so a corpus claiming one thing and
/// shipping another has nowhere to hide it. The three runners' serialisations differ in whitespace
/// and are never compared; what is compared is the value each one parses back.
fn text_from_pairs(pairs: &[Vec<Value>]) -> String {
    let body: Vec<String> = pairs
        .iter()
        .map(|pair| format!("{}:{}", pair[0], pair[1]))
        .collect();
    format!("{{{}}}", body.join(","))
}

fn load_artifact(file: &str) -> Value {
    let path = artifact_path(file);
    let text =
        fs::read_to_string(&path).unwrap_or_else(|e| panic!("reading {}: {e}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parsing {}: {e}", path.display()))
}

fn def_names(artifact: &Value) -> Vec<String> {
    let defs = artifact["$defs"]
        .as_object()
        .expect("artifact has no $defs object");
    let mut names: Vec<String> = defs.keys().cloned().collect();
    names.sort();
    names
}

/// The Rust counterpart of `schema/compile.test.ts`.
///
/// The corpus reaches a short, enumerated list of `$defs`, so on its own it says nothing about
/// whether the rest are consumable at all. Compiling each one is what proves the intra-artifact `$ref`
/// graph resolves for a second-language consumer — the property the generated types depend on,
/// and the one an unresolvable `$ref` in an unreferenced `$def` would break while every vector
/// still passed.
///
/// **Presence in the map is the assertion, not the absence of an error.**
/// `jsonschema::validator_map_for` compiles every reachable subschema and, by documented design,
/// *silently omits* the ones that fail — which is precisely the failure this test exists to
/// catch. So the check is that every `$defs` pointer has an entry, name by name.
#[test]
fn every_def_compiles() {
    for file in [PERMISSIVE_ARTIFACT, CODEGEN_ARTIFACT] {
        let artifact = load_artifact(file);
        let names = def_names(&artifact);
        assert!(!names.is_empty(), "{file} declares no $defs");
        let map = jsonschema::validator_map_for(&artifact)
            .unwrap_or_else(|e| panic!("{file} does not compile: {e}"));
        let missing: Vec<&String> = names
            .iter()
            .filter(|name| !map.contains_key(&format!("#/$defs/{name}")))
            .collect();
        assert!(
            missing.is_empty(),
            "{file}: {} of {} $defs failed to compile and were dropped from the map: {missing:?}",
            missing.len(),
            names.len()
        );
        println!("{file}: compiled {} $defs", names.len());
    }
}

/// One validator per `$def`, for the artifact named.
struct Validators {
    map: jsonschema::ValidatorMap,
}

impl Validators {
    fn load(file: &str) -> Self {
        let artifact = load_artifact(file);
        Self {
            map: jsonschema::validator_map_for(&artifact)
                .unwrap_or_else(|e| panic!("{file} does not compile: {e}")),
        }
    }

    /// `Err` carries the first validation message, which is what a failing assertion prints.
    fn validate(&self, schema: &str, instance: &Value) -> Result<(), String> {
        let validator = self
            .map
            .get(&format!("#/$defs/{schema}"))
            .unwrap_or_else(|| panic!("no $def named {schema}"));
        validator.validate(instance).map_err(|e| e.to_string())
    }
}

#[test]
fn conformance_vectors() {
    let vectors = collect_vectors().expect("corpus");
    let permissive = Validators::load(PERMISSIVE_ARTIFACT);

    // A duplicate label under the same schema means a distinct case was replaced by a copy of
    // another, which narrows the contract without changing any count.
    let mut seen: BTreeMap<String, String> = BTreeMap::new();
    let mut failures: Vec<String> = Vec::new();
    for vector in &vectors {
        if let Some(where_) = seen.insert(vector.key(), vector.file.clone()) {
            failures.push(format!(
                "duplicate vector {} in {where_} and {}",
                vector.key(),
                vector.file
            ));
        }
    }

    let mut direct: Vec<String> = Vec::new();
    let mut transformed: Vec<String> = Vec::new();
    let mut degrading: Vec<String> = Vec::new();
    let mut diverged: Vec<String> = Vec::new();
    let mut rejected: Vec<String> = Vec::new();

    for vector in &vectors {
        let expected = vector.expect.ok.expect("checked by collect_vectors");

        // An `inputPairs` vector's two halves have to agree before either is used, and the check
        // is this runner's share of the duplicate-key claim: `serde_json` takes the last
        // occurrence, like `JSON.parse` and `encoding/json`, and here that is written down instead
        // of assumed. Every runner does it against its *own* parser, since that is the thing under
        // test.
        if let Some(pairs) = &vector.input_pairs {
            let text = text_from_pairs(pairs);
            match serde_json::from_str::<Value>(&text) {
                Ok(reparsed) if reparsed == vector.input => {}
                Ok(reparsed) => {
                    failures.push(format!(
                        "{}: the inputPairs text parses to {reparsed}, and `input` says {}",
                        vector.at(),
                        vector.input
                    ));
                    continue;
                }
                Err(error) => {
                    failures.push(format!(
                        "{}: inputPairs does not serialise to JSON ({text}): {error}",
                        vector.at()
                    ));
                    continue;
                }
            }
        }

        // The `.catch()` vectors never reach the artifact-verdict comparison below: the artifact
        // *is* the thing that disagrees with zod here, so asserting agreement would be asserting
        // the bug.
        if DEGRADE_DEPENDENT.contains(&vector.schema.as_str()) {
            degrading.push(vector.key());
            degrade_path(vector, expected, &permissive, &mut diverged, &mut failures);
            continue;
        }

        let is_transform_dependent = TRANSFORM_DEPENDENT.contains(&vector.schema.as_str());

        // The migration runs *before* validation, which is the whole point: the permissive
        // artifact would wave the untransformed legacy row straight through and derive nothing.
        let instance = if is_transform_dependent {
            transformed.push(vector.key());
            migrate(&vector.schema, &vector.input)
        } else if vector.expect.rejected_by.is_some() {
            // Its own path, not `direct`: the round trip below asserts the generated type
            // *accepts* the value, and these are the vectors where it must not.
            rejected.push(vector.key());
            vector.input.clone()
        } else {
            direct.push(vector.key());
            vector.input.clone()
        };

        let verdict = permissive.validate(&vector.schema, &instance);
        let got = verdict.is_ok();
        if got != expected {
            let why = verdict.err().map(|e| format!(": {e}")).unwrap_or_default();
            failures.push(format!(
                "{}: want ok={expected} got ok={got}{why}",
                vector.at()
            ));
            continue;
        }
        if !expected {
            continue;
        }

        // The one path where the generated type is expected to *disagree* with the verdict above.
        if vector.expect.rejected_by.is_some() {
            check_rejected_by(vector, &instance, &mut failures);
            continue;
        }

        // Deserialise into the generated type and serialise back. Go's runner has no generated
        // type and rebuilds strip and defaults from the artifact instead; here it is what makes
        // the `output`/`absent` assertions reachable: defaults are
        // applied by the type, so the round-tripped value is the post-parse shape zod produces.
        match round_trip(&vector.schema, subject_of(vector, &instance)) {
            Ok(parsed) => {
                if let Err(error) = permissive.validate(&vector.schema, &parsed) {
                    failures.push(format!(
                        "{}: the value no longer validates after a round trip through the \
                         generated type: {error}",
                        vector.at()
                    ));
                }
                check_round_trip_preserved(vector, &instance, &parsed, &mut failures);
                check_output(vector, &parsed, &mut failures);
            }
            Err(error) => failures.push(format!(
                "{}: the generated type cannot represent a value the artifact accepts: {error}",
                vector.at()
            )),
        }
    }

    // A runner that quietly reclassifies everything reports green forever. Make the split
    // visible; `cargo test -- --nocapture` prints it.
    println!(
        "vectors: {} total, {} validated directly, {} migrated first, {} degraded ({} of those \
         accepted by zod and rejected by the artifact), {} refused by the generated type",
        vectors.len(),
        direct.len(),
        transformed.len(),
        degrading.len(),
        diverged.len(),
        rejected.len()
    );

    assert!(failures.is_empty(), "{}", failures.join("\n"));

    // The floors, and then the pinned sets. `direct > 0` catches a runner that has stopped
    // validating; `transformed > 0` catches a classification list gone stale — the mirror of
    // Go's `migrated == 0` check, and the less obvious one, because renaming `SessionSummary` on
    // both sides would send its 15 vectors down the direct path where the permissive artifact
    // accepts the legacy rows it cannot interpret and every one of them reports green.
    assert!(!direct.is_empty(), "no vectors were validated directly");
    assert!(
        !transformed.is_empty(),
        "no vectors were migrated, but {TRANSFORM_DEPENDENT:?} are transform-dependent: \
         the classification list is stale"
    );
    assert_same_set("direct", &direct, WANT_DIRECT);
    assert_same_set("transformed", &transformed, WANT_TRANSFORMED);
    assert_same_set("degrading", &degrading, WANT_DEGRADING);
    // Named rather than counted: a floor of "at least one diverged" leaves the other five free
    // to stop measuring the gap in silence. These are the vectors where zod keeps a message the
    // artifact refuses, which is #108 itself.
    assert_same_set("artifact-rejected", &diverged, WANT_ARTIFACT_REJECTS);
    // The `rejectedBy` set, and it needs its own floor: this is the only runner that enforces the
    // expectation at all, so a classification bug that routed both vectors down the ordinary path
    // would leave `check_rejected_by` uncalled and the run green.
    assert!(
        !rejected.is_empty(),
        "no vector took the rejectedBy path, but the corpus declares {} of them",
        WANT_REJECTED.len()
    );
    assert_same_set("rejectedBy", &rejected, WANT_REJECTED);
}

/// The `.catch()` path: assert the divergence, then assert the generated type closes it.
///
/// `expected` is zod's verdict, taken from the corpus. What this checks is the pair of claims
/// #108 rests on:
///
/// - **the artifact cannot express the fallback** — for a degrading input it rejects what zod
///   accepts, which is recorded in `diverged` and pinned per vector by the caller against
///   [`WANT_ARTIFACT_REJECTS`];
/// - **the generated type does express it** — the message still deserialises, the field reads as
///   "did not say", the rest of the message is intact, and the value that goes back out no
///   longer carries the key. That last step is the one a `#[serde(other)]`-style `Unknown`
///   variant would fail: it would put a token on the wire that no producer defines.
///
/// A vector zod *rejects* is checked the other way round: the generated type must refuse it too.
/// That is what keeps the fix scoped — `startedBy` is a closed enum in the same struct as
/// `pathStyle`, and if opening one had opened the other, the message would parse here.
fn degrade_path(
    vector: &Vector,
    expected: bool,
    permissive: &Validators,
    diverged: &mut Vec<String>,
    failures: &mut Vec<String>,
) {
    let at = vector.at();
    let artifact_verdict = permissive.validate(&vector.schema, &vector.input).is_ok();
    if expected && !artifact_verdict {
        diverged.push(vector.key());
    }
    if !expected && artifact_verdict {
        failures.push(format!(
            "{at}: zod rejects this and the artifact accepts it, which is the one direction \
             schema/README.md says nothing may drift"
        ));
    }

    match (
        round_trip(&vector.schema, Source::Value(vector.input.clone())),
        expected,
    ) {
        (Ok(parsed), true) => {
            // Post-degrade the value must be describable by the artifact again: the degrade
            // removes the unreadable field rather than replacing it with something invented.
            if let Err(error) = permissive.validate(&vector.schema, &parsed) {
                failures.push(format!(
                    "{at}: the degraded value does not validate: {error}"
                ));
            }
            check_round_trip_preserved(vector, &vector.input, &parsed, failures);
            check_output(vector, &parsed, failures);
        }
        (Err(error), true) => failures.push(format!(
            "{at}: zod keeps this message and the generated type does not — this is #108: {error}"
        )),
        (Ok(_), false) => failures.push(format!(
            "{at}: zod rejects this message and the generated type accepted it, so the degrade \
             has widened past the field it was written for"
        )),
        (Err(_), false) => {}
    }
}

/// Apply the hand-ported preprocess for the schema named, or fail loudly.
///
/// A `match` rather than a lookup table: a new transform-dependent schema added to
/// [`TRANSFORM_DEPENDENT`] without a migration function here is a compile-time-visible hole in
/// the runner, and a panic beats validating the raw row and calling the result agreement.
fn migrate(schema: &str, input: &Value) -> Value {
    match schema {
        "SessionSummary" => legacy::migrate_session_summary(input).into_owned(),
        "RegistrySession" => legacy::migrate_registry_session(input).into_owned(),
        other => panic!("{other} is listed as transform-dependent but has no migration here"),
    }
}

/// What a round trip starts from — a parsed value, or the raw JSON text.
///
/// The distinction is not cosmetic, and the duplicate-key vectors exist because of it: the *same*
/// document is `duplicate field \`seq\`` through [`Source::Text`] and a silent last-wins through
/// [`Source::Value`], because a `Value` has already collapsed the repeat. A runner that reached for
/// `from_value` everywhere could not see the divergence at all, so which door a vector comes
/// through is part of what it asserts.
enum Source {
    Value(Value),
    Text(String),
}

/// The source a vector's round trip must use: its raw text when the corpus describes one, and its
/// parsed `input` otherwise.
fn subject_of(vector: &Vector, instance: &Value) -> Source {
    match &vector.input_pairs {
        Some(pairs) => Source::Text(text_from_pairs(pairs)),
        None => Source::Value(instance.clone()),
    }
}

/// Deserialise into the generated type for the schema named, and serialise back.
///
/// Explicit dispatch on the schemas the corpus reaches. One more appearing in the corpus fails here
/// rather than silently skipping the round trip — the same reasoning as [`migrate`].
fn round_trip(schema: &str, source: Source) -> Result<Value, String> {
    match schema {
        "BinaryFrameHeader" => reserialise::<BinaryFrameHeader>(&source),
        "ClientCommand" => reserialise::<ClientCommand>(&source),
        "DaemonEvent" => reserialise::<DaemonEvent>(&source),
        "DaemonInfoResult" => reserialise::<DaemonInfoResult>(&source),
        "DeviceAuthPollResponse" => reserialise::<DeviceAuthPollResponse>(&source),
        "FsError" => reserialise::<FsError>(&source),
        "FsListDirResult" => reserialise::<FsListDirResult>(&source),
        "MachineInfo" => reserialise::<MachineInfo>(&source),
        "PlanEntry" => reserialise::<PlanEntry>(&source),
        "PluginScope" => reserialise::<PluginScope>(&source),
        "PtyInput" => reserialise::<PtyInput>(&source),
        "PtyOutput" => reserialise::<PtyOutput>(&source),
        "PtyTarget" => reserialise::<PtyTarget>(&source),
        "RelayFrame" => reserialise::<RelayFrame>(&source),
        "SessionErrorData" => reserialise::<SessionErrorData>(&source),
        "SessionOccupant" => reserialise::<SessionOccupant>(&source),
        "SessionSummary" => reserialise::<SessionSummary>(&source),
        "ToolCallData" => reserialise::<ToolCallData>(&source),
        "UplinkHello" => reserialise::<UplinkHello>(&source),
        "WorkspaceArchiveSettingsRequest" => {
            reserialise::<WorkspaceArchiveSettingsRequest>(&source)
        }
        other => Err(format!(
            "no generated type is wired up for {other}; add it to round_trip"
        )),
    }
}

fn reserialise<T: DeserializeOwned + Serialize>(source: &Source) -> Result<Value, String> {
    let parsed: T = match source {
        Source::Value(value) => serde_json::from_value(value.clone()).map_err(|e| e.to_string())?,
        Source::Text(text) => serde_json::from_str(text).map_err(|e| e.to_string())?,
    };
    serde_json::to_value(&parsed).map_err(|e| e.to_string())
}

/// The `rejectedBy` path: the named consumer must refuse this input, for the reason the corpus
/// gives, and for no other.
///
/// Three claims, and the last two are what stop the assertion passing for the wrong reason. It is
/// easy to write "the deserialiser errored" and be measuring a typo in the vector, an unreadable
/// document, or a payload that was never admissible in the first place:
///
/// - **the type refuses it.** `Ok` here means the divergence has closed and the corpus is stale.
/// - **for the stated reason.** The corpus carries a substring of the refusal — `duplicate field
///   \`seq\``, `expected i64` — so a refusal that has become "missing field `sessionId`" because
///   somebody edited the input fails instead of reporting the divergence it no longer measures.
/// - **and the rest of the document is fine.** For an `inputPairs` vector the same payload's
///   last-wins *value* must go through, which is what makes the duplication the cause rather than a
///   coincidence; and the text must be readable as a `Value` at all, so "refused" cannot quietly
///   mean "not JSON".
///
/// And a fourth, which is the guard on the guard: the substring must be **specific enough to
/// distinguish this refusal from any other**. `because.is_empty()` at load time is not enough — a
/// reason of `" "` is a substring of every serde message there is, and all three runners would stay
/// green with the wrong-reason check gone. So the message a *deliberately unrelated* failure
/// produces (a `null` where the schema's type belongs) must **not** contain it. (Raised by an
/// independent review.)
fn check_rejected_by(vector: &Vector, instance: &Value, failures: &mut Vec<String>) {
    let at = vector.at();
    let Some(rejected_by) = &vector.expect.rejected_by else {
        return;
    };
    for (who, because) in rejected_by {
        // `check_vector` has already refused an unknown name at load time; this is the runner-side
        // half, because a member added to `REJECTORS` for another language must not silently become
        // this runner's claim.
        if who != "rust-serde" {
            failures.push(format!(
                "{at}: rejectedBy names {who:?}, which this runner does not speak for"
            ));
            continue;
        }
        match round_trip(&vector.schema, subject_of(vector, instance)) {
            Ok(parsed) => failures.push(format!(
                "{at}: the generated type accepted an input the corpus says {who} refuses, and \
                 answered {parsed} — the divergence has closed, or the vector no longer measures it"
            )),
            Err(error) if !error.contains(because.as_str()) => failures.push(format!(
                "{at}: {who} refused it with {error:?}, which does not contain the corpus's \
                 {because:?} — a refusal for the wrong reason is not the divergence"
            )),
            Err(_) => {}
        }
        // The negative control: a reason generic enough to match an unrelated refusal is not
        // pinning anything. `null` is refused by every generated type for a reason that has nothing
        // to do with this vector, so its message is a fair sample of "some other failure".
        match round_trip(&vector.schema, Source::Value(Value::Null)) {
            Ok(_) => failures.push(format!(
                "{at}: the generated type accepts `null`, so there is no unrelated refusal to \
                 compare the corpus's reason against"
            )),
            Err(unrelated) if unrelated.contains(because.as_str()) => failures.push(format!(
                "{at}: the corpus's reason {because:?} also appears in an unrelated refusal \
                 ({unrelated:?}), so it does not distinguish this divergence from any other failure"
            )),
            Err(_) => {}
        }
    }
    if let Some(pairs) = &vector.input_pairs {
        let text = text_from_pairs(pairs);
        if let Err(error) = serde_json::from_str::<Value>(&text) {
            failures.push(format!(
                "{at}: the refused text is not JSON at all ({error}), so the refusal says nothing \
                 about the generated type"
            ));
        }
        if let Err(error) = round_trip(&vector.schema, Source::Value(instance.clone())) {
            failures.push(format!(
                "{at}: the last-wins value is refused too ({error}), so the repeated key is not \
                 what the type objected to"
            ));
        }
    }
}

/// Every key the input carries must survive the round trip with an equal value, unless the
/// corpus declares it `absent`.
///
/// Weaker than equality on purpose — the round trip legitimately *adds* keys, because the type
/// applies `.default()` values the wire message omitted. What it must never do is lose or change
/// one silently. Note what this catches that re-validating cannot: a field dropped because the
/// generator misspelled its `rename` round-trips out of existence and still validates, because
/// the field was optional.
///
/// The `absent` exemption is not a loophole, it is the strip semantics under test. Three
/// `SessionSummary` vectors carry both an explicit `state` and a legacy `class`; the preprocess
/// deliberately declines to run for them (`state !== undefined` bails out), so `class` is still
/// there when validation happens — and it is zod's *object parse*, not the transform, that
/// removes it. `absent: ["class"]` is the corpus asserting exactly that, and a `class` surviving
/// the round trip here would mean the Rust type tolerates an unknown key where zod removes it,
/// which is `schema/README.md` gap 4 in the direction that actually leaks data back across a
/// trust boundary. A key that disappears *without* being declared `absent` is still a failure.
fn check_round_trip_preserved(
    vector: &Vector,
    input: &Value,
    parsed: &Value,
    failures: &mut Vec<String>,
) {
    let (Some(input), Some(parsed)) = (input.as_object(), parsed.as_object()) else {
        return;
    };
    let at = vector.at();
    for (key, want) in input {
        if vector.expect.absent.contains(key) || vector.expect.degraded.contains(key) {
            continue;
        }
        match parsed.get(key) {
            Some(got) if got == want => {}
            Some(got) => failures.push(format!("{at}: round trip changed {key}: {want} -> {got}")),
            None => failures.push(format!("{at}: round trip dropped {key} ({want})")),
        }
    }
}

/// The corpus's `output`/`absent` assertions, checked against the post-parse value.
///
/// These are the assertions that distinguish "the artifact accepted the legacy row" from "the
/// migration derived the right state from it" — `schema/README.md` gap 1's whole point is that
/// the first is worthless. `absent` additionally measures gap 4: zod *removes* an unknown key
/// rather than tolerating it, and deserialising into a strip-policy struct removes it too, so
/// `class` is gone from the output rather than echoed back.
fn check_output(vector: &Vector, parsed: &Value, failures: &mut Vec<String>) {
    let Some(object) = parsed.as_object() else {
        if !vector.expect.output.is_empty()
            || !vector.expect.absent.is_empty()
            || !vector.expect.degraded.is_empty()
        {
            failures.push(format!("{}: output assertions need an object", vector.at()));
        }
        return;
    };
    for (key, want) in &vector.expect.output {
        match object.get(key) {
            Some(got) if got == want => {}
            got => failures.push(format!(
                "{}: output.{key} want {want} got {}",
                vector.at(),
                got.map_or_else(|| "<absent>".to_owned(), ToString::to_string)
            )),
        }
    }
    for key in &vector.expect.absent {
        // The input must have carried the key, or "it is absent afterwards" asserts nothing at
        // all: a rename in the vector's input would leave this passing while the strip it exists
        // to measure stopped happening. `check_round_trip_preserved` also exempts `absent` keys
        // from its preservation rule, so without this the exemption could quietly widen.
        if vector.input.get(key).is_none() {
            failures.push(format!(
                "{}: expect.absent names {key}, which the input never carried — the assertion \
                 would pass vacuously",
                vector.at()
            ));
        }
        if let Some(got) = object.get(key) {
            failures.push(format!(
                "{}: {key} should be absent, got {got}",
                vector.at()
            ));
        }
    }
    for key in &vector.expect.degraded {
        // Same vacuity guard, same reason as above.
        if vector.input.get(key).is_none() {
            failures.push(format!(
                "{}: expect.degraded names {key}, which the input never carried — the assertion \
                 would pass vacuously",
                vector.at()
            ));
        }
        // `None` plus `skip_serializing_if` means the key is gone from the re-serialised value,
        // which is the same bytes zod's present-but-undefined produces. Anything else — a
        // retained unknown value, or an invented `"Unknown"` token — shows up here.
        if let Some(got) = object.get(key) {
            failures.push(format!(
                "{}: {key} should have degraded to \"did not say\", got {got}",
                vector.at()
            ));
        }
    }
}

/// Report the two directions separately, so a vector that moved across the boundary is named
/// rather than reduced to two numbers that no longer match.
fn assert_same_set(what: &str, got: &[String], want: &[&str]) {
    let got_set: BTreeSet<&str> = got.iter().map(String::as_str).collect();
    let want_set: BTreeSet<&str> = want.iter().copied().collect();
    let mut problems: Vec<String> = Vec::new();
    for unexpected in got_set.difference(&want_set) {
        problems.push(format!(
            "{what} set: unexpected vector {unexpected:?} — add it to the pinned list in the same \
             commit if intended"
        ));
    }
    for missing in want_set.difference(&got_set) {
        problems.push(format!(
            "{what} set: vector {missing:?} is no longer {what} — remove it from the pinned list \
             in the same commit if intended"
        ));
    }
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The claim `schema/vectors.test.ts`'s "neither artifact can stand in for the legacy migration"
/// makes, measured from the Rust side — and then the half it cannot make.
///
/// The trap is that the two artifacts fail to express the transform in *opposite* directions:
/// the codegen artifact rejects every legacy row because `class` is an additional property,
/// while the permissive one accepts it and derives nothing. So this asserts both verdicts on the
/// raw rows, and then the part that is only available to a runner that has the transform.
///
/// **And that part is where a measurement corrected the plan.** The obvious assertion — "after
/// migration the closed artifact accepts the row" — is false for three of the fifteen vectors,
/// and finding out why is worth more than the assertion was. `schema/README.md` gap 1 describes
/// the transform as mapping `class` onto `state` *and dropping `class`*, but the transform bails
/// out early when `state` is already present (`events.ts:232`), so for a row carrying **both**
/// an explicit `state` and a legacy `class` it drops nothing at all. Those rows still satisfy
/// `absent: ["class"]` in the corpus — because it is zod's ordinary *strip*, at the object parse
/// after validation, that removes the key. So the pipeline that reconciles the two artifacts is
/// preprocess **then strip**, not preprocess alone, and this test asserts the two branches
/// separately rather than averaging them into one claim that happens to hold 12 times out of 15.
#[test]
fn the_migration_is_what_reconciles_the_two_artifacts() {
    let vectors = collect_vectors().expect("corpus");
    let legacy_rows: Vec<&Vector> = vectors
        .iter()
        .filter(|v| {
            v.file == "session-state.json"
                && v.expect.ok == Some(true)
                && v.input.get("class").is_some()
        })
        .collect();
    assert!(
        !legacy_rows.is_empty(),
        "the corpus no longer holds an accepted legacy row; gap 1 has changed shape"
    );

    let permissive = Validators::load(PERMISSIVE_ARTIFACT);
    let codegen = Validators::load(CODEGEN_ARTIFACT);

    for vector in &legacy_rows {
        assert!(
            permissive.validate(&vector.schema, &vector.input).is_ok(),
            "{}: the permissive artifact should accept the raw legacy row and derive nothing",
            vector.at()
        );
        assert!(
            codegen.validate(&vector.schema, &vector.input).is_err(),
            "{}: the codegen artifact should reject the raw legacy row (`class` is an additional \
             property). If it no longer does, the corpus's reason to exist has changed.",
            vector.at()
        );

        let migrated = migrate(&vector.schema, &vector.input);
        // Every row must end up with a `state`, whichever branch it took.
        assert!(
            migrated.get("state").is_some(),
            "{}: no `state` after migration",
            vector.at()
        );

        if vector.input.get("state").is_none() {
            // The migration ran. It derived `state` and removed `class`, so the row the closed
            // artifact rejected a moment ago now passes it — which is the evidence the permissive
            // artifact's green cannot give, because that green is equally compatible with having
            // done nothing.
            assert!(
                migrated.get("class").is_none(),
                "{}: the migration must drop `class` when it runs",
                vector.at()
            );
            if let Err(error) = codegen.validate(&vector.schema, &migrated) {
                panic!(
                    "{}: after migration the closed artifact still rejects the row: {error}",
                    vector.at()
                );
            }
        } else {
            // The bail-out branch, and it is load-bearing rather than an edge case: an explicit
            // `state` must win, so the transform must not touch the row. `class` therefore
            // survives validation, and the closed artifact still refuses it.
            assert_eq!(
                migrated.get("class"),
                vector.input.get("class"),
                "{}: an explicit `state` must make the migration decline",
                vector.at()
            );
            assert!(
                codegen.validate(&vector.schema, &migrated).is_err(),
                "{}: with `class` still present the closed artifact should still reject",
                vector.at()
            );
            // Strip is the stage that closes it. Deserialising into the generated type drops the
            // unmodelled key exactly as zod does, and only then does the closed artifact agree.
            let parsed =
                round_trip(&vector.schema, Source::Value(migrated.clone())).expect("parses");
            assert!(
                parsed.get("class").is_none(),
                "{}: strip must drop `class`",
                vector.at()
            );
            assert!(
                codegen.validate(&vector.schema, &parsed).is_ok(),
                "{}: after preprocess and strip the closed artifact should accept",
                vector.at()
            );
        }
    }
    println!(
        "{} accepted legacy rows: all rejected raw by the closed artifact, all accepted after \
         preprocess + strip",
        legacy_rows.len()
    );
}

/// This runner does not assert `format`, measured rather than assumed.
///
/// It says nothing about the other two runners — it cannot run them — only that *this* one is
/// configured the way they are described as being configured, which is the half that can drift
/// under this crate's feet. `schema/README.md` gap 3 calls the resulting divergence the largest
/// remaining artifact/zod gap: `startedAt: "hello"` passes the artifact and fails zod. Format
/// assertion being off is a property of this validator crate's defaults for draft 2020-12 rather
/// than of the artifact, so if a future release flips it this test fails and the three runners
/// stop agreeing by construction — which is the thing worth being told about.
#[test]
fn this_runner_does_not_assert_format() {
    let permissive = Validators::load(PERMISSIVE_ARTIFACT);
    assert!(
        permissive
            .validate("Timestamp", &Value::String("hello".to_owned()))
            .is_ok(),
        "this runner now asserts `format`, so it disagrees with the TypeScript and Go runners by \
         construction"
    );
    // And the constraints that *do* travel are enforced, so the test above is not just measuring
    // a validator that validates nothing.
    assert!(
        permissive
            .validate("MachineId", &Value::String(String::new()))
            .is_err(),
        "`minLength: 1` is not being enforced; this runner is not validating anything"
    );
}

/// Pinned counts, not `> 0`, matching `vectors.test.ts`.
///
/// Every other assertion in this file is satisfied by a single surviving vector per file, so
/// without this a deletion — or a duplicate label replacing a distinct case — silently narrows
/// the contract a second implementation is held to. Update the numbers when adding vectors; that
/// edit is the point.
#[test]
fn the_corpus_is_the_size_both_other_runners_pin() {
    let vectors = collect_vectors().expect("corpus");
    let mut per_file: BTreeMap<&str, usize> = BTreeMap::new();
    for vector in &vectors {
        *per_file.entry(vector.file.as_str()).or_default() += 1;
    }
    assert_eq!(
        per_file,
        BTreeMap::from([
            ("base64.json", 7),
            ("duplicate-keys.json", 2),
            ("nullability.json", 7),
            ("numbers.json", 5),
            ("open-enum.json", 10),
            ("path-style.json", 9),
            ("refinements.json", 24),
            ("session-state.json", 15),
            ("unions.json", 10)
        ])
    );
    assert_eq!(
        vectors.len(),
        WANT_DIRECT.len() + WANT_TRANSFORMED.len() + WANT_DEGRADING.len() + WANT_REJECTED.len()
    );
}

/// An empty corpus directory is a load error, not a vacuous pass.
///
/// The same case `vectors.test.ts` covers with a temp directory, and worth covering because the
/// failure it guards against is invisible: a runner that finds no files passes forever, and the
/// corpus is the only thing holding a second-language implementation to the 15 verdicts no
/// artifact can express.
#[test]
fn an_empty_corpus_directory_is_an_error() {
    let dir = std::env::temp_dir().join(format!("cadre-vectors-{}", std::process::id()));
    fs::create_dir_all(&dir).expect("temp dir");
    let result = collect_vectors_in(&dir);
    let _ = fs::remove_dir_all(&dir);
    let error = result.expect_err("an empty directory must not load as a corpus");
    assert!(error.contains("no vectors found"), "{error}");
}
