//! The JSON text frame. Port of `packages/transport/src/frame.ts`.
//!
//! Four functions, one rule: **a frame that does not decode is dropped, not raised.** Both ends of
//! this link are zero-trust boundaries, and `decodeClientFrame` returning `null` is what keeps a
//! malformed message from a stranger on the loopback port out of the socket pump's error path.
//!
//! # What these decoders do *not* check, and why that is a stated gap
//!
//! The TypeScript `decodeClientCommand` is a zod parse: it enforces every `minLength`, `minimum`,
//! `max`, `pattern` and cross-field refinement in the protocol. These functions enforce **shape
//! only** — the discriminated union's `type`, each field's presence, each field's JSON type, and
//! serde's refusal of a `null` in a non-nullable optional. A `session.input` with `sessionId: ""`
//! is refused by the TypeScript and accepted here.
//!
//! Three reasons this is documented rather than fixed, in the order they were considered:
//!
//! 1. `cadre-protocol` states the division as a design decision — types carry shape, the
//!    artifact carries constraints — and keeps its validator (`jsonschema`) a dev-dependency so
//!    that a 135 KB schema and the ICU tables do not land in every binary. Reversing that from a
//!    consumer crate is not this crate's call to make.
//! 2. Hand-porting is bounded for one 11-field header ([`crate::binary_frame`] does exactly that,
//!    and says why) and unbounded for 279 definitions. A hand-port that covered 133 `minLength`
//!    keywords and silently missed 61 others would read as a guarantee while being none.
//! 3. The gap's blast radius is asymmetric. Every constraint here is `minLength: 1` or a numeric
//!    bound on an *identifier*, and the daemon looks those identifiers up in a map — an empty
//!    string is a miss, not a breach. The one place a constraint bounds an *allocation* is
//!    `cols`/`rows` on the binary header, which is why that one is enforced.
//!
//! The fix belongs upstream: a `validate` feature on `cadre-protocol`, which its own manifest
//! already names as the intended route. Until then, a caller that needs the full verdict validates
//! against the artifact itself.

use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, MachinePluginState, MachinePluginUnreadable, MachinePluginsResult,
    PluginContribution, PluginManifest, PluginUnreadableReason,
};
use cadre_protocol::plugin_roster::{is_known_contribution_kind, is_plugin_id};
use serde_json::{Map, Value};

/// Serialize a client command to the wire.
///
/// # Panics
///
/// Never, for a value of this type: serde_json's error paths are a non-string map key or a
/// failing `Serialize`, and the generated types contain neither. The alternative — a `Result` no
/// caller can act on — would put a `?` in every send path to describe an impossibility.
#[must_use]
pub fn encode_client_command(command: &ClientCommand) -> String {
    serde_json::to_string(command).expect("generated protocol types always serialize")
}

/// Serialize a daemon event to the wire. See [`encode_client_command`] for the panic note.
///
/// # Panics
///
/// Never, for a value of this type.
#[must_use]
pub fn encode_daemon_event(event: &DaemonEvent) -> String {
    serde_json::to_string(event).expect("generated protocol types always serialize")
}

/// Decode a client command, or `None` for invalid JSON or a message the union rejects.
#[must_use]
pub fn decode_client_frame(raw: &str) -> Option<ClientCommand> {
    serde_json::from_str(raw).ok()
}

/// Decode a daemon event, replacing a plugin roster that will not decode whole.
///
/// Port of `packages/transport/src/frame.ts::decodeDaemonFrame`, which is the same two lines: the
/// strict parse first, and this only when it refused.
#[must_use]
pub fn decode_daemon_frame(raw: &str) -> Option<DaemonEvent> {
    let strict = serde_json::from_str(raw).ok();
    if strict.is_some() {
        return strict;
    }
    let value: Value = serde_json::from_str(raw).ok()?;
    decode_daemon_event_tolerant(&value)
}

