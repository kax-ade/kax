//! The one model row CADRE supplies itself: `default`, per vendor.
//!
//! CADRE keeps no model catalogue. Every real model comes from the vendor — its CLI's own list
//! (`cadre_adapter::models` reads claude's `initialize` reply and codex's `model/list`, at daemon
//! start and on every Refresh), the provider endpoint, or an id a person added. A shipped table went
//! stale with every vendor release, and a stale row is worse than none.
//!
//! `default` is not a model but "whatever the agent is configured for", the spawn that pins nothing,
//! so it is offered for every launchable vendor whether or not anything has answered
//! (`cadred::models::merge_default_rows`). The client mirrors this in `BUILTIN_MODELS`
//! (`packages/protocol/src/binding.ts`), and `tests/builtin_models_fresh.rs` keeps the two equal.

use crate::generated::{MachineModel, ModelSource, Vendor};

/// One row of [`BUILTIN_MODELS`]: everything but the vendor, which the table's key supplies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuiltinModel {
    /// What a picker puts in the draft's `model` — which is *usually*, but not always, what the
    /// spawn sends. [`DEFAULT_MODEL`]'s `"default"` is the exception and the reason this is not
    /// worded as "exactly what a spawn sends": the client drops the `model` key entirely for it.
    pub id: &'static str,
    /// What a picker shows.
    pub label: &'static str,
    /// Optional one-liner, for the rows where it earns its place.
    pub description: Option<&'static str>,
}

/// The row every vendor's floor leads with, and **CADRE's sentinel rather than a model id**.
///
/// A draft whose model is `default` sends **no `model` at all** — the client drops the key
/// (`packages/client/src/components/draft/draftSpawn.ts`) — so this row means *"let the agent use
/// whatever it is configured for"*: `~/.codex/config.toml`, Gemini's own default, claude's own first
/// `initialize` entry. That is the most common spawn there is, and it is the one thing a hardcoded
/// table must not take away. It is first for a second reason: it is spawnable however stale the rest
/// of the table has become, so the floor is never *worse* than the one-entry fallback it supersedes.
const DEFAULT_MODEL: BuiltinModel = BuiltinModel {
    id: "default",
    label: "Default",
    description: Some("Let the agent use whatever model it is configured for."),
};

/// The floor, per vendor.
///
/// Only the `default` row per vendor: CADRE keeps no model catalogue of its own. Every model comes
/// from the vendor's CLI (harvested at daemon start and on Refresh), the provider endpoint, or an id
/// a person added. Mirrors `BUILTIN_MODELS` in `packages/protocol/src/binding.ts`.
pub const BUILTIN_MODELS: &[(&str, &[BuiltinModel])] = &[
    ("claude", &[DEFAULT_MODEL]),
    ("codex", &[DEFAULT_MODEL]),
    ("gemini", &[DEFAULT_MODEL]),
];

/// One vendor's floor as advertisable models.
///
/// **`source` is [`ModelSource::Vendor`] and not a third variant**, which is the one judgement call
/// in this feature and is made in the compatibility direction. `ModelSource` is a closed enum on
/// both sides of a wire that three messages carry (`daemon.info.result`, `uplink.hello`,
/// `MachineInfo`) and that the Go relay decodes field by field. A `Builtin` variant would make a
/// newer daemon's advertisement unparseable to an older peer — and because `models` is nested
/// inside `daemon.info.result`, the casualty is the *whole message*, so the client concludes the
/// daemon is broken. That is strictly worse than the defect being fixed.
///
/// Overloading `Vendor` is honest on its own terms: `source` answers *who chose this id* — the
/// vendor's catalogue versus a human's `config.json` — and a builtin entry is a vendor id. What
/// differs is *how CADRE learned it*, which is a different axis and is exactly what
/// [`crate::generated::MachineModelHarvest`] carries.
#[must_use]
pub fn builtin_models(vendor: Vendor) -> Vec<MachineModel> {
    let name = crate::binding::vendor_wire_name(vendor);
    BUILTIN_MODELS
        .iter()
        .find(|(key, _)| *key == name)
        .map(|(_, rows)| {
            rows.iter()
                .map(|row| MachineModel {
                    vendor,
                    id: row.id.to_string(),
                    label: row.label.to_string(),
                    description: row.description.map(str::to_string),
                    source: ModelSource::Vendor,
                    // CADRE's own table: neither side of the vendor listed it.
                    origin: None,
                    efforts: None,
                    default_effort: None,
                    resolved_model: None,
                })
                .collect()
        })
        .unwrap_or_default()
}
