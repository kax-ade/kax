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
            // The three malformed rows are dropped -- there is nothing in them to show -- but not
            // silently: one trace row stands for all of them (#1123).
            (None, None, PluginUnreadableReason::Other),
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
    // The entry that was no refusal leaves a trace a person can see (#1123).
    assert!(
        unreadable_of(&event).contains(&(None, None, PluginUnreadableReason::Other)),
        "{:?}",
        unreadable_of(&event)
    );
}

/// **A dropped diagnosis row is never silent, and never multiplied** (#1123, #1118).
///
/// A `broken` entry missing its `reason` is the case the issue names. It cannot be shown -- there
/// is no reason to show -- so it is dropped, and one `other` row with no id says something was. A
/// hundred thousand of them are still one row: two bytes of `null` must not buy a full row each.
#[test]
fn a_dropped_diagnosis_row_leaves_exactly_one_trace() {
    let clean = decoded(&roster(
        vec![with_a_future_package()],
        json!({ "broken": [{ "directory": "fine/1.0.0", "reason": "unreadable manifest" }] }),
    ));
    assert!(
        !unreadable_of(&clean).contains(&(None, None, PluginUnreadableReason::Other)),
        "nothing was dropped, so nothing is reported as dropped"
    );

    let missing_reason = decoded(&roster(
        vec![with_a_future_package()],
        json!({ "broken": [{ "directory": "fine/1.0.0" }] }),
    ));
    assert!(broken_of(&missing_reason).is_empty());
    assert_eq!(
        unreadable_of(&missing_reason)
            .iter()
            .filter(|row| **row == (None, None, PluginUnreadableReason::Other))
            .count(),
        1
    );

    let flood = decoded(&roster(
        vec![with_a_future_package()],
        json!({ "broken": vec![Value::Null; 100_000], "unreadable": vec![Value::Null; 100_000] }),
    ));
    assert!(broken_of(&flood).is_empty());
    assert_eq!(
        unreadable_of(&flood),
        [
            (
                Some("cadre.from-the-future".to_string()),
                Some("F".to_string()),
                PluginUnreadableReason::UnknownContribution
            ),
            (None, None, PluginUnreadableReason::Other),
        ],
        "the named diagnostic is kept, and the flood is one row"
    );
}

/// **`unreadable` is bounded, and what does not fit is folded into the trace** (#1118).
///
/// Five hundred packages from a newer build, each named: the reader keeps `UNREADABLE_MAX - 1` of
/// them and one trace row for the rest, so the roster it hands on fits the bound the next reader
/// holds it to. Named rows rather than `null`s, so the kept ones cannot be mistaken for the trace.
#[test]
fn an_unreadable_list_past_its_bound_is_cut_and_says_so() {
    let packages: Vec<Value> = (0..500)
        .map(|n| {
            state(manifest(
                &format!("cadre.future-{n}"),
                "F",
                json!([{ "kind": "timeline", "id": "f.t", "title": "F" }]),
            ))
        })
        .collect();
    let rows = unreadable_of(&decoded(&roster(packages, json!({}))));

    assert_eq!(rows.len(), cadre_transport::frame::UNREADABLE_MAX);
    assert_eq!(
        rows[..rows.len() - 1]
            .iter()
            .filter(|(id, _, reason)| id.is_some()
                && *reason == PluginUnreadableReason::UnknownContribution)
            .count(),
        cadre_transport::frame::UNREADABLE_MAX - 1,
        "every kept row is a real one"
    );
    assert_eq!(
        rows.last(),
        Some(&(None, None, PluginUnreadableReason::Other)),
        "the rest are one trace row"
    );
}