/// Read a daemon event, repairing a plugin roster **per entry** instead of refusing the list.
///
/// Port of `packages/protocol/src/envelope.ts::decodeDaemonEventTolerant`, and that file is the
/// specification; the summary here is for a reader who is already in this one.
///
/// # Why this exists
///
/// `PluginContribution` is a closed Rust enum dispatched on `kind`, and it sits inside
/// `PluginManifest.contributions` inside `MachinePluginState[]` inside `MachinePluginsResult`. A
/// `kind` this build does not have is a **hard deserialize failure**, not an inert object, so one
/// arm from a newer build used to take the *whole* roster: the frame failed to decode and the
/// transport dropped it in silence -- the frame boundary's own contract -- so every plugin on that
/// machine vanished rather than one contribution failing to render.
///
/// The policy is right about the *wire* and wrong about the *roster*. A roster is a list of
/// independently-authored packages, some installed by hand off the internet, and a protocol that
/// lets one bad manifest take out every plugin on a machine is one whose failure mode grows with
/// how many plugins a person has. So the list degrades:
///
/// - an entry that decodes is kept, field for field;
/// - an entry whose **contribution** does not decode loses that contribution and keeps the rest;
/// - an entry that does not decode at all is dropped, and named in `unreadable`.
///
/// # What it deliberately does *not* tolerate
///
/// A genuinely malformed **envelope** is still refused whole, and so is a roster whose `plugins` is
/// not an array. This repairs the *entries* of a list the schema already recognises, not "find
/// something usable in whatever arrived": a decoder that accepted an event with no recognizable
/// shape would be guessing, and the frame boundary depends on there being a shape to check.
///
/// The repaired event is re-parsed through [`DaemonEvent`] before it is returned, so a caller still
/// gets exactly the type [`decode_daemon_frame`] answered with before. Nothing here widens the wire;
/// `unreadable` is a field of `MachinePluginsResult` like every other.
///
/// # What it is more permissive about than the TypeScript
///
/// The generated types carry **shape only** (see this module's header), so this repair does not
/// enforce `minLength`, either id/version pattern, or the `.max()` bounds the TypeScript's does. An
/// entry whose scraped id is not a `PluginId` is refused here for the one reason that matters to
/// this crate -- a `PartialEq`-comparable value that could come back out of an encoder -- and an
/// entry that is otherwise readable but has, say, an empty `name` is kept rather than dropped.
#[must_use]
pub fn decode_daemon_event_tolerant(raw: &Value) -> Option<DaemonEvent> {
    // `&Value` is a `Deserializer`, so the strict attempt borrows rather than cloning the document.
    if let Ok(strict) = <DaemonEvent as serde::Deserialize>::deserialize(raw) {
        return Some(strict);
    }
    let repaired = repair_roster(raw)?;
    serde_json::from_value(repaired).ok()
}

/// The roster, with every entry this build can read, plus what it could not. `None` = not a roster
/// to repair.
fn repair_roster(raw: &Value) -> Option<Value> {
    let event = raw.as_object()?;
    if event.get("type")?.as_str()? != MachinePluginsResult::TYPE {
        return None;
    }
    let entries = event.get("plugins")?.as_array()?;
    // The two diagnostic lists are repaired **per entry, never per shape** -- the same rule as
    // `plugins`. Present and not an array (`null` included) is an envelope this reader does not
    // recognise, and replacing it with `[]` would invent a clean roster out of a malformed one.
    for list in ["broken", "unreadable"] {
        if event.get(list).is_some_and(|value| !value.is_array()) {
            return None;
        }
    }

    let mut plugins: Vec<Value> = Vec::new();
    let mut unreadable: Vec<MachinePluginUnreadable> = Vec::new();
    // Carried forward rather than rebuilt: a reader that repaired this roster upstream said
    // something true about it, and a second reader has no business forgetting it. Each is
    // re-validated, so a malformed one cannot sink the event this repair is trying to save.
    if let Some(carried) = event.get("unreadable").and_then(Value::as_array) {
        for entry in carried {
            if let Ok(parsed) = serde_json::from_value::<MachinePluginUnreadable>(entry.clone()) {
                unreadable.push(parsed);
            }
        }
    }
    for entry in entries {
        let read = read_roster_entry(entry);
        if let Some(state) = read.state {
            plugins.push(state);
        }
        unreadable.extend(read.unreadable);
    }

    let mut repaired = event.clone();
    repaired.insert("plugins".to_string(), Value::Array(plugins));
    repaired.insert(
        "unreadable".to_string(),
        serde_json::to_value(&unreadable).ok()?,
    );
    if let Some(broken) = event.get("broken").and_then(Value::as_array) {
        repaired.insert("broken".to_string(), Value::Array(read_broken(broken)));
    }
    Some(Value::Object(repaired))
}

/// `MachinePluginBroken`'s own bounds, in the UTF-16 code units zod's `.max()` counts.
const BROKEN_DIRECTORY_MAX: usize = 4096;
const BROKEN_REASON_MAX: usize = 2000;

