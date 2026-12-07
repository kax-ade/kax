//! The user-added half of the model advertisement, and the command that edits it.
//!
//! # Two sources, one list
//!
//! `cadre_adapter::models` harvests what the vendors themselves report. This module holds the other
//! half — the ids a human wrote into `config.json`'s `models` section — and the join is
//! [`ModelsStore::merge_into`], called at both advertisement sites so a machine describes itself the
//! same way locally and over a relay.
//!
//! # Why there is a command at all
//!
//! `config.json` is read **once, at daemon start** (`crate::paths::read_mirror_config`, called from
//! `crate::daemon::start_daemon`), so a GUI that wrote the file directly would need a daemon restart
//! to see its own change. And a machine reached only over a relay has no filesystem the editing
//! client can touch at all: the desktop app on machine A configuring machine B has exactly one
//! channel, which is a command. So [`answer`] is not a convenience over hand-editing the file — it
//! is the only route that works for the case this feature exists for.
//!
//! # Why nothing is cached
//!
//! Every ask re-reads the file. That is deliberate rather than lazy: it means a hand edit is picked
//! up without a restart, which is the defect the command exists to fix, and it would be strange to
//! fix it for one writer and not the other. The cost is a sub-kilobyte read on a path that already
//! walks `PATH` once per registered adapter (`AdapterRegistry::advertisement`), so the file read is
//! not the expensive part of anything it is on.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cadre_daemon::registry::AdapterAdvertisement;
use cadre_protocol::binding::vendor_wire_name;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, MachineModel, MachineModelsResult, ModelSource,
    SessionEvent, SessionEventEvent, Vendor,
};

use crate::host::VCS_SESSION_ID;

/// The most custom ids one vendor may contribute.
///
/// A bound for the reason `cadre_adapter::models::MAX_MODELS_PER_VENDOR` is one: this list is copied
/// onto every `daemon.info` answer and every `uplink.hello`. Applied on the way *out* rather than on
/// the way in, so a file a user has already written keeps parsing and merely stops being read past
/// the cap — refusing their file would be a worse answer than truncating a menu.
pub const MAX_CUSTOM_PER_VENDOR: usize = 32;

/// Reads and writes `config.json`'s `models` section.
#[derive(Debug)]
pub struct ModelsStore {
    state_dir: PathBuf,
}

impl ModelsStore {
    #[must_use]
    pub fn new(state_dir: impl Into<PathBuf>) -> Self {
        Self {
            state_dir: state_dir.into(),
        }
    }

    #[must_use]
    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    /// The user-added ids, as advertisable models.
    ///
    /// A vendor key the wire does not name is **skipped**, not guessed at: `config.json` is
    /// hand-editable, so `{"claud": [...]}` is a typo a user can see in a picker that does not list
    /// their model, and mapping it to something would hide the typo behind a spawn failure.
    ///
    /// `label` is **the stored name where there is one, and the id otherwise** — the same fallback
    /// `claude_models_from_initialize` makes, so no picker renders a blank row and a named custom
    /// entry reads exactly like a harvested one.
    #[must_use]
    pub fn custom(&self) -> Vec<MachineModel> {
        let config = crate::paths::read_models_config(&self.state_dir);
        let mut out = Vec::new();
        for (vendor_name, models) in &config.custom {
            let Some(vendor) = vendor_from_wire(vendor_name) else {
                continue;
            };
            for model in models.iter().take(MAX_CUSTOM_PER_VENDOR) {
                let id = model.id.trim();
                // Bounded and control-character-free, by the same rule and for the same reason the
                // vendor harvest applies: this file is hand-edited, so an id somebody pasted a
                // whole document into would otherwise be copied onto every `daemon.info` answer and
                // every `uplink.hello`. Dropped rather than truncated -- a truncated id is a
                // different model. (Raised by an independent review.)
                if id.is_empty() || !cadre_adapter::models::is_wire_safe(id) {
                    continue;
                }
                // The same rule one field along, with the softer consequence the harvest also
                // applies: an unusable *name* costs the name and the id becomes the label, because
                // a row is still selectable without a pretty one.
                let name =
                    model.name.as_deref().map(str::trim).filter(|name| {
                        !name.is_empty() && cadre_adapter::models::is_wire_safe(name)
                    });
                out.push(MachineModel {
                    vendor,
                    id: id.to_string(),
                    label: name.unwrap_or(id).to_string(),
                    description: None,
                    source: ModelSource::Custom,
                    origin: None,
                    efforts: None,
                    default_effort: None,
                    resolved_model: None,
                });
            }
        }
        out
    }

    /// Replace one vendor's custom models on disk, optionally only if the stored list has not moved.
    ///
    /// `expected` is the token a client was given beside the list it computed this replace from —
    /// see [`Self::versions`] and `MachineModelVersion`. `None` writes unconditionally, which is what
    /// an older client asks for and what every caller did before #370.
    ///
    /// # Errors
    ///
    /// Whatever [`crate::paths::set_custom_models`] reports — notably `InvalidData` for a
    /// `config.json` that does not parse, which is refused rather than overwritten, and the
    /// [`crate::paths::StaleModelList`] refusal when `expected` no longer describes the file.
    pub fn set(
        &self,
        vendor: Vendor,
        models: &[crate::paths::CustomModel],
        default: &crate::paths::DefaultModelWrite,
        expected: Option<&str>,
    ) -> std::io::Result<PathBuf> {
        crate::paths::set_custom_models(
            &self.state_dir,
            vendor_wire_name(vendor),
            models,
            default,
            expected,
        )
    }

    /// The token that describes this vendor's stored `models` section right now — **the ids and the
    /// default together**, for the reason [`crate::paths::custom_models_version`] gives.
    #[must_use]
    pub fn version(&self, vendor: Vendor) -> String {
        let name = vendor_wire_name(vendor);
        crate::paths::custom_models_version(
            &crate::paths::read_custom_models(&self.state_dir, name),
            crate::paths::read_default_model(&self.state_dir, name).as_deref(),
        )
    }

    /// The id this machine starts `vendor` with when a spawn names none, or `None` for the
    /// vendor's own default. See `MachineModelDefault`.
    #[must_use]
    pub fn default_model(&self, vendor: Vendor) -> Option<String> {
        crate::paths::read_default_model(&self.state_dir, vendor_wire_name(vendor))
    }

    /// Every vendor that has one, for the result frames.
    ///
    /// **Only the vendors that have one**, unlike [`Self::versions`], and the asymmetry is the
    /// contract: a version token is a fact about every vendor's section (the empty one included),
    /// while a default is a thing somebody set. A vendor absent from this array has no default
    /// here, which is exactly what `MachineModelDefaultsField` says absence means.
    #[must_use]
    pub fn defaults(&self) -> Vec<cadre_protocol::generated::MachineModelDefault> {
        [Vendor::Claude, Vendor::Codex, Vendor::Gemini]
            .into_iter()
            .filter_map(|vendor| {
                self.default_model(vendor).map(|model_id| {
                    cadre_protocol::generated::MachineModelDefault { vendor, model_id }
                })
            })
            .collect()
    }

    /// Make the `default` row of an advertisement say **what this machine will actually start**.
    ///
    /// The composer's only window onto this setting, and it has to exist: with a default configured,
    /// the vendor's own description of that row — claude's *"Use the default model (currently Opus
    /// 4.8 (1M context))"* — is no longer true, because a spawn that omits `model` now gets the
    /// machine's id instead. Leaving it would be a lie on the one row this feature is about.
    ///
    /// **Only `description`, and only when a default is set.** The id stays `default`, so nothing a
    /// client sends changes: the sentinel is still dropped from the wire and still never carries
    /// `[1m]`. With no default configured the vendor's own sentence stands, and under a failed
    /// harvest the built-in floor's weaker one does — neither is replaced by a guess.
    ///
    /// **Not translated, deliberately.** This is machine-reported data on `MachineModel.description`,
    /// the same field and the same rendering path as a vendor's own English label; the client's own
    /// chrome around it is translated. And it is worded as a statement about *configuration* rather
    /// than about validity, because no id is validated anywhere — see `MachineModelDefault`.
    pub fn describe_default(&self, advertisement: &mut AdapterAdvertisement) {
        for model in &mut advertisement.models {
            if model.id != crate::paths::DEFAULT_MODEL_SENTINEL {
                continue;
            }
            if let Some(id) = self.default_model(model.vendor) {
                model.description = Some(format!("This machine is set to start {id}."));
            }
        }
    }

    /// One token per vendor, for the result frames.
    ///
    /// **Every vendor, not only the configured ones.** A vendor with nothing stored still has a
    /// list — the empty one — and the very first id somebody adds is exactly the write most worth
    /// making conditional: two people who both find an empty list and both add their own id are the
    /// commonest way to reproduce #370.
    #[must_use]
    pub fn versions(&self) -> Vec<cadre_protocol::generated::MachineModelVersion> {
        [Vendor::Claude, Vendor::Codex, Vendor::Gemini]
            .into_iter()
            .map(|vendor| cadre_protocol::generated::MachineModelVersion {
                vendor,
                version: self.version(vendor),
            })
            .collect()
    }

    /// Add the custom ids to an advertisement the registry built from vendor harvests.
    ///
    /// Two rules, and each is a defect avoided:
    ///
    /// - **A custom id for a vendor this machine cannot launch is dropped.** `capabilities` is the
    ///   set of vendors with both an adapter and a resolvable executable, and the registry already
    ///   collects vendor-reported models only for those; a custom id that escaped that filter would
    ///   put a choice in a picker whose every use ends in the spawn failure `unavailable` exists to
    ///   pre-empt. A machine with an **empty** `capabilities` therefore advertises no models at all,
    ///   which is consistent: it can launch nothing.
    /// - **An id the vendor already reported is not added again.** The vendor's entry carries a label
    ///   and a description; a duplicate would be a second, worse row for the same model. So the
    ///   custom entry loses, and a user who lists an id the vendor also reports simply sees the
    ///   vendor's version of it.
    pub fn merge_into(&self, advertisement: &mut AdapterAdvertisement) {
        for model in self.custom() {
            if !advertisement.capabilities.contains(&model.vendor) {
                continue;
            }
            if advertisement
                .models
                .iter()
                .any(|seen| seen.vendor == model.vendor && seen.id == model.id)
            {
                continue;
            }
            advertisement.models.push(model);
        }
    }
}

/// Give every launchable vendor its `default` row, when nothing else has listed one.
///
/// `default` is not a model — it is "whatever the agent is configured for", the spawn that pins
/// nothing — so it is offered whether or not the vendor has answered: claude lists it itself, codex
/// and gemini never do. **It is the only row CADRE supplies**; every model comes from the vendor's
/// CLI, the provider endpoint, or an id a person added (see `cadre_protocol::builtin_models`).
///
/// **Only launchable vendors get one**, by the same rule [`ModelsStore::merge_into`] applies: a row
/// for a vendor with no executable produces exactly the spawn failure `unavailable` exists to
/// pre-empt.
pub fn merge_default_rows(advertisement: &mut AdapterAdvertisement) {
    for vendor in advertisement.capabilities.clone() {
        for model in cadre_protocol::builtin_models::builtin_models(vendor) {
            // The vendor's own row when it listed one (it carries the CLI's label and its
            // description of what `default` currently is), else CADRE's — and first either way, as
            // claude's own list puts it: the row that pins nothing leads the menu.
            let row = match advertisement
                .models
                .iter()
                .position(|seen| seen.vendor == model.vendor && seen.id == model.id)
            {
                Some(at) => advertisement.models.remove(at),
                None => model,
            };
            let at = advertisement
                .models
                .iter()
                .position(|seen| seen.vendor == row.vendor)
                .unwrap_or(advertisement.models.len());
            advertisement.models.insert(at, row);
        }
    }
}

/// The most models one endpoint may contribute to a vendor's list.
///
/// `cadre_adapter::models::MAX_MODELS_PER_VENDOR`, because this list lands in the very same catalog
/// the vendor harvest writes to and is copied onto every `daemon.info` answer and every
/// `uplink.hello` from there. `crate::discovery` has its own, smaller cap for its own reason — what
/// a *profile* can store — so this is a second fence on a second destination rather than a repeat.
const MAX_ENDPOINT_MODELS: usize = cadre_adapter::models::MAX_MODELS_PER_VENDOR;

/// The longest harvest `detail` this module will compose.
///
/// `cadre_adapter::models::MAX_MODEL_STRING_BYTES`, and the reason to truncate here rather than let
/// the catalog apply it is that the catalog **drops** an over-long detail entirely. A
/// `DiscoveryFailure` sentence is deliberately long (`Unauthorized`'s names the header and runs to
/// about 250 characters), so a composed one that also carries the CLI's can pass 512 — and the
/// reader would then get the outcome with no explanation at all, which is the state this whole field
/// exists to end.
const MAX_DETAIL_BYTES: usize = cadre_adapter::models::MAX_MODEL_STRING_BYTES;

/// Trim to [`MAX_DETAIL_BYTES`] on a character boundary, marking that something was cut.
///
/// The budget covers the ellipsis, which is three bytes in UTF-8 and not one: cutting to
/// `MAX_DETAIL_BYTES - 1` and appending it produced a 514-byte string that `is_wire_safe` then
/// dropped in full — the exact failure this function exists to prevent, two bytes over.
fn bounded_detail(text: String) -> String {
    if text.len() <= MAX_DETAIL_BYTES {
        return text;
    }
    const ELLIPSIS: &str = "…";
    let mut end = MAX_DETAIL_BYTES - ELLIPSIS.len();
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{ELLIPSIS}", &text[..end])
}

/// The model family an id names, as far as its spelling says.
///
/// An aggregating proxy answers `GET /v1/models` with **every** model it routes — Claude, GPT,
/// DeepSeek, Gemini, Kimi — on one endpoint that both engines are pointed at (#1373). Such a proxy
/// can also *translate*: the reporter's cliproxyapi runs a GPT id through Claude Code and a Claude id
/// through Codex, so the spelling is no verdict on whether an id works for an engine and nothing is
/// dropped by it. It only decides **which ids a cap keeps** ([`endpoint_order`], and the harvest's
/// ranked discovery) — and the client draws the menus in a section per vendor by the same rules (`packages/client/src/components/modelFamily.ts`, kept in step by the
/// shared table in `packages/protocol/fixtures/model-families.json`). The rules, deliberately only
/// for the families CADRE's own engines run:
///
/// - **Claude**: the id contains `claude` anywhere (`claude-opus-5`, `anthropic/claude-…`,
///   `us.anthropic.claude-…`), or its last `/` segment is a bare Claude alias — `opus`, `sonnet` or
///   `haiku`, alone or followed by a version (`sonnet-4.5`).
/// - **OpenAI**: the last segment starts `gpt`, `chatgpt` or `codex`, or is an `o`-series reasoning
///   id (`o3`, `o4-mini`) — `o` and digits, then nothing or a separator.
/// - **Gemini**: the id contains `gemini`.
///
/// Everything else is `None`: not "some other vendor", just *unrecognised*.
fn model_family(id: &str) -> Option<Vendor> {
    let id = id.to_ascii_lowercase();
    let last = id.rsplit('/').next().unwrap_or(&id);
    // Bedrock spells the vendor namespace with a dot rather than a slash
    // (`openai.gpt-oss-120b-1:0`). The namespace is stripped and the model part still classified,
    // so `openai/text-embedding-3-small` stays unrecognised rather than becoming a Codex model.
    let last = last.strip_prefix("openai.").unwrap_or(last);
    let starts_word = |word: &str| {
        last.strip_prefix(word).is_some_and(|rest| {
            rest.is_empty()
                || rest.starts_with(['-', '.', '_', ':', '@'])
                || rest.starts_with(|c: char| c.is_ascii_digit())
        })
    };
    if id.contains("claude") || ["opus", "sonnet", "haiku"].into_iter().any(starts_word) {
        return Some(Vendor::Claude);
    }
    let o_series = last.strip_prefix('o').is_some_and(|rest| {
        let digits = rest.trim_start_matches(|c: char| c.is_ascii_digit());
        digits.len() < rest.len()
            && (digits.is_empty() || digits.starts_with(['-', '.', '_', ':', '@']))
    });
    if o_series
        || ["gpt", "chatgpt", "codex"]
            .into_iter()
            .any(|p| last.starts_with(p))
    {
        return Some(Vendor::Codex);
    }
    if id.contains("gemini") {
        return Some(Vendor::Gemini);
    }
    None
}

/// Where an id sorts in `vendor`'s list: its own family first, then another engine's, then
/// whatever the spelling does not name ([`model_family`]).
fn family_rank(vendor: Vendor, id: &str) -> u8 {
    match model_family(id) {
        Some(family) if family == vendor => 0,
        Some(_) => 1,
        None => 2,
    }
}

/// **An endpoint's whole answer, `vendor`'s own models first** (#1373).
///
/// Nothing is dropped: an aggregating proxy that translates serves another vendor's ids to this
/// engine on purpose, and the owner's own proxy does exactly that, so a filter by spelling hid
/// models that worked. A person who does not want one hides it from the GUI instead, per machine
/// and engine. What the spelling still decides is **which ids a cap keeps** — a stable sort by
/// [`family_rank`] runs before [`MAX_ENDPOINT_MODELS`], so the cap drops the cross-vendor tail
/// rather than the engine's own models. (Discovery's own cap is ranked the same way; see
/// `harvest_endpoint_half`.) It is not the order a menu shows: the catalog sorts its advertisement
/// by id, and the client draws a section per vendor by its own copy of [`model_family`].
fn endpoint_order(
    vendor: Vendor,
    models: &[crate::discovery::DiscoveredModel],
) -> Vec<&crate::discovery::DiscoveredModel> {
    let mut ordered: Vec<&crate::discovery::DiscoveredModel> = models.iter().collect();
    ordered.sort_by_key(|model| family_rank(vendor, &model.id));
    ordered
}

