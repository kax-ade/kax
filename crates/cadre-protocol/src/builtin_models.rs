//! The models CADRE offers when nothing has been harvested — a **floor, not a catalogue**.
//!
//! # Why the list is local, and not served
//!
//! **CADRE runs with no relay at all**, and local-only is a first-class mode rather than a degraded
//! one. A server-sourced model list would therefore leave exactly the users who never sign in with
//! an empty picker, and a desktop app that cannot name a model offline is broken in its simplest
//! configuration. So the table ships in the binary.
//!
//! # Why it is a floor and not a replacement
//!
//! [`crate::generated::MachineModel`] already distinguishes what the vendor said from what a human
//! wrote, and the harvest stays the authority: `cadre_adapter::models` reads claude's real list out
//! of the `initialize` reply CADRE already receives and codex's out of `model/list`. Where a
//! harvested entry and a floor entry name the same id **the harvested one wins** — it carries the
//! vendor's own label and description and describes the binary actually installed. `cadred` applies
//! this table *last*, after the harvest and after the user's own `config.json` ids, so it can only
//! ever fill a gap. That ordering is what makes fixing the harvest an additive change.
//!
//! # How a stale entry degrades
//!
//! To **a wrong-but-overridable default, never to a crash or an empty picker**, which is the only
//! property this table has to keep. A retired id is one row whose selection produces the
//! vendor-side error the user would have got by typing it — measured on claude 2.1.218,
//! `set_model("no-such-model-xyz")` answers `{"subtype":"success"}` and only the turn fails
//! (`cadre_claude_sdk::Session::set_model` records it). Three escapes exist already: one session of
//! that vendor replaces the row with the harvested truth, the `models` section of
//! `~/.cadre/config.json` adds an id this table has never heard of, and claude's `default` row is
//! spawnable whatever else has been retired.
//!
//! # Why this file is hand-written when `generated.rs` is not
//!
//! Because a data table is not a schema, and the zod → JSON Schema → Rust pipeline carries shapes
//! rather than rows. The table is authored in `packages/protocol/src/binding.ts` and emitted as
//! `schema/generated/builtin-models.json`; `tests/builtin_models_fresh.rs` compares this file
//! against those bytes, so an edit here that is not also an edit there fails the build. Editing
//! only this file is therefore the one thing not to do — the change belongs in the TypeScript,
//! followed by `pnpm --filter @cadre/protocol generate` and a mirror here.

use crate::generated::{MachineModel, ModelSource, Vendor};

/// One row of [`BUILTIN_MODELS`]: everything but the vendor, which the table's key supplies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuiltinModel {
    /// Exactly what a spawn sends as its `model`.
    pub id: &'static str,
    /// What a picker shows.
    pub label: &'static str,
    /// Optional one-liner, for the rows where it earns its place.
    pub description: Option<&'static str>,
}

const fn model(id: &'static str, label: &'static str) -> BuiltinModel {
    BuiltinModel { id, label, description: None }
}

/// The floor, per vendor.
///
/// A slice of pairs rather than a map: the order within a vendor is meaningful — claude lists its
/// own models best-first and this table copies that convention — and a `HashMap` would make the
/// vendor order depend on iteration, which the advertisement path is careful to avoid elsewhere
/// (`AdapterRegistry::advertisement`).
///
/// # What is in it, and how sure
///
/// The claude ids are corroborated twice over (the reference implementation this seed came from and
/// the model catalogue bundled with this repo's tooling). Of the codex ids, `gpt-5.6-sol` and
/// `gpt-5.5` are independently corroborated in this tree; the other three are the reference
/// implementation's alone, recorded here rather than quietly presented as facts.
///
/// **Gemini is seeded even though no harvest can ever fill it**, and that is the case where the
/// floor matters most: `agent-client-protocol` 2.0.0 dropped `availableModels`, so serde discards
/// gemini's list before `cadre_acp` can read one entry. For gemini this is not a floor under a
/// harvest — it is the only list there will be until the SDK regains the field, which is also what
/// [`crate::generated::ModelHarvestOutcome::Unsupported`] exists to say on the wire.
pub const BUILTIN_MODELS: &[(&str, &[BuiltinModel])] = &[
    (
        "claude",
        &[
            // **The vendor's own sentinel, and deliberately first.** Claude's `initialize` reply
            // lists `value: "default"` as its first entry, so this is claude's convention rather
            // than ours, and it is the exact id the client already falls back to when a machine
            // advertises nothing. Keeping it means the floor is never *worse* than the fallback it
            // supersedes: even if every named id below has been retired, one row still starts a
            // session.
            BuiltinModel {
                id: "default",
                label: "Default (recommended)",
                description: Some("Whatever the installed Claude picks."),
            },
            model("claude-opus-4-8", "Opus 4.8"),
            model("claude-sonnet-5", "Sonnet 5"),
            model("claude-fable-5", "Fable 5"),
            model("claude-sonnet-4-6", "Sonnet 4.6"),
            model("claude-haiku-4-5", "Haiku 4.5"),
        ],
    ),
    // **No `default` row here, and that is a change rather than an omission.** Codex publishes no
    // such spelling — its `model/list` marks one entry `isDefault` instead — so the `default` the
    // client currently falls back to for codex is a guess. Replacing it with real ids is the point.
    (
        "codex",
        &[
            model("gpt-5.6-sol", "GPT-5.6 Sol"),
            model("gpt-5.6-terra", "GPT-5.6 Terra"),
            model("gpt-5.6-luna", "GPT-5.6 Luna"),
            model("gpt-5.5", "GPT-5.5"),
            model("gpt-5.4", "GPT-5.4"),
        ],
    ),
    (
        "gemini",
        &[
            model("gemini-3-pro", "Gemini 3 Pro"),
            model("gemini-3.1-pro-preview", "Gemini 3.1 Pro (preview)"),
        ],
    ),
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
                })
                .collect()
        })
        .unwrap_or_default()
}