/// The daemon's own refusals, kept per entry. Port of `envelope.ts::readBroken`.
///
/// Copied through unread, one `broken` entry the schema refuses would fail the re-parse and cost
/// the whole roster -- and the daemon can produce one, since its reason quotes the manifest's own
/// words. The Rust types do not enforce the length bound, so the clamp here is what keeps a roster
/// that leaves this reader readable by the next one (a TypeScript client), rather than one that
/// passes here and is refused whole there. An entry that is no refusal at all is dropped.
fn read_broken(entries: &[Value]) -> Vec<Value> {
    let mut broken = Vec::new();
    for entry in entries {
        let Some(record) = entry.as_object() else {
            continue;
        };
        let (Some(directory), Some(reason)) = (
            record.get("directory").and_then(Value::as_str),
            record.get("reason").and_then(Value::as_str),
        ) else {
            continue;
        };
        if directory.is_empty() || reason.is_empty() {
            continue;
        }
        let mut clamped = serde_json::Map::new();
        clamped.insert(
            "directory".to_string(),
            Value::from(clamp_utf16(directory, BROKEN_DIRECTORY_MAX)),
        );
        clamped.insert(
            "reason".to_string(),
            Value::from(clamp_utf16(reason, BROKEN_REASON_MAX)),
        );
        // Open on the wire, so any non-empty category is kept as itself.
        if let Some(category) = record
            .get("category")
            .and_then(Value::as_str)
            .filter(|c| !c.is_empty())
        {
            clamped.insert("category".to_string(), Value::from(category));
        }
        broken.push(Value::Object(clamped));
    }
    broken
}

/// `text` cut to at most `max` UTF-16 code units -- zod's unit for `.max()` -- on a `char` boundary.
fn clamp_utf16(text: &str, max: usize) -> String {
    let mut units = 0;
    let mut end = 0;
    for (index, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > max {
            break;
        }
        end = index + ch.len_utf8();
    }
    text[..end].to_string()
}

/// One entry, read as far as it will go.
///
/// The contribution walk is the part that makes a *third-party* package safe to have installed: the
/// alternative to dropping an arm this build does not know is dropping the package, and the
/// alternative to that is what this replaces -- dropping everyone's.
struct ReadEntry {
    state: Option<Value>,
    unreadable: Vec<MachinePluginUnreadable>,
}

fn read_roster_entry(raw: &Value) -> ReadEntry {
    if serde_json::from_value::<MachinePluginState>(raw.clone()).is_ok() {
        return ReadEntry {
            state: Some(raw.clone()),
            unreadable: Vec::new(),
        };
    }

    let Some(entry) = raw.as_object() else {
        // Not an object at all: there is no manifest to have failed, so `malformed-manifest` would
        // be a claim this reader cannot make. `other` is the honest label and the card shows the
        // name it has -- which is none.
        return ReadEntry {
            state: None,
            unreadable: vec![unreadable_for(None, None, PluginUnreadableReason::Other)],
        };
    };

    let identity = identity_of(entry);
    let manifest = entry.get("manifest").and_then(Value::as_object);
    if let Some(contributions) = manifest
        .and_then(|manifest| manifest.get("contributions"))
        .and_then(Value::as_array)
    {
        let mut kept: Vec<Value> = Vec::new();
        let mut dropped: Vec<MachinePluginUnreadable> = Vec::new();
        // One diagnostic per **category** for this entry, not one per arm: a manifest with a
        // hundred thousand unreadable arms would otherwise send a hundred thousand identical rows.
        let mut unreadable_arms = 0usize;
        for contribution in contributions {
            if serde_json::from_value::<PluginContribution>(contribution.clone()).is_ok() {
                kept.push(contribution.clone());
                continue;
            }
            unreadable_arms += 1;
            let reason = contribution_kind_of(contribution)
                .unwrap_or(PluginUnreadableReason::MalformedManifest);
            if dropped.iter().any(|seen| seen.reason == reason) {
                continue;
            }
            dropped.push(unreadable_for(
                identity.0.as_deref(),
                identity.1.as_deref(),
                reason,
            ));
        }
        // Only when something was actually dropped, and only when something is left. A manifest that
        // fails with every contribution readable fails for a reason this repair does not address,
        // and re-parsing it would say nothing new; a manifest whose **entire** contribution list was
        // dropped has nothing left to serve, so it is reported rather than listed as a package with
        // no contributions and nothing to open.
        let any_kept = !kept.is_empty();
        if unreadable_arms > 0 && any_kept {
            let mut repaired = entry.clone();
            let mut repaired_manifest = manifest.cloned().unwrap_or_default();
            repaired_manifest.insert("contributions".to_string(), Value::Array(kept));
            repaired.insert("manifest".to_string(), Value::Object(repaired_manifest));
            let repaired = Value::Object(repaired);
            // The value that is returned is the value that was checked: re-parsing here rather than
            // assembling a second document that could differ from the one just validated.
            if serde_json::from_value::<MachinePluginState>(repaired.clone()).is_ok() {
                return ReadEntry {
                    state: Some(repaired),
                    unreadable: dropped,
                };
            }
        }
        // Every arm dropped: the package is gone, but each arm that could not be read is still
        // named, so a person sees *which* contributions went missing rather than only that the
        // package did.
        if unreadable_arms > 0 && !any_kept {
            return ReadEntry {
                state: None,
                unreadable: dropped,
            };
        }
    }
    // Nothing was repaired, so the entry is refused whole and the label has to say *which* document
    // failed -- asked of the generated type rather than guessed from what the object happens to
    // have. A `manifest` that does not decode as a `PluginManifest` is the manifest's own defect; one
    // that decodes, with every contribution in it readable, leaves the entry wrapper as the only
    // thing that could have failed, and claiming the manifest could not be read would have the card
    // say something false about a document this reader just read. Mirrors the TypeScript.
    let manifest_readable = entry
        .get("manifest")
        .is_some_and(|manifest| serde_json::from_value::<PluginManifest>(manifest.clone()).is_ok());
    ReadEntry {
        state: None,
        unreadable: vec![unreadable_for(
            identity.0.as_deref(),
            identity.1.as_deref(),
            if manifest_readable {
                PluginUnreadableReason::Other
            } else {
                PluginUnreadableReason::MalformedManifest
            },
        )],
    }
}