/// What an endpoint's answer becomes in the machine's model list.
///
/// **Every id it serves**, up to the cap, own vendor's first — see [`endpoint_order`], and #1373 for
/// why nothing is filtered out.
///
/// **The `default` sentinel is prepended**, so a vendor whose only list is its endpoint's still
/// offers the spawn that pins nothing. It is the same row [`merge_default_rows`] adds, taken from
/// `builtin_models` so its label and description are spelled in exactly one place.
///
/// `source` is `Vendor` rather than a variant of its own. [`cadre_protocol::generated::ModelSource`]
/// is a closed enum on a wire the Go relay decodes field by field, so a third value would make a
/// newer daemon's whole advertisement unparseable to an older client — #406 refused that and so does
/// this. The endpoint *is* the vendor's side of the conversation, which is the honest reading anyway.
fn endpoint_models(vendor: Vendor, found: &crate::discovery::Discovered) -> Vec<MachineModel> {
    let mut out: Vec<MachineModel> = cadre_protocol::builtin_models::builtin_models(vendor)
        .into_iter()
        .filter(|model| model.id == crate::paths::DEFAULT_MODEL_SENTINEL)
        .collect();
    // The sentinel is skipped before the cap rather than counted against it.
    for model in endpoint_order(vendor, &found.models)
        .into_iter()
        .filter(|model| model.id != crate::paths::DEFAULT_MODEL_SENTINEL)
        .take(MAX_ENDPOINT_MODELS)
    {
        out.push(MachineModel {
            vendor,
            id: model.id.clone(),
            // The endpoint's own name where it gave one, and the id otherwise — the fallback
            // `claude_models_from_initialize` makes, so no picker ever renders a blank row.
            label: model.label.clone().unwrap_or_else(|| model.id.clone()),
            description: None,
            source: ModelSource::Vendor,
            // The provider endpoint answered `GET /v1/models`, not the local command line.
            origin: Some(cadre_protocol::generated::ModelOrigin::Endpoint),
            efforts: None,
            default_effort: None,
            resolved_model: None,
        });
    }
    out
}

/// The harvest note for an endpoint answer, and how many of its ids were listed.
///
/// It says how many of the listed ids do not name `vendor`'s own models, so a Claude list that
/// holds `gpt-5` reads as the proxy's catalogue rather than as a mix-up — and where a cap (this
/// module's or discovery's) cut the answer short, says that too.
fn endpoint_note(
    vendor: Vendor,
    found: &crate::discovery::Discovered,
    listed: &[MachineModel],
) -> (String, usize) {
    let not_sentinel = |id: &str| id != crate::paths::DEFAULT_MODEL_SENTINEL;
    // Less the prepended `default`, which the endpoint did not serve.
    let count = listed.iter().filter(|m| not_sentinel(&m.id)).count();
    let served = found.models.iter().filter(|m| not_sentinel(&m.id)).count();
    let others = listed
        .iter()
        .filter(|m| not_sentinel(&m.id) && family_rank(vendor, &m.id) > 0)
        .count();
    let mut note = format!("{count} from {}", found.endpoint);
    if others > 0 {
        note.push_str(&format!(
            " ({others} not named as {} models, listed after those that are)",
            vendor_wire_name(vendor)
        ));
    }
    // Against what the endpoint *named*, not only what discovery kept: discovery caps the answer
    // too, and a list it cut must say so. Less the sentinel, which is never listed as a model; it
    // ranks last, so it is only ever cut once the cap has cut something real anyway.
    let sentinel = usize::from(found.models.iter().any(|m| !not_sentinel(&m.id)));
    if count < served.max(found.reported.saturating_sub(sentinel)) {
        note.push_str(&format!(" (capped at {MAX_ENDPOINT_MODELS})"));
    }
    (note, count)
}

/// The catalog key prefix an endpoint's list is filed under: `endpoint:<redacted url>`.
const ENDPOINT_KEY_PREFIX: &str = "endpoint:";

/// Where the last list each vendor's endpoint gave is kept, so it survives a restart.
const ENDPOINT_MODELS_FILE: &str = "endpoint-models.json";

/// What the endpoint half of a harvest came to.
enum EndpointAnswer {
    Listed { note: String, count: usize },
    Failed { note: String },
}

/// One vendor's last endpoint answer, as written to [`ENDPOINT_MODELS_FILE`].
///
/// The **redacted** models URL is kept beside the ids, so a list is only ever read back for the
/// endpoint that gave it: a profile switched while the daemon was down must not have the old
/// gateway's ids offered as the new one's. Ids and labels only — never a token or a header.
#[derive(serde::Serialize, serde::Deserialize)]
struct PersistedEndpoint {
    endpoint: String,
    /// [`endpoint_fingerprint`] of the base URL and credential the list was fetched with, so two
    /// accounts on one gateway — which can be offered different models — never share a list.
    fingerprint: String,
    models: Vec<PersistedEndpointModel>,
}