/// **A roster that is otherwise perfectly valid is bounded too** (#1118). A thousand well-formed
/// carried rows decode strictly here -- the generated type has no `maxItems` -- so without the bound
/// check on the strict path the cap above would only ever apply to rosters that were also broken.
#[test]
fn a_valid_roster_with_too_many_unreadable_rows_is_cut_as_well() {
    let carried: Vec<Value> = (0..1_000)
        .map(|n| json!({ "pluginId": format!("cadre.carried-{n}"), "reason": "missing-file" }))
        .collect();
    let event = decoded(&roster(
        vec![state(manifest(
            "cadre.asset-studio",
            "Asset Studio",
            json!([editor("a.e", "frame/a.html")]),
        ))],
        json!({ "unreadable": carried }),
    ));

    assert_eq!(ids_of(&event), ["cadre.asset-studio"], "the plugin is kept");
    let rows = unreadable_of(&event);
    assert_eq!(rows.len(), cadre_transport::frame::UNREADABLE_MAX);
    assert_eq!(
        rows.last(),
        Some(&(None, None, PluginUnreadableReason::Other))
    );
}

/// **The bound is exact, and the kept rows keep their order** (#1118 review). `UNREADABLE_MAX`
/// valid rows are a roster the schema accepts and come through untouched -- no trace, nothing
/// reordered; one more and the first `UNREADABLE_MAX - 1` are kept, in order, beside the trace.
/// Mirrored by `envelope.test.ts`.
#[test]
fn the_unreadable_bound_is_exact_and_the_kept_rows_keep_their_order() {
    let max = cadre_transport::frame::UNREADABLE_MAX;
    let carried = |count: usize| -> Vec<Value> {
        (0..count)
            .map(|n| json!({ "pluginId": format!("cadre.carried-{n}"), "reason": "missing-file" }))
            .collect()
    };
    let expected = |count: usize| -> Vec<Unreadable> {
        (0..count)
            .map(|n| {
                (
                    Some(format!("cadre.carried-{n}")),
                    None,
                    PluginUnreadableReason::MissingFile,
                )
            })
            .collect()
    };

    let at_bound = decoded(&roster(vec![], json!({ "unreadable": carried(max) })));
    assert_eq!(
        unreadable_of(&at_bound),
        expected(max),
        "at the bound: untouched"
    );

    let past_bound = decoded(&roster(vec![], json!({ "unreadable": carried(max + 1) })));
    let mut kept = expected(max - 1);
    kept.push((None, None, PluginUnreadableReason::Other));
    assert_eq!(
        unreadable_of(&past_bound),
        kept,
        "one past it: cut, in order, and traced"
    );
}

/// **`broken` is bounded exactly, and its kept rows keep their order** (#1196). `BROKEN_MAX` valid
/// rows are a roster the schema accepts and pass untouched; one more and the first `BROKEN_MAX` are
/// kept in order, the rest folded into the `unreadable` trace. Mirrored by `envelope.test.ts`.
#[test]
fn the_broken_bound_is_exact_and_the_kept_rows_keep_their_order() {
    let max = cadre_transport::frame::BROKEN_MAX;
    let rows = |count: usize| -> Vec<Value> {
        (0..count)
            .map(|n| json!({ "directory": format!("pkg-{n}/1.0.0"), "reason": "unreadable manifest" }))
            .collect()
    };
    let dirs = |event: &DaemonEvent| -> Vec<String> {
        broken_of(event).into_iter().map(|(d, _, _)| d).collect()
    };
    let expected =
        |count: usize| -> Vec<String> { (0..count).map(|n| format!("pkg-{n}/1.0.0")).collect() };

    let at_bound = decoded(&roster(vec![], json!({ "broken": rows(max) })));
    assert_eq!(dirs(&at_bound), expected(max), "at the bound: untouched");
    assert!(
        unreadable_of(&at_bound).is_empty(),
        "nothing dropped, no trace"
    );

    let past_bound = decoded(&roster(vec![], json!({ "broken": rows(max + 1) })));
    assert_eq!(dirs(&past_bound), expected(max), "one past: cut, in order");
    assert_eq!(
        unreadable_of(&past_bound),
        [(None, None, PluginUnreadableReason::Other)],
        "and traced"
    );
}

