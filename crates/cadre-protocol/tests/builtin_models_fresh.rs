//! The freshness gate on `src/builtin_models.rs`.
//!
//! The built-in model floor is a **data table**, so the zod → JSON Schema → Rust pipeline that
//! keeps `generated.rs` honest cannot carry it: a schema describes shapes, not rows. The table is
//! authored in `packages/protocol/src/binding.ts` (the daemon merges it, the client renders it, and
//! three copies of a list that goes stale is worse than one), emitted verbatim as
//! `schema/generated/builtin-models.json`, and mirrored by hand in this crate.
//!
//! This test is the only thing standing between that mirror and drift. Without it, retiring a model
//! on one side would leave the two languages advertising different menus for the same machine —
//! silently, because nothing else in either suite reads both.
//!
//! The TypeScript half of the chain is `schema/generated.test.ts`, which byte-compares the artifact
//! against a fresh serialisation of the authored table. Both halves are needed: this one alone
//! would happily agree with a stale artifact.

use std::collections::BTreeMap;
use std::fs;

use cadre_protocol::builtin_models::{builtin_models, BUILTIN_MODELS};
use cadre_protocol::generated::{ModelSource, Vendor};
use cadre_protocol::{artifact_path, BUILTIN_MODELS_ARTIFACT};

/// One row as the artifact spells it. `description` is absent rather than null when unset, exactly
/// as the TypeScript spreads it, so a hand-written `Some("")` here would fail rather than pass.
#[derive(Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    id: String,
    label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Artifact {
    builtin_models: BTreeMap<String, Vec<Row>>,
}

fn committed() -> Artifact {
    let path = artifact_path(BUILTIN_MODELS_ARTIFACT);
    let text = fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "reading {}: {e}\nRun `pnpm --filter @cadre/protocol generate` to write it.",
            path.display()
        )
    });
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("parsing {}: {e}", path.display()))
}

#[test]
fn the_rust_table_is_the_committed_artifact() {
    let artifact = committed();
    // Every vendor in the artifact is a vendor this crate names, and vice versa — a vendor added to
    // one side only would otherwise pass on whichever half happened to be checked.
    let mut theirs: Vec<&String> = artifact.builtin_models.keys().collect();
    theirs.sort();
    let mut ours: Vec<String> = BUILTIN_MODELS
        .iter()
        .map(|(vendor, _)| (*vendor).to_string())
        .collect();
    ours.sort();
    assert_eq!(
        theirs.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        ours.iter().map(String::as_str).collect::<Vec<_>>(),
        "the vendors in builtin-models.json and in src/builtin_models.rs differ"
    );

    for (vendor_name, rows) in &artifact.builtin_models {
        let vendor = match vendor_name.as_str() {
            "claude" => Vendor::Claude,
            "codex" => Vendor::Codex,
            "gemini" => Vendor::Gemini,
            other => panic!("builtin-models.json names a vendor this test cannot map: {other}"),
        };
        let mine: Vec<Row> = builtin_models(vendor)
            .into_iter()
            .map(|model| {
                // The floor is `vendor`-sourced on purpose — a third `ModelSource` variant would
                // make a newer daemon's advertisement unparseable to an older client. Asserted
                // here rather than only in TypeScript because this is the copy the daemon sends.
                assert_eq!(
                    model.source,
                    ModelSource::Vendor,
                    "{vendor_name}/{}",
                    model.id
                );
                assert_eq!(model.vendor, vendor, "{vendor_name}/{}", model.id);
                Row {
                    id: model.id,
                    label: model.label,
                    description: model.description,
                }
            })
            .collect();
        assert_eq!(
            &mine, rows,
            "src/builtin_models.rs disagrees with builtin-models.json for {vendor_name}. Edit \
             packages/protocol/src/binding.ts, run `pnpm --filter @cadre/protocol generate`, then \
             mirror the change here."
        );
    }
}

#[test]
fn every_vendor_has_a_floor_and_leads_with_default() {
    // `default` is CADRE's sentinel for *sending no model at all*, not a vendor id, so every vendor
    // needs the row: without it a codex user cannot spawn without pinning a model. It is also the
    // one entry that stays spawnable however stale the rest of the table has become, which is what
    // makes the floor never worse than the one-entry fallback it supersedes.
    for vendor in [Vendor::Claude, Vendor::Codex, Vendor::Gemini] {
        let floor = builtin_models(vendor);
        assert!(!floor.is_empty(), "{vendor:?} has no floor");
        assert_eq!(
            floor[0].id, "default",
            "{vendor:?} does not lead with the default sentinel"
        );
    }
}

#[test]
fn no_id_repeats_within_a_vendor() {
    for vendor in [Vendor::Claude, Vendor::Codex, Vendor::Gemini] {
        let models = builtin_models(vendor);
        let mut ids: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        ids.sort_unstable();
        let count = ids.len();
        ids.dedup();
        assert_eq!(ids.len(), count, "{vendor:?} names an id twice");
    }
}

#[test]
fn every_entry_is_wire_safe() {
    // The floor is copied onto `daemon.info.answer` and `uplink.hello`; a row that failed the
    // bounds the harvest applies would be a message every client parses on connect.
    for vendor in [Vendor::Claude, Vendor::Codex, Vendor::Gemini] {
        for model in builtin_models(vendor) {
            assert!(!model.id.is_empty(), "{vendor:?} has an empty id");
            assert!(
                !model.label.is_empty(),
                "{vendor:?}/{} has an empty label",
                model.id
            );
            for value in [&model.id, &model.label] {
                assert!(
                    value.len() <= 512 && !value.chars().any(char::is_control),
                    "{vendor:?}/{} is not wire-safe",
                    model.id
                );
            }
        }
    }
}
