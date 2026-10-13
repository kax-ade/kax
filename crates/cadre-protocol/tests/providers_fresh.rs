//! The parity gate on `src/providers.rs`.
//!
//! The built-in provider descriptors are a **data table** authored in
//! `packages/protocol/src/providers.ts`, emitted verbatim as `schema/generated/providers.json`, and
//! mirrored by hand in this crate. This test is what keeps the mirror honest: it serialises
//! [`descriptor`] for every vendor through the *generated* wire type and compares the result with the
//! committed bytes, so a label, driver id, capability or alias changed on one side only fails here.
//!
//! The TypeScript half of the chain is `schema/generated.test.ts`, which byte-compares the artifact
//! against a fresh serialisation of the authored table. Both halves are needed.

use std::fs;

use cadre_protocol::binding::{vendor_wire_name, VENDORS};
use cadre_protocol::generated::ProviderDescriptor;
use cadre_protocol::providers::descriptor;
use cadre_protocol::{artifact_path, PROVIDERS_ARTIFACT};
use serde_json::Value;

fn committed() -> Value {
    let path = artifact_path(PROVIDERS_ARTIFACT);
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
    let theirs = artifact["providers"]
        .as_array()
        .expect("providers.json holds a `providers` array");
    // Same vendors, same order: the artifact is emitted in `PROVIDER_IDS` order and `VENDORS` is
    // this crate's spelling of that order.
    let ids: Vec<&str> = theirs
        .iter()
        .map(|p| p["providerId"].as_str().expect("a providerId"))
        .collect();
    assert_eq!(
        ids,
        VENDORS.map(vendor_wire_name).to_vec(),
        "the providers in providers.json and in src/providers.rs differ"
    );
    for (vendor, their) in VENDORS.into_iter().zip(theirs) {
        let mine = serde_json::to_value(descriptor(vendor).to_wire()).expect("serialises");
        assert_eq!(
            &mine,
            their,
            "src/providers.rs disagrees with providers.json for {}",
            vendor_wire_name(vendor)
        );
    }
}

/// The artifact also has to *parse* as the generated wire type — the shape a daemon advertises on
/// `MachineProvider.descriptor` and a Rust client decodes.
#[test]
fn every_committed_descriptor_decodes_as_the_wire_type() {
    let artifact = committed();
    for entry in artifact["providers"].as_array().expect("an array") {
        let decoded: ProviderDescriptor =
            serde_json::from_value(entry.clone()).expect("a ProviderDescriptor");
        assert_eq!(serde_json::to_value(&decoded).expect("re-encodes"), *entry);
    }
}

/// A descriptor a newer daemon writes — an unknown driver kind, an unknown capability, an unknown
/// top-level key — still decodes: the field is additive, and must never cost an older peer its row.
#[test]
fn a_richer_descriptor_from_a_newer_peer_still_decodes() {
    let raw = serde_json::json!({
        "providerId": "acme.agent",
        "label": "Acme",
        "productName": "Acme Agent",
        "drivers": [{ "id": "acme-worker", "kind": "worker", "mode": "rpc", "enabled": true }],
        "capabilities": { "branching": true, "teleport": true },
        "icon": { "light": "icon.svg" }
    });
    let decoded: ProviderDescriptor = serde_json::from_value(raw).expect("tolerant");
    assert_eq!(decoded.provider_id, "acme.agent");
    assert_eq!(decoded.drivers[0].kind.as_str(), "worker");
    assert_eq!(decoded.capabilities.branching, Some(true));
}