/// The cap counts **kept** rows, not input rows (#1196 review): malformed entries ahead of the
/// boundary consume nothing, so the first `BROKEN_MAX` *valid* rows are the ones kept. Mirrored by
/// `envelope.test.ts`.
#[test]
fn the_broken_cap_counts_kept_rows_not_input_rows() {
    let max = cadre_transport::frame::BROKEN_MAX;
    let mut input: Vec<Value> = vec![Value::Null, json!({ "directory": "no-reason/1.0.0" })];
    input.extend((0..=max).map(
        |n| json!({ "directory": format!("pkg-{n}/1.0.0"), "reason": "unreadable manifest" }),
    ));
    let event = decoded(&roster(vec![], json!({ "broken": input })));

    let kept: Vec<String> = broken_of(&event).into_iter().map(|(d, _, _)| d).collect();
    let expected: Vec<String> = (0..max).map(|n| format!("pkg-{n}/1.0.0")).collect();
    assert_eq!(kept, expected, "the first BROKEN_MAX valid rows, in order");
    assert_eq!(
        unreadable_of(&event),
        [(None, None, PluginUnreadableReason::Other)]
    );
}

/// The Rust `broken` bound is the schema's, read off the emitted artifact (#1196).
#[test]
fn the_broken_bound_is_the_schemas() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/protocol/schema/generated/protocol.schema.json"
    );
    let artifact: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("the artifact")).expect("json");
    assert_eq!(
        artifact["$defs"]["MachinePluginsResult"]["properties"]["broken"]["maxItems"].as_u64(),
        Some(cadre_transport::frame::BROKEN_MAX as u64)
    );
}

/// The Rust bound is the schema's, read off the emitted artifact rather than restated (#1118).
#[test]
fn the_unreadable_bound_is_the_schemas() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/protocol/schema/generated/protocol.schema.json"
    );
    let artifact: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("the artifact")).expect("json");
    assert_eq!(
        artifact["$defs"]["MachinePluginsResult"]["properties"]["unreadable"]["maxItems"].as_u64(),
        Some(cadre_transport::frame::UNREADABLE_MAX as u64)
    );
}

