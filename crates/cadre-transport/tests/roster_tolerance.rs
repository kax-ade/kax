//! The roster repair in [`cadre_transport::frame::decode_daemon_frame`], mirrored case for case
//! from `packages/protocol/src/envelope.test.ts`.
//!
//! A roster is a list of independently-authored packages, some installed by hand off the internet.
//! A closed `PluginContribution` had made one unreadable arm cost every plugin on the machine: the
//! frame failed to decode, `decode_daemon_frame` answered `None`, and the transport dropped it
//! without a word. Each case below asserts the *same* shape -- the entries around it survive, and
//! what was dropped is named.

use cadre_protocol::generated::{DaemonEvent, PluginUnreadableReason};
use cadre_transport::frame::{decode_daemon_event_tolerant, decode_daemon_frame};
use serde_json::{json, Value};

/// The editor arm the TS fixture's `manifest()` carries.
fn editor(id: &str, entry: &str) -> Value {
    json!({ "kind": "editor", "id": id, "title": "E", "entry": entry,
            "scope": { "min": "app", "max": "app" } })
}

fn manifest(id: &str, name: &str, contributions: Value) -> Value {
    json!({ "id": id, "name": name, "version": "1.0.0", "engines": { "cadre": "*" },
            "permissions": [], "contributions": contributions })
}

fn state(manifest: Value) -> Value {
    json!({ "manifest": manifest, "enabled": true })
}

/// One roster, encoded as it comes off the wire: the repair runs on parsed JSON, not on an object.
fn roster(plugins: Vec<Value>, rest: Value) -> String {
    let mut event =
        json!({ "type": "machine.plugins.result", "machineId": "m-1", "plugins": plugins });
    if let Some(extra) = rest.as_object() {
        let slots = event.as_object_mut().expect("an object");
        for (key, value) in extra {
            slots.insert(key.clone(), value.clone());
        }
    }
    event.to_string()
}

fn decoded(raw: &str) -> DaemonEvent {
    decode_daemon_frame(raw).unwrap_or_else(|| panic!("refused: {raw}"))
}

fn ids_of(event: &DaemonEvent) -> Vec<String> {
    match event {
        DaemonEvent::MachinePluginsResult(result) => result
            .plugins
            .iter()
            .map(|plugin| plugin.manifest.id.clone())
            .collect(),
        other => panic!("expected a roster, got {other:?}"),
    }
}

type Unreadable = (Option<String>, Option<String>, PluginUnreadableReason);

fn unreadable_of(event: &DaemonEvent) -> Vec<Unreadable> {
    match event {
        DaemonEvent::MachinePluginsResult(result) => result
            .unreadable
            .clone()
            .unwrap_or_default()
            .into_iter()
            .map(|entry| (entry.plugin_id, entry.name, entry.reason))
            .collect(),
        other => panic!("expected a roster, got {other:?}"),
    }
}

fn kinds_of(event: &DaemonEvent, index: usize) -> Vec<String> {
    match event {
        DaemonEvent::MachinePluginsResult(result) => result.plugins[index]
            .manifest
            .contributions
            .iter()
            .map(cadre_protocol::plugin_roster::contribution_kind)
            .map(str::to_string)
            .collect(),
        other => panic!("expected a roster, got {other:?}"),
    }
}

/// The arm a newer build adds is not in this build's union, so the package cannot be read -- but the
/// two packages beside it can, and the one that could not is named rather than vanished.
#[test]
fn keeps_every_readable_entry_and_names_one_whose_contribution_kind_is_unknown() {
    let raw = roster(
        vec![
            state(manifest(
                "cadre.asset-studio",
                "Asset Studio",
                json!([editor("a.editor", "frame/a.html")]),
            )),
            state(manifest(
                "cadre.git",
                "Git",
                json!([editor("g.editor", "frame/g.html")]),
            )),
            state(manifest(
                "cadre.from-the-future",
                "From The Future",
                // `timeline` is a kind this build has no arm for.
                json!([{ "kind": "timeline", "id": "f.timeline", "title": "F" }]),
            )),
        ],
        json!({}),
    );

    let event = decoded(&raw);
    assert_eq!(ids_of(&event), ["cadre.asset-studio", "cadre.git"]);
    assert_eq!(
        unreadable_of(&event),
        [(
            Some("cadre.from-the-future".to_string()),
            Some("From The Future".to_string()),
            PluginUnreadableReason::UnknownContribution
        )]
    );
}