/// A one-way digest of the endpoint *and* its credential, as a short hex string. Not the secret and
/// not reversible to it; what it allows is "is this still the same account", which the redacted URL
/// alone cannot answer.
fn endpoint_fingerprint(base_url: &str, token: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::new()
        .chain_update(base_url.trim().as_bytes())
        .chain_update([0u8])
        .chain_update(token.unwrap_or("").trim().as_bytes())
        .finalize();
    digest
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PersistedEndpointModel {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

fn read_persisted_endpoints(
    state_dir: &Path,
) -> std::collections::BTreeMap<String, PersistedEndpoint> {
    std::fs::read(state_dir.join(ENDPOINT_MODELS_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Remember `found` as `vendor`'s endpoint list. Best effort: a failed write costs the next boot's
/// fallback, never this refresh, so it is logged and not returned.
fn persist_endpoint(
    state_dir: &Path,
    vendor: Vendor,
    fingerprint: String,
    found: &crate::discovery::Discovered,
) {
    // One writer at a time: the file holds every vendor, so the start-up fetch for one and a
    // Refresh for another would otherwise each read it and lose the other's update.
    static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = WRITE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut all = read_persisted_endpoints(state_dir);
    all.insert(
        vendor_wire_name(vendor).to_string(),
        PersistedEndpoint {
            endpoint: found.endpoint.clone(),
            fingerprint,
            models: found
                .models
                .iter()
                .map(|model| PersistedEndpointModel {
                    id: model.id.clone(),
                    label: model.label.clone(),
                })
                .collect(),
        },
    );
    let path = state_dir.join(ENDPOINT_MODELS_FILE);
    let written = (|| -> std::io::Result<()> {
        std::fs::create_dir_all(state_dir)?;
        let json = serde_json::to_string_pretty(&all)
            .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
        // Renamed over the target, as `config.json` is, so a crash mid-write leaves the old list.
        let scratch = crate::paths::scratch_path(&path);
        std::fs::write(&scratch, format!("{json}\n"))?;
        std::fs::rename(&scratch, &path).inspect_err(|_| {
            let _ = std::fs::remove_file(&scratch);
        })
    })();
    if let Err(err) = written {
        eprintln!("[cadre] could not keep the endpoint's model list for the next start: {err}");
    }
}

/// **Put each vendor's last endpoint list back into the catalog**, before anything is fetched.
///
/// Run at daemon start, so a machine whose endpoint is down — or not yet reachable — still offers
/// the ids it last served, tagged as the endpoint's, until a fetch succeeds and replaces them. Only
/// for a vendor whose *current* provider points at the same endpoint the list came from.
pub fn restore_endpoint_models(
    providers: &crate::providers::ProvidersStore,
    catalog: &cadre_adapter::models::ModelCatalog,
) {
    for (name, persisted) in read_persisted_endpoints(providers.state_dir()) {
        let Some(vendor) = vendor_from_wire(&name) else {
            continue;
        };
        let Some((base_url, token)) = providers.harvest_endpoint(vendor) else {
            continue;
        };
        if endpoint_fingerprint(&base_url, token.as_deref()) != persisted.fingerprint {
            continue;
        }
        let found = crate::discovery::Discovered {
            endpoint: persisted.endpoint,
            reported: persisted.models.len(),
            models: persisted
                .models
                .into_iter()
                .filter(|model| cadre_adapter::models::is_wire_safe(&model.id))
                .map(|model| crate::discovery::DiscoveredModel {
                    id: model.id,
                    label: model.label,
                })
                .collect(),
        };
        catalog.replace_list(
            vendor,
            ENDPOINT_KEY_PREFIX,
            &format!("{ENDPOINT_KEY_PREFIX}{}", found.endpoint),
            endpoint_models(vendor, &found),
        );
    }
}

/// Ask `vendor`'s provider endpoint for its models and file the answer. `None` when no endpoint is
/// configured. A failure leaves whatever list is already filed — a restored one included.
async fn harvest_endpoint_half(
    providers: &crate::providers::ProvidersStore,
    transport: &(dyn cadre_archive::HttpTransport + Send + Sync),
    catalog: &cadre_adapter::models::ModelCatalog,
    vendor: Vendor,
) -> Option<EndpointAnswer> {
    let (base_url, token) = providers.harvest_endpoint(vendor)?;
    let fingerprint = endpoint_fingerprint(&base_url, token.as_deref());
    // Ranked so the discovery's own cap keeps this engine's models first (#1373), and the
    // `default` sentinel — CADRE's own row, not one of the endpoint's — last.
    let rank = |id: &str| {
        if id == crate::paths::DEFAULT_MODEL_SENTINEL {
            u8::MAX
        } else {
            family_rank(vendor, id)
        }
    };
    Some(
        match crate::discovery::discover_ranked(transport, &base_url, token.as_deref(), &rank).await
        {
            // The provider changed while this request was out (a profile switched during the fetch at
            // start): this answer is for an endpoint the machine no longer uses, so it files nothing and
            // cannot replace the list of the one it does.
            Ok(_)
                if providers
                    .harvest_endpoint(vendor)
                    .map(|(url, token)| endpoint_fingerprint(&url, token.as_deref()))
                    .as_deref()
                    != Some(fingerprint.as_str()) =>
            {
                EndpointAnswer::Failed {
                    note: "the provider changed while it was being asked".to_string(),
                }
            }
            Ok(found) => {
                let listed = endpoint_models(vendor, &found);
                let (note, count) = endpoint_note(vendor, &found, &listed);
                // Keyed by the **redacted** URL, so nothing that could carry a credential enters a map
                // whose keys are iterated for the advertisement. Replacing every other endpoint's list,
                // so a switched profile does not leave the old gateway's ids in the menu.
                if catalog.replace_list(
                    vendor,
                    ENDPOINT_KEY_PREFIX,
                    &format!("{ENDPOINT_KEY_PREFIX}{}", found.endpoint),
                    listed,
                ) {
                    persist_endpoint(providers.state_dir(), vendor, fingerprint, &found);
                    EndpointAnswer::Listed { note, count }
                } else {
                    EndpointAnswer::Failed { note }
                }
            }
            // The sentence is `DiscoveryFailure`'s, which never carries the token, the transport's own
            // error or a byte of the response body. `crate::discovery`'s header is the fence.
            Err((failure, endpoint)) => EndpointAnswer::Failed {
                note: failure.message(&endpoint),
            },
        },
    )
}

/// **Harvest one vendor's models from its provider endpoint *and* its CLI, and file one outcome.**
///
/// # Why the endpoint is asked at all
///
/// Because it is the only party that will actually refuse an id. Measured 2026-09-09 against this
/// development machine's `ANTHROPIC_BASE_URL`: the endpoint serves 39 ids, among them
/// `claude-fable-5-1` and `claude-opus-4-7`, while the CLI's handshake offers six short aliases. A
/// menu built from the CLI alone cannot name most of what the machine can actually run.
///
/// # Why the CLI is still asked
///
/// Because it is the only source of everything that is *not* an id: the `default` sentinel, the
/// `sonnet`/`opus` aliases, the `[1m]` long-context variants that
/// `packages/client/src/components/modelIdentity.ts` reads a context-window switch off, and the
/// vendor's display labels. It is also the only source at all for a CLI-OAuth user, who has no API
/// key for an endpoint to authenticate. So the two are **unioned**, which
/// `ModelCatalog::for_vendor` does for free by de-duplicating across keys.
///
/// # One outcome for two attempts
///
/// The half that matters is "does this machine now have a list", so the outcome is `Ok` when
/// **either** source produced one, and the losing half is named in the `detail` rather than
/// swallowed. Left to itself each half would file its own, and the last writer would become the
/// whole story — an endpoint that answered 39 ids followed by a `claude` that is not installed would
/// report `vendor-error` over a perfectly good list.
///
/// `cli` resolves to what the CLI harvest filed, or `None` when this machine has no adapter to ask.
/// It is awaited **after** the endpoint request, so a machine with a working endpoint has its list
/// before the slower of the two even starts.
pub async fn harvest_with_endpoint(
    providers: &crate::providers::ProvidersStore,
    transport: &(dyn cadre_archive::HttpTransport + Send + Sync),
    catalog: &cadre_adapter::models::ModelCatalog,
    vendor: Vendor,
    cli: impl std::future::Future<Output = Option<cadre_protocol::generated::ModelHarvestOutcome>>,
) {
    use cadre_protocol::generated::ModelHarvestOutcome;

    // **The endpoint first, and its outcome deliberately not filed yet.** `record_list` writes the
    // list and nothing else; the outcome is settled below, once both halves have reported.
    let (endpoint_note, endpoint_count) =
        match harvest_endpoint_half(providers, transport, catalog, vendor).await {
            Some(EndpointAnswer::Listed { note, count }) => (Some(note), Some(count)),
            Some(EndpointAnswer::Failed { note }) => (Some(note), None),
            None => (None, None),
        };

    let cli_outcome = cli.await;
    // Read back what the CLI filed rather than re-deriving it: its sentence is the useful half
    // ("claude did not answer control_request/initialize within 30s") and only it knows.
    let cli_detail = catalog
        .harvest_of(vendor)
        .and_then(|harvest| harvest.detail);

    let endpoint_ok = endpoint_count.is_some();
    let cli_ok = cli_outcome.as_ref() == Some(&ModelHarvestOutcome::Ok);
    if !endpoint_ok && endpoint_note.is_none() {
        // No endpoint configured, so there is nothing to reconcile and the CLI's own filing stands
        // exactly as it did before this function existed. The most common case on a machine signed
        // in through the vendor's own CLI login.
        return;
    }

    let detail = match (endpoint_ok, cli_ok) {
        // Both spoke. Say so plainly; the endpoint's count is the interesting number.
        (true, true) => endpoint_note.map(|note| format!("{note}, plus the local CLI's own list")),
        // The endpoint answered and the CLI did not. The list is good and the reader still gets to
        // know that half of it is missing — which is why the CLI's sentence is carried over.
        (true, false) => Some(match cli_detail {
            Some(why) => format!(
                "{}. The local CLI did not answer: {why}",
                endpoint_note.unwrap_or_default()
            ),
            None => endpoint_note.unwrap_or_default(),
        }),
        // The CLI answered and the endpoint did not. Still `Ok` — there is a list — with the
        // endpoint's refusal named, because "your gateway rejected this token" is the actionable
        // half and it would otherwise be invisible.
        (false, true) => endpoint_note.map(|note| format!("The endpoint was not read: {note}")),
        // Neither. Keep whatever the CLI concluded and add the endpoint's sentence to it.
        (false, false) => Some(match cli_detail {
            Some(why) => format!(
                "{why} The endpoint was not read either: {}",
                endpoint_note.unwrap_or_default()
            ),
            None => format!(
                "The endpoint was not read: {}",
                endpoint_note.unwrap_or_default()
            ),
        }),
    };
    let outcome = if endpoint_ok || cli_ok {
        ModelHarvestOutcome::Ok
    } else {
        // The CLI's own verdict where it has one — a timeout and an uninstalled binary are
        // different afternoons. `VendorError` where nothing ran at all, which is what an endpoint
        // that refused on a machine with no adapter for the vendor amounts to.
        cli_outcome.unwrap_or(ModelHarvestOutcome::VendorError)
    };
    catalog.record_outcome(vendor, outcome, detail.map(bounded_detail));
}

/// A vendor wire name back to its enum. `None` for anything the protocol does not name.
fn vendor_from_wire(name: &str) -> Option<Vendor> {
    [Vendor::Claude, Vendor::Codex, Vendor::Gemini]
        .into_iter()
        .find(|vendor| vendor_wire_name(*vendor) == name)
}

/// The answer to one `machine.models.*` command, or `None` when it is not one of them.
///
/// Returning the event rather than sending it is what lets the local `SessionHost` and the relay
/// `ForwarderHost` share this whole implementation: they have different reply channels
/// (`ReplyContext` and `Caller`) and identical semantics, and a second copy of the semantics is the
/// thing worth avoiding.
///
/// **A refused or failed write is answered, never dropped.** A refusal the caller cannot see is
/// indistinguishable from a daemon that does not know the command, and the client would sit on its
/// deadline — the exact silence that made `project.add` over a relay report itself as a timeout.
/// **What one `machine.models.write` is asking to store** — `models` when it carries one, `ids`
/// otherwise.
///
/// The two fields are the same list and a client sends both; see `MachineModelsWriteCmd.models` for
/// why there are two rather than a widened `ids`, and for what each combination means. This is the
/// one place that decides between them, so the write and the version check cannot read one command
/// differently.
///
/// **`models` wins where it is present**, and its `ids` counterpart is ignored rather than merged:
/// disagreeing lists are a client bug, and picking the richer one is the reading that loses nothing.
fn custom_models_from_command(
    cmd: &cadre_protocol::generated::MachineModelsWriteCmd,
) -> Vec<crate::paths::CustomModel> {
    match &cmd.models {
        Some(models) => models
            .iter()
            .map(|model| crate::paths::CustomModel {
                id: model.id.clone(),
                name: model.name.clone(),
            })
            .collect(),
        // What an older client sends, and what this command has always meant: ids with no names.
        // No name is invented for them — the label falls back to the id, as it did before the field.
        None => cmd
            .ids
            .iter()
            .map(|id| crate::paths::CustomModel {
                id: id.clone(),
                name: None,
            })
            .collect(),
    }
}

#[must_use]
pub fn answer(
    store: &ModelsStore,
    advertised: &dyn Fn() -> AdapterAdvertisement,
    may_write: bool,
    now: &dyn Fn() -> String,
    command: &ClientCommand,
) -> Option<DaemonEvent> {
    match command {
        ClientCommand::MachineModelsReadCmd(cmd) => {
            Some(result(store, advertised, cmd.request_id.clone()))
        }
        ClientCommand::MachineModelsWriteCmd(cmd) => {
            if !may_write {
                return Some(error(
                    "only the machine's owner can change which models it offers",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.set(
                cmd.vendor,
                &custom_models_from_command(cmd),
                // Absent keeps, `""` clears, anything else sets — the shape the command documents,
                // read in one place so the write and the version check cannot disagree about it.
                &crate::paths::DefaultModelWrite::from_command(cmd.default_model.as_deref()),
                cmd.expected_version.as_deref(),
            ) {
                // The state *after* the write, so a client never has to re-read to learn what it
                // now has, and two clients editing one machine converge on the daemon's answer
                // rather than on what each of them sent.
                Ok(_) => Some(result(store, advertised, cmd.request_id.clone())),
                // **Its own sentence, because it is the one failure the reader can act on.** Every
                // other error here is "the machine could not save this"; this one is "the machine
                // has something newer than what you were looking at", and the action is to look
                // again. Folding it into the generic message would tell somebody their edit failed
                // when what happened is that somebody else's succeeded.
                Err(err) if crate::paths::is_stale_model_list(&err) => Some(error(
                    "this machine's model list changed while you were editing it, so nothing was \
                     saved; the list on screen has been refreshed, so try again",
                    cmd.request_id.clone(),
                    now,
                )),
                Err(err) => Some(error(
                    &format!("this machine's models could not be saved: {err}"),
                    cmd.request_id.clone(),
                    now,
                )),
            }
        }
        _ => None,
    }
}

/// The reply, built from **one** reading of the advertisement.
///
/// `models` and `harvest` describe the same instant or they are worse than useless: a list read
/// before a harvest landed, beside an outcome read after it, would say "the last attempt succeeded"
/// over a list that predates the success. Taking the whole advertisement rather than two closures is
/// what makes that impossible to write.
///
/// **`harvest` is `Some` even when empty, and never `None`.** Absent means *this daemon does not
/// report harvest state* — a statement only an older build gets to make. A current daemon that has
/// attempted nothing says so with an empty list, which is a different and much more useful fact;
/// collapsing the two would put this daemon back in the bucket whose whole problem is that it cannot
/// speak.
/// **`modelVersions` describes the list it ships with**, which takes more than reading it second.
///
/// See [`consistent_reading`]. `advertised` arrives as a closure rather than as a value because that
/// function may have to call it again. (Raised by an independent review.)
fn result(
    store: &ModelsStore,
    advertised: &dyn Fn() -> AdapterAdvertisement,
    request_id: Option<String>,
) -> DaemonEvent {
    let (advertised, model_versions, model_defaults) = consistent_reading(store, advertised);
    DaemonEvent::MachineModelsResult(MachineModelsResult {
        r#type: MachineModelsResult::TYPE.to_string(),
        models: advertised.models,
        harvest: Some(advertised.harvest),
        model_versions: Some(model_versions),
        // `Some` even when empty, for the reason `harvest` is: absent means *this daemon is older
        // than the setting*, which is a claim only an older build gets to make. A current daemon
        // with nothing configured says so with an empty list.
        model_defaults: Some(model_defaults),
        request_id,
    })
}

/// How many times [`consistent_reading`] rebuilds before settling for the safe pairing.
///
/// Three, because each attempt costs an advertisement — a `PATH` walk per registered adapter — and a
/// file changing under three consecutive reads is a writer nothing here can outrun anyway.
const READING_ATTEMPTS: usize = 3;

/// An advertisement and the version tokens that **provably** describe the same `config.json`.
///
/// # The defect this exists for
///
/// The list and the tokens are two reads of one file, and a write landing between them ships a
/// client the *old* list beside the *new* token — which is a licence for that client to overwrite
/// the very edit the token exists to protect. #370 again, through a narrower window, and the window
/// is as wide as building an advertisement. (Raised by an independent review.)
///
/// # Why a re-read rather than a lock
///
/// Holding `config.json`'s write lock across the whole build was the first fix and it is weaker,
/// which the same review then pointed out: that mutex is **this process's**, and `config.json` is a
/// file a human edits in an editor. A lock nothing outside the daemon takes cannot exclude the
/// writer this file most expects.
///
/// So the token is sampled either side of the build instead. Equal samples mean the file did not
/// change while the list was being read, which is the property wanted, and it holds against a hand
/// edit exactly as it holds against another command. It costs two sub-kilobyte reads on a path that
/// already walks `PATH` once per adapter.
///
/// # What it settles for when a writer will not stop
///
/// The pairing that can only ever cause a **refusal**: the list, beside the token read *before* it.
/// A token older than its list makes the next conditional write fail the comparison and be refused,
/// which is the acceptable failure; a token newer than its list is the one that authorises a
/// silent overwrite, and it is never returned.
///
/// # Why the machine defaults come out of here too
///
/// The `default` row's description is composed *inside* `advertised()` (see
/// [`ModelsStore::describe_default`]), so a separate read of the defaults afterwards could report a
/// value the sentence beside it does not name. Reading them **before** the closing sample brackets
/// both in one window, so the tokens prove they describe one state of the file.
pub(crate) fn consistent_reading(
    store: &ModelsStore,
    advertised: &dyn Fn() -> AdapterAdvertisement,
) -> (
    AdapterAdvertisement,
    Vec<cadre_protocol::generated::MachineModelVersion>,
    Vec<cadre_protocol::generated::MachineModelDefault>,
) {
    let mut settled = None;
    for _ in 0..READING_ATTEMPTS {
        let before = store.versions();
        let built = advertised();
        let defaults = store.defaults();
        if store.versions() == before {
            return (built, before, defaults);
        }
        settled = Some((built, before, defaults));
    }
    settled.expect("READING_ATTEMPTS is not zero")
}

/// A failure on the out-of-band sentinel stream, carrying the correlation the command sent.
///
/// The same shape and the same sentinel session id `crate::projects` uses for a refused
/// `project.add`, deliberately: `session.event{kind: error}` is the only channel the protocol gives
/// an arbitrary failure, it needs a session id, and `"vcs"` is a sentinel clients already recognise
/// as "not a session you can attach to". A second sentinel for the same purpose would be a second
/// thing every client has to learn.
///
/// `requestId` is what stops one refusal settling somebody else's write: without it a client with
/// two edits outstanding could only give up on both.
/// [`error`] for a caller outside this module — the refusal `machine.models.refresh` answers with
/// when this daemon has no way to re-harvest. Exported rather than copied so both refusals are the
/// same shape on the wire, out-of-band seq included.
pub fn refusal(message: &str, request_id: Option<String>, now: &dyn Fn() -> String) -> DaemonEvent {
    error(message, request_id, now)
}

fn error(message: &str, request_id: Option<String>, now: &dyn Fn() -> String) -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        vendor_timestamp: None,
        r#type: SessionEvent::TYPE.to_string(),
        session_id: VCS_SESSION_ID.to_string(),
        // Out of band: this belongs to no session's numbered stream, so it must not consume a seq
        // any client is using to detect gaps.
        seq: cadre_daemon::manager::OUT_OF_BAND_SEQ,
        ts: now(),
        request_id,
        event: SessionEventEvent {
            kind: EventKind::Error,
            data: Some(serde_json::json!({ "message": message })),
        },
    })
}

/// What a `machine.models.read` should report — **the whole advertisement**, not just its models.
///
/// It used to be `Fn() -> Vec<MachineModel>`, and widening it is what lets `models` and `harvest`
/// come from one reading. Two closures would be two readings, and a reply that paired last minute's
/// list with this minute's outcome is exactly the kind of quiet disagreement this module's header
/// argues against elsewhere.
pub type AdvertisedModels = Arc<dyn Fn() -> AdapterAdvertisement + Send + Sync>;

/// Harvest one vendor's model list again, or every vendor's when given `None`.
///
/// A closure rather than the [`cadre_daemon::AdapterRegistry`] itself, matching
/// [`AdvertisedModels`]: the host is handed the *question it can ask*, not the machinery that
/// answers it, so nothing here has to know that a vendor may have several adapters sharing one
/// catalog. `daemon.rs` owns that, beside the registry.
///
/// Boxed and pinned because the trait method behind it is `async` and the host stores this behind a
/// `dyn`. It resolves when the harvest has been *filed*, so the caller can read the advertisement
/// straight afterwards and see the new answer rather than the one it replaced.
/// Name the program each vendor would be launched with, and its dated version where one is known.
///
/// A closure rather than the [`cadre_daemon::AdapterRegistry`] itself, matching
/// [`AdvertisedModels`] and for the same reason: the host is handed the question it can ask rather
/// than the machinery that answers it. `daemon.rs` owns the registry, beside the advertisement.
///
/// **Synchronous, and that is a constraint rather than a convenience** — see
/// `crate::providers::read_executables`, which explains why the version behind this is a memo
/// lookup and never a `--version` call.
pub type ProviderExecutables = Arc<dyn Fn() -> crate::providers::Executables + Send + Sync>;

pub type RefreshModels = Arc<
    dyn Fn(
            Option<cadre_protocol::generated::Vendor>,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        + Send
        + Sync,
>;

/// Answers the `machine.models.*` pair for one relay binding, and passes everything else through.
///
/// **A decorator on the binding host, exactly like [`crate::projects::RelayProjectHost`], and for
/// the reason `crate::daemon::binding_host` states in full**: `SessionManager::handle` ends its
/// `match` in `_ => {}`, so a command with no handler in the chain is answered with *nothing* rather
/// than refused. Configuring a remote machine's models would then look to the client exactly like a
/// daemon that had gone away.
///
/// It holds no state of its own beyond the store and the two injected closures, so the delegation
/// below is mechanical. It is written out rather than derived because there is nothing in this
/// workspace to derive it with, and a missing method here would be a silently unanswered command.
pub struct RelayModelsHost {
    inner: Arc<dyn cadre_forwarder::ForwarderHost>,
    store: Arc<ModelsStore>,
    advertised: AdvertisedModels,
    /// Answers `machine.name.*` when set, under this host's role rule. Optional because a chain
    /// built without one -- every test that does not exercise the setting -- must not have to
    /// invent a state directory and an uplink broadcast to say so.
    machine_name: Option<Arc<crate::machine_name::MachineNameStore>>,
    /// Names the program each vendor would be launched with, for this binding's Providers page.
    /// Optional and absent-means-omitted, exactly as on `DaemonHost` — see there.
    provider_executables: Option<ProviderExecutables>,
    /// Spends a turn per vendor for `machine.providers.probe` over this binding. Optional and
    /// absent-means-unanswered, exactly as on `DaemonHost` — a probe answered without having probed
    /// would report a verdict nothing reached.
    provider_probe: Option<crate::provider_probe::ProbeProviders>,
    /// Answers `machine.providerCli.plan` and `machine.providerCli.update`. Optional like
    /// `provider_probe`, and absent means both are unanswered. The same instance on every surface.
    provider_cli: Option<Arc<crate::provider_cli::ProviderCliUpdater>>,
    /// Prompt enhancement (#1001), the same instance the local socket holds.
    prompt_enhancer: Option<Arc<crate::prompt_enhance::PromptEnhancer>>,
    provider_accounts: Option<cadre_daemon::SessionManager>,
    role_for: crate::projects::ProjectRoleResolver,
    now: cadre_daemon_support::projects::Clock,
}

impl std::fmt::Debug for RelayModelsHost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RelayModelsHost").finish_non_exhaustive()
    }
}

impl RelayModelsHost {
    /// Wrap a host so its binding also answers `machine.models.read` and `machine.models.write`.
    ///
    /// `role_for` is `crate::projects::machine_role_resolver`, shared deliberately: "who may change
    /// this machine's configuration" has one answer, and a models host with a role rule of its own
    /// would be a second answer to keep in step with the first.
    #[must_use]
    pub fn new(
        inner: Arc<dyn cadre_forwarder::ForwarderHost>,
        store: Arc<ModelsStore>,
        advertised: AdvertisedModels,
        role_for: crate::projects::ProjectRoleResolver,
        now: cadre_daemon_support::projects::Clock,
    ) -> Self {
        Self {
            inner,
            store,
            advertised,
            machine_name: None,
            provider_executables: None,
            provider_probe: None,
            provider_cli: None,
            prompt_enhancer: None,
            provider_accounts: None,
            role_for,
            now,
        }
    }

    /// Also answer `machine.name.read` and `machine.name.write` over this binding.
    ///
    /// Separate from [`Self::new`] rather than a sixth argument, because every caller that does not
    /// carry a state directory -- the tests -- would otherwise have to build a store and a broadcast
    /// to pass a `None`.
    #[must_use]
    pub fn with_machine_name(mut self, store: Arc<crate::machine_name::MachineNameStore>) -> Self {
        self.machine_name = Some(store);
        self
    }

    /// Report which program each vendor would be launched with over this binding too.
    ///
    /// **The same closure the local socket is given**, deliberately: a machine that named one
    /// `claude` to the person at its keyboard and another to a relay client would be the defect the
    /// shared `advertised` closure exists to prevent, one field along.
    #[must_use]
    pub fn with_provider_executables(mut self, executables: ProviderExecutables) -> Self {
        self.provider_executables = Some(executables);
        self
    }

    /// Answer `machine.providers.probe` over this binding too, under this host's role rule.
    ///
    /// **The same closure the local socket is given**, for the reason `with_provider_executables`
    /// shares one: a machine that would verify a vendor for the person at its keyboard and refuse to
    /// for its owner over a relay would be two answers to one question. The *permit* still differs,
    /// and that is the point of passing it per call — the local socket is the person at the keyboard
    /// and passes `true`, while this passes the machine share role's answer, so a viewer with `read`
    /// cannot spend the owner's credential.
    #[must_use]
    pub fn with_provider_probe(mut self, probe: crate::provider_probe::ProbeProviders) -> Self {
        self.provider_probe = Some(probe);
        self
    }

    /// Private account controls use the same verified machine-owner role resolver.
    #[must_use]
    pub fn with_provider_accounts(mut self, manager: cadre_daemon::SessionManager) -> Self {
        self.provider_accounts = Some(manager);
        self
    }

    /// Answer the provider CLI update pair from this updater -- see [`crate::provider_cli`].
    #[must_use]
    pub fn with_provider_cli(
        mut self,
        updater: Arc<crate::provider_cli::ProviderCliUpdater>,
    ) -> Self {
        self.provider_cli = Some(updater);
        self
    }

    /// Answer prompt enhancement over this binding too, under this host's role rule: the settings
    /// are any role's to read and the owner's to write, and an enhancement -- which spends the
    /// owner's vendor credits -- needs the spawn-level role, owner or collaborator (#867).
    #[must_use]
    pub fn with_prompt_enhancer(
        mut self,
        enhancer: Arc<crate::prompt_enhance::PromptEnhancer>,
    ) -> Self {
        self.prompt_enhancer = Some(enhancer);
        self
    }
}

impl cadre_forwarder::ForwarderHost for RelayModelsHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
    }

    fn owns_session(&self, session_id: &str) -> bool {
        self.inner.owns_session(session_id)
    }

    fn subscribe_events(
        &self,
        handler: cadre_transport::EventHandler,
    ) -> cadre_transport::Subscription {
        self.inner.subscribe_events(handler)
    }

    fn handle<'a>(
        &'a self,
        command: ClientCommand,
        caller: &'a cadre_forwarder::Caller,
    ) -> futures::future::BoxFuture<'a, ()> {
        Box::pin(async move {
            // **A read needs any role and a write needs `owner`.** The asymmetry matches
            // `crate::projects`: the list is no more sensitive than the `capabilities` every
            // participant already receives on `uplink.hello`, while changing it changes what every
            // other viewer of this machine is offered.
            let role = (self.role_for)(caller);
            let may_write = role == Some(cadre_protocol::generated::Role::Owner);
            if crate::provider_account_controls::address(&command).is_some() {
                if let Some(manager) = &self.provider_accounts {
                    let state_dir = self.store.state_dir().to_path_buf();
                    let manager = manager.clone();
                    let now = Arc::clone(&self.now);
                    let caller = caller.clone();
                    tokio::spawn(async move {
                        if let Some(event) = crate::provider_account_controls::answer(
                            &state_dir, &manager, may_write, &*now, &command,
                        )
                        .await
                        {
                            caller.reply(event);
                        }
                    });
                    return;
                }
            }
            // Owner only, decided here in the daemon whatever the client shows: an update ends
            // processes on this machine, including ones CADRE did not start.
            if let Some(updater) = &self.provider_cli {
                match &command {
                    ClientCommand::MachineProviderCliPlanCmd(cmd) => {
                        caller.reply(updater.plan(cmd, may_write));
                        return;
                    }
                    ClientCommand::MachineProviderCliUpdateCmd(cmd) => {
                        let updater = Arc::clone(updater);
                        let cmd = cmd.clone();
                        let caller = caller.clone();
                        tokio::spawn(async move {
                            let sink = caller.clone();
                            let answer = updater
                                .update(&cmd, may_write, &move |event| sink.reply(event))
                                .await;
                            caller.reply(answer);
                        });
                        return;
                    }
                    _ => {}
                }
            }
            // The import page's folder check (#1382), **owner only**: "does this path exist" is a
            // question about the machine's disk that a share should not answer for any path a
            // participant cares to name. Refused out loud, never dropped.
            if let ClientCommand::ProjectVetFoldersCmd(cmd) = &command {
                if !may_write {
                    caller.reply(refusal(
                        "only the machine's owner can check its folders",
                        Some(cmd.request_id.clone()),
                        &*self.now,
                    ));
                    return;
                }
                let cmd = cmd.clone();
                let caller = caller.clone();
                tokio::spawn(async move {
                    if let Ok(event) =
                        tokio::task::spawn_blocking(move || crate::folder_vet::answer(&cmd)).await
                    {
                        caller.reply(event);
                    }
                });
                return;
            }
            // The environment check and its fixes (#1380), **owner only**: the check reads the
            // owner's vendor files and probes the owner's network, and a fix writes to those files.
            // `answer` refuses without the permit, out loud, so a non-owner is never left waiting.
            if crate::environment::handles(&command) {
                let executables = self
                    .provider_executables
                    .as_ref()
                    .map(|read| read())
                    .unwrap_or_default();
                let env = crate::environment::EnvironmentContext::host(
                    Some(self.store.state_dir()),
                    &(self.advertised)().models,
                    &executables,
                );
                let caller = caller.clone();
                let now = Arc::clone(&self.now);
                tokio::spawn(async move {
                    if let Some(event) =
                        crate::environment::answer(env, may_write, &*now, &command).await
                    {
                        caller.reply(event);
                    }
                });
                return;
            }
            if let ClientCommand::MachineCodexDaemonRestartCmd(cmd) = &command {
                let cmd = cmd.clone();
                let caller = caller.clone();
                let now = Arc::clone(&self.now);
                tokio::spawn(async move {
                    caller.reply(crate::codex_daemon::restart(&cmd, may_write, &*now).await);
                });
                return;
            }
            /*
              Prompt enhancement (#1001), ahead of the `role.is_some()` block on purpose: a caller
              with **no** role must be *refused* an enhancement, not handed to the inner host, which
              would leave it unanswered. The permit is the spawn rule -- owner or collaborator --
              because an enhancement starts a vendor turn on the owner's credits exactly as a spawn
              does; an observer may not. Enforced here, in the daemon, whatever the client shows.
            */
            if let Some(enhancer) = &self.prompt_enhancer {
                match &command {
                    ClientCommand::PromptEnhanceCmd(cmd) => {
                        let may_enhance = matches!(
                            role,
                            Some(
                                cadre_protocol::generated::Role::Owner
                                    | cadre_protocol::generated::Role::Collaborator
                            )
                        );
                        // Admitted synchronously, so a cancel queued behind it finds it; only the
                        // answer is spawned, for the probe's reason: a vendor turn must not stall
                        // this relay connection's other commands, the cancel among them.
                        let answer = enhancer.begin_with_native_account(
                            caller.connection_id(),
                            cmd,
                            may_enhance,
                            may_write,
                        );
                        let caller = caller.clone();
                        tokio::spawn(async move {
                            caller.reply(answer.await);
                        });
                        return;
                    }
                    // Scoped to this caller's connection id, so nobody cancels another's.
                    ClientCommand::PromptEnhanceCancelCmd(cmd) => {
                        enhancer.cancel(caller.connection_id(), cmd);
                        return;
                    }
                    ClientCommand::MachinePromptEnhancementReadCmd(_)
                    | ClientCommand::MachinePromptEnhancementWriteCmd(_) => {
                        // A caller with no role on this machine is answered with a refusal rather
                        // than left to its own deadline. (Raised by an independent review.)
                        if role.is_none() {
                            let request_id = match &command {
                                ClientCommand::MachinePromptEnhancementReadCmd(c) => {
                                    c.request_id.clone()
                                }
                                ClientCommand::MachinePromptEnhancementWriteCmd(c) => {
                                    c.request_id.clone()
                                }
                                _ => None,
                            };
                            caller.reply(refusal(
                                "this machine is not shared with you",
                                request_id,
                                &*self.now,
                            ));
                            return;
                        }
                        if let Some(event) =
                            enhancer.answer_settings(may_write, &*self.now, &command)
                        {
                            caller.reply(event);
                            return;
                        }
                    }
                    _ => {}
                }
            }
            // A caller with no role on this machine is refused out loud rather than left to its
            // deadline, as the prompt-enhancement settings are.
            if let (None, ClientCommand::MachineProviderProgressSummariesWriteCmd(cmd)) =
                (role, &command)
            {
                caller.reply(refusal(
                    "this machine is not shared with you",
                    cmd.request_id.clone(),
                    &*self.now,
                ));
                return;
            }
            if role.is_some() {
                let advertised = Arc::clone(&self.advertised);
                if let Some(event) = answer(
                    &self.store,
                    &move || advertised(),
                    may_write,
                    &*self.now,
                    &command,
                ) {
                    caller.reply(event);
                    return;
                }
                // The machine's own name, under the same role rule and in the same decorator, for
                // the reason the Providers pair is below: a host of its own would be a second copy
                // of this whole delegation.
                if let Some(store) = &self.machine_name {
                    if let Some(event) =
                        crate::machine_name::answer(store, may_write, &*self.now, &command)
                    {
                        caller.reply(event);
                        return;
                    }
                }
                // The Providers page's pair, answered by the same decorator under the same role
                // rule. A host of its own would be a second copy of this whole delegation and a
                // second answer to "who may change this machine's configuration".
                let advertised = Arc::clone(&self.advertised);
                let providers = crate::providers::ProvidersStore::new(self.store.state_dir());
                // Read here rather than inside `answer`, and synchronously — see
                // `crate::providers::read_executables`, and `DaemonHost`'s copy of this line.
                let read_executables = || {
                    self.provider_executables
                        .as_ref()
                        .map(|read| read())
                        .unwrap_or_default()
                };
                // The executable write, under the same role rule as every provider write: over a
                // relay the caller need not be the owner, and choosing which program this machine
                // launches is at least as much the owner's business as choosing its credential.
                let answered_executable = {
                    let advertised = Arc::clone(&advertised);
                    crate::executables::answer(
                        &providers,
                        may_write,
                        &*self.now,
                        &command,
                        &|request_id| {
                            crate::providers::result(
                                &providers,
                                &|| advertised(),
                                &read_executables(),
                                request_id,
                            )
                        },
                    )
                };
                // The progress-summaries switch (#1034), under the same rule, answered with the same
                // result.
                let answered_executable = answered_executable.or_else(|| {
                    let advertised = Arc::clone(&advertised);
                    crate::provider_settings::answer(
                        &providers,
                        may_write,
                        &*self.now,
                        &command,
                        &|request_id| {
                            crate::providers::result(
                                &providers,
                                &|| advertised(),
                                &read_executables(),
                                request_id,
                            )
                        },
                    )
                });
                if let Some(event) = answered_executable {
                    caller.reply(event);
                    return;
                }
                let executables = read_executables();
                if let Some(event) = crate::providers::answer(
                    &providers,
                    &move || advertised(),
                    &executables,
                    may_write,
                    &*self.now,
                    &command,
                ) {
                    caller.reply(event);
                    return;
                }
                /*
                  And the discovery command — **spawned, and the one command on this host that is.**

                  Everything else here is awaited because `ForwarderHost::handle`'s contract is that
                  one connection's commands stay in arrival order, and every other one is a
                  sub-kilobyte read of a local file. This one is a request to a **third party's
                  gateway** with a ten-second budget, so awaiting it would stall every unrelated
                  command on that relay connection — a session input, a `session.list`, a
                  filesystem read — behind somebody else's slow proxy. That is precisely the
                  "never block anything on it" rule this feature is built around, and an
                  independent review was right that awaiting here broke it.

                  Ordering is not a property this command needs: it changes nothing, and its answer
                  is correlated by `requestId` rather than by position. The `Caller` is cloned,
                  which its own documentation states answers **the same caller** — both halves
                  carry one `targetUserId`, so an owned copy cannot become a broadcast.
                */
                if matches!(command, ClientCommand::MachineProviderModelsDiscoverCmd(_)) {
                    let caller = caller.clone();
                    let now = Arc::clone(&self.now);
                    tokio::spawn(async move {
                        if let Some(event) = crate::providers::answer_discovery(
                            &providers,
                            crate::discovery::shared_transport(),
                            may_write,
                            &*now,
                            &command,
                        )
                        .await
                        {
                            caller.reply(event);
                        }
                    });
                    return;
                }
                /*
                  And the probe, spawned for the same reason **and a stronger one**: discovery waits
                  on somebody's gateway, and this waits on a vendor CLI's whole start-up plus a turn,
                  up to `PROBE_TIMEOUT` per vendor. Awaiting it here would stall every unrelated
                  command on this relay connection — a session input, a `session.list` — behind a
                  cold `claude` on this box.

                  `may_write` is the owner rule, and it is load-bearing here in a way it is not on
                  the local socket: over a relay the caller need not be the machine's owner, and
                  spending a turn spends the **owner's** credential. Same permit as a provider write,
                  same resolver.
                */
                if let Some(probe) = self
                    .provider_probe
                    .as_ref()
                    .filter(|_| matches!(command, ClientCommand::MachineProvidersProbeCmd(_)))
                {
                    let probe = Arc::clone(probe);
                    let caller = caller.clone();
                    tokio::spawn(async move {
                        if let Some(event) = probe(command, may_write).await {
                            caller.reply(event);
                        }
                    });
                    return;
                }
            }
            // Awaited rather than spawned, for the reason `RelayProjectHost` gives:
            // `ForwarderHost::handle` is async precisely so one connection's commands stay in
            // arrival order.
            self.inner.handle(command, caller).await;
        })
    }

    fn handles_binary(&self) -> bool {
        self.inner.handles_binary()
    }

    fn handle_binary<'a>(
        &'a self,
        frame: cadre_transport::BinaryFrameMessage,
        caller: &'a cadre_forwarder::Caller,
    ) -> futures::future::BoxFuture<'a, ()> {
        self.inner.handle_binary(frame, caller)
    }

    fn list_local_presence(&self) -> Vec<cadre_protocol::generated::Presence> {
        self.inner.list_local_presence()
    }

    fn advertisement(&self) -> AdapterAdvertisement {
        self.inner.advertisement()
    }

    /// Read from the file on every call rather than cached, which is what makes a hello sent after
    /// a hand edit of `config.json` carry the edited value. It is one small read per connect.
    ///
    /// Falls through when this host has no store, so a chain assembled without one is not silently
    /// asserting that the machine has no name.
    fn default_machine_name(&self) -> Option<String> {
        match &self.machine_name {
            Some(store) => store.read(),
            None => self.inner.default_machine_name(),
        }
    }

    fn emit_external_presence(&self, presence: cadre_protocol::generated::Presence) {
        self.inner.emit_external_presence(presence);
    }

    fn set_default_role(&self, user_id: &str, role: cadre_protocol::generated::ShareRole) {
        self.inner.set_default_role(user_id, role);
    }

    fn set_machine_owner(&self, user_id: &str) {
        self.inner.set_machine_owner(user_id);
    }

    fn revoke_default_role(&self, user_id: &str) {
        self.inner.revoke_default_role(user_id);
    }

    fn release_relay_viewer(&self, connection_id: &str, session_id: &str) {
        self.inner.release_relay_viewer(connection_id, session_id);
    }

    fn handle_session_fork(&self, event: cadre_protocol::generated::SessionForkEvent) {
        self.inner.handle_session_fork(event);
    }

    fn handle_session_rotate_key(&self, event: cadre_protocol::generated::SessionRotateKeyEvent) {
        self.inner.handle_session_rotate_key(event);
    }

    fn refresh_archive_relay_wraps(&self, rotate: bool) {
        self.inner.refresh_archive_relay_wraps(rotate);
    }

    fn rotate_archive_session_key(&self, session_id: &str) {
        self.inner.rotate_archive_session_key(session_id);
    }

    fn seed_mentions(&self, session_id: &str, pending: std::collections::BTreeMap<String, i64>) {
        self.inner.seed_mentions(session_id, pending);
    }

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

