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
//! of the `initialize` reply CADRE already receives and codex's out of `model/list`.
//!
//! **A successful harvest retires this table for that vendor entirely** — not merely the ids it
//! happens to repeat. `cadred::models::merge_builtin_floor` skips any vendor whose last harvest
//! outcome is [`crate::generated::ModelHarvestOutcome::Ok`], because a vendor that has spoken has
//! said what its list *is*, omissions included. Suppressing only exact-id collisions was the first
//! version of that, and an independent review was right to call it a defect: it left every builtin
//! id the vendor had retired standing for as long as CADRE shipped the table, which is a second
//! unaccountable catalogue rather than a floor.
//!
//! Below `Ok`, the order is harvest, then the user's own `config.json` ids, then this — so a floor
//! entry only ever fills a gap nobody else claimed. That is what makes fixing the harvest additive.
//!
//! # How a stale entry degrades
//!
//! To **a wrong-but-overridable default, never to a crash or an empty picker**, which is the only
//! property this table has to keep. A retired id is one row whose selection produces the
//! vendor-side error the user would have got by typing it — measured on claude 2.1.218,
//! `set_model("no-such-model-xyz")` answers `{"subtype":"success"}` and only the turn fails
//! (recorded on `Session::set_model` in `cadre-claude-sdk`, deleted in #1182). Three escapes exist
//! already: one session of that vendor replaces the row with the harvested truth, the `models`
//! section of `~/.cadre/config.json` adds an id this table has never heard of, and every vendor's
//! `default` row is spawnable whatever else has been retired.
//!
//! # This table needs a review cadence, and that is a real cost
//!
//! Not a hypothetical one: **two of the eleven ids first written here were already dying**, and both
//! were caught by review rather than by anything automatic. `gpt-5.4` leaves Codex for
//! ChatGPT-signed-in users on 2026-08-31 — six days after it was added — and `gemini-3-pro` named a
//! model shut down on 2026-03-09 under a spelling (`gemini-3-pro-preview`) it never had. A retiring
//! id in the *floor* inverts the feature: this list is what is supposed to work when the harvest
//! cannot, so a user who picks a dead row was failed by the fallback itself.
//!
//! Nothing in this repo can detect that. These ids are opaque strings to every test here, and the
//! byte fences prove the three copies agree, not that any of them is true. **So the table has to be
//! read against the vendors' own model lists on a cadence** — at minimum whenever a vendor ships a
//! generation, which in 2026 has been roughly quarterly.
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
    /// What a picker puts in the draft's `model` — which is *usually*, but not always, what the
    /// spawn sends. [`DEFAULT_MODEL`]'s `"default"` is the exception and the reason this is not
    /// worded as "exactly what a spawn sends": the client drops the `model` key entirely for it.
    pub id: &'static str,
    /// What a picker shows.
    pub label: &'static str,
    /// Optional one-liner, for the rows where it earns its place.
    pub description: Option<&'static str>,
}

const fn model(id: &'static str, label: &'static str) -> BuiltinModel {
    BuiltinModel {
        id,
        label,
        description: None,
    }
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
            DEFAULT_MODEL,
            model("claude-opus-5-5", "Opus 5.5"),
            model("claude-sonnet-5", "Sonnet 5"),
            model("claude-fable-5-1", "Fable 5.1"),
            model("claude-sonnet-4-6", "Sonnet 4.6"),
            model("claude-haiku-4-5", "Haiku 4.5"),
        ],
    ),
    (
        "codex",
        &[
            DEFAULT_MODEL,
            model("gpt-5.6-sol", "GPT-5.6 Sol"),
            model("gpt-5.6-terra", "GPT-5.6 Terra"),
            model("gpt-5.6-luna", "GPT-5.6 Luna"),
            // A generation behind and kept deliberately: superseded by 5.6 but still selectable in
            // Codex, and on no announced retirement list. `gpt-5.4` was here and is **gone** — it
            // leaves Codex for ChatGPT-signed-in users on 2026-08-31, and OpenAI's own migration
            // points at `gpt-5.6-terra`, which is already above.
            model("gpt-5.5", "GPT-5.5"),
        ],
    ),
    (
        "gemini",
        &[
            DEFAULT_MODEL,
            // **Verified verbatim against Google's own model list**, because nothing else can
            // verify them: gemini can never be harvested, so a wrong id here is permanently wrong.
            // `gemini-3-pro` was here and was wrong twice over — the id Google published was
            // `gemini-3-pro-preview`, and that model was shut down on 2026-03-09. One stable id and
            // one preview id on purpose: `-preview` entries can be deprecated on two weeks' notice.
            model("gemini-3.7-flash", "Gemini 3.7 Flash"),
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
