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
    let strict: Option<DaemonEvent> = serde_json::from_str(raw).ok();
    if strict.as_ref().is_some_and(within_bounds) {
        return strict;
    }
    let value: Value = serde_json::from_str(raw).ok()?;
    decode_daemon_event_tolerant(&value)
}

/// Whether a strictly-decoded event is also inside the bounds the schema states and the generated
/// types do not (#1118).
///
/// The one bound checked is `MachinePluginsResult.unreadable`'s: zod refuses a longer list, which
/// sends the TypeScript reader into its capped repair, while serde accepts it -- so without this a
/// well-formed roster of a hundred thousand valid rows passed this reader whole. Over the bound, the
/// event takes the repair path like any other roster the schema would refuse.
fn within_bounds(event: &DaemonEvent) -> bool {
    match event {
        DaemonEvent::MachinePluginsResult(result) => {
            result
                .unreadable
                .as_ref()
                .is_none_or(|rows| rows.len() <= UNREADABLE_MAX)
                && result
                    .broken
                    .as_ref()
                    .is_none_or(|rows| rows.len() <= BROKEN_MAX)
        }
        _ => true,
    }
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
        if within_bounds(&strict) {
            return Some(strict);
        }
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
    // Whether a diagnosis row was too malformed to keep. See `UNDESCRIBED` below.
    let mut undescribed = false;
    // Carried forward rather than rebuilt: a reader that repaired this roster upstream said
    // something true about it, and a second reader has no business forgetting it. Each is
    // re-validated, so a malformed one cannot sink the event this repair is trying to save.
    if let Some(carried) = event.get("unreadable").and_then(Value::as_array) {
        for entry in carried {
            match serde_json::from_value::<MachinePluginUnreadable>(entry.clone()) {
                Ok(parsed) if next_reader_accepts(&parsed) => {
                    keep_unreadable(&mut unreadable, parsed, &mut undescribed);
                }
                _ => undescribed = true,
            }
        }
    }
    for entry in entries {
        let read = read_roster_entry(entry);
        if let Some(state) = read.state {
            plugins.push(state);
        }
        for row in read.unreadable {
            keep_unreadable(&mut unreadable, row, &mut undescribed);
        }
    }

    let mut repaired = event.clone();
    repaired.insert("plugins".to_string(), Value::Array(plugins));
    if let Some(broken) = event.get("broken").and_then(Value::as_array) {
        let (kept, dropped) = read_broken(broken);
        repaired.insert("broken".to_string(), Value::Array(kept));
        undescribed |= dropped;
    }
    /*
      **A row too malformed to show still leaves a trace** (#1123). Dropping it is defensible --
      there is nothing in it to render -- but dropping it silently is the one thing this repair
      exists to prevent: the Store's "Not loaded" list would be short and nothing would say so. So
      one row with no id, no name and `other` stands for every such drop, which is the card the
      type already describes as "something on this machine could not be read".

      **One, not one per drop**, on purpose: a roster of a hundred thousand `null`s would otherwise
      be a hundred thousand rows built from two bytes each (#1118). The row says *that* something
      was dropped; how many is not a fact a reader of a malformed list can promise anyway. It also
      stands for the rows past `UNREADABLE_MAX`, which `keep_unreadable` left room for.
    */
    if undescribed {
        unreadable.push(MachinePluginUnreadable {
            plugin_id: None,
            name: None,
            reason: PluginUnreadableReason::Other,
        });
    }
    repaired.insert(
        "unreadable".to_string(),
        serde_json::to_value(&unreadable).ok()?,
    );
    Some(Value::Object(repaired))
}

/// `MachinePluginsResult.unreadable`'s bound, zod's `MACHINE_PLUGINS_UNREADABLE_MAX` (#1118). Kept
/// equal to it by `the_unreadable_bound_is_the_schemas` in this crate's tests, which reads the
/// emitted artifact.
pub const UNREADABLE_MAX: usize = 256;

/// `MachinePluginsResult.broken`'s bound, zod's `MACHINE_PLUGINS_BROKEN_MAX` (#1196), held equal
/// to the emitted artifact by `the_broken_bound_is_the_schemas`.
pub const BROKEN_MAX: usize = 256;