#[cfg(test)]
mod tests {
    /// The start-up read as `daemon.rs` runs it, for a machine with no CLI to ask: each vendor's
    /// endpoint half, through the same `harvest_with_endpoint` the Refresh button uses.
    async fn fetch_endpoint_models_at_start(
        providers: &crate::providers::ProvidersStore,
        transport: &(dyn cadre_archive::HttpTransport + Send + Sync),
        catalog: &cadre_adapter::models::ModelCatalog,
    ) {
        for vendor in [Vendor::Claude, Vendor::Codex, Vendor::Gemini] {
            harvest_with_endpoint(providers, transport, catalog, vendor, async { None }).await;
        }
    }

    use super::*;
    use cadre_protocol::generated::{MachineModelHarvest, ModelHarvestOutcome};

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("cadred-models-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    fn now() -> String {
        "2026-08-21T00:00:00.000Z".to_string()
    }

    fn advertisement(capabilities: Vec<Vendor>, models: Vec<MachineModel>) -> AdapterAdvertisement {
        AdapterAdvertisement {
            capabilities,
            adapters: Vec::new(),
            unavailable: Vec::new(),
            models,
            harvest: Vec::new(),
        }
    }

    fn vendor_model(vendor: Vendor, id: &str) -> MachineModel {
        MachineModel {
            vendor,
            id: id.to_string(),
            label: format!("{id} (vendor)"),
            description: None,
            source: ModelSource::Vendor,
            origin: None,
            efforts: None,
            default_effort: None,
            resolved_model: None,
        }
    }