/// A package that is otherwise fine keeps the contributions this build *does* know: losing an editor
/// pane because a plugin added a section kind in a release the person has not taken is the same
/// over-reaction one level down.
#[test]
fn drops_only_the_unreadable_contribution_and_keeps_the_rest_of_that_package() {
    let raw = roster(
        vec![state(manifest(
            "cadre.asset-studio",
            "Asset Studio",
            json!([
                editor("a.editor", "frame/a.html"),
                { "kind": "timeline", "id": "a.timeline", "title": "T" },
            ]),
        ))],
        json!({}),
    );

    let event = decoded(&raw);
    assert_eq!(ids_of(&event), ["cadre.asset-studio"]);
    assert_eq!(kinds_of(&event, 0), ["editor"]);
    assert_eq!(
        unreadable_of(&event),
        [(
            Some("cadre.asset-studio".to_string()),
            Some("Asset Studio".to_string()),
            PluginUnreadableReason::UnknownContribution
        )]
    );
}

/// `unknown-contribution` is for a kind, and only for a kind.
///
/// A contribution with no `kind` at all is a manifest that forgot a required field, not one from a
/// newer build -- and `editor` with no `entry` is an arm this build *has*, so the package is broken.
/// Labelling either "your CADRE is too old" would send a person looking for an update that is not
/// the answer.
#[test]
fn reports_a_missing_kind_and_a_broken_known_arm_as_malformed_not_as_from_the_future() {
    let raw = roster(
        vec![state(manifest(
            "cadre.asset-studio",
            "Asset Studio",
            json!([
                { "id": "a.nokind", "title": "No kind" },
                { "kind": "editor", "id": "a.noentry", "title": "No entry" },
            ]),
        ))],
        json!({}),
    );

    let event = decoded(&raw);
    // Every contribution was dropped, so there is nothing left of the package to list -- and it is
    // named **once** per category, not once per arm: two broken arms are one fact about one package.
    assert!(ids_of(&event).is_empty());
    assert_eq!(
        unreadable_of(&event),
        [(
            Some("cadre.asset-studio".to_string()),
            Some("Asset Studio".to_string()),
            PluginUnreadableReason::MalformedManifest
        )]
    );
}

/// An entry whose `manifest` will not decode as a `PluginManifest` is named, and the entries beside
/// it are kept.
///
/// The four shapes here are the structural failures the generated type can produce: `engines` is
/// required and absent, `version` is not a string, `manifest` is not an object at all, and
/// `contributions` is missing. The TypeScript fixture reaches the same four through its own schema
/// (a regex it does not match, a missing key it requires); the vocabulary is the same either way.
#[test]
fn names_entries_whose_manifest_is_malformed_and_keeps_the_entries_beside_them() {
    let mut no_engines = manifest(
        "cadre.asset-studio",
        "Asset Studio",
        json!([editor("a.editor", "frame/a.html")]),
    );
    no_engines
        .as_object_mut()
        .expect("an object")
        .remove("engines");
    let mut wrong_version = manifest(
        "cadre.bad-version",
        "Asset Studio",
        json!([editor("a.editor", "frame/a.html")]),
    );
    wrong_version
        .as_object_mut()
        .expect("an object")
        .insert("version".to_string(), json!(7));
    let mut no_contributions = manifest("cadre.no-contributions", "Asset Studio", json!([]));
    no_contributions
        .as_object_mut()
        .expect("an object")
        .remove("contributions");

    let raw = roster(
        vec![
            state(manifest(
                "cadre.good",
                "Good",
                json!([editor("g.editor", "frame/g.html")]),
            )),
            state(no_engines),
            state(wrong_version),
            state(json!("not an object")),
            state(no_contributions),
            state(manifest(
                "cadre.good-again",
                "Good Again",
                json!([editor("a.editor", "frame/a.html")]),
            )),
        ],
        json!({}),
    );

    let event = decoded(&raw);
    assert_eq!(ids_of(&event), ["cadre.good", "cadre.good-again"]);
    // The four bad ones are all reported, none of them silently vanished. The first three carry the
    // identity their manifest got far enough to give; the fourth is not an object and cannot -- but
    // the fifth, whose manifest *does* read and whose contributions are all fine, keeps its id.
    assert_eq!(
        unreadable_of(&event),
        [
            (
                Some("cadre.asset-studio".to_string()),
                Some("Asset Studio".to_string()),
                PluginUnreadableReason::MalformedManifest
            ),
            (
                Some("cadre.bad-version".to_string()),
                Some("Asset Studio".to_string()),
                PluginUnreadableReason::MalformedManifest
            ),
            (None, None, PluginUnreadableReason::MalformedManifest),
            (
                Some("cadre.no-contributions".to_string()),
                Some("Asset Studio".to_string()),
                PluginUnreadableReason::MalformedManifest
            ),
        ]
    );
}