/// **The two readers drop the same carried rows, so a chain of them leaves one trace** (#1123
/// review). The generated type checks shape only, so an empty `name` used to be kept here and
/// dropped by the TypeScript reader, which then added a second trace. Mirrored, with the same input
/// and the same complete answer, by `envelope.test.ts`.
#[test]
fn a_carried_row_the_next_reader_would_refuse_is_dropped_here_too() {
    let event = decoded(&roster(
        vec![],
        json!({
            "broken": [null],
            "unreadable": [
                { "name": "", "reason": "missing-file" },
                { "pluginId": "Not.A.Plugin", "reason": "missing-file" },
                { "pluginId": "cadre.kept", "reason": "missing-file" },
            ],
        }),
    ));
    assert!(broken_of(&event).is_empty());
    assert_eq!(
        unreadable_of(&event),
        [
            (
                Some("cadre.kept".to_string()),
                None,
                PluginUnreadableReason::MissingFile
            ),
            (None, None, PluginUnreadableReason::Other),
        ]
    );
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

/// `#1119`: a **known** arm whose *member* comes from a newer build is `unknown-contribution`, not a
/// malformed manifest.
///
/// The five cases the review measured, each a manifest a newer CADRE would read: an unknown
/// permission, an unknown `frame`, an unknown `icon.glyph`, an unknown `density`, and a
/// `panelSection` naming an unknown `panel`. The label matters because it is what the Store renders
/// — "Made for a newer version of CADRE — update to read this package" against "this package is
/// broken" — and the old code sent an author looking for a typo in a document that has none.
///
/// Each is asserted **individually** rather than as one list, so a regression that fixes four and
/// breaks the fifth names which one went.
#[test]
fn reports_a_newer_member_of_a_closed_enum_inside_a_known_arm_as_from_the_future() {
    /*
      One case per closed enum a contribution arm or a manifest can carry, and each on an arm that
      **actually declares the field** -- `icon` is on `panelSection`/`panelView` and not on `editor`,
      and Rust drops an unknown key rather than rejecting it, so an `icon` on an editor would be
      accepted and prove nothing. The field map is
      `services/api/internal/registry/manifest.schema.json`'s six arm `$defs`, read rather than
      assumed.
    */
    let newer_members: Vec<(&str, Value)> = vec![
        (
            "an unknown permission",
            // `permissions` is the *manifest's* field, so this one exercises the whole-entry path
            // rather than the contribution walk: the entry fails to decode, and the reason is a
            // value from a newer build rather than a broken document.
            json!({ "id": "n.permission", "name": "N", "version": "1.0.0",
                    "engines": { "cadre": "*" },
                    "permissions": ["network", "teleport"],
                    "contributions": [editor("n.editor", "frame/n.html")] }),
        ),
        (
            "an unknown setting kind",
            // The manifest's other list-shaped enum, and its `kind` is a closed *inline* enum with
            // no `$def` of its own -- `MANIFEST_CLOSED_ENUM_LIST_FIELDS`.
            json!({ "id": "n.setting", "name": "N", "version": "1.0.0",
                    "engines": { "cadre": "*" }, "permissions": [],
                    "contributions": [editor("n.editor", "frame/n.html")],
                    "settings": [{ "key": "k", "kind": "radio", "label": "L" }] }),
        ),
        (
            "an unknown frame",
            json!({ "kind": "editor", "id": "n.frame", "title": "N",
                    "scope": { "min": "app", "max": "app" },
                    "entry": "frame/n.html", "frame": "webview2" }),
        ),
        (
            "an unknown glyph",
            json!({ "kind": "panelView", "id": "n.glyph", "title": "N",
                    "icon": { "glyph": "hologram", "tone": "slate" },
                    "scope": { "min": "app", "max": "app" }, "entry": "frame/n.html" }),
        ),
        (
            "an unknown tone",
            json!({ "kind": "panelView", "id": "n.tone", "title": "N",
                    "icon": { "glyph": "canvas", "tone": "chartreuse" },
                    "scope": { "min": "app", "max": "app" }, "entry": "frame/n.html" }),
        ),
        (
            "an unknown panel",
            json!({ "kind": "panelSection", "id": "n.panel", "title": "N", "panel": "overview",
                    "scope": { "min": "session", "max": "session" }, "entry": "frame/n.html" }),
        ),
        (
            "an unknown sizeHint",
            json!({ "kind": "panelSection", "id": "n.size", "title": "N", "panel": "summary",
                    "sizeHint": "cosy", "scope": { "min": "session", "max": "session" },
                    "entry": "frame/n.html" }),
        ),
        (
            "an unknown scope level",
            json!({ "kind": "editor", "id": "n.scope", "title": "N",
                    "scope": { "min": "machine", "max": "universe" }, "entry": "frame/n.html" }),
        ),
        (
            "an unknown runtime",
            json!({ "kind": "service", "id": "n.service", "name": "N",
                    "runtime": "deno", "scope": { "min": "app", "max": "app" } }),
        ),
        (
            "an unknown density",
            // A **complete** theme -- the bundled Zero palette -- with only its density from the
            // future. An earlier fixture omitted the palette, which is broken on any build, and so
            // encoded the very defect this case exists to rule out.
            serde_json::from_str(r##"{"kind": "theme", "id": "n.theme", "name": "Gear Zero", "radius": "12px", "density": "airy", "light": {"bg": "#f0eee9", "surface": "#ffffff", "fg": "#1a1a1a", "muted": "#6a6a6a", "border": "#1a1a1a", "accent": "#2368c4", "accentFg": "#ffffff", "ok": "#1e7b48", "warn": "#8a6400", "err": "#b8323d"}, "dark": {"bg": "#1a1a1a", "surface": "#262626", "fg": "#f0eee9", "muted": "#a3a3a3", "border": "#e5e2da", "accent": "#5b9cf0", "accentFg": "#1a1a1a", "ok": "#4fc07f", "warn": "#e6b422", "err": "#ff7b86"}, "fonts": {"display": "Space Grotesk", "body": "Space Grotesk", "mono": "Space Mono"}, "surface": {"borderWidth": "2px", "popShadow": "4px"}}"##).expect("the Zero theme"),
        ),
        // The two an array carries, and the reason `CLOSED_ENUM_LIST_FIELDS` exists: `methods` is a
        // list of objects, so a path-based walk cannot reach the `access` inside one.
        (
            "an unknown service method access",
            json!({ "kind": "service", "id": "n.svc", "name": "N",
                    "scope": { "min": "app", "max": "app" }, "runtime": "node",
                    "methods": [{ "name": "m", "access": "admin" }] }),
        ),
    ];

    for (what, contribution) in newer_members {
        // The permission case is a whole manifest; every other is one arm inside a valid manifest.
        let entry = if contribution.get("contributions").is_some() {
            state(contribution)
        } else {
            state(manifest("cadre.newer", "Newer", json!([contribution])))
        };
        let event = decoded(&roster(vec![entry], json!({})));
        let reasons: Vec<PluginUnreadableReason> = unreadable_of(&event)
            .into_iter()
            .map(|(_, _, reason)| reason)
            .collect();
        assert_eq!(
            reasons,
            [PluginUnreadableReason::UnknownContribution],
            "{what} should read as a newer build's package"
        );
    }
}

/// The other half of `#1119`, and the half a careless fix would break: a document this build *does*
/// read, and this one breaks, stays `malformed-manifest`.
///
/// Four cases, one per way the distinction could be lost: a required field absent, a field of the
/// wrong type, a value outside a **closed** enum where the field's absence is already the failure,
/// and a manifest that is not an object at all. Each must NOT be relabelled "from the future",
/// because the person reading that label would go looking for an update that is not the answer.
#[test]
fn keeps_reporting_a_genuinely_broken_document_as_malformed() {
    let broken: Vec<(&str, Value)> = vec![
        (
            "a required field absent",
            json!([{ "kind": "editor", "id": "b.noentry", "title": "N",
                    "scope": { "min": "app", "max": "app" } }]),
        ),
        (
            "a field of the wrong type",
            json!([{ "kind": "editor", "id": "b.title", "title": 42,
                    "scope": { "min": "app", "max": "app" }, "entry": "frame/b.html" }]),
        ),
        (
            "a closed-enum field of the wrong type",
            json!([{ "kind": "editor", "id": "b.frame", "title": "N", "frame": 7,
                    "scope": { "min": "app", "max": "app" }, "entry": "frame/b.html" }]),
        ),
        (
            "a scope that is not an object",
            json!([{ "kind": "editor", "id": "b.scope", "title": "N",
                    "scope": "session", "entry": "frame/b.html" }]),
        ),
        // The list tables must not turn a wrong *shape* into "from the future" either: a `methods`
        // that is not an array is this build's document to reject.
        (
            "a list field that is not a list",
            json!([{ "kind": "service", "id": "b.methods", "name": "N",
                     "scope": { "min": "app", "max": "app" }, "runtime": "node",
                     "methods": "nope" }]),
        ),
    ];

    for (what, contributions) in broken {
        let event = decoded(&roster(
            vec![state(manifest("cadre.broken", "Broken", contributions))],
            json!({}),
        ));
        let reasons: Vec<PluginUnreadableReason> = unreadable_of(&event)
            .into_iter()
            .map(|(_, _, reason)| reason)
            .collect();
        assert_eq!(
            reasons,
            [PluginUnreadableReason::MalformedManifest],
            "{what} is this build's document to reject, not a newer build's"
        );
    }

    /*
      And the two shapes that are neither: an **entry** that is not an object at all has no manifest
      to have failed, so the label is the reader's `other`; an entry whose `manifest` is not an
      object is a manifest that could not be read, which stays `malformed-manifest`. They are
      different sentences about different documents, and the second is the one a fix for `#1119`
      could most easily swallow.
    */
    let event = decoded(&roster(vec![json!("not an object")], json!({})));
    let reasons: Vec<PluginUnreadableReason> = unreadable_of(&event)
        .into_iter()
        .map(|(_, _, reason)| reason)
        .collect();
    assert_eq!(reasons, [PluginUnreadableReason::Other]);

    let event = decoded(&roster(
        vec![json!({ "manifest": "not an object", "enabled": true })],
        json!({}),
    ));
    let reasons: Vec<PluginUnreadableReason> = unreadable_of(&event)
        .into_iter()
        .map(|(_, _, reason)| reason)
        .collect();
    assert_eq!(reasons, [PluginUnreadableReason::MalformedManifest]);
}

/// The cases an independent review of this fix found, each a way the first version relabelled a
/// genuinely broken document as one from the future. Mirrors `envelope.test.ts` case for case.
#[test]
fn never_lets_a_newer_member_excuse_a_broken_document() {
    let reasons = |manifest_value: Value| -> Vec<PluginUnreadableReason> {
        let event = decoded(&roster(
            vec![json!({ "manifest": manifest_value, "enabled": true })],
            json!({}),
        ));
        unreadable_of(&event)
            .into_iter()
            .map(|(_, _, reason)| reason)
            .collect()
    };
    let editor_with = |extra: Value| -> Value {
        let mut arm = editor("x", "frame/x.html");
        for (key, value) in extra.as_object().expect("an object") {
            arm[key] = value.clone();
        }
        arm
    };
    let malformed = [PluginUnreadableReason::MalformedManifest];

    // A wrong container type at an enum site: only a *string* is ever substituted.
    assert_eq!(
        reasons(manifest(
            "cadre.t",
            "T",
            json!([editor_with(json!({ "frame": ["webview2"] }))])
        )),
        malformed
    );
    let mut as_string = manifest("cadre.t", "T", json!([editor("x", "frame/x.html")]));
    as_string["permissions"] = json!("teleport");
    assert_eq!(reasons(as_string), malformed);
    let mut mixed = manifest("cadre.t", "T", json!([editor("x", "frame/x.html")]));
    mixed["permissions"] = json!([42, "teleport"]);
    assert_eq!(reasons(mixed), malformed);

    // A newer member does not mask an independent defect.
    let mut no_title = editor_with(json!({ "frame": "webview2" }));
    no_title.as_object_mut().expect("an object").remove("title");
    assert_eq!(
        reasons(manifest("cadre.t", "T", json!([no_title]))),
        malformed
    );
    let mut no_engines = manifest("cadre.t", "T", json!([editor("x", "frame/x.html")]));
    no_engines["permissions"] = json!(["teleport"]);
    no_engines
        .as_object_mut()
        .expect("an object")
        .remove("engines");
    assert_eq!(reasons(no_engines), malformed);

    // Only the fields an arm declares are consulted: `density` is a theme's.
    assert_eq!(
        reasons(manifest(
            "cadre.t",
            "T",
            json!([editor_with(json!({ "title": 42, "density": "airy" }))])
        )),
        malformed
    );
}

/// The fence on the Rust site table, which transcribes member lists the TypeScript reads off the
/// schemas: every closed enum the **emitted artifact** puts on each arm and on the manifest is in the
/// table, at the same path, with the **same members** -- and nothing else is.
#[test]
fn the_closed_enum_site_table_matches_the_artifact() {
    use std::collections::BTreeMap;
    let artifact: Value = serde_json::from_str(
        &std::fs::read_to_string(cadre_protocol::artifact_path(
            cadre_protocol::PERMISSIVE_ARTIFACT,
        ))
        .expect("the artifact"),
    )
    .expect("JSON");
    let defs = &artifact["$defs"];

    fn sites(
        defs: &Value,
        node: &Value,
        path: Vec<String>,
        out: &mut BTreeMap<String, Vec<String>>,
    ) {
        if let Some(reference) = node.get("$ref").and_then(Value::as_str) {
            let def = &defs[reference.rsplit('/').next().expect("a name")];
            if let Some(members) = def.get("enum").and_then(Value::as_array) {
                if def.get("x-open-enum").is_none() {
                    out.insert(
                        path.join("."),
                        members
                            .iter()
                            .filter_map(|m| m.as_str().map(str::to_owned))
                            .collect(),
                    );
                }
                return;
            }
            sites(defs, def, path, out);
            return;
        }
        if let Some(members) = node.get("enum").and_then(Value::as_array) {
            out.insert(
                path.join("."),
                members
                    .iter()
                    .filter_map(|m| m.as_str().map(str::to_owned))
                    .collect(),
            );
            return;
        }
        if node.get("type").and_then(Value::as_str) == Some("array") {
            let mut next = path;
            next.push("*".to_owned());
            sites(defs, &node["items"], next, out);
            return;
        }
        if let Some(properties) = node.get("properties").and_then(Value::as_object) {
            for (key, child) in properties {
                let mut next = path.clone();
                next.push(key.clone());
                sites(defs, child, next, out);
            }
        }
    }
    let listed = |table: &[(&[&str], &[&str], &str)]| -> BTreeMap<String, Vec<String>> {
        table
            .iter()
            .map(|(path, members, _)| {
                (
                    path.join("."),
                    members.iter().map(|m| (*m).to_owned()).collect(),
                )
            })
            .collect()
    };

    let (arms, manifest_sites) = cadre_transport::frame::closed_enum_sites_for_test();
    let kinds = [
        ("editor", "PluginContributionEditor"),
        ("widget", "PluginContributionWidget"),
        ("theme", "PluginContributionTheme"),
        ("service", "PluginContributionService"),
        ("panelSection", "PluginContributionPanelSection"),
        ("panelView", "PluginContributionPanelView"),
    ];
    assert_eq!(arms.len(), kinds.len());
    for (kind, def) in kinds {
        let mut expected = BTreeMap::new();
        sites(defs, &defs[def], Vec::new(), &mut expected);
        expected.remove("kind");
        let table = arms
            .iter()
            .find(|(name, _)| *name == kind)
            .expect("the kind")
            .1;
        assert_eq!(listed(table), expected, "{kind}");
    }
    let mut expected = BTreeMap::new();
    sites(defs, &defs["PluginManifest"], Vec::new(), &mut expected);
    expected.retain(|path, _| !path.starts_with("contributions"));
    assert_eq!(listed(manifest_sites), expected, "PluginManifest");
}

/// The second review round's cases, mirroring `envelope.test.ts`: the manifest level, and a kind
/// that names a prototype member (harmless in Rust's `match`, asserted so the two stay in step).
#[test]
fn labels_the_whole_manifest_by_what_actually_stopped_it() {
    let reasons = |manifest_value: Value| -> Vec<PluginUnreadableReason> {
        let event = decoded(&roster(
            vec![json!({ "manifest": manifest_value, "enabled": true })],
            json!({}),
        ));
        unreadable_of(&event)
            .into_iter()
            .map(|(_, _, reason)| reason)
            .collect()
    };
    let newer_arm = || {
        let mut arm = editor("e", "frame/e.html");
        arm["frame"] = json!("webview2");
        arm
    };

    for kind in ["constructor", "toString", "__proto__", "hasOwnProperty"] {
        let mut with_permission = manifest(
            "cadre.t",
            "T",
            json!([editor("e", "frame/e.html"), { "kind": kind }]),
        );
        with_permission["permissions"] = json!(["teleport"]);
        let _ = reasons(with_permission);
        assert_eq!(
            reasons(manifest(
                "cadre.t",
                "T",
                json!([editor("e", "frame/e.html"), { "kind": kind }])
            )),
            [PluginUnreadableReason::UnknownContribution],
            "{kind}"
        );
    }

    let mut no_engines = manifest("cadre.t", "T", json!([newer_arm()]));
    no_engines
        .as_object_mut()
        .expect("an object")
        .remove("engines");
    assert_eq!(
        reasons(no_engines),
        [PluginUnreadableReason::MalformedManifest]
    );
    let mut bad_permissions = manifest("cadre.t", "T", json!([newer_arm()]));
    bad_permissions["permissions"] = json!(42);
    assert_eq!(
        reasons(bad_permissions),
        [PluginUnreadableReason::MalformedManifest]
    );
    assert_eq!(
        reasons(manifest("cadre.t", "T", json!([newer_arm()]))),
        [PluginUnreadableReason::UnknownContribution]
    );

    let mut both_newer = manifest(
        "cadre.t",
        "T",
        json!([editor("e", "frame/e.html"), { "kind": "timeline", "id": "t", "title": "T" }]),
    );
    both_newer["permissions"] = json!(["teleport"]);
    assert_eq!(
        reasons(both_newer),
        [PluginUnreadableReason::UnknownContribution]
    );
}