    #[test]
    fn a_write_round_trips_through_the_file() {
        let dir = temp_dir("round-trip");
        let store = ModelsStore::new(&dir);
        assert!(store.custom().is_empty(), "nothing configured yet");
        store
            .set(
                Vendor::Claude,
                &["claude-opus-5[1m]".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let custom = store.custom();
        assert_eq!(custom.len(), 1);
        assert_eq!(custom[0].id, "claude-opus-5[1m]");
        assert_eq!(
            custom[0].label, "claude-opus-5[1m]",
            "a custom id is its own label"
        );
        assert_eq!(custom[0].source, ModelSource::Custom);
        assert_eq!(custom[0].vendor, Vendor::Claude);
    }

    /// **A stored name becomes the row's label**, which is what makes a hand-added model read like
    /// a harvested one instead of a bare slug beside "Sonnet 5".
    #[test]
    fn a_named_custom_model_is_labelled_by_its_name_and_still_spawned_by_its_id() {
        let dir = temp_dir("named-custom");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &[
                    crate::paths::CustomModel {
                        id: "claude-fable-5-1".into(),
                        name: Some("Fable 5.1".into()),
                    },
                    // Unnamed beside it: the id is still the label, exactly as before.
                    "glm-5.3".into(),
                ],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let custom = store.custom();
        assert_eq!(custom.len(), 2);
        assert_eq!(
            custom[0].id, "claude-fable-5-1",
            "the id is what a spawn sends"
        );
        assert_eq!(custom[0].label, "Fable 5.1");
        assert_eq!(custom[1].id, "glm-5.3");
        assert_eq!(
            custom[1].label, "glm-5.3",
            "an unnamed entry is its own label"
        );
    }

    /// **An unnamed entry is still written as a bare string.**
    ///
    /// Not cosmetic: it is what every `config.json` on disk already contains and what an older
    /// CADRE can read, so a user who never types a name never sees their file change shape the
    /// first time anything saves.
    #[test]
    fn an_unnamed_entry_keeps_the_string_form_on_disk_and_a_named_one_does_not() {
        let dir = temp_dir("custom-on-disk");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &[
                    "glm-5.3".into(),
                    crate::paths::CustomModel {
                        id: "claude-fable-5-1".into(),
                        name: Some("Fable 5.1".into()),
                    },
                ],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let raw = std::fs::read_to_string(dir.join("config.json")).expect("config.json");
        let document: serde_json::Value = serde_json::from_str(&raw).expect("json");
        let entries = document["models"]["custom"]["claude"]
            .as_array()
            .expect("an array");
        assert_eq!(entries[0], serde_json::json!("glm-5.3"));
        assert_eq!(
            entries[1],
            serde_json::json!({ "id": "claude-fable-5-1", "name": "Fable 5.1" })
        );
    }

    /// **A name identical to its own id is stored as no name**, so the round trip is exact.
    ///
    /// The read shape has one `label` field, so `{id: "glm-5.3", name: "glm-5.3"}` comes back
    /// indistinguishable from `"glm-5.3"` — and the client rebuilds its write list from that label,
    /// treating "label equals id" as unnamed. Keeping the redundant name would make the round trip
    /// lossy in exactly one direction: the next removal or default change would silently drop it,
    /// with nothing on screen changing. Nothing is lost by dropping it here, because a name
    /// identical to the id renders identically to no name. (Raised by an independent review.)
    #[test]
    fn a_name_that_is_just_the_id_is_not_stored_as_a_name() {
        let dir = temp_dir("redundant-name");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &[crate::paths::CustomModel {
                    id: "glm-5.3".into(),
                    name: Some("glm-5.3".into()),
                }],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        assert_eq!(
            crate::paths::read_custom_models(&dir, "claude"),
            vec![crate::paths::CustomModel {
                id: "glm-5.3".into(),
                name: None
            }],
        );
        // And on disk it is the string form, so nothing has been made to look named.
        let raw = std::fs::read_to_string(dir.join("config.json")).expect("config.json");
        let document: serde_json::Value = serde_json::from_str(&raw).expect("json");
        assert_eq!(
            document["models"]["custom"]["claude"][0],
            serde_json::json!("glm-5.3")
        );
        // The label a client renders is the id either way, which is why this costs nothing.
        assert_eq!(store.custom()[0].label, "glm-5.3");
    }

    /// **The version token covers the name**, or two people renaming one model in the same window
    /// is a lost update the compare-and-swap cannot see — exactly the case #370 exists for, one
    /// field along.
    #[test]
    fn renaming_a_model_moves_the_version_token() {
        let unnamed: Vec<crate::paths::CustomModel> = vec!["claude-fable-5-1".into()];
        let named = vec![crate::paths::CustomModel {
            id: "claude-fable-5-1".into(),
            name: Some("Fable 5.1".into()),
        }];
        let renamed = vec![crate::paths::CustomModel {
            id: "claude-fable-5-1".into(),
            name: Some("Fable".into()),
        }];
        assert_ne!(
            crate::paths::custom_models_version(&unnamed, None),
            crate::paths::custom_models_version(&named, None),
        );
        assert_ne!(
            crate::paths::custom_models_version(&named, None),
            crate::paths::custom_models_version(&renamed, None),
        );
    }

    /// **A client that sends only `ids` is stored exactly as it always was**, and one that sends
    /// `models` has that list win. Both directions of `MachineModelsWriteCmd.models`' compatibility.
    #[test]
    fn a_write_prefers_the_named_list_and_falls_back_to_the_bare_ids() {
        let with_names = cadre_protocol::generated::MachineModelsWriteCmd {
            r#type: cadre_protocol::generated::MachineModelsWriteCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            vendor: Vendor::Claude,
            ids: vec!["claude-fable-5-1".to_string()],
            models: Some(vec![cadre_protocol::generated::CustomModelInput {
                id: "claude-fable-5-1".to_string(),
                name: Some("Fable 5.1".to_string()),
            }]),
            default_model: None,
            expected_version: None,
            request_id: None,
        };
        assert_eq!(
            custom_models_from_command(&with_names),
            vec![crate::paths::CustomModel {
                id: "claude-fable-5-1".into(),
                name: Some("Fable 5.1".into()),
            }]
        );

        // What an older client sends. No name is invented for it.
        let ids_only = cadre_protocol::generated::MachineModelsWriteCmd {
            models: None,
            ..with_names
        };
        assert_eq!(
            custom_models_from_command(&ids_only),
            vec![crate::paths::CustomModel {
                id: "claude-fable-5-1".into(),
                name: None
            }]
        );
    }

    #[test]
    fn a_write_replaces_rather_than_appends_and_an_empty_list_clears() {
        // A whole-list replace is what makes a retried command over a relay safe: an add/remove pair
        // would append a second copy of the same id.
        let dir = temp_dir("replace");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["a".into(), "b".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        store
            .set(
                Vendor::Claude,
                &["b".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("replace");
        let ids: Vec<String> = store.custom().into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec!["b".to_string()]);
        store
            .set(
                Vendor::Claude,
                &[],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("clear");
        assert!(store.custom().is_empty());
        // Absence, not a written empty: `{"claude": []}` says nothing a reader could act on.
        let raw = std::fs::read_to_string(crate::paths::config_path(&dir)).expect("read");
        assert!(
            !raw.contains("claude"),
            "the key survived as a literal: {raw}"
        );
    }

    #[test]
    fn one_vendors_write_leaves_the_others_alone() {
        let dir = temp_dir("per-vendor");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["opus".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write claude");
        store
            .set(
                Vendor::Codex,
                &["sol".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write codex");
        store
            .set(
                Vendor::Claude,
                &["sonnet".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("replace claude");
        let mut pairs: Vec<(Vendor, String)> = store
            .custom()
            .into_iter()
            .map(|m| (m.vendor, m.id))
            .collect();
        pairs.sort_by(|a, b| a.1.cmp(&b.1));
        assert_eq!(
            pairs,
            vec![
                (Vendor::Codex, "sol".into()),
                (Vendor::Claude, "sonnet".into())
            ]
        );
    }

    #[test]
    fn a_write_refuses_an_unparseable_file_rather_than_overwriting_it() {
        // The reader ignores a broken file because a daemon must still boot. A write has the
        // opposite duty: overwriting would silently destroy whatever the user was trying to express.
        let dir = temp_dir("invalid");
        std::fs::write(crate::paths::config_path(&dir), "{ not json").expect("write");
        let store = ModelsStore::new(&dir);
        let err = store
            .set(
                Vendor::Claude,
                &["opus".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect_err("must refuse");
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(
            std::fs::read_to_string(crate::paths::config_path(&dir)).expect("read"),
            "{ not json"
        );
    }

    #[test]
    fn a_write_keeps_every_other_section_of_the_file() {
        let dir = temp_dir("preserve");
        std::fs::write(
            crate::paths::config_path(&dir),
            r#"{"mirror":{"enabled":false},"somethingElse":{"keep":true}}"#,
        )
        .expect("write");
        ModelsStore::new(&dir)
            .set(
                Vendor::Codex,
                &["sol".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("patch");
        assert_eq!(crate::paths::read_mirror_config(&dir).enabled, Some(false));
        let raw = std::fs::read_to_string(crate::paths::config_path(&dir)).expect("read");
        let value: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(
            value["somethingElse"]["keep"],
            serde_json::Value::Bool(true)
        );
    }

    #[test]
    fn an_unknown_vendor_key_is_skipped_rather_than_guessed_at() {
        // `config.json` is hand-editable, so a typo must show up as a model the picker does not
        // offer rather than as a spawn failure against a vendor the user did not name.
        let dir = temp_dir("typo");
        std::fs::write(
            crate::paths::config_path(&dir),
            r#"{"models":{"custom":{"claud":["opus"],"codex":["sol"]}}}"#,
        )
        .expect("write");
        let ids: Vec<String> = ModelsStore::new(&dir)
            .custom()
            .into_iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(ids, vec!["sol".to_string()]);
    }

    #[test]
    fn an_id_no_picker_could_use_is_skipped_rather_than_advertised() {
        // `config.json` is hand-edited, so an id somebody pasted a document into would otherwise be
        // copied onto every `daemon.info` answer and every `uplink.hello`. Dropped rather than
        // truncated: a truncated id is a different model. (Raised by an independent review.)
        let dir = temp_dir("unsafe-id");
        let huge = "x".repeat(cadre_adapter::models::MAX_MODEL_STRING_BYTES + 1);
        std::fs::write(
            crate::paths::config_path(&dir),
            serde_json::to_string(&serde_json::json!({
                "models": { "custom": { "claude": [huge, "with\nnewline", "fine"] } },
            }))
            .expect("json"),
        )
        .expect("write");
        let ids: Vec<String> = ModelsStore::new(&dir)
            .custom()
            .into_iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(ids, vec!["fine".to_string()]);
    }

    #[test]
    fn an_invalid_file_costs_the_custom_ids_and_nothing_else() {
        let dir = temp_dir("broken-read");
        std::fs::write(crate::paths::config_path(&dir), "{ not json").expect("write");
        assert!(ModelsStore::new(&dir).custom().is_empty());
    }

    #[test]
    fn a_custom_id_for_a_vendor_this_machine_cannot_launch_is_not_advertised() {
        // A picker offering it would produce exactly the spawn failure `unavailable` exists to
        // pre-empt.
        let dir = temp_dir("uninstalled");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Gemini,
                &["gemini-3-pro".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let mut ad = advertisement(vec![Vendor::Claude], Vec::new());
        store.merge_into(&mut ad);
        assert!(ad.models.is_empty(), "{:?}", ad.models);

        let mut ad = advertisement(vec![Vendor::Claude, Vendor::Gemini], Vec::new());
        store.merge_into(&mut ad);
        assert_eq!(ad.models.len(), 1);
    }

    #[test]
    fn a_custom_id_the_vendor_already_reported_does_not_appear_twice() {
        // The vendor's entry carries a label and a description; a duplicate would be a second,
        // worse row for the same model.
        let dir = temp_dir("duplicate");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["opus".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let mut ad = advertisement(
            vec![Vendor::Claude],
            vec![vendor_model(Vendor::Claude, "opus")],
        );
        store.merge_into(&mut ad);
        assert_eq!(ad.models.len(), 1);
        assert_eq!(ad.models[0].source, ModelSource::Vendor);
        assert_eq!(ad.models[0].label, "opus (vendor)");
    }

    #[test]
    fn the_same_id_under_two_vendors_is_two_models() {
        // De-duplication is per (vendor, id): nothing says two vendors cannot name a model the same
        // way, and collapsing them would drop one machine's real option.
        let dir = temp_dir("cross-vendor");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Codex,
                &["shared".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let mut ad = advertisement(
            vec![Vendor::Claude, Vendor::Codex],
            vec![vendor_model(Vendor::Claude, "shared")],
        );
        store.merge_into(&mut ad);
        assert_eq!(ad.models.len(), 2);
    }

    #[test]
    fn a_read_answers_with_the_advertised_list_and_echoes_the_request_id() {
        let dir = temp_dir("read-cmd");
        let store = ModelsStore::new(&dir);
        let advertised = || {
            advertisement(
                vec![Vendor::Claude],
                vec![vendor_model(Vendor::Claude, "opus")],
            )
        };
        let command =
            ClientCommand::MachineModelsReadCmd(cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                // Addressing, not a check: a daemon can only answer for itself, so it does not
                // compare this against its own id. See the schema.
                machine_id: "m-1".to_string(),
                request_id: Some("r-1".to_string()),
            });
        let answer = answer(&store, &advertised, true, &now, &command).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answer else {
            panic!("{answer:?}")
        };
        assert_eq!(result.request_id.as_deref(), Some("r-1"));
        assert_eq!(result.models.len(), 1);
    }

    fn write_command(ids: &[&str]) -> ClientCommand {
        conditional_write_command(ids, None)
    }

    fn conditional_write_command(ids: &[&str], expected: Option<&str>) -> ClientCommand {
        ClientCommand::MachineModelsWriteCmd(cadre_protocol::generated::MachineModelsWriteCmd {
            r#type: cadre_protocol::generated::MachineModelsWriteCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            vendor: Vendor::Claude,
            ids: ids.iter().map(|s| (*s).to_string()).collect(),
            models: None,
            default_model: None,
            expected_version: expected.map(str::to_string),
            request_id: Some("w-1".to_string()),
        })
    }

    /// **The defect #370 names: the second of two editors silently drops the first one's addition.**
    ///
    /// Both clients read the same list and the same token; A's write lands; B's replace was computed
    /// from what A has already superseded. Without the token B's write is accepted and A's id is
    /// gone, with nothing said to either of them. With it B is refused and A's edit survives, which
    /// is the whole trade: losing an edit silently is the failure, refusing one loudly is not.
    #[test]
    fn a_second_editor_working_from_a_stale_list_is_refused_rather_than_dropping_the_first_edit() {
        let dir = temp_dir("stale-write");
        let store = ModelsStore::new(&dir);
        // One read, two clients: they hold the same token because they saw the same list.
        let seen_by_both = store.version(Vendor::Claude);
        store
            .set(
                Vendor::Claude,
                &["a-opus".into()],
                &crate::paths::DefaultModelWrite::Keep,
                Some(&seen_by_both),
            )
            .expect("the first editor's write lands");

        let err = store
            .set(
                Vendor::Claude,
                &["b-sonnet".into()],
                &crate::paths::DefaultModelWrite::Keep,
                Some(&seen_by_both),
            )
            .expect_err("the second editor must be refused");
        assert!(crate::paths::is_stale_model_list(&err), "{err:?}");

        let ids: Vec<String> = store.custom().into_iter().map(|model| model.id).collect();
        assert_eq!(
            ids,
            vec!["a-opus".to_string()],
            "the first editor's addition was dropped"
        );
    }

    // ------------------------------------------------- the machine default (MachineModelDefault)

    /// The whole of the setting's storage contract, in the three states the command has.
    #[test]
    fn a_default_model_is_stored_kept_and_cleared() {
        use crate::paths::DefaultModelWrite::{Clear, Keep, Set};
        let dir = temp_dir("default-round-trip");
        let store = ModelsStore::new(&dir);
        assert_eq!(
            store.default_model(Vendor::Claude),
            None,
            "nothing configured yet"
        );

        store
            .set(Vendor::Claude, &[], &Set("claude-sonnet-5".into()), None)
            .expect("set");
        assert_eq!(
            store.default_model(Vendor::Claude),
            Some("claude-sonnet-5".to_string())
        );

        // **Absent keeps.** Every models write by a client older than the field sends exactly this,
        // so if it cleared, adding one custom id would silently discard somebody's default.
        store
            .set(Vendor::Claude, &["mine".into()], &Keep, None)
            .expect("keep");
        assert_eq!(
            store.default_model(Vendor::Claude),
            Some("claude-sonnet-5".to_string())
        );

        store
            .set(Vendor::Claude, &["mine".into()], &Clear, None)
            .expect("clear");
        assert_eq!(store.default_model(Vendor::Claude), None);
        // Absence rather than a written empty, the rule the id list follows.
        let raw = std::fs::read_to_string(crate::paths::config_path(&dir)).expect("read");
        assert!(
            !raw.contains("default"),
            "the key survived as a husk: {raw}"
        );
    }

    /// **`default` is CADRE's sentinel, not a model id**, so storing it would be a substitution that
    /// substitutes nothing. It is normalised to *no default*, which is the same statement.
    #[test]
    fn the_sentinel_is_never_stored_as_a_default() {
        let dir = temp_dir("default-sentinel");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &[],
                &crate::paths::DefaultModelWrite::Set("default".into()),
                None,
            )
            .expect("write");
        assert_eq!(store.default_model(Vendor::Claude), None);
        // And a hand-edited file that names it reads the same way, or the two sides of the version
        // check would disagree about one document and the setting would be unsaveable.
        std::fs::write(
            crate::paths::config_path(&dir),
            r#"{"models":{"default":{"claude":"default","codex":"  "}}}"#,
        )
        .expect("hand edit");
        assert_eq!(store.default_model(Vendor::Claude), None);
        assert_eq!(
            store.default_model(Vendor::Codex),
            None,
            "a blank is not a default either"
        );
    }

    /// One vendor's default is not another's, exactly as their id lists are not.
    #[test]
    fn one_vendors_default_leaves_the_others_alone() {
        use crate::paths::DefaultModelWrite::{Keep, Set};
        let dir = temp_dir("default-per-vendor");
        let store = ModelsStore::new(&dir);
        store
            .set(Vendor::Claude, &[], &Set("claude-sonnet-5".into()), None)
            .expect("claude");
        store
            .set(Vendor::Codex, &[], &Set("gpt-5.6-sol".into()), None)
            .expect("codex");
        store
            .set(Vendor::Claude, &["extra".into()], &Keep, None)
            .expect("claude again");
        assert_eq!(
            store.default_model(Vendor::Codex),
            Some("gpt-5.6-sol".to_string())
        );
        assert_eq!(
            store.defaults(),
            vec![
                cadre_protocol::generated::MachineModelDefault {
                    vendor: Vendor::Claude,
                    model_id: "claude-sonnet-5".to_string(),
                },
                cadre_protocol::generated::MachineModelDefault {
                    vendor: Vendor::Codex,
                    model_id: "gpt-5.6-sol".to_string(),
                },
            ],
            "only the vendors that have one, and gemini has none",
        );
    }

    /// **The default is inside the compare-and-swap, not beside it.**
    ///
    /// #370 and #419 were both the same lost update, and a third per-machine setting outside the
    /// mechanism would be the third. The token has to *move* when the default moves, or two people
    /// setting different defaults would not refuse each other at all.
    #[test]
    fn changing_the_default_moves_the_version_token() {
        use crate::paths::DefaultModelWrite::{Clear, Set};
        let dir = temp_dir("default-version");
        let store = ModelsStore::new(&dir);
        let empty = store.version(Vendor::Claude);
        store
            .set(Vendor::Claude, &[], &Set("claude-sonnet-5".into()), None)
            .expect("set");
        let with = store.version(Vendor::Claude);
        assert_ne!(with, empty, "setting a default did not move the token");
        store
            .set(Vendor::Claude, &[], &Set("claude-opus-4-8".into()), None)
            .expect("change");
        assert_ne!(
            store.version(Vendor::Claude),
            with,
            "changing it did not move the token"
        );
        store.set(Vendor::Claude, &[], &Clear, None).expect("clear");
        assert_eq!(
            store.version(Vendor::Claude),
            empty,
            "clearing did not restore the token"
        );
        assert_eq!(
            store.version(Vendor::Codex),
            empty,
            "one vendor's default moved another's token",
        );
    }

    /// A default cannot be confused with one more custom id, which a naive digest would allow.
    #[test]
    fn a_default_and_an_id_of_the_same_name_are_different_states() {
        assert_ne!(
            crate::paths::custom_models_version(&["a".into()], None),
            crate::paths::custom_models_version(&[], Some("a")),
        );
    }

    /// The #370 defect, reproduced on the default rather than on the list.
    #[test]
    fn a_second_editor_working_from_a_stale_default_is_refused() {
        use crate::paths::DefaultModelWrite::Set;
        let dir = temp_dir("default-stale");
        let store = ModelsStore::new(&dir);
        let seen_by_both = store.version(Vendor::Claude);
        store
            .set(
                Vendor::Claude,
                &[],
                &Set("claude-sonnet-5".into()),
                Some(&seen_by_both),
            )
            .expect("the first editor's write lands");
        let err = store
            .set(
                Vendor::Claude,
                &[],
                &Set("claude-opus-4-8".into()),
                Some(&seen_by_both),
            )
            .expect_err("the second editor must be refused");
        assert!(crate::paths::is_stale_model_list(&err), "{err:?}");
        assert_eq!(
            store.default_model(Vendor::Claude),
            Some("claude-sonnet-5".to_string()),
            "the first editor's default was overwritten",
        );
    }

    /// And the property the refusal must not cost: a frame delivered twice is not a conflict.
    #[test]
    fn a_retried_default_write_is_still_accepted_although_its_token_is_now_stale() {
        use crate::paths::DefaultModelWrite::Set;
        let dir = temp_dir("default-retry");
        let store = ModelsStore::new(&dir);
        let before = store.version(Vendor::Claude);
        store
            .set(
                Vendor::Claude,
                &[],
                &Set("claude-sonnet-5".into()),
                Some(&before),
            )
            .expect("first");
        store
            .set(
                Vendor::Claude,
                &[],
                &Set("claude-sonnet-5".into()),
                Some(&before),
            )
            .expect("a retried frame must not be refused");
        assert_eq!(
            store.default_model(Vendor::Claude),
            Some("claude-sonnet-5".to_string())
        );
    }

    /// **The one thing a composer can see.** With a default configured, the vendor's own sentence on
    /// the `default` row ("currently Opus 4.8") is false, so the machine replaces it — and the row's
    /// *id* is untouched, so the sentinel is still what a client holds and still what it drops.
    #[test]
    fn the_default_row_says_what_this_machine_will_start() {
        use crate::paths::DefaultModelWrite::Set;
        let dir = temp_dir("default-described");
        let store = ModelsStore::new(&dir);
        let vendor_default = MachineModel {
            vendor: Vendor::Claude,
            id: "default".to_string(),
            label: "Default (recommended)".to_string(),
            description: Some(
                "Use the default model (currently Opus 4.8 (1M context))".to_string(),
            ),
            source: ModelSource::Vendor,
            origin: None,
            efforts: None,
            default_effort: None,
            resolved_model: None,
        };

        // Nothing configured: the vendor's own sentence stands rather than being replaced by a guess.
        let mut untouched = advertisement(vec![Vendor::Claude], vec![vendor_default.clone()]);
        store.describe_default(&mut untouched);
        assert_eq!(
            untouched.models[0].description.as_deref(),
            Some("Use the default model (currently Opus 4.8 (1M context))"),
        );

        store
            .set(Vendor::Claude, &[], &Set("claude-sonnet-5".into()), None)
            .expect("set");
        let mut ad = advertisement(
            vec![Vendor::Claude, Vendor::Codex],
            vec![
                vendor_default,
                MachineModel {
                    vendor: Vendor::Codex,
                    id: "default".to_string(),
                    label: "Default".to_string(),
                    description: Some("codex's own".to_string()),
                    source: ModelSource::Vendor,
                    origin: None,
                    efforts: None,
                    default_effort: None,
                    resolved_model: None,
                },
            ],
        );
        store.describe_default(&mut ad);
        assert_eq!(
            ad.models[0].id, "default",
            "the sentinel was rewritten into a model id"
        );
        assert_eq!(
            ad.models[0].description.as_deref(),
            Some("This machine is set to start claude-sonnet-5."),
        );
        assert_eq!(
            ad.models[1].description.as_deref(),
            Some("codex's own"),
            "a vendor with no default here had its sentence replaced",
        );
    }

    /// The read half: a client cannot render the control without being told the current value.
    #[test]
    fn the_result_frame_carries_the_machine_defaults() {
        use crate::paths::DefaultModelWrite::Set;
        let dir = temp_dir("default-result");
        let store = ModelsStore::new(&dir);
        store
            .set(Vendor::Claude, &[], &Set("claude-sonnet-5".into()), None)
            .expect("set");
        let ad = advertisement(vec![Vendor::Claude], Vec::new());
        let event = result(&store, &move || ad.clone(), None);
        let DaemonEvent::MachineModelsResult(answered) = event else {
            panic!("wrong event")
        };
        assert_eq!(
            answered.model_defaults.as_deref(),
            Some(
                [cadre_protocol::generated::MachineModelDefault {
                    vendor: Vendor::Claude,
                    model_id: "claude-sonnet-5".to_string(),
                }]
                .as_slice()
            ),
        );
    }

    /// A `machine.models.write` carrying a default is answered with the state after it, so the page
    /// never has to re-read — and the command's own keep/clear/set reading is exercised end to end.
    #[test]
    fn a_write_command_sets_the_default_and_the_answer_carries_it() {
        let dir = temp_dir("default-command");
        let store = ModelsStore::new(&dir);
        let ad = advertisement(vec![Vendor::Claude], Vec::new());
        let event = answer(
            &store,
            &move || ad.clone(),
            true,
            &now,
            &default_write_command(Some("claude-sonnet-5")),
        )
        .expect("answered");
        let DaemonEvent::MachineModelsResult(written) = event else {
            panic!("refused")
        };
        assert_eq!(
            written.model_defaults.unwrap()[0].model_id,
            "claude-sonnet-5"
        );
        assert_eq!(
            store.default_model(Vendor::Claude),
            Some("claude-sonnet-5".to_string())
        );
    }

    /// **A viewer cannot set it.** The same permit every other write on this page passes, asserted
    /// here because the control that sends it is disabled client-side and a disabled control is not
    /// an authorization.
    #[test]
    fn a_reader_may_not_set_the_default() {
        let dir = temp_dir("default-readonly");
        let store = ModelsStore::new(&dir);
        let ad = advertisement(vec![Vendor::Claude], Vec::new());
        let event = answer(
            &store,
            &move || ad.clone(),
            false,
            &now,
            &default_write_command(Some("claude-sonnet-5")),
        )
        .expect("answered");
        assert!(
            matches!(event, DaemonEvent::SessionEvent(_)),
            "a viewer's write was accepted"
        );
        assert_eq!(store.default_model(Vendor::Claude), None);
    }

    /// A `machine.models.write` naming a default and nothing else.
    fn default_write_command(default_model: Option<&str>) -> ClientCommand {
        ClientCommand::MachineModelsWriteCmd(cadre_protocol::generated::MachineModelsWriteCmd {
            r#type: cadre_protocol::generated::MachineModelsWriteCmd::TYPE.to_string(),
            machine_id: "m-1".to_string(),
            vendor: Vendor::Claude,
            ids: Vec::new(),
            models: None,
            default_model: default_model.map(str::to_string),
            expected_version: None,
            request_id: Some("w-1".to_string()),
        })
    }

    /// **Idempotence across a relay retry, which the version token must not cost.**
    ///
    /// The retried frame carries the token that described the state *before* its own first delivery,
    /// so a naive compare-and-swap would refuse it — and report a conflict with nobody. It is
    /// accepted because the write it asks for changes nothing.
    #[test]
    fn a_retried_write_is_still_accepted_although_its_token_is_now_stale() {
        let dir = temp_dir("retry");
        let store = ModelsStore::new(&dir);
        let before = store.version(Vendor::Claude);
        store
            .set(
                Vendor::Claude,
                &["opus".into()],
                &crate::paths::DefaultModelWrite::Keep,
                Some(&before),
            )
            .expect("the first delivery");
        store
            .set(
                Vendor::Claude,
                &["opus".into()],
                &crate::paths::DefaultModelWrite::Keep,
                Some(&before),
            )
            .expect("a retried frame must not be refused");
        let ids: Vec<String> = store.custom().into_iter().map(|model| model.id).collect();
        assert_eq!(
            ids,
            vec!["opus".to_string()],
            "the retry appended a second copy"
        );
    }

    /// **A hand edit moves the token exactly as a CADRE write does.**
    ///
    /// The command has never been allowed to assume it wrote what it last read — `config.json` is a
    /// user's file and CADRE is not its only writer — so the check has to be against the bytes on
    /// disk rather than against anything remembered. An editor's addition is therefore protected by
    /// the same refusal a second client gets.
    #[test]
    fn an_id_added_by_hand_between_the_read_and_the_write_is_not_overwritten() {
        let dir = temp_dir("hand-edit");
        let store = ModelsStore::new(&dir);
        let read = store.version(Vendor::Claude);
        std::fs::write(
            crate::paths::config_path(&dir),
            r#"{"models":{"custom":{"claude":["typed-in-an-editor"]}}}"#,
        )
        .expect("a hand edit");

        let err = store
            .set(
                Vendor::Claude,
                &["from-the-gui".into()],
                &crate::paths::DefaultModelWrite::Keep,
                Some(&read),
            )
            .expect_err("must refuse");
        assert!(crate::paths::is_stale_model_list(&err), "{err:?}");
        let ids: Vec<String> = store.custom().into_iter().map(|model| model.id).collect();
        assert_eq!(ids, vec!["typed-in-an-editor".to_string()]);
    }

    /// A write carrying **no** token is unconditional — the shape an older client sends.
    ///
    /// A newer daemon must not refuse it: the token is how a client opts *in* to the check, and
    /// treating its absence as a conflict would break every client built before the field existed.
    #[test]
    fn a_write_with_no_token_still_replaces_whatever_is_there() {
        let dir = temp_dir("unconditional");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["first".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        store
            .set(
                Vendor::Claude,
                &["second".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("an older client's write");
        let ids: Vec<String> = store.custom().into_iter().map(|model| model.id).collect();
        assert_eq!(ids, vec!["second".to_string()]);
    }

    /// The token tracks the stored list, is per vendor, and does not move for a write that is a
    /// re-statement of what is already there.
    #[test]
    fn the_token_moves_with_the_stored_list_and_with_nothing_else() {
        let dir = temp_dir("token-shape");
        let store = ModelsStore::new(&dir);
        let empty = store.version(Vendor::Claude);
        assert!(
            !empty.is_empty(),
            "an empty list still needs a token to compare against"
        );
        // Per vendor: an empty claude and an empty codex are the same list, so the same token --
        // what must not happen is one vendor's write moving another vendor's token.
        assert_eq!(store.version(Vendor::Codex), empty);

        store
            .set(
                Vendor::Claude,
                &["opus".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let after = store.version(Vendor::Claude);
        assert_ne!(after, empty, "the token did not move with the list");
        assert_eq!(
            store.version(Vendor::Codex),
            empty,
            "one vendor's write moved another's token"
        );

        // Re-stating the same list changes nothing, including the token -- which is what lets a
        // client keep editing after a no-op write.
        store
            .set(
                Vendor::Claude,
                &["  opus  ".into()],
                &crate::paths::DefaultModelWrite::Keep,
                Some(&after),
            )
            .expect("a re-statement");
        assert_eq!(
            store.version(Vendor::Claude),
            after,
            "normalisation moved the token"
        );
    }

    /// A `models` section one bad entry deep must not make the setting permanently unsaveable.
    ///
    /// The typed reader (`read_models_config`) reports *every* vendor as empty when any part of the
    /// section fails to parse. If the token came from there and the check came from the document,
    /// the two would disagree and every write would be refused with no way for a user to get out of
    /// it. Both sides read the document, so they agree.
    #[test]
    fn a_neighbouring_entry_the_typed_reader_chokes_on_does_not_wedge_the_check() {
        let dir = temp_dir("mixed-types");
        std::fs::write(
            crate::paths::config_path(&dir),
            r#"{"models":{"custom":{"claude":["opus"],"codex":[7]}}}"#,
        )
        .expect("write");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["opus".into(), "sonnet".into()],
                &crate::paths::DefaultModelWrite::Keep,
                Some(&store.version(Vendor::Claude)),
            )
            .expect("a write against a file the typed reader cannot parse");
        let ids = crate::paths::read_custom_models(&dir, "claude");
        assert_eq!(ids, vec!["opus".into(), "sonnet".into()]);
    }

    #[test]
    fn a_write_is_answered_with_the_state_after_it() {
        let dir = temp_dir("write-cmd");
        let store = ModelsStore::new(&dir);
        // The advertised list is computed *after* the write, so this closure reads the store.
        let advertised = || {
            let mut ad = advertisement(vec![Vendor::Claude], Vec::new());
            ModelsStore::new(&dir).merge_into(&mut ad);
            ad
        };
        let answer =
            answer(&store, &advertised, true, &now, &write_command(&["opus"])).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answer else {
            panic!("{answer:?}")
        };
        assert_eq!(result.models.len(), 1, "the reply must show the write");
        assert_eq!(result.models[0].id, "opus");
    }

    #[test]
    fn a_refused_write_is_answered_rather_than_dropped_and_changes_nothing() {
        // A refusal the caller cannot see is indistinguishable from a daemon that does not know the
        // command, and the client would sit on its deadline.
        let dir = temp_dir("refused");
        let store = ModelsStore::new(&dir);
        let advertised = AdapterAdvertisement::default;
        let answer =
            answer(&store, &advertised, false, &now, &write_command(&["opus"])).expect("a refusal");
        let DaemonEvent::SessionEvent(event) = answer else {
            panic!("{answer:?}")
        };
        assert_eq!(event.session_id, VCS_SESSION_ID);
        assert_eq!(event.request_id.as_deref(), Some("w-1"));
        assert_eq!(event.event.kind, EventKind::Error);
        assert!(
            store.custom().is_empty(),
            "a refused write must not reach the disk"
        );
    }

    /// The command half of #370: a stale write is **refused and answered**, and changes nothing.
    ///
    /// Answered rather than dropped for the reason every refusal on this path is answered — a
    /// silence is indistinguishable from a daemon that does not know the command, and the client
    /// would sit on its deadline and then report a timeout, which is the one thing this was not.
    #[test]
    fn a_stale_write_is_refused_with_its_own_sentence_and_leaves_the_list_alone() {
        let dir = temp_dir("stale-cmd");
        let store = ModelsStore::new(&dir);
        let advertised = AdapterAdvertisement::default;
        let seen = store.version(Vendor::Claude);
        answer(
            &store,
            &advertised,
            true,
            &now,
            &conditional_write_command(&["a-opus"], Some(&seen)),
        )
        .expect("the first write is answered");

        let refusal = answer(
            &store,
            &advertised,
            true,
            &now,
            &conditional_write_command(&["b-sonnet"], Some(&seen)),
        )
        .expect("the second must be answered too");
        let DaemonEvent::SessionEvent(event) = refusal else {
            panic!("a stale write must not answer with a result: {refusal:?}")
        };
        assert_eq!(event.request_id.as_deref(), Some("w-1"));
        assert_eq!(event.event.kind, EventKind::Error);
        let message = event.event.data.expect("data")["message"]
            .as_str()
            .expect("a message")
            .to_string();
        assert!(
            message.contains("changed while you were editing it"),
            "{message}"
        );
        // Not the generic save failure: the reader's action is to look again, not to fix a file.
        assert!(!message.contains("could not be saved"), "{message}");

        let ids: Vec<String> = store.custom().into_iter().map(|model| model.id).collect();
        assert_eq!(ids, vec!["a-opus".to_string()]);
    }

    /// A result carries the token for the state it describes, on a **write** as well as on a read.
    ///
    /// Without this a client could make exactly one conditional edit per read: the second would echo
    /// the token of the pre-write list and be refused for a race it ran against itself.
    #[test]
    fn a_result_carries_the_token_for_the_state_it_describes() {
        let dir = temp_dir("result-token");
        let store = ModelsStore::new(&dir);
        let advertised = || advertisement(vec![Vendor::Claude], Vec::new());
        let read =
            ClientCommand::MachineModelsReadCmd(cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                request_id: None,
            });
        let answered = answer(&store, &advertised, true, &now, &read).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answered else {
            panic!("{answered:?}")
        };
        let versions = result
            .model_versions
            .expect("the token must reach the client");
        let token = |versions: &[cadre_protocol::generated::MachineModelVersion], vendor| {
            versions
                .iter()
                .find(|entry| entry.vendor == vendor)
                .expect("a row per vendor")
                .version
                .clone()
        };
        let before = token(&versions, Vendor::Claude);

        // That token authorises exactly one write, and the write's own answer authorises the next.
        let answered = answer(
            &store,
            &advertised,
            true,
            &now,
            &conditional_write_command(&["opus"], Some(&before)),
        )
        .expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answered else {
            panic!("{answered:?}")
        };
        let after = token(
            &result
                .model_versions
                .expect("the write answers with one too"),
            Vendor::Claude,
        );
        assert_ne!(
            after, before,
            "the write answered with the token of the state it replaced"
        );
        answer(
            &store,
            &advertised,
            true,
            &now,
            &conditional_write_command(&["opus", "sonnet"], Some(&after)),
        )
        .expect("an answer");
        let ids: Vec<String> = store.custom().into_iter().map(|model| model.id).collect();
        assert_eq!(ids, vec!["opus".to_string(), "sonnet".to_string()]);
    }

    /// **A result never pairs one reading of the list with another reading's token.**
    ///
    /// Raised by an independent review, and it is #370 through a narrower window: the advertisement
    /// and the token are two reads of `config.json`, so a write landing between them ships the *old*
    /// list beside the *new* token — and the client holding that pair is then authorised to
    /// overwrite the exact edit the token existed to protect. The window is as wide as building an
    /// advertisement, which walks `PATH` once per registered adapter.
    ///
    /// **No sleep and no timeout**: the interfering write is joined before the build it interferes
    /// with returns, so it has provably landed in the window. That is what makes the red
    /// deterministic — the earlier version spawned a writer and waited on a channel, which would
    /// have let an unfixed build pass on a slow scheduler or on a write that failed.
    #[test]
    fn a_result_never_pairs_one_reading_of_the_list_with_another_readings_token() {
        let dir = temp_dir("result-consistency");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["mine".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("the list being read");
        // The interference happens on the **first** build only. A second one is what the re-read
        // costs, and a closure that wrote every time would be a writer nothing could outrun — which
        // is a different test, and one whose only possible outcome is the degraded pairing.
        let interfered = std::sync::atomic::AtomicBool::new(false);

        let advertised = || {
            // The list, read from the file as it stands.
            let mut ad = advertisement(vec![Vendor::Claude], Vec::new());
            ModelsStore::new(&dir).merge_into(&mut ad);
            if !interfered.swap(true, std::sync::atomic::Ordering::SeqCst) {
                // …and now somebody else's write lands, in the window between this reading and the
                // token that will ship beside it. **Joined**, so the write has provably completed
                // before this returns: a writer that had merely been *spawned* would let an unfixed
                // build pass whenever the scheduler was slow, and a discarded `Result` would let it
                // pass whenever the write failed. (Both raised by an independent review.)
                let writing = dir.clone();
                std::thread::spawn(move || {
                    ModelsStore::new(&writing).set(
                        Vendor::Claude,
                        &["somebody-elses".into()],
                        &crate::paths::DefaultModelWrite::Keep,
                        None,
                    )
                })
                .join()
                .expect("the writer thread")
                .expect("the interfering write");
            }
            ad
        };

        let answered = answer(
            &store,
            &advertised,
            true,
            &now,
            &ClientCommand::MachineModelsReadCmd(cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                request_id: None,
            }),
        )
        .expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answered else {
            panic!("{answered:?}")
        };
        let listed: Vec<String> = result.models.iter().map(|model| model.id.clone()).collect();
        let token = result
            .model_versions
            .expect("a token")
            .into_iter()
            .find(|entry| entry.vendor == Vendor::Claude)
            .expect("claude")
            .version;

        // The token describes the list that shipped with it — asserted as agreement rather than as
        // a fixed value, because what is forbidden is the *pair* disagreeing.
        assert_eq!(
            token,
            crate::paths::custom_models_version(
                &listed
                    .iter()
                    .map(|id| crate::paths::CustomModel::from(id.clone()))
                    .collect::<Vec<_>>(),
                store.default_model(Vendor::Claude).as_deref(),
            ),
            "the token described a list this frame did not carry: {listed:?}"
        );
        // And the second reading is the one that shipped, so the answer is the current truth rather
        // than a snapshot the writer has already replaced.
        assert_eq!(listed, vec!["somebody-elses".to_string()]);
    }

    #[test]
    fn a_failed_write_reports_the_reason_rather_than_a_result() {
        let dir = temp_dir("failed");
        std::fs::write(crate::paths::config_path(&dir), "{ not json").expect("write");
        let store = ModelsStore::new(&dir);
        let advertised = AdapterAdvertisement::default;
        let answer =
            answer(&store, &advertised, true, &now, &write_command(&["opus"])).expect("a failure");
        let DaemonEvent::SessionEvent(event) = answer else {
            panic!("a failed write must not answer with a result: {answer:?}")
        };
        let message = event.event.data.expect("data")["message"]
            .as_str()
            .expect("a message")
            .to_string();
        assert!(message.contains("could not be saved"), "{message}");
    }

    /// **`default` is the only row CADRE adds**, for every launchable vendor, answered or not.
    ///
    /// CADRE keeps no model table: a vendor nothing has heard from yet offers `default` alone, and
    /// what the CLI reports is everything else. The table this replaced still said Opus 4.8 while the
    /// installed claude ran Opus 5.5.
    #[test]
    fn only_the_default_row_is_ever_added() {
        let mut ad = advertisement(vec![Vendor::Claude, Vendor::Codex], Vec::new());
        merge_default_rows(&mut ad);
        let ids: Vec<(Vendor, &str)> = ad
            .models
            .iter()
            .map(|m| (m.vendor, m.id.as_str()))
            .collect();
        assert_eq!(
            ids,
            vec![(Vendor::Claude, "default"), (Vendor::Codex, "default")]
        );
    }

    /// A vendor that has answered keeps exactly what it said, with `default` in front when it did
    /// not list one itself (codex never does).
    #[test]
    fn a_harvested_list_is_kept_whole_with_default_first() {
        let mut ad = advertisement(
            vec![Vendor::Claude, Vendor::Codex],
            vec![
                vendor_model(Vendor::Claude, "sonnet"),
                vendor_model(Vendor::Codex, "gpt-6.1-sol"),
            ],
        );
        ad.harvest.push(MachineModelHarvest {
            vendor: Vendor::Claude,
            outcome: ModelHarvestOutcome::Ok,
            detail: None,
        });
        merge_default_rows(&mut ad);
        let of = |vendor| -> Vec<&str> {
            ad.models
                .iter()
                .filter(|m| m.vendor == vendor)
                .map(|m| m.id.as_str())
                .collect()
        };
        assert_eq!(of(Vendor::Claude), vec!["default", "sonnet"]);
        assert_eq!(of(Vendor::Codex), vec!["default", "gpt-6.1-sol"]);
    }

    /// The vendor's own `default` row wins: it carries the CLI's label and its description of what
    /// `default` currently is, which CADRE's generic one does not know.
    #[test]
    fn the_vendors_own_default_row_is_never_shadowed() {
        let mut ad = advertisement(
            vec![Vendor::Claude],
            vec![
                vendor_model(Vendor::Claude, "sonnet"),
                vendor_model(Vendor::Claude, "default"),
            ],
        );
        merge_default_rows(&mut ad);
        let ids: Vec<&str> = ad.models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["default", "sonnet"],
            "default leads, and is not duplicated"
        );
        assert_eq!(
            ad.models[0].label, "default (vendor)",
            "CADRE's row shadowed the vendor's"
        );
    }

    /// A person's own ids stand beside it untouched.
    #[test]
    fn a_custom_id_is_kept_beside_the_default_row() {
        let dir = temp_dir("default-vs-custom");
        let store = ModelsStore::new(&dir);
        store
            .set(
                Vendor::Claude,
                &["claude-haiku-4-5".into()],
                &crate::paths::DefaultModelWrite::Keep,
                None,
            )
            .expect("write");
        let mut ad = advertisement(vec![Vendor::Claude], Vec::new());
        store.merge_into(&mut ad);
        merge_default_rows(&mut ad);
        let ids: Vec<(&str, ModelSource)> = ad
            .models
            .iter()
            .map(|m| (m.id.as_str(), m.source))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("default", ModelSource::Vendor),
                ("claude-haiku-4-5", ModelSource::Custom)
            ]
        );
    }

    #[test]
    fn no_default_row_for_a_vendor_this_machine_cannot_launch() {
        // Same rule the custom ids get, and for the same reason: a picker row whose every use ends
        // in the spawn failure `unavailable` exists to pre-empt is worse than no row.
        let mut ad = advertisement(Vec::new(), Vec::new());
        merge_default_rows(&mut ad);
        assert!(ad.models.is_empty(), "{:?}", ad.models);
    }

    #[test]
    fn a_read_carries_the_harvest_beside_the_list() {
        // Without this the reply is the same lie it always was: a short list with no way to tell a
        // machine that has not looked from one that looked and failed.
        let dir = temp_dir("read-harvest");
        let store = ModelsStore::new(&dir);
        let advertised = || {
            let mut ad = advertisement(vec![Vendor::Claude], Vec::new());
            ad.harvest.push(MachineModelHarvest {
                vendor: Vendor::Claude,
                outcome: ModelHarvestOutcome::TimedOut,
                detail: Some("no initialize inside 30s".to_string()),
            });
            ad
        };
        let command =
            ClientCommand::MachineModelsReadCmd(cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                request_id: Some("r-1".to_string()),
            });
        let answer = answer(&store, &advertised, true, &now, &command).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answer else {
            panic!("{answer:?}")
        };
        let harvest = result.harvest.expect("the harvest must reach the client");
        assert_eq!(harvest.len(), 1);
        assert_eq!(harvest[0].outcome, ModelHarvestOutcome::TimedOut);
        assert_eq!(
            harvest[0].detail.as_deref(),
            Some("no initialize inside 30s")
        );
    }

    #[test]
    fn a_machine_that_has_attempted_nothing_sends_an_empty_harvest_rather_than_omitting_it() {
        // Present-and-empty is the statement "I report harvest state, and nothing has been
        // attempted"; *absent* would mean "this daemon does not report harvest state at all", which
        // is a claim only an older build gets to make. Conflating them puts a current daemon back
        // in the bucket whose whole problem is that it cannot say anything.
        let dir = temp_dir("read-no-harvest");
        let store = ModelsStore::new(&dir);
        let advertised = || advertisement(vec![Vendor::Claude], Vec::new());
        let command =
            ClientCommand::MachineModelsReadCmd(cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                request_id: None,
            });
        let answer = answer(&store, &advertised, true, &now, &command).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answer else {
            panic!("{answer:?}")
        };
        assert_eq!(result.harvest, Some(Vec::new()));
    }

    #[test]
    fn any_other_command_is_not_this_modules_business() {
        let dir = temp_dir("passthrough");
        let store = ModelsStore::new(&dir);
        let advertised = AdapterAdvertisement::default;
        let command = ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
            r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
        });
        assert!(answer(&store, &advertised, true, &now, &command).is_none());
    }

    // ---------------------------------------------------------------------------------------
    // The endpoint half of a refresh — `harvest_with_endpoint`.
    // ---------------------------------------------------------------------------------------

    /// An `HttpTransport` that answers one scripted body and counts what it was asked.
    struct FakeEndpoint {
        body: String,
        status: u16,
        asked: std::sync::Mutex<Vec<String>>,
    }

    impl FakeEndpoint {
        fn serving(body: &str) -> Self {
            Self {
                body: body.to_string(),
                status: 200,
                asked: std::sync::Mutex::new(Vec::new()),
            }
        }

        fn refusing(status: u16) -> Self {
            Self {
                body: "{}".to_string(),
                status,
                asked: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait::async_trait]
    impl cadre_archive::HttpTransport for FakeEndpoint {
        async fn send(
            &self,
            request: cadre_archive::HttpRequest,
        ) -> Result<cadre_archive::HttpResponse, cadre_archive::ArchiveError> {
            self.asked.lock().expect("lock").push(request.url.clone());
            Ok(cadre_archive::HttpResponse {
                status: self.status,
                body: self.body.as_bytes().to_vec(),
            })
        }
    }

    /// The shape this machine's proxy really returns, trimmed. `claude-fable-5-1` is the id this
    /// whole route was built to make reachable — the CLI's handshake has never named it.
    const ENDPOINT_BODY: &str = r#"{"object":"list","data":[
        {"id":"claude-fable-5","display_name":"Fable 5"},
        {"id":"claude-fable-5-1"},
        {"id":"claude-opus-5"},
        {"id":"glm-5.3"}
    ]}"#;

    /// A store whose `providers.json` points claude at `url` with a token, and whose `$HOME` is
    /// **empty**.
    ///
    /// The empty home is not decoration. `harvest_endpoint`'s second rung reads
    /// `~/.claude/settings.json`, so a store built with the real one would fall through to the
    /// developer's own proxy — which is exactly what the first version of these tests did, and it
    /// reported this machine's `ANTHROPIC_BASE_URL` as the endpoint under test.
    fn store_with_profile(name: &str, url: &str) -> (crate::providers::ProvidersStore, PathBuf) {
        let dir = temp_dir(name);
        let home = temp_dir(&format!("{name}-home"));
        std::fs::write(
            crate::paths::providers_path(&dir),
            serde_json::json!({
                "providers": {
                    "claude": {
                        "mode": "profile",
                        "activeProfileId": "p1",
                        "profiles": [
                            { "id": "p1", "name": "Proxy", "baseUrl": url, "token": "sk-x" }
                        ],
                    }
                }
            })
            .to_string(),
        )
        .expect("providers.json");
        (
            crate::providers::ProvidersStore::with_home(&dir, &home),
            dir,
        )
    }

    fn endpoint_ids(catalog: &cadre_adapter::models::ModelCatalog) -> Vec<String> {
        let mut ids: Vec<String> = catalog
            .for_vendor(Vendor::Claude)
            .into_iter()
            .filter(|m| m.origin == Some(cadre_protocol::generated::ModelOrigin::Endpoint))
            .map(|m| m.id)
            .collect();
        ids.sort();
        ids
    }

    /// **An endpoint's list survives a restart, and a fetch at start refreshes it.** A boot whose
    /// fetch fails keeps the persisted list; a boot whose profile now points elsewhere does not.
    #[tokio::test]
    async fn an_endpoints_list_is_kept_across_a_restart_and_refetched_at_start() {
        let (providers, dir) = store_with_profile("endpoint-persist", "http://gw.example");

        // First boot: nothing persisted, the fetch at start succeeds and is written down.
        let first = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        restore_endpoint_models(&providers, &first);
        assert!(endpoint_ids(&first).is_empty());
        fetch_endpoint_models_at_start(&providers, &FakeEndpoint::serving(ENDPOINT_BODY), &first)
            .await;
        // Every id it serves, `glm-5.3` included: a proxy may translate it for Claude (#1373).
        let served = vec![
            "claude-fable-5",
            "claude-fable-5-1",
            "claude-opus-5",
            "glm-5.3",
        ];
        assert_eq!(endpoint_ids(&first), served);
        assert!(dir.join(ENDPOINT_MODELS_FILE).exists());

        // Second boot, endpoint down: the persisted list is restored and the failed fetch keeps it.
        let second = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        restore_endpoint_models(&providers, &second);
        assert_eq!(endpoint_ids(&second), served);
        fetch_endpoint_models_at_start(&providers, &FakeEndpoint::refusing(503), &second).await;
        assert_eq!(endpoint_ids(&second), served);
        let fable = second
            .for_vendor(Vendor::Claude)
            .into_iter()
            .find(|m| m.id == "claude-fable-5")
            .expect("restored");
        assert_eq!(
            fable.label, "Fable 5",
            "the endpoint's own name comes back too"
        );

        // The file holds ids and names, never the token.
        let written = std::fs::read_to_string(dir.join(ENDPOINT_MODELS_FILE)).expect("file");
        assert!(!written.contains("sk-x"), "{written}");

        // A different account on the same gateway: its models may differ, so nothing is restored.
        std::fs::write(
            crate::paths::providers_path(&dir),
            serde_json::json!({ "providers": { "claude": {
                "mode": "profile", "activeProfileId": "p1",
                "profiles": [{ "id": "p1", "name": "Proxy", "baseUrl": "http://gw.example", "token": "sk-other" }],
            } } })
            .to_string(),
        )
        .expect("providers.json");
        let other_account = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        restore_endpoint_models(&providers, &other_account);
        assert!(endpoint_ids(&other_account).is_empty());

        // Third boot, profile switched to another gateway: the old gateway's ids are not offered.
        let (moved, _moved_dir) =
            store_with_profile("endpoint-persist-moved", "http://other.example");
        std::fs::copy(
            dir.join(ENDPOINT_MODELS_FILE),
            moved.state_dir().join(ENDPOINT_MODELS_FILE),
        )
        .expect("copy");
        let third = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        restore_endpoint_models(&moved, &third);
        assert!(endpoint_ids(&third).is_empty());
    }

    /// An endpoint that answers after the profile was switched away from it files nothing: its ids
    /// are not the machine's endpoint's any more. Raised by an independent review.
    #[tokio::test]
    async fn an_answer_for_a_provider_switched_away_from_files_nothing() {
        struct SwitchesWhileAsked {
            providers_json: PathBuf,
        }
        #[async_trait::async_trait]
        impl cadre_archive::HttpTransport for SwitchesWhileAsked {
            async fn send(
                &self,
                _request: cadre_archive::HttpRequest,
            ) -> Result<cadre_archive::HttpResponse, cadre_archive::ArchiveError> {
                std::fs::write(
                    &self.providers_json,
                    serde_json::json!({ "providers": { "claude": {
                        "mode": "profile", "activeProfileId": "p2",
                        "profiles": [{ "id": "p2", "name": "Other", "baseUrl": "http://other.example", "token": "sk-y" }],
                    } } })
                    .to_string(),
                )
                .expect("switch");
                Ok(cadre_archive::HttpResponse {
                    status: 200,
                    body: ENDPOINT_BODY.as_bytes().to_vec(),
                })
            }
        }
        let (providers, dir) = store_with_profile("endpoint-switched", "http://gw.example");
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        let transport = SwitchesWhileAsked {
            providers_json: crate::paths::providers_path(&dir),
        };
        fetch_endpoint_models_at_start(&providers, &transport, &catalog).await;
        assert!(endpoint_ids(&catalog).is_empty());
        assert!(!dir.join(ENDPOINT_MODELS_FILE).exists());
    }

    /// A refresh against a new endpoint replaces the old endpoint's ids rather than adding to them.
    #[tokio::test]
    async fn a_new_endpoints_list_replaces_the_old_ones() {
        let (providers, _dir) = store_with_profile("endpoint-replace", "http://gw.example");
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        catalog.record_list(
            Vendor::Claude,
            "endpoint:http://old.example/v1/models",
            None,
            endpoint_models(
                Vendor::Claude,
                &crate::discovery::Discovered {
                    endpoint: "http://old.example/v1/models".to_string(),
                    models: vec![crate::discovery::DiscoveredModel {
                        id: "old-only".to_string(),
                        label: None,
                    }],
                    reported: 1,
                },
            ),
        );
        fetch_endpoint_models_at_start(&providers, &FakeEndpoint::serving(ENDPOINT_BODY), &catalog)
            .await;
        assert!(!endpoint_ids(&catalog).contains(&"old-only".to_string()));
    }

    /// **The id the whole feature exists for reaches the catalog.**
    ///
    /// `claude-fable-5-1` is served by the endpoint and named by no CLI handshake and no builtin
    /// table, so before this route it could not appear in a machine's list at all.
    #[tokio::test]
    async fn the_endpoints_ids_reach_the_catalog_with_the_default_sentinel_beside_them() {
        let (providers, _dir) = store_with_profile("endpoint-ok", "http://gw.example");
        let transport = FakeEndpoint::serving(ENDPOINT_BODY);
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);

        harvest_with_endpoint(&providers, &transport, &catalog, Vendor::Claude, async {
            None
        })
        .await;

        let ids: Vec<String> = catalog
            .for_vendor(Vendor::Claude)
            .into_iter()
            .map(|model| model.id)
            .collect();
        assert!(ids.contains(&"claude-fable-5-1".to_string()), "{ids:?}");
        // Every family: a proxy that translates serves `glm-5.3` to Claude on purpose, and
        // hiding an id is the person's choice, made in the GUI (#1373).
        assert!(
            ids.contains(&"glm-5.3".to_string()),
            "every id the endpoint serves, unfiltered: {ids:?}"
        );
        // **The sentinel survives.** A successful harvest makes `merge_default_rows` skip the
        // floor, and the floor is where `default` comes from — so without this row an endpoint
        // harvest would take away the ability to spawn without pinning a model.
        assert!(
            ids.contains(&"default".to_string()),
            "the default sentinel was lost: {ids:?}"
        );
        // The endpoint's own display name is carried where it gave one.
        let named = catalog
            .for_vendor(Vendor::Claude)
            .into_iter()
            .find(|model| model.id == "claude-fable-5")
            .expect("claude-fable-5");
        assert_eq!(named.label, "Fable 5");
        // And the id is the label where it gave none, so no picker renders a blank row.
        let unnamed = catalog
            .for_vendor(Vendor::Claude)
            .into_iter()
            .find(|model| model.id == "claude-fable-5-1")
            .expect("claude-fable-5-1");
        assert_eq!(unnamed.label, "claude-fable-5-1");
    }

    /// **The CLI's list is kept beside the endpoint's, not replaced by it.**
    ///
    /// The endpoint serves no `sonnet`, no `opus[1m]` and no vendor labels, so substituting would
    /// cost the aliases and the whole long-context modifier the composer reads a switch off.
    #[tokio::test]
    async fn the_two_sources_are_unioned_rather_than_one_replacing_the_other() {
        let (providers, _dir) = store_with_profile("endpoint-union", "http://gw.example");
        let transport = FakeEndpoint::serving(ENDPOINT_BODY);
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        // What a CLI harvest filed on an earlier run: an alias and a `[1m]` variant, neither of
        // which any endpoint serves.
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            None,
            vec![
                MachineModel {
                    vendor: Vendor::Claude,
                    id: "sonnet".into(),
                    label: "Sonnet 5".into(),
                    description: None,
                    source: ModelSource::Vendor,
                    origin: None,
                    efforts: None,
                    default_effort: None,
                    resolved_model: None,
                },
                MachineModel {
                    vendor: Vendor::Claude,
                    id: "claude-opus-5[1m]".into(),
                    label: "Opus 5 (1M context)".into(),
                    description: None,
                    source: ModelSource::Vendor,
                    origin: None,
                    efforts: None,
                    default_effort: None,
                    resolved_model: None,
                },
            ],
        );

        harvest_with_endpoint(&providers, &transport, &catalog, Vendor::Claude, async {
            Some(ModelHarvestOutcome::Ok)
        })
        .await;

        let ids: Vec<String> = catalog
            .for_vendor(Vendor::Claude)
            .into_iter()
            .map(|model| model.id)
            .collect();
        assert!(
            ids.contains(&"claude-fable-5-1".to_string()),
            "the endpoint's ids: {ids:?}"
        );
        assert!(
            ids.contains(&"sonnet".to_string()),
            "the CLI's alias was dropped: {ids:?}"
        );
        assert!(
            ids.contains(&"claude-opus-5[1m]".to_string()),
            "the CLI's long-context variant was dropped: {ids:?}"
        );
    }

    /// **A good endpoint list is not reported as a failure because the CLI beside it is missing.**
    ///
    /// The defect the single reconciled outcome exists to prevent: each half filing its own would
    /// make the last writer the whole story, and `merge_default_rows` would then paste the floor
    /// back over 39 ids the endpoint had just confirmed.
    #[tokio::test]
    async fn an_endpoint_that_answered_is_ok_even_when_the_cli_could_not_be_started() {
        let (providers, _dir) = store_with_profile("endpoint-cli-missing", "http://gw.example");
        let transport = FakeEndpoint::serving(ENDPOINT_BODY);
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);

        harvest_with_endpoint(&providers, &transport, &catalog, Vendor::Claude, async {
            // What `ClaudeAdapter::refresh_models` files on a machine with no `claude`.
            catalog_record_vendor_error(&catalog);
            Some(ModelHarvestOutcome::VendorError)
        })
        .await;

        let harvest = catalog.harvest_of(Vendor::Claude).expect("an outcome");
        assert_eq!(harvest.outcome, ModelHarvestOutcome::Ok, "{harvest:?}");
        let detail = harvest.detail.expect("a detail");
        assert!(
            detail.contains("gw.example"),
            "the endpoint is named: {detail}"
        );
        // And the missing half is still said, rather than hidden behind the good news.
        assert!(detail.contains("CADRE cannot find claude"), "{detail}");
    }

    fn catalog_record_vendor_error(catalog: &cadre_adapter::models::ModelCatalog) {
        catalog.record_outcome(
            Vendor::Claude,
            ModelHarvestOutcome::VendorError,
            Some("CADRE cannot find claude on this machine: no such file".into()),
        );
    }

    /// A refused endpoint leaves the CLI's `Ok` standing and names the refusal beside it.
    #[tokio::test]
    async fn a_refused_endpoint_does_not_spoil_a_cli_harvest_that_worked() {
        let (providers, _dir) = store_with_profile("endpoint-401", "http://gw.example");
        let transport = FakeEndpoint::refusing(401);
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);

        harvest_with_endpoint(&providers, &transport, &catalog, Vendor::Claude, async {
            catalog.record(
                Vendor::Claude,
                "/usr/bin/claude",
                None,
                vec![MachineModel {
                    vendor: Vendor::Claude,
                    id: "sonnet".into(),
                    label: "Sonnet 5".into(),
                    description: None,
                    source: ModelSource::Vendor,
                    origin: None,
                    efforts: None,
                    default_effort: None,
                    resolved_model: None,
                }],
            );
            Some(ModelHarvestOutcome::Ok)
        })
        .await;

        let harvest = catalog.harvest_of(Vendor::Claude).expect("an outcome");
        assert_eq!(harvest.outcome, ModelHarvestOutcome::Ok);
        let detail = harvest.detail.expect("a detail");
        // The actionable half — "your gateway rejected this token" — would otherwise be invisible.
        assert!(detail.contains("The endpoint was not read"), "{detail}");
        assert!(detail.contains("gw.example"), "{detail}");
        // **And never the credential**, which is `crate::discovery`'s rule carried through.
        assert!(
            !detail.contains("sk-x"),
            "the detail leaked the profile's token: {detail}"
        );
    }

    /// **A machine with no endpoint configured behaves exactly as it did before this route.**
    ///
    /// The commonest configuration there is — a vendor CLI signed in with its own login — and the
    /// one that must not gain a network request or a rewritten outcome.
    #[tokio::test]
    async fn a_machine_with_no_endpoint_is_left_entirely_to_the_cli() {
        let dir = temp_dir("endpoint-none");
        // Empty home too, or the second rung would find the developer's own proxy.
        let providers =
            crate::providers::ProvidersStore::with_home(&dir, temp_dir("endpoint-none-home"));
        let transport = FakeEndpoint::serving(ENDPOINT_BODY);
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);

        harvest_with_endpoint(&providers, &transport, &catalog, Vendor::Claude, async {
            catalog_record_vendor_error(&catalog);
            Some(ModelHarvestOutcome::VendorError)
        })
        .await;

        assert!(
            transport.asked.lock().expect("lock").is_empty(),
            "nothing should have been asked"
        );
        let harvest = catalog.harvest_of(Vendor::Claude).expect("an outcome");
        assert_eq!(
            harvest.outcome,
            ModelHarvestOutcome::VendorError,
            "the CLI's verdict stands"
        );
        assert_eq!(
            harvest.detail.as_deref(),
            Some("CADRE cannot find claude on this machine: no such file"),
            "the CLI's own sentence, unrewritten"
        );
    }

    /// **An endpoint that answered always files rows**, which is what makes it safe for
    /// `harvest_with_endpoint` to read `record_list`'s return as "the endpoint spoke".
    ///
    /// The two are not the same statement, and an independent review was right that the coupling
    /// was implicit: `record_list` refuses an *empty* list, so a successful `discover` whose entries
    /// were all filtered away would be reported as a failed harvest — and `merge_default_rows`
    /// would then paste the floor back over it.
    ///
    /// It cannot happen, and this is the reason: [`endpoint_models`] prepends the `default`
    /// sentinel, and `BUILTIN_MODELS` gives that row to **every** vendor (its own doc comment is
    /// emphatic about why). So the list is non-empty before a single endpoint id is considered. That
    /// is an invariant of a table in another package, which is exactly the kind of thing that stops
    /// being true without anyone here noticing — hence a test rather than a comment.
    #[test]
    fn an_endpoint_answer_is_never_transformed_into_an_empty_list() {
        let served = crate::discovery::Discovered {
            endpoint: "https://gw.example/v1/models".to_string(),
            // The worst case: the endpoint served **only** the sentinel, which `endpoint_models`
            // skips in the loop. Every vendor must still come back with one row.
            models: vec![crate::discovery::DiscoveredModel {
                id: crate::paths::DEFAULT_MODEL_SENTINEL.to_string(),
                label: None,
            }],
            reported: 1,
        };
        for vendor in [Vendor::Claude, Vendor::Codex, Vendor::Gemini] {
            let models = endpoint_models(vendor, &served);
            assert!(
                !models.is_empty(),
                "{vendor:?} would report a good endpoint as a failure"
            );
            assert_eq!(
                models[0].id,
                crate::paths::DEFAULT_MODEL_SENTINEL,
                "{vendor:?}"
            );
            // Exactly one: the sentinel is prepended *and* skipped in the loop, so an endpoint
            // that serves it under its own name must not produce two rows for one id.
            assert_eq!(
                models.len(),
                1,
                "{vendor:?} duplicated the sentinel: {models:?}"
            );
        }
    }

    /// An endpoint's ids say they came from the endpoint, so a client can tell them from the ids
    /// the command line reported in the same refresh. The prepended `default` is CADRE's own row
    /// and claims neither side.
    #[test]
    fn an_endpoint_answer_is_marked_as_the_endpoints() {
        let served = crate::discovery::Discovered {
            endpoint: "https://gw.example/v1/models".to_string(),
            models: vec![crate::discovery::DiscoveredModel {
                id: "claude-fable-5-1".to_string(),
                label: None,
            }],
            reported: 1,
        };
        let models = endpoint_models(Vendor::Claude, &served);
        assert_eq!(models.len(), 2, "{models:?}");
        assert_eq!(models[0].id, crate::paths::DEFAULT_MODEL_SENTINEL);
        assert_eq!(models[0].origin, None);
        assert_eq!(models[1].id, "claude-fable-5-1");
        assert_eq!(
            models[1].origin,
            Some(cadre_protocol::generated::ModelOrigin::Endpoint)
        );
    }

    fn discovered(ids: &[&str]) -> crate::discovery::Discovered {
        crate::discovery::Discovered {
            endpoint: "https://gw.example/v1/models".to_string(),
            models: ids
                .iter()
                .map(|id| crate::discovery::DiscoveredModel {
                    id: (*id).to_string(),
                    label: None,
                })
                .collect(),
            reported: ids.len(),
        }
    }

    fn listed_ids(vendor: Vendor, ids: &[&str]) -> Vec<String> {
        endpoint_models(vendor, &discovered(ids))
            .into_iter()
            .map(|model| model.id)
            .filter(|id| id != crate::paths::DEFAULT_MODEL_SENTINEL)
            .collect()
    }

    /// The spelling rules, one id at a time — including the near misses each rule must not catch.
    ///
    /// The table is shared with the client's `modelFamily` (which groups the menus by it), so the
    /// two classifiers are checked against one list rather than two that could drift.
    #[test]
    fn a_model_id_is_read_for_the_family_it_names() {
        let table: serde_json::Value = serde_json::from_str(include_str!(
            "../../../packages/protocol/fixtures/model-families.json"
        ))
        .expect("the shared table parses");
        let cases = table["cases"].as_array().expect("a case list");
        assert!(cases.len() > 20, "the shared table is the whole table");
        for case in cases {
            let id = case["id"].as_str().expect("an id");
            let family = match case["family"].as_str() {
                None => None,
                Some("claude") => Some(Vendor::Claude),
                Some("codex") => Some(Vendor::Codex),
                Some("gemini") => Some(Vendor::Gemini),
                Some(other) => panic!("{id}: unknown family {other}"),
            };
            assert_eq!(model_family(id), family, "{id}");
        }
    }

    /// **#1373, as the owner settled it: an aggregating proxy's list is kept whole, grouped.** The
    /// reported endpoint served Claude, GPT, DeepSeek, Gemini, Grok and Kimi ids to both engines,
    /// and the proxy translates, so a cross-vendor id is usable. Each engine lists every one — its
    /// own first, then the other engines', then the unrecognised — in the endpoint's order within
    /// each group.
    #[test]
    fn an_aggregating_proxys_models_are_all_listed_own_vendor_first() {
        let served = [
            "claude-opus-5",
            "gpt-5",
            "deepseek-v3.2",
            "gemini-2.5-pro",
            "grok-4",
            "anthropic/claude-sonnet-4.5",
            "kimi-k2",
            "o4-mini",
        ];
        assert_eq!(
            listed_ids(Vendor::Claude, &served),
            [
                "claude-opus-5",
                "anthropic/claude-sonnet-4.5",
                "gpt-5",
                "gemini-2.5-pro",
                "o4-mini",
                "deepseek-v3.2",
                "grok-4",
                "kimi-k2",
            ]
        );
        assert_eq!(
            listed_ids(Vendor::Codex, &served),
            [
                "gpt-5",
                "o4-mini",
                "claude-opus-5",
                "gemini-2.5-pro",
                "anthropic/claude-sonnet-4.5",
                "deepseek-v3.2",
                "grok-4",
                "kimi-k2",
            ]
        );
        assert_eq!(listed_ids(Vendor::Gemini, &served)[0], "gemini-2.5-pro");
        assert_eq!(listed_ids(Vendor::Gemini, &served).len(), served.len());
    }

    /// An endpoint naming none of an engine's models — an alias-only gateway, a third party's own
    /// Anthropic-compatible endpoint, a translating router — keeps everything it serves.
    #[test]
    fn an_endpoint_naming_no_model_of_the_engine_keeps_every_id() {
        assert_eq!(
            listed_ids(Vendor::Claude, &["fast", "smart"]),
            ["fast", "smart"]
        );
        assert_eq!(
            listed_ids(Vendor::Claude, &["deepseek-v3.2", "gpt-5", "kimi-k2"]),
            ["gpt-5", "deepseek-v3.2", "kimi-k2"]
        );
        assert_eq!(
            listed_ids(Vendor::Claude, &["gpt-5", "gemini-2.5-pro"]),
            ["gpt-5", "gemini-2.5-pro"]
        );
        // The `default` sentinel an endpoint serves by name is CADRE's own row, not a second one.
        assert_eq!(listed_ids(Vendor::Claude, &["default", "gpt-5"]), ["gpt-5"]);
    }

    /// The order runs **before** the cap, so an engine's own ids late in a long list survive it and
    /// the cap drops the cross-vendor tail instead.
    #[test]
    fn the_own_vendor_order_runs_before_the_cap() {
        let others: Vec<String> = (0..MAX_ENDPOINT_MODELS)
            .map(|n| format!("claude-x-{n}"))
            .collect();
        let mut ids: Vec<&str> = others.iter().map(String::as_str).collect();
        ids.push("gpt-5");
        let listed = listed_ids(Vendor::Codex, &ids);
        assert_eq!(listed.len(), MAX_ENDPOINT_MODELS);
        assert_eq!(listed[0], "gpt-5");
        assert_eq!(listed[1], "claude-x-0");
        // The sentinel is not counted against the cap.
        let mut with_default = vec!["default"];
        with_default.extend(ids.iter().take(MAX_ENDPOINT_MODELS));
        assert_eq!(
            listed_ids(Vendor::Claude, &with_default).len(),
            MAX_ENDPOINT_MODELS
        );
    }

    /// The harvest note counts every id listed, and says how many do not name the engine's models.
    #[tokio::test]
    async fn the_harvest_note_counts_every_listed_id() {
        let (providers, _dir) = store_with_profile("endpoint-note", "http://gw.example");
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        let answer = harvest_endpoint_half(
            &providers,
            &FakeEndpoint::serving(ENDPOINT_BODY),
            &catalog,
            Vendor::Claude,
        )
        .await;
        let Some(EndpointAnswer::Listed { note, count }) = answer else {
            panic!("the endpoint answered");
        };
        assert_eq!(count, 4);
        assert!(note.starts_with("4 from "), "{note}");
        assert!(
            note.contains("(1 not named as claude models, listed after those that are)"),
            "{note}"
        );
        assert!(!note.contains("capped"), "{note}");
    }

    /// **Through the real harvest path, an aggregator longer than the cap still lists the engine's
    /// own models** (#1373): discovery caps the answer before `endpoint_models` sees it, so the
    /// order has to reach discovery too — and the note says the answer was cut.
    #[tokio::test]
    async fn a_long_aggregators_own_vendor_ids_survive_discoverys_cap() {
        let (providers, _dir) = store_with_profile("endpoint-ranked", "http://gw.example");
        let catalog = cadre_adapter::models::ModelCatalog::with_stamp(|_| None);
        let mut entries: Vec<String> = vec![r#"{"id":"default"}"#.to_string()];
        entries.extend((0..MAX_ENDPOINT_MODELS).map(|n| format!(r#"{{"id":"gpt-x-{n}"}}"#)));
        entries.push(r#"{"id":"claude-opus-5"}"#.to_string());
        let body = format!(r#"{{"object":"list","data":[{}]}}"#, entries.join(","));
        let answer = harvest_endpoint_half(
            &providers,
            &FakeEndpoint::serving(&body),
            &catalog,
            Vendor::Claude,
        )
        .await;
        let Some(EndpointAnswer::Listed { note, count }) = answer else {
            panic!("the endpoint answered");
        };
        assert_eq!(count, MAX_ENDPOINT_MODELS);
        assert!(note.contains("capped"), "{note}");
        let ids = endpoint_ids(&catalog);
        assert!(
            ids.contains(&"claude-opus-5".to_string()),
            "the engine's own id was cut by the cap: {ids:?}"
        );
    }

    /// A list the **cap** shortened says so.
    #[test]
    fn the_harvest_note_says_when_the_cap_cut_the_list() {
        let ids: Vec<String> = (0..=MAX_ENDPOINT_MODELS)
            .map(|n| format!("claude-x-{n}"))
            .collect();
        let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
        let found = discovered(&refs);
        let listed = endpoint_models(Vendor::Claude, &found);
        let (note, count) = endpoint_note(Vendor::Claude, &found, &listed);
        assert_eq!(count, MAX_ENDPOINT_MODELS);
        assert!(!note.contains("not named"), "{note}");
        assert!(note.contains("capped"), "{note}");
    }

    /// Other OpenAI spellings sort with `gpt-5` in a Codex list, ahead of the Claude id.
    #[test]
    fn decorated_openai_ids_sort_beside_plain_ones() {
        assert_eq!(
            listed_ids(
                Vendor::Codex,
                &[
                    "claude-opus-5",
                    "gpt-5",
                    "openai.gpt-oss-120b-1:0",
                    "openai/o3:online",
                ]
            ),
            [
                "gpt-5",
                "openai.gpt-oss-120b-1:0",
                "openai/o3:online",
                "claude-opus-5"
            ]
        );
    }

    /// A composed detail longer than the wire allows is **truncated, not dropped**.
    ///
    /// `record_outcome` discards an over-long detail entirely, and a `DiscoveryFailure` sentence
    /// plus a CLI failure can pass 512 bytes — so without the trim a reader would get the outcome
    /// with no explanation at all, which is the state the field exists to end.
    #[test]
    fn a_detail_too_long_for_the_wire_is_trimmed_rather_than_lost() {
        let long = "x".repeat(cadre_adapter::models::MAX_MODEL_STRING_BYTES * 2);
        let trimmed = bounded_detail(long);
        assert!(
            cadre_adapter::models::is_wire_safe(&trimmed),
            "{} bytes",
            trimmed.len()
        );
        assert!(trimmed.ends_with('…'), "the cut is visible: {trimmed}");
    }
}