/// The repair does not turn the frame boundary into a guess.
///
/// A decoder that accepted "something usable in whatever arrived" would be inventing an event, and
/// `client.ts` depends on a frame that does not decode being *dropped*. Only a roster the schema
/// already recognizes as a roster is repaired; everything else still answers `None`.
#[test]
fn still_refuses_a_malformed_envelope_whole() {
    // A known event with a field the schema refuses: not a roster, so nothing to repair.
    assert!(decode_daemon_frame(r#"{"type":"session.event","sessionId":"s-1","seq":0}"#).is_none());
    // The roster's own envelope, broken: `plugins` is required and is not an array.
    assert!(
        decode_daemon_frame(r#"{"type":"machine.plugins.result","machineId":"m-1"}"#).is_none()
    );
    assert!(decode_daemon_frame(
        r#"{"type":"machine.plugins.result","machineId":"m-1","plugins":"not an array"}"#
    )
    .is_none());
    // An unknown event type is still refused, and junk that is not an object is still refused.
    assert!(decode_daemon_frame(r#"{"type":"from.the.future"}"#).is_none());
    assert!(decode_daemon_frame("nonsense").is_none());
    assert!(decode_daemon_frame("null").is_none());
}

/// Answers exactly what the strict decoder answers when the roster is readable.
#[test]
fn answers_exactly_what_the_strict_decoder_answers_when_the_roster_is_readable() {
    let raw = roster(
        vec![state(manifest(
            "cadre.asset-studio",
            "Asset Studio",
            json!([editor("a.editor", "frame/a.html")]),
        ))],
        json!({}),
    );
    let strict: DaemonEvent = serde_json::from_str(&raw).expect("a readable roster parses");
    assert_eq!(decoded(&raw), strict);
    // And the tolerant entry point on its own agrees, for a caller that already parsed the JSON.
    let value: Value = serde_json::from_str(&raw).expect("valid JSON");
    assert_eq!(decode_daemon_event_tolerant(&value), Some(strict));
}

/// A reader upstream that already dropped something is not forgotten by one downstream.
///
/// The field is carried by whichever side repaired the roster, and a second repair runs on the
/// result of the first whenever the frame crosses another hop. Rebuilding `unreadable` from only the
/// entries this pass dropped would quietly erase what the earlier one said.
#[test]
fn carries_forward_an_unreadable_list_a_reader_upstream_already_wrote() {
    let raw = roster(
        vec![
            state(manifest(
                "cadre.asset-studio",
                "Asset Studio",
                json!([editor("a.editor", "frame/a.html")]),
            )),
            state(manifest(
                "cadre.from-the-future",
                "From The Future",
                json!([{ "kind": "timeline", "id": "f.t", "title": "F" }]),
            )),
        ],
        json!({ "unreadable": [
            { "pluginId": "cadre.earlier", "reason": "missing-file" },
            // A malformed one cannot sink the event this repair is trying to save: no `reason`, an
            // empty one (the open enum still refuses a member that says nothing), and not an object.
            { "pluginId": "cadre.no-reason" },
            { "pluginId": "cadre.empty-reason", "reason": "" },
            "not an object",
        ] }),
    );

    assert_eq!(
        unreadable_of(&decoded(&raw)),
        [
            (
                Some("cadre.earlier".to_string()),
                None,
                PluginUnreadableReason::MissingFile
            ),
            (
                Some("cadre.from-the-future".to_string()),
                Some("From The Future".to_string()),
                PluginUnreadableReason::UnknownContribution
            ),
        ]
    );
}

/// A category from a newer daemon must not void the roster either.
///
/// `PluginUnreadableReason` is an open enum for exactly this reason, so on a roster that otherwise
/// reads, the strict parse already keeps one. The case that needs saying is the *repair* path: a
/// roster that also carries an arm this build does not know goes through the per-entry walk, and
/// the carried entry must survive that walk rather than be filtered as unreadable by a reader that
/// does not recognise its category -- the same defect this module fixes, one level down.
#[test]
fn an_unreadable_entry_with_a_category_from_a_newer_daemon_survives_the_repair() {
    let raw = roster(
        vec![
            state(manifest(
                "cadre.asset-studio",
                "Asset Studio",
                json!([editor("a.editor", "frame/a.html")]),
            )),
            // Forces the repair: without an entry the strict parse refuses, the walk never runs.
            state(manifest(
                "cadre.from-the-future",
                "From The Future",
                json!([{ "kind": "timeline", "id": "f.t", "title": "F" }]),
            )),
        ],
        json!({ "unreadable": [{ "pluginId": "cadre.elsewhere", "reason": "quarantined" }] }),
    );
    let strict: Result<DaemonEvent, _> = serde_json::from_str(&raw);
    assert!(strict.is_err(), "the fixture must need the repair");

    let event = decoded(&raw);
    assert_eq!(ids_of(&event), ["cadre.asset-studio"]);
    let carried = unreadable_of(&event);
    assert_eq!(carried.len(), 2, "{carried:?}");
    assert_eq!(carried[0].0.as_deref(), Some("cadre.elsewhere"));
    assert_eq!(carried[0].2.as_str(), "quarantined");
    assert!(!carried[0].2.is_known());
    assert_eq!(carried[1].2, PluginUnreadableReason::UnknownContribution);
}

/// The label names the document that actually failed, or it sends a person the wrong way.
///
/// `malformed-manifest` renders as "this package's manifest could not be read", a claim about a
/// *document*. A card that made it about a manifest this reader just decoded fine would be the label
/// lying about what happened: an entry whose manifest decodes, with every contribution readable,
/// leaves the **entry wrapper** as the only thing that could have failed, and that is `other`. A
/// manifest with no `contributions` array is the manifest's own defect. Mirrors the TypeScript case
/// of the same name, which is the specification.
#[test]
fn names_the_document_that_failed_the_manifest_or_the_entry_around_it() {
    let good = manifest(
        "cadre.asset-studio",
        "Asset Studio",
        json!([editor("a.e", "frame/a.html")]),
    );
    let mut no_contributions = good.clone();
    no_contributions
        .as_object_mut()
        .expect("an object")
        .remove("contributions");
    let event = decoded(&roster(
        vec![
            // Decodes as a manifest; the entry around it does not (`enabled` is not a boolean).
            json!({ "manifest": good.clone(), "enabled": "yes please" }),
            // The manifest itself is not one: no contributions array at all.
            json!({ "manifest": no_contributions, "enabled": true }),
            state(good),
        ],
        json!({}),
    ));

    assert_eq!(ids_of(&event), vec!["cadre.asset-studio".to_string()]);
    let id = Some("cadre.asset-studio".to_string());
    let name = Some("Asset Studio".to_string());
    assert_eq!(
        unreadable_of(&event),
        vec![
            (id.clone(), name.clone(), PluginUnreadableReason::Other),
            (id, name, PluginUnreadableReason::MalformedManifest),
        ]
    );
}

fn broken_of(event: &DaemonEvent) -> Vec<(String, String, Option<PluginUnreadableReason>)> {
    match event {
        DaemonEvent::MachinePluginsResult(result) => result
            .broken
            .clone()
            .unwrap_or_default()
            .into_iter()
            .map(|entry| (entry.directory, entry.reason, entry.category))
            .collect(),
        other => panic!("expected a roster, got {other:?}"),
    }
}

/// A roster with one unreadable package, so a test reaches the repair rather than the strict path.
fn with_a_future_package() -> Value {
    state(manifest(
        "cadre.from-the-future",
        "F",
        json!([{ "kind": "timeline", "id": "f.t", "title": "F" }]),
    ))
}

/// The daemon's `broken` list is read per entry, and clamped to its bound rather than dropped.
///
/// Mirrors the TypeScript case of the same intent. The Rust types do not enforce the bound, so this
/// is not about the Rust re-parse -- it is that a roster leaving this reader must still be readable
/// by the next one, a TypeScript client, which refuses a 2,124-unit reason and with it the roster.
#[test]
fn clamps_a_daemon_refusal_that_runs_past_its_bound_and_drops_one_that_is_no_refusal() {
    let long = format!("id {} is not a plugin id", "x".repeat(2_100));
    let event = decoded(&roster(
        vec![
            state(manifest(
                "cadre.asset-studio",
                "Asset Studio",
                json!([editor("a.e", "frame/a.html")]),
            )),
            with_a_future_package(),
        ],
        json!({ "broken": [
            { "directory": "huge/1.0.0", "reason": long, "category": "malformed-manifest" },
            { "directory": "fine/1.0.0", "reason": "manifest.json could not be read" },
            { "neither": "a directory nor a reason" },
        ] }),
    ));

    let broken = broken_of(&event);
    assert_eq!(
        broken
            .iter()
            .map(|(d, _, _)| d.as_str())
            .collect::<Vec<_>>(),
        ["huge/1.0.0", "fine/1.0.0"]
    );
    assert_eq!(broken[0].1.encode_utf16().count(), 2_000);
    assert_eq!(broken[0].2, Some(PluginUnreadableReason::MalformedManifest));
}

/// Entries are repaired, shapes are not: a present `broken` or `unreadable` that is not an array --
/// `null` included -- refuses the roster rather than being replaced with an empty one.
#[test]
fn refuses_a_roster_whose_diagnostic_lists_are_the_wrong_shape() {
    for field in ["unreadable", "broken"] {
        for value in [
            json!("bad"),
            json!(7),
            json!({ "not": "a list" }),
            Value::Null,
        ] {
            let raw = roster(
                vec![with_a_future_package()],
                json!({ field: value.clone() }),
            );
            assert!(decode_daemon_frame(&raw).is_none(), "{field}: {value}");
        }
    }
}

/// One category per entry keeps the diagnostic list bounded by packages, not arms.
#[test]
fn names_a_manifest_with_a_vast_number_of_unreadable_arms_once() {
    let mut arms: Vec<Value> = vec![Value::Null; 200_000];
    arms.push(editor("a.e", "frame/a.html"));
    let event = decoded(&roster(
        vec![state(manifest("cadre.flood", "Flood", Value::Array(arms)))],
        json!({}),
    ));

    assert_eq!(ids_of(&event), ["cadre.flood".to_string()]);
    assert_eq!(
        unreadable_of(&event),
        [(
            Some("cadre.flood".to_string()),
            Some("Flood".to_string()),
            PluginUnreadableReason::MalformedManifest
        )]
    );
}

/// A scraped name the next (TypeScript) reader would refuse is left out, so the diagnostic survives
/// that reader rather than being dropped whole by it. zod counts UTF-16 units; so does this.
#[test]
fn leaves_out_a_scraped_name_the_next_reader_would_refuse() {
    let long_name = "n".repeat(201);
    let event = decoded(&roster(
        vec![state(manifest(
            "cadre.long",
            &long_name,
            json!([{ "kind": "timeline", "id": "t", "title": "T" }]),
        ))],
        json!({}),
    ));

    assert_eq!(
        unreadable_of(&event),
        [(
            Some("cadre.long".to_string()),
            None,
            PluginUnreadableReason::UnknownContribution
        )]
    );
}