/// Keep `row` while there is room, and fold it into the trace row once there is not (#1118).
///
/// One slot is always left for that trace, so a repaired roster never exceeds the bound the next
/// reader holds it to. The cap is on what is *built*: a peer's long list of `null` entries stops
/// costing a row each at the bound, rather than being materialised and then cut.
fn keep_unreadable(
    rows: &mut Vec<MachinePluginUnreadable>,
    row: MachinePluginUnreadable,
    undescribed: &mut bool,
) {
    if rows.len() < UNREADABLE_MAX - 1 {
        rows.push(row);
    } else {
        *undescribed = true;
    }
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
/// passes here and is refused whole there. An entry that is no refusal at all is dropped, and the
/// second half of the answer says whether one was, so the caller can leave a trace (#1123).
fn read_broken(entries: &[Value]) -> (Vec<Value>, bool) {
    let mut broken = Vec::new();
    let mut dropped = false;
    for entry in entries {
        // Bounded (#1196): past the bound a row is not read at all, only noted for the trace.
        if broken.len() >= BROKEN_MAX {
            dropped = true;
            break;
        }
        let Some(record) = entry.as_object() else {
            dropped = true;
            continue;
        };
        let (Some(directory), Some(reason)) = (
            record.get("directory").and_then(Value::as_str),
            record.get("reason").and_then(Value::as_str),
        ) else {
            dropped = true;
            continue;
        };
        if directory.is_empty() || reason.is_empty() {
            dropped = true;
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
    (broken, dropped)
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
            let reason = contribution_reason(contribution);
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
            let unreadable = if manifest.is_some_and(manifest_shell_reads) {
                dropped
            } else {
                vec![unreadable_for(
                    identity.0.as_deref(),
                    identity.1.as_deref(),
                    PluginUnreadableReason::MalformedManifest,
                )]
            };
            return ReadEntry {
                state: None,
                unreadable,
            };
        }
    }
    // Nothing was repaired, so the entry is refused whole and the label has to say *which* document
    // failed -- asked of the generated type rather than guessed from what the object happens to
    // have. A `manifest` that does not decode as a `PluginManifest` is the manifest's own defect; one
    // that decodes, with every contribution in it readable, leaves the entry wrapper as the only
    // thing that could have failed, and claiming the manifest could not be read would have the card
    // say something false about a document this reader just read. Mirrors the TypeScript.
    //
    // **Asked in three steps, and the middle one is `#1119`.** A manifest that does not decode may
    // have failed because it is *newer* rather than because it is broken, and the two are told apart
    // by whether it decodes once every unknown closed-enum member is swapped for a known one
    // (`manifest_is_from_a_newer_build`). The `permissions` list is the case that matters in practice:
    // it is the manifest's own field, so the contribution walk above never sees it, and a package
    // declaring a permission from a newer build was reported as a malformed manifest.
    let manifest = entry.get("manifest");
    let manifest_readable = manifest
        .is_some_and(|manifest| serde_json::from_value::<PluginManifest>(manifest.clone()).is_ok());
    let reason = if manifest_readable {
        PluginUnreadableReason::Other
    } else if manifest.is_some_and(manifest_is_from_a_newer_build) {
        PluginUnreadableReason::UnknownContribution
    } else {
        PluginUnreadableReason::MalformedManifest
    };
    ReadEntry {
        state: None,
        unreadable: vec![unreadable_for(
            identity.0.as_deref(),
            identity.1.as_deref(),
            reason,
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

/// Why an arm this build could not decode is unreadable: `unknown-contribution` for one a newer
/// build would read, `malformed-manifest` for one this build reads and this document breaks
/// (`#1119`). Port of `envelope.ts::contributionReason`, which carries the full argument.
///
/// # The test is a counterfactual, not a search
///
/// "Does the arm contain a string this build does not know" is the wrong question: an editor missing
/// its `title` *and* carrying `frame: "webview2"` is broken on every build. So each unknown member of
/// a closed enum the arm declares is replaced with one this build knows, and the arm is decoded
/// again. If it then decodes, the newer members were the whole of what was wrong; if not, something
/// else is broken and `malformed-manifest` stands. Only a **string** is ever replaced, so a wrong
/// type at an enum site (`frame: ["webview2"]`) survives and keeps the document malformed. Nothing is
/// accepted on the strength of the substituted value: it decides a label for an entry that is dropped
/// either way.
///
/// **One known divergence from the TypeScript.** The generated types are shape-only (this module's
/// header), so a refinement, a pattern or a length the TypeScript enforces -- `min <= max`, the
/// `frame/*.html` grammar, a non-empty title -- is not a defect to this decoder. An arm newer *and*
/// broken in one of those ways reads `unknown-contribution` here and `malformed-manifest` there. It
/// is the header's stated gap rather than a new one, and the label is the harmless way to be wrong.
fn contribution_reason(raw: &Value) -> PluginUnreadableReason {
    // The `kind` first, and on its own: a contribution with no kind at all is a manifest that
    // forgot a required field, not one from the future.
    if let Some(reason) = contribution_kind_of(raw) {
        return reason;
    }
    let Some(sites) = raw
        .get("kind")
        .and_then(Value::as_str)
        .and_then(arm_enum_sites)
    else {
        return PluginUnreadableReason::MalformedManifest;
    };
    let decodes_once_repaired = with_known_members(raw, sites)
        .is_some_and(|repaired| serde_json::from_value::<PluginContribution>(repaired).is_ok());
    if decodes_once_repaired {
        PluginUnreadableReason::UnknownContribution
    } else {
        PluginUnreadableReason::MalformedManifest
    }
}

/// One place a closed enum sits: a path of object keys (`"*"` = each entry of a list), the members
/// this build knows, and the member a substitute takes.
///
/// The substitute is the first member except for `scope.max`, which stands in as the deepest level
/// so the `min <= max` rule cannot fail on the substitute rather than on the document.
type EnumSite = (
    &'static [&'static str],
    &'static [&'static str],
    &'static str,
);

const SCOPE_LEVELS: &[&str] = &["app", "machine", "project", "session"];
const SCOPE_MIN: EnumSite = (&["scope", "min"], SCOPE_LEVELS, "app");
const SCOPE_MAX: EnumSite = (&["scope", "max"], SCOPE_LEVELS, "session");
const FRAME: EnumSite = (&["frame"], &["iframe", "native"], "iframe");
const ICON_GLYPH: EnumSite = (
    &["icon", "glyph"],
    &[
        "canvas",
        "volume",
        "interface",
        "play",
        "companion",
        "theme",
        "sync",
        "help",
        "library",
    ],
    "canvas",
);
const ICON_TONE: EnumSite = (
    &["icon", "tone"],
    &["violet", "emerald", "sky", "rose", "amber", "slate"],
    "violet",
);

/// Every closed enum a contribution arm declares, **by kind** -- a field means something only on an
/// arm that declares it (`density` beside an `editor` is an unknown key serde ignores). Transcribed
/// from the artifact's six arm `$defs`, because the generated enums have no member iterator;
/// `tests/roster_tolerance.rs` holds this table to the artifact, members included.
fn arm_enum_sites(kind: &str) -> Option<&'static [EnumSite]> {
    Some(match kind {
        "editor" => &[SCOPE_MIN, SCOPE_MAX, FRAME],
        "widget" => &[SCOPE_MIN, SCOPE_MAX],
        "theme" => &[(
            &["density"],
            &["compact", "comfortable", "spacious"],
            "compact",
        )],
        "service" => &[
            SCOPE_MIN,
            SCOPE_MAX,
            (&["runtime"], &["node", "daemon", "native"], "node"),
            (
                &["lifecycle"],
                &["on-demand", "eager", "per-workspace"],
                "on-demand",
            ),
            (&["methods", "*", "access"], &["read", "write"], "read"),
            // `write`: a tool whose access this build cannot read asks before it runs.
            (&["tools", "*", "access"], &["read", "write"], "write"),
        ],
        "panelSection" => &[
            (&["panel"], &["summary"], "summary"),
            ICON_GLYPH,
            ICON_TONE,
            (&["sizeHint"], &["compact", "full"], "compact"),
            SCOPE_MIN,
            SCOPE_MAX,
        ],
        "panelView" => &[ICON_GLYPH, ICON_TONE, SCOPE_MIN, SCOPE_MAX],
        _ => return None,
    })
}

/// The manifest's own closed enums: `permissions` (the review's first example, and the manifest's
/// field rather than an arm's), `settings[].kind` (an inline enum), and the manifest's `icon`.
const MANIFEST_ENUM_SITES: &[EnumSite] = &[
    (
        &["permissions", "*"],
        &[
            "network",
            "storage",
            "downloads",
            "panel",
            "data:sessions",
            "data:git",
            "data:files",
        ],
        "network",
    ),
    (
        &["settings", "*", "kind"],
        &["text", "secret", "select"],
        "text",
    ),
    (
        &["hooks", "*"],
        &[
            "service.before",
            "service.after",
            "tool.before",
            "tool.after",
            "session.event",
        ],
        "service.before",
    ),
    ICON_GLYPH,
    ICON_TONE,
];

/// Both tables, for the fence in `tests/roster_tolerance.rs`. Not part of the decoding API.
#[doc(hidden)]
#[must_use]
pub fn closed_enum_sites_for_test() -> (
    Vec<(&'static str, &'static [EnumSite])>,
    &'static [EnumSite],
) {
    let arms = [
        "editor",
        "widget",
        "theme",
        "service",
        "panelSection",
        "panelView",
    ]
    .into_iter()
    .filter_map(|kind| arm_enum_sites(kind).map(|sites| (kind, sites)))
    .collect();
    (arms, MANIFEST_ENUM_SITES)
}

/// The same question for a whole manifest: would it decode with everything from a newer build set
/// aside -- an arm whose `kind` this build lacks, and every unknown closed-enum member? Both count
/// together, because a newer permission beside a newer-kind arm is one newer package. A defect no
/// build would accept (a missing `engines`) is rescued by none of it. Mirrors `envelope.ts`.
fn manifest_is_from_a_newer_build(raw: &Value) -> bool {
    let Some(manifest) = raw.as_object() else {
        return false;
    };
    let mut changed = false;
    let mut next = Value::Object(manifest.clone());
    if let Some(contributions) = manifest.get("contributions").and_then(Value::as_array) {
        let mut repaired = Vec::with_capacity(contributions.len());
        for contribution in contributions {
            if contribution_kind_of(contribution).is_some() {
                changed = true;
                continue;
            }
            let sites = contribution
                .get("kind")
                .and_then(Value::as_str)
                .and_then(arm_enum_sites);
            match sites.and_then(|sites| with_known_members(contribution, sites)) {
                Some(fixed) => {
                    changed = true;
                    repaired.push(fixed);
                }
                None => repaired.push(contribution.clone()),
            }
        }
        next["contributions"] = Value::Array(repaired);
    }
    let candidate = match with_known_members(&next, MANIFEST_ENUM_SITES) {
        Some(fixed) => fixed,
        None if changed => next,
        None => return false,
    };
    serde_json::from_value::<PluginManifest>(candidate).is_ok()
}

/// Whether the manifest decodes **apart from its contributions**, its own newer members set aside:
/// the every-arm-dropped branch asks this before reporting per-arm reasons, so an arm that is only
/// from the future cannot excuse a manifest missing its `engines`.
fn manifest_shell_reads(manifest: &Map<String, Value>) -> bool {
    let mut shell = manifest.clone();
    shell.insert("contributions".to_owned(), Value::Array(Vec::new()));
    let shell = Value::Object(shell);
    let candidate = with_known_members(&shell, MANIFEST_ENUM_SITES).unwrap_or(shell);
    serde_json::from_value::<PluginManifest>(candidate).is_ok()
}

/// `raw` with every unknown member at `sites` replaced, or `None` when there was nothing to replace.
fn with_known_members(raw: &Value, sites: &[EnumSite]) -> Option<Value> {
    let mut out = raw.clone();
    let mut changed = false;
    for (path, known, stand_in) in sites {
        replace_at(&mut out, path, &mut |value| {
            if let Value::String(name) = value {
                if !known.contains(&name.as_str()) {
                    *value = Value::String((*stand_in).to_owned());
                    changed = true;
                }
            }
        });
    }
    changed.then_some(out)
}

/// Apply `replace` at `path` in place; a path that does not resolve changes nothing.
fn replace_at(node: &mut Value, path: &[&str], replace: &mut dyn FnMut(&mut Value)) {
    let Some((head, rest)) = path.split_first() else {
        replace(node);
        return;
    };
    if *head == "*" {
        if let Value::Array(items) = node {
            for item in items {
                replace_at(item, rest, replace);
            }
        }
        return;
    }
    if let Some(child) = node.as_object_mut().and_then(|map| map.get_mut(*head)) {
        replace_at(child, rest, replace);
    }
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
        .filter(|name| is_readable_name(name))
        .map(str::to_string);
    (id, name)
}

/// zod's `MachinePluginUnreadable.name` bound, in its own unit (UTF-16 code units).
///
/// A name outside it would pass the shape-only generated type here and be refused by the next
/// (TypeScript) reader, which then drops the whole diagnostic -- the warning lost.
fn is_readable_name(name: &str) -> bool {
    !name.is_empty() && name.encode_utf16().count() <= 200
}

/// Whether the next (TypeScript) reader will take a carried row as it stands (#1123 review).
///
/// The generated type checks shape only, so without this a row zod refuses -- an empty `name`, an
/// id outside the grammar -- was kept here and dropped there, and a roster repaired by this reader
/// and read again by that one came out with two trace rows instead of one. Held to the same bounds,
/// the two readers drop the same rows and leave the same single trace.
fn next_reader_accepts(row: &MachinePluginUnreadable) -> bool {
    row.plugin_id.as_deref().is_none_or(is_plugin_id)
        && row.name.as_deref().is_none_or(is_readable_name)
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