/// The `kind` a contribution claims, when it claims one this build does not have. `None` for a kind
/// that *is* known (so the failure is something else about the arm) and for a contribution with no
/// kind at all -- a manifest that forgot the field is malformed, not from the future, and saying "a
/// newer CADRE would read this" would send a person looking for an update that is not the answer.
fn contribution_kind_of(raw: &Value) -> Option<PluginUnreadableReason> {
    let kind = raw.as_object()?.get("kind")?.as_str()?;
    (!is_known_contribution_kind(kind)).then_some(PluginUnreadableReason::UnknownContribution)
}

/// A dropped entry's id and name, when the manifest got far enough to have them.
///
/// The id is held to the `PluginId` grammar because the field it fills is a `PluginId`, and the
/// document it was scraped from has already failed to parse once: an id that is not one would fail
/// the re-parse and cost the whole roster, which is the failure this function exists to prevent.
fn identity_of(entry: &Map<String, Value>) -> (Option<String>, Option<String>) {
    let Some(manifest) = entry.get("manifest").and_then(Value::as_object) else {
        return (None, None);
    };
    let id = manifest
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| is_plugin_id(id))
        .map(str::to_string);
    let name = manifest
        .get("name")
        .and_then(Value::as_str)
        // zod's `name` bound, in its own unit: a longer one would pass here and be refused by the
        // next (TypeScript) reader, which drops the whole carried diagnostic -- the warning lost.
        .filter(|name| !name.is_empty() && name.encode_utf16().count() <= 200)
        .map(str::to_string);
    (id, name)
}

/// A [`MachinePluginUnreadable`], or the bare category when even the identity just scraped will not
/// be taken back by the generated type.
///
/// The fallback is the point: this runs on a document that already failed to parse, so letting one
/// scraped field through unchecked would fail the *re-parse* and cost the whole roster again -- the
/// failure this function exists to prevent, reintroduced by its own error path.
fn unreadable_for(
    plugin_id: Option<&str>,
    name: Option<&str>,
    reason: PluginUnreadableReason,
) -> MachinePluginUnreadable {
    let candidate = MachinePluginUnreadable {
        plugin_id: plugin_id.map(str::to_string),
        name: name.map(str::to_string),
        reason: reason.clone(),
    };
    if serde_json::from_value::<MachinePluginUnreadable>(
        serde_json::to_value(&candidate).unwrap_or(Value::Null),
    )
    .is_ok()
    {
        candidate
    } else {
        MachinePluginUnreadable {
            plugin_id: None,
            name: None,
            reason,
        }
    }
}
