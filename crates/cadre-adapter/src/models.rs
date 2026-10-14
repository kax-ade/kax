//! "Which models can this machine start this vendor with?" — harvested from sessions, never probed.
//!
//! # Why this is a memo and not a probe
//!
//! [`crate::version`] is the shape this module copies, and its header carries most of the
//! reasoning: lazily on the first session that touches an executable, memoised on the pair
//! (path, [`Stamp`]) rather than the path alone because `claude` **updates itself in place**, and
//! never fatal. What differs is where the answer comes from, and the difference is the point.
//!
//! `--version` needs a process. A model list does not:
//!
//! - **claude** answers `control_request/initialize` with a `models[]` array carrying `value`,
//!   `resolvedModel`, `displayName`, `description` and the effort flags — and the vendor's Agent
//!   SDK sends that handshake on every session, before `system/init`, with no credential required.
//!   `packages/claude-host/src/session.mjs` returns `initializationResult()` from `start`, so the
//!   list arrives on the same round trip that opens the session.
//! - **codex** answers `model/list`, which is one round trip on a connection the driver has already
//!   opened.
//!
//! So the whole harvest is free of any *extra* process, and the design decision it buys is stated
//! plainly: **nothing here is on a critical path, and nothing probes eagerly.** A machine that has
//! never launched claude advertises no claude models. That is not a degraded state to be fixed by
//! probing at daemon start — a boot probe pays for vendors the user may never spawn and, worse,
//! caches an answer from before the upgrade they performed at lunch (the same argument
//! [`crate::version`] makes). The consequence is real and is documented on the wire:
//! `cadre_protocol::generated::MachineModelsField` says absent means "unknown", so a client that
//! finds no list offers the vendor's own `default` id rather than an empty menu.
//!
//! # Why a stale entry is acceptable, when a stale *capability* would not be
//!
//! `crate::contract` argues against advertisements that can disagree with the running process, and
//! is the reason `set_model` is not a `SessionCapability`. That rule governs **capability gates**,
//! where a boolean claims a method will work and the method then does something else — a silent,
//! structural failure. A model list is a menu. A stale entry produces a vendor-side error the
//! moment a turn runs, which is precisely what typing an unknown id does today: measured on claude
//! 2.1.218, `set_model("no-such-model-xyz")` answers `{"subtype":"success"}` and only the turn
//! fails (recorded on `Session::set_model` in `crates/cadre-claude-sdk`, deleted in #1182). So the
//! worst a stale entry costs is the error the user would have had anyway. Stated here as well as on
//! the schema because this is where the harvest lives, and a reviewer arriving at either one should
//! not have to work it out alone.

use std::collections::HashMap;
use std::sync::Mutex;

use cadre_protocol::generated::{
    MachineModel, MachineModelHarvest, ModelHarvestOutcome, ModelOrigin, ModelSource, Vendor,
};
use serde_json::Value;

pub use crate::version::Stamp;

/// The most models one vendor's list may contribute.
///
/// A bound rather than trust: this list is copied onto every `daemon.info` answer and every
/// `uplink.hello`, so a vendor that one day returns a thousand rows would inflate a message every
/// client parses on connect. Generous against what either vendor ships (claude listed six at
/// 2.1.218, codex a similar handful) and small enough that the cap is never the interesting
/// failure.
pub const MAX_MODELS_PER_VENDOR: usize = 64;

/// The longest an id, a label or a description may be before the entry is dropped.
///
/// **A bound on a string, not only on the count**, and the count cap is not a substitute for it: 64
/// models of 1 MiB each is 64 MiB copied onto every `daemon.info` answer and every `uplink.hello`,
/// which every client parses on connect. Neither vendor comes close (the longest recorded
/// description at claude 2.1.218 is 78 bytes), so a string over this is not a long name -- it is a
/// vendor reply this code has misread, or a `config.json` somebody pasted a file into.
///
/// The whole *string* is dropped rather than truncated, and where the string is the **id** the whole
/// entry goes with it: a truncated id is a different model, and silently offering one is worse than
/// not offering the entry at all.
pub const MAX_MODEL_STRING_BYTES: usize = 512;

/// Whether a string is fit to put in a model id, label or description.
///
/// Two rules. **Bounded**, per [`MAX_MODEL_STRING_BYTES`]. And **no control characters**, which
/// matters most for the id: it is passed to a vendor CLI as an argument and written into a session
/// binding, so a newline in it is a value nothing downstream is expecting. Applied to the label and
/// the description too, because those reach a UI, where a stray `\r` is a rendering surprise rather
/// than a name.
///
/// Applied at the *parse*, so a bad entry never enters the catalog -- the alternative, filtering at
/// every read, is three places to forget. `pub` because `cadred` applies the same rule to the
/// hand-edited `config.json`, and two spellings of "fit for the wire" would drift.
/// (Raised by an independent review.)
#[must_use]
pub fn is_wire_safe(value: &str) -> bool {
    value.len() <= MAX_MODEL_STRING_BYTES && !value.chars().any(char::is_control)
}

/// Read claude's `models[]` out of an `initialize` response.
///
/// Tolerant by construction, and every branch of that tolerance is deliberate: this parses a vendor
/// payload nothing versions, so an entry it cannot read must cost that entry and not the list.
/// A missing `models` key, a `models` that is not an array, an element that is not an object, an
/// element with no `value` — each is skipped. The alternative, refusing the whole reply, would turn
/// one renamed field into "this machine can run no models", which reads as a machine problem rather
/// than as a vendor change.
///
/// `displayName` becomes the label and the id is the fallback, so a picker never renders a blank
/// row. `description` is carried when present because claude's is genuinely useful — it names the
/// resolved model and the price — and dropped when it is empty rather than shown as a blank line.
#[must_use]
pub fn claude_models_from_initialize(response: &Value) -> Vec<MachineModel> {
    let mut out = Vec::new();
    let Some(entries) = response.get("models").and_then(Value::as_array) else {
        return out;
    };
    for entry in entries {
        let Some(id) = entry
            .get("value")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && is_wire_safe(s))
        else {
            continue;
        };
        let label = entry
            .get("displayName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && is_wire_safe(s))
            .unwrap_or(id);
        out.push(MachineModel {
            vendor: Vendor::Claude,
            id: id.to_string(),
            label: label.to_string(),
            description: entry
                .get("description")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && is_wire_safe(s))
                .map(str::to_string),
            source: ModelSource::Vendor,
            // The vendor's own command line answered, in its handshake.
            origin: Some(ModelOrigin::Cli),
            // `supportsEffort: false` is a model that takes no effort at all (an empty list); a
            // reply that says nothing either way leaves the picker to its fallback.
            efforts: if entry.get("supportsEffort").and_then(Value::as_bool) == Some(false) {
                Some(Vec::new())
            } else {
                effort_words(entry.get("supportedEffortLevels"), |level| Some(level))
            },
            default_effort: None,
            // What the alias runs today, in the CLI's own words — `opus[1m]` is
            // `claude-opus-5-5[1m]` on one release and something else on the next. `default` is
            // left without one: its target is the user's setting, and grouping it with that model
            // would fold the "use whatever I configured" row into a specific model's.
            resolved_model: entry
                .get("resolvedModel")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && *s != id && id != "default" && is_wire_safe(s))
                .map(str::to_string),
        });
        if out.len() == MAX_MODELS_PER_VENDOR {
            break;
        }
    }
    out
}

/// The longest effort list one model may carry. Both vendors list five or six.
const MAX_EFFORTS_PER_MODEL: usize = 16;

/// One effort level as the vendor spells it, or `None` for anything that is not a short lower-case
/// word — the same shape `ModelEffort` declares on the wire, because the level is passed back to the
/// vendor untouched when someone picks it.
#[must_use]
pub fn effort_word(value: &Value) -> Option<String> {
    let word = value.as_str()?;
    is_effort_word(word).then(|| word.to_string())
}

/// Whether `word` has `ModelEffort`'s shape: `^[a-z][a-z0-9_-]{0,31}$`.
#[must_use]
pub fn is_effort_word(word: &str) -> bool {
    let mut chars = word.chars();
    chars.next().is_some_and(|first| first.is_ascii_lowercase())
        && word.len() <= 32
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// An array of effort levels, each read through `level` (claude lists words, codex lists objects).
/// `None` when the field is absent or not an array; malformed entries are skipped.
fn effort_words(
    field: Option<&Value>,
    level: impl for<'a> Fn(&'a Value) -> Option<&'a Value>,
) -> Option<Vec<String>> {
    let entries = field?.as_array()?;
    Some(
        entries
            .iter()
            .filter_map(|entry| level(entry).and_then(effort_word))
            .take(MAX_EFFORTS_PER_MODEL)
            .collect(),
    )
}

/// Read codex's `data[]` out of a `model/list` result.
///
/// Same tolerance as [`claude_models_from_initialize`], over the schema recorded at
/// `codex-cli 0.147.0`: `data` is an array of `Model`, whose `id`, `displayName` and `description`
/// are all required there. They are still read defensively, because "required in the schema we
/// recorded" is a statement about one build.
///
/// **`hidden` entries are dropped.** The vendor's own field says they are "hidden from the default
/// picker list", and CADRE's list *is* a picker. A user who wants one can add it as a custom id,
/// which is exactly the escape hatch the `models` config section exists for.
#[must_use]
pub fn codex_models_from_list(result: &Value) -> Vec<MachineModel> {
    let mut out = Vec::new();
    let Some(entries) = result.get("data").and_then(Value::as_array) else {
        return out;
    };
    for entry in entries {
        if entry.get("hidden").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let Some(id) = entry
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && is_wire_safe(s))
        else {
            continue;
        };
        let label = entry
            .get("displayName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && is_wire_safe(s))
            .unwrap_or(id);
        out.push(MachineModel {
            vendor: Vendor::Codex,
            id: id.to_string(),
            label: label.to_string(),
            description: entry
                .get("description")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && is_wire_safe(s))
                .map(str::to_string),
            source: ModelSource::Vendor,
            // The vendor's own command line answered, in its handshake.
            origin: Some(ModelOrigin::Cli),
            efforts: effort_words(entry.get("supportedReasoningEfforts"), |option| {
                option.get("reasoningEffort")
            }),
            default_effort: entry.get("defaultReasoningEffort").and_then(effort_word),
            resolved_model: None,
        });
        if out.len() == MAX_MODELS_PER_VENDOR {
            break;
        }
    }
    out
}

/// Take the on-disk identity of a path. `None` for a bare name the OS resolves through `PATH`.
type TakeStamp = Box<dyn Fn(&str) -> Option<Stamp> + Send + Sync>;

/// The process-wide harvest. One entry per (vendor, executable path).
///
/// Keyed on the vendor *as well as* the path because one executable is not one vendor's worth of
/// answer: `CADRE_CLAUDE_PATH` and `CADRE_CODEX_PATH` can name the same wrapper script, and two
/// adapters for one vendor (the `sdk` and `pty` claude drivers) must share one entry rather than
/// racing to overwrite each other's.
pub struct ModelCatalog {
    stamp: TakeStamp,
    #[allow(clippy::type_complexity)] // read in place; an alias would name a one-use type
    memo: Mutex<HashMap<(Vendor, String), (Option<Stamp>, Vec<MachineModel>)>>,
    /// What became of the **last** harvest attempt, per vendor.
    ///
    /// **Keyed on the vendor alone, unlike `memo`.** The question a client asks is "did this
    /// machine manage to read claude's model list?", not "…through which of two executables?", and
    /// the wire field ([`cadre_protocol::generated::MachineModelHarvestField`]) is per vendor for
    /// that reason. Last-writer-wins is therefore the rule, and it is the right one in both
    /// directions: a recovery must be visible, or a machine that failed once reads as broken for
    /// the rest of the daemon's life, and a fresh failure must overwrite an older success, or the
    /// field lies the other way.
    ///
    /// **Separate from `memo` rather than folded into it**, because the two have opposite
    /// replacement rules and always will. A list is only ever replaced by a *better* list — see
    /// [`Self::record`], which refuses to let an empty harvest erase a good one — whereas an
    /// outcome is always replaced by the newest one. One map cannot honour both.
    outcomes: Mutex<HashMap<Vendor, (ModelHarvestOutcome, Option<String>)>>,
}

impl std::fmt::Debug for ModelCatalog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModelCatalog")
            .field("vendors", &self.memo.lock().map(|m| m.len()).unwrap_or(0))
            .finish_non_exhaustive()
    }
}

impl Default for ModelCatalog {
    fn default() -> Self {
        Self::new()
    }
}

impl ModelCatalog {
    #[must_use]
    pub fn new() -> Self {
        Self {
            stamp: Box::new(host_stamp),
            memo: Mutex::new(HashMap::new()),
            outcomes: Mutex::new(HashMap::new()),
        }
    }

    /// Test seam: substitute the `stat`.
    #[must_use]
    pub fn with_stamp(stamp: impl Fn(&str) -> Option<Stamp> + Send + Sync + 'static) -> Self {
        Self {
            stamp: Box::new(stamp),
            memo: Mutex::new(HashMap::new()),
            outcomes: Mutex::new(HashMap::new()),
        }
    }

    /// File what a session learned, replacing whatever was there for this (vendor, executable).
    ///
    /// **An empty list is not recorded**, and that asymmetry is the one judgement call in this type.
    /// [`crate::version`] memoises its failures, because "what did we run against" is asked only
    /// after a spawn resolved the path and a stale answer costs one status event. Here an empty
    /// harvest is indistinguishable from a handshake that was slow, and recording it would replace
    /// a *good* list with nothing for the rest of the daemon's life — a session started while the
    /// machine was under load would empty the menu for every client. So a failed harvest leaves the
    /// previous answer standing, and a machine that has never succeeded stays at "unknown", which
    /// is the state the wire is designed to carry.
    ///
    /// **The stamp is the caller's, taken when the session started** -- see [`Self::stamp_of`], and
    /// this is the fix an independent review produced. Re-taking it here would stamp the answer with
    /// whatever is on disk *now*: a `claude` that upgraded itself between the spawn and the handshake
    /// answering would have the old build's model list filed under the new build's identity, where
    /// [`Self::get`] would then read it as current for the rest of the daemon's life. Taking it up
    /// front makes that case a mismatch, which is exactly what the memo is for.
    /// **The outcome is filed either way, and that is the fix.** Refusing to *record* an empty
    /// list is still right; refusing to say that a harvest happened was not. Before this, a vendor
    /// that answered with no models and a vendor nobody had ever asked produced exactly the same
    /// state, so the client rendered "nothing harvested yet" over a harvest that had run and come
    /// back empty. The list rule is unchanged; only the reporting is new. Callers that know more
    /// than "empty" -- a timeout, an RPC error -- say so with [`Self::record_outcome`] instead.
    pub fn record(
        &self,
        vendor: Vendor,
        executable: &str,
        stamp: Option<Stamp>,
        models: Vec<MachineModel>,
    ) {
        // **The list first, the `Ok` second, and the order is not arbitrary.**
        //
        // The two maps have opposite replacement rules and so cannot share one lock's worth of
        // atomicity for free; what *is* free is choosing which way a reader between the two writes
        // is wrong. Filing `Ok` first meant such a reader saw "the harvest succeeded" beside the
        // list from *before* it — an actively false claim, and the one a UI would render as a
        // confirmed-current menu. Filing the list first makes the same reader see a stale *outcome*
        // beside a fresh list, which understates rather than overstates and is corrected by the very
        // next read.
        //
        // An independent review read this window as leaving a permanently inconsistent pair — a
        // fresh list beside an older failure. That pairing is real but is **not** a race: it is
        // exactly what a legal serial schedule produces when a failing harvest for the same vendor
        // finishes last, and "the last attempt failed, here is what the one before it found" is a
        // true sentence. Both maps are last-writer-wins over independent facts, deliberately.
        if self.record_list(vendor, executable, stamp, models) {
            self.record_outcome(vendor, ModelHarvestOutcome::Ok, None);
        } else {
            self.record_outcome(vendor, ModelHarvestOutcome::Empty, None);
        }
    }

    /// File a list and **nothing else** — no outcome, and `false` when there was nothing to file.
    ///
    /// [`Self::record`] is this plus an outcome, and the split exists because a harvest can now come
    /// from two places at once. `cadred`'s refresh asks the provider **endpoint** (which is the
    /// authority on what will actually be accepted) *and* the vendor CLI (which is the only source
    /// of the `default` sentinel, the `sonnet`/`opus` aliases and the `[1m]` variants), then files
    /// **one** outcome describing both. A helper that filed its own would make the last writer's
    /// half the whole story: an endpoint that answered 39 ids followed by a CLI that is not
    /// installed would report `vendor-error` over a perfectly good list.
    ///
    /// So the outcome belongs to whoever knows about both attempts, and this records the half it was
    /// given. Everything [`Self::record`] says about the empty case and about the caller's `stamp`
    /// applies here word for word — the return value is what replaces its `record_outcome(Empty)`.
    ///
    /// `key` is the (vendor, executable) map's second half and does not have to be an executable:
    /// an endpoint harvest files under `endpoint:<redacted-url>` with **no stamp**, which
    /// [`Self::get`] keeps for the reason a bare `codex` is kept — there is no file to `stat` and
    /// there never will be. [`Self::for_vendor`] then unions the two keys and de-duplicates by id,
    /// which is exactly the merge this arrangement wants, for free.
    pub fn record_list(
        &self,
        vendor: Vendor,
        key: &str,
        stamp: Option<Stamp>,
        models: Vec<MachineModel>,
    ) -> bool {
        if models.is_empty() {
            return false;
        }
        self.memo
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert((vendor, key.to_string()), (stamp, models));
        true
    }

    /// [`Self::record_list`], dropping every other list this vendor holds under a key starting with
    /// `prefix` first.
    ///
    /// For a source that is one-per-vendor but keyed by *which* one answered — `cadred` files a
    /// provider endpoint's list under `endpoint:<url>` — so switching to another endpoint replaces
    /// the old one's ids rather than leaving them in the menu beside the new ones.
    pub fn replace_list(
        &self,
        vendor: Vendor,
        prefix: &str,
        key: &str,
        models: Vec<MachineModel>,
    ) -> bool {
        if models.is_empty() {
            return false;
        }
        let mut memo = self
            .memo
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        memo.retain(|(v, k), _| *v != vendor || !k.starts_with(prefix));
        memo.insert((vendor, key.to_string()), (None, models));
        true
    }

    /// File what became of a harvest attempt, **without touching the list it could not replace**.
    ///
    /// The separation matters: a timeout is a statement about one attempt, not about the machine's
    /// capability, so a menu a previous session filled must survive it. A client reads the two
    /// together — "here is the list, and the last attempt to refresh it timed out" — which is the
    /// sentence that was impossible to say before.
    ///
    /// `detail` is for a person and is dropped when it is not fit for the wire, by the same rule and
    /// for the same reason [`is_wire_safe`] applies to ids and labels: this string is copied onto
    /// every `machine.models.result`, and it comes from a vendor message this code may have misread.
    /// The **outcome always survives** that drop — it is the part a client branches on, and losing
    /// it to an unprintable message would put the reader back where they started.
    pub fn record_outcome(
        &self,
        vendor: Vendor,
        outcome: ModelHarvestOutcome,
        detail: Option<String>,
    ) {
        let detail = detail.filter(|text| !text.is_empty() && is_wire_safe(text));
        self.outcomes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(vendor, (outcome, detail));
    }

    /// What became of this vendor's last harvest here, or `None` when none has been attempted.
    ///
    /// `None` is the load-bearing answer: it is "never run", which the wire spells as *absence from
    /// the list* and which is exactly what a failure used to be indistinguishable from.
    #[must_use]
    pub fn harvest_of(&self, vendor: Vendor) -> Option<MachineModelHarvest> {
        let outcomes = self
            .outcomes
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        outcomes
            .get(&vendor)
            .map(|(outcome, detail)| MachineModelHarvest {
                vendor,
                outcome: outcome.clone(),
                detail: detail.clone(),
            })
    }

    /// Every vendor that has been attempted here, sorted by vendor.
    ///
    /// Sorted for the reason [`Self::for_vendor`] is: this is copied onto a message a client may
    /// diff against the last one it saw, and a map's iteration order would show it a change nothing
    /// caused.
    #[must_use]
    pub fn harvests(&self) -> Vec<MachineModelHarvest> {
        let mut vendors: Vec<Vendor> = {
            let outcomes = self
                .outcomes
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            outcomes.keys().copied().collect()
        };
        vendors.sort_by_key(|vendor| cadre_protocol::binding::vendor_wire_name(*vendor));
        vendors
            .into_iter()
            .filter_map(|vendor| self.harvest_of(vendor))
            .collect()
    }

    /// The on-disk identity of `executable`, for a caller about to start a session it will harvest
    /// from later. Pass the result to [`Self::record`]; see there for why the timing matters.
    #[must_use]
    pub fn stamp_of(&self, executable: &str) -> Option<Stamp> {
        (self.stamp)(executable)
    }

    /// What was harvested for this (vendor, executable), if it is still current.
    ///
    /// **A changed [`Stamp`] drops the entry** rather than returning it, for the reason
    /// [`crate::version::VersionProbe::of`] gives: `claude` upgrades itself in place, so a
    /// path-keyed memo would keep advertising the pre-upgrade model list — including models the new
    /// build has retired — for as long as the daemon runs. The entry is *removed* rather than merely
    /// skipped, so the answer does not come back if the file is later restored to its old size.
    ///
    /// A path with **no** stamp keeps its entry. `codex`'s resolver may hand back a bare `codex`
    /// for the OS to find, whose `fs::metadata` never resolves, so there is no stamp and never will
    /// be; discarding on that basis would mean the harvest never survived the session that made it.
    /// The cost is a list that outlives an in-place upgrade on machines where the executable cannot
    /// be stat'ed at all, and the next session of that vendor replaces it.
    #[must_use]
    pub fn get(&self, vendor: Vendor, executable: &str) -> Vec<MachineModel> {
        let key = (vendor, executable.to_string());
        let mut memo = self
            .memo
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some((seen, models)) = memo.get(&key) else {
            return Vec::new();
        };
        if seen.is_none() {
            return models.clone();
        }
        let now = (self.stamp)(executable);
        if now == *seen {
            return models.clone();
        }
        memo.remove(&key);
        Vec::new()
    }

    /// Everything harvested for one vendor, across every executable, sorted by id.
    ///
    /// The form an advertisement needs: the registry asks per vendor and does not know which path a
    /// past session resolved. Sorted and de-duplicated by id so two adapters for one vendor over
    /// two paths cannot make the advertisement depend on map iteration order — the same stability
    /// rule `AdapterRegistry::advertisement` applies to `adapters`.
    #[must_use]
    pub fn for_vendor(&self, vendor: Vendor) -> Vec<MachineModel> {
        let mut paths: Vec<String> = {
            let memo = self
                .memo
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            memo.keys()
                .filter(|(v, _)| *v == vendor)
                .map(|(_, path)| path.clone())
                .collect()
        };
        // **Sorted before the de-duplication, not only after it**, and the difference is not
        // cosmetic: the loop below keeps the *first* entry it meets for an id, so two executables
        // reporting one id with different labels would otherwise resolve to whichever the `HashMap`
        // iterated first. Sorting the paths makes the winner "the alphabetically first executable" --
        // arbitrary, but *stable*, and a stable arbitrary answer is what stops a client diffing
        // machine records from seeing a change nothing caused. (Raised by an independent review.)
        paths.sort();
        let mut out: Vec<MachineModel> = Vec::new();
        for path in paths {
            for model in self.get(vendor, &path) {
                match out.iter_mut().find(|seen| seen.id == model.id) {
                    None => out.push(model),
                    // **The command line's entry wins an id both sides listed**, whichever key
                    // sorted first. It carries the vendor's display name, and `origin: cli` is what
                    // tells a client the CLI offers it. Not left to the sort: `endpoint:` sorts
                    // before `~/bin/claude` and after `f:\claude.exe`, so key order alone would
                    // tag the same overlap differently on two machines.
                    Some(seen)
                        if seen.origin == Some(ModelOrigin::Endpoint)
                            && model.origin == Some(ModelOrigin::Cli) =>
                    {
                        *seen = model;
                    }
                    Some(_) => {}
                }
            }
        }
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }
}

fn host_stamp(path: &str) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i128);
    Some(Stamp {
        len: meta.len(),
        modified_ms: modified,
    })
}

/// The process-wide catalog. Shared, so two adapters driving one binary see one harvest.
///
/// Handed out as an `Arc` rather than a `&'static`, unlike [`crate::version::version_probe`], for a
/// reason that is not stylistic: the harvest is filed by a **detached task** that outlives the
/// `start()` call which spawned it, so the writer needs an owned handle. Returning a reference
/// would have every caller wrap it in an `Arc` of its own, and the moment one of them wrapped a
/// *fresh* catalog instead — which is the easy mistake, and the one this signature removes — the
/// registry would read a catalog nothing ever writes to.
#[must_use]
pub fn model_catalog() -> std::sync::Arc<ModelCatalog> {
    static CATALOG: std::sync::OnceLock<std::sync::Arc<ModelCatalog>> = std::sync::OnceLock::new();
    std::sync::Arc::clone(CATALOG.get_or_init(|| std::sync::Arc::new(ModelCatalog::new())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn stamped(len: u64) -> impl Fn(&str) -> Option<Stamp> + Send + Sync + 'static {
        move |_| {
            Some(Stamp {
                len,
                modified_ms: 0,
            })
        }
    }

    #[test]
    fn claude_models_come_out_of_the_handshake_verbatim() {
        // The shape recorded at claude 2.1.218
        // (`tests/fixtures/recorded/01-basic-turn.jsonl`): `value` is the id a spawn sends,
        // `displayName` is what a picker shows, and the first entry is literally `"default"` —
        // which is why the client's fallback id is the vendor's convention rather than ours.
        let response = json!({
            "models": [
                { "value": "default", "resolvedModel": "claude-opus-4-8[1m]",
                  "displayName": "Default (recommended)", "description": "Use the default model" },
                { "value": "sonnet", "displayName": "Sonnet", "description": "Sonnet 5" },
            ],
        });
        let models = claude_models_from_initialize(&response);
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "default");
        assert_eq!(models[0].label, "Default (recommended)");
        assert_eq!(models[0].source, ModelSource::Vendor);
        // The handshake is the command line's own list, which a client tags apart from the ids
        // the provider endpoint lists in the same refresh.
        assert!(models.iter().all(|m| m.origin == Some(ModelOrigin::Cli)));
        assert_eq!(models[0].vendor, Vendor::Claude);
        assert_eq!(models[1].description.as_deref(), Some("Sonnet 5"));
    }

    #[test]
    fn an_unreadable_entry_costs_that_entry_and_not_the_list() {
        // The failure mode worth choosing between: refusing the whole reply would turn one renamed
        // field into "this machine can run no models", which reads as a machine problem.
        let response = json!({
            "models": [
                { "renamed": "opus" },
                { "value": "" },
                "not an object",
                { "value": "sonnet" },
            ],
        });
        let models = claude_models_from_initialize(&response);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "sonnet");
        // A label is always present, so no picker renders a blank row.
        assert_eq!(models[0].label, "sonnet");
    }

    #[test]
    fn a_response_with_no_models_key_is_an_empty_list_and_not_an_error() {
        assert!(claude_models_from_initialize(&json!({ "commands": [] })).is_empty());
        assert!(claude_models_from_initialize(&json!({ "models": "all of them" })).is_empty());
        assert!(claude_models_from_initialize(&Value::Null).is_empty());
    }

    #[test]
    fn codex_hidden_models_are_dropped_and_the_rest_are_kept() {
        // `hidden` is the vendor's own "not in the default picker list", and this list *is* a
        // picker. A user who wants one adds it as a custom id.
        let result = json!({
            "data": [
                { "id": "gpt-5.6-sol", "displayName": "Sol", "description": "the default",
                  "hidden": false, "isDefault": true },
                { "id": "internal-eval", "displayName": "Eval", "hidden": true },
            ],
        });
        let models = codex_models_from_list(&result);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-5.6-sol");
        assert_eq!(models[0].vendor, Vendor::Codex);
    }

    #[test]
    fn claude_reports_what_each_alias_resolves_to_except_default() {
        let models = claude_models_from_initialize(&json!({ "models": [
            { "value": "default", "resolvedModel": "claude-opus-5-5[1m]" },
            { "value": "opus[1m]", "resolvedModel": "claude-opus-5-5[1m]" },
            { "value": "claude-fable-5-1", "resolvedModel": "claude-fable-5-1" },
            { "value": "sonnet" },
        ] }));
        let resolved: Vec<Option<&str>> =
            models.iter().map(|m| m.resolved_model.as_deref()).collect();
        // `default` is a setting, not a model; an id that resolves to itself says nothing new.
        assert_eq!(
            resolved,
            vec![None, Some("claude-opus-5-5[1m]"), None, None]
        );
    }

    #[test]
    fn each_vendors_effort_levels_are_read_and_a_bad_one_is_dropped() {
        let claude = claude_models_from_initialize(&json!({ "models": [
            { "value": "opus", "supportsEffort": true,
              "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max", "Bad Level"] },
            { "value": "haiku", "supportsEffort": false },
            { "value": "sonnet" },
        ] }));
        assert_eq!(
            claude[0].efforts.as_deref(),
            Some(&["low", "medium", "high", "xhigh", "max"].map(String::from)[..])
        );
        // A model that takes no effort says so, and the picker offers nothing for it.
        assert_eq!(claude[1].efforts.as_deref(), Some(&[][..]));
        // Silence is not "none": the picker falls back to the vendor's usual levels.
        assert_eq!(claude[2].efforts, None);

        let codex = codex_models_from_list(&json!({ "data": [
            { "id": "gpt-5.6-sol", "displayName": "Sol",
              "supportedReasoningEfforts": [
                  { "reasoningEffort": "low", "description": "fast" },
                  { "reasoningEffort": "high", "description": "deep" },
                  { "description": "no level" }],
              "defaultReasoningEffort": "medium" },
        ] }));
        assert_eq!(
            codex[0].efforts.as_deref(),
            Some(&["low", "high"].map(String::from)[..])
        );
        assert_eq!(codex[0].default_effort.as_deref(), Some("medium"));
    }

    #[test]
    fn a_vendor_list_longer_than_the_cap_is_truncated() {
        let entries: Vec<Value> = (0..MAX_MODELS_PER_VENDOR + 10)
            .map(|i| json!({ "value": format!("m{i}") }))
            .collect();
        let models = claude_models_from_initialize(&json!({ "models": entries }));
        assert_eq!(models.len(), MAX_MODELS_PER_VENDOR);
    }

    fn model(id: &str) -> MachineModel {
        MachineModel {
            vendor: Vendor::Claude,
            id: id.to_string(),
            label: id.to_string(),
            description: None,
            source: ModelSource::Vendor,
            origin: Some(ModelOrigin::Cli),
            efforts: None,
            default_effort: None,
            resolved_model: None,
        }
    }

    #[test]
    fn a_harvest_survives_until_the_executable_changes() {
        // `claude` updates itself in place, so the path is identical across an upgrade and a
        // path-keyed memo would keep advertising models the new build may have retired.
        let size = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(10));
        let on_disk = std::sync::Arc::clone(&size);
        let catalog = ModelCatalog::with_stamp(move |_| {
            Some(Stamp {
                len: on_disk.load(std::sync::atomic::Ordering::SeqCst),
                modified_ms: 0,
            })
        });
        let stamp = catalog.stamp_of("/usr/bin/claude");
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            stamp,
            vec![model("opus")],
        );
        assert_eq!(catalog.get(Vendor::Claude, "/usr/bin/claude").len(), 1);
        size.store(11, std::sync::atomic::Ordering::SeqCst);
        assert!(
            catalog.get(Vendor::Claude, "/usr/bin/claude").is_empty(),
            "an in-place upgrade must drop the harvest"
        );
    }

    #[test]
    fn an_unstampable_path_keeps_its_harvest() {
        // The codex resolver's last resort is a bare `codex` for the OS to find, whose
        // `fs::metadata` never resolves. Discarding on that basis would mean the harvest never
        // survived the session that made it.
        let catalog = ModelCatalog::with_stamp(|_| None);
        catalog.record(Vendor::Codex, "codex", None, vec![model("gpt")]);
        assert_eq!(catalog.get(Vendor::Codex, "codex").len(), 1);
    }

    #[test]
    fn an_empty_harvest_does_not_erase_a_good_one() {
        // A slow handshake and a vendor with no models look identical from here, and replacing a
        // working list with nothing would empty every client's menu for the daemon's whole life.
        let catalog = ModelCatalog::with_stamp(stamped(1));
        let stamp = catalog.stamp_of("/usr/bin/claude");
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            stamp,
            vec![model("opus")],
        );
        catalog.record(Vendor::Claude, "/usr/bin/claude", stamp, Vec::new());
        assert_eq!(catalog.get(Vendor::Claude, "/usr/bin/claude").len(), 1);
    }

    #[test]
    fn an_upgrade_between_the_spawn_and_the_answer_does_not_look_current() {
        // The window an independent review found: `claude` upgrades itself in place, so the binary
        // that starts a session can be replaced before its handshake answers. Stamping the answer
        // with what is on disk *then* would file the old build's models under the new build's
        // identity, where `get` reads them as current for the rest of the daemon's life.
        let size = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(10));
        let on_disk = std::sync::Arc::clone(&size);
        let catalog = ModelCatalog::with_stamp(move |_| {
            Some(Stamp {
                len: on_disk.load(std::sync::atomic::Ordering::SeqCst),
                modified_ms: 0,
            })
        });
        // The session starts, and takes the stamp of the binary it is driving.
        let at_spawn = catalog.stamp_of("/usr/bin/claude");
        // The binary is replaced while the handshake is in flight.
        size.store(11, std::sync::atomic::Ordering::SeqCst);
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            at_spawn,
            vec![model("opus")],
        );
        assert!(
            catalog.get(Vendor::Claude, "/usr/bin/claude").is_empty(),
            "a list harvested from a binary that has since been replaced read as current"
        );
    }

    #[test]
    fn a_string_no_picker_could_use_costs_its_entry_and_not_the_list() {
        // Neither vendor comes close to the bound (the longest recorded claude description is 78
        // bytes), so a string over it is a reply this code has misread. A control character in an
        // *id* matters more than its length: the id is passed to a vendor CLI as an argument.
        let huge = "x".repeat(MAX_MODEL_STRING_BYTES + 1);
        let response = json!({
            "models": [
                { "value": huge },
                { "value": "with\nnewline" },
                { "value": "opus", "displayName": huge, "description": "with\u{7f}del" },
            ],
        });
        let models = claude_models_from_initialize(&response);
        assert_eq!(models.len(), 1, "{models:?}");
        assert_eq!(models[0].id, "opus");
        // The unusable label and description are dropped, not the model: the id is what a spawn
        // needs, and the label falls back to it.
        assert_eq!(models[0].label, "opus");
        assert_eq!(models[0].description, None);

        // Same rule on the other vendor's parse, asserted separately rather than assumed to track.
        let result = json!({ "data": [{ "id": "with\rreturn" }, { "id": "gpt-5.6-sol" }] });
        let codex = codex_models_from_list(&result);
        assert_eq!(codex.len(), 1);
        assert_eq!(codex[0].id, "gpt-5.6-sol");
    }

    #[test]
    fn a_vendors_models_are_deduplicated_and_ordered() {
        // Two adapters for one vendor may resolve two paths; the advertisement must not depend on
        // which the map iterated first.
        let catalog = ModelCatalog::with_stamp(stamped(1));
        catalog.record(
            Vendor::Claude,
            "/a/claude",
            catalog.stamp_of("/a/claude"),
            vec![model("sonnet"), model("opus")],
        );
        catalog.record(
            Vendor::Claude,
            "/b/claude",
            catalog.stamp_of("/b/claude"),
            vec![model("opus")],
        );
        let ids: Vec<String> = catalog
            .for_vendor(Vendor::Claude)
            .into_iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(ids, vec!["opus".to_string(), "sonnet".to_string()]);
        assert!(
            catalog.for_vendor(Vendor::Codex).is_empty(),
            "vendors do not bleed into each other"
        );
    }

    #[test]
    fn a_vendor_nothing_has_tried_reports_no_harvest_at_all() {
        // The distinction the whole outcome field exists for. "Never attempted" is *absence* from
        // the list, so it stays readable as something other than a failure.
        let catalog = ModelCatalog::with_stamp(stamped(1));
        assert!(catalog.harvest_of(Vendor::Claude).is_none());
        assert!(catalog.harvests().is_empty());
    }

    #[test]
    fn a_successful_harvest_files_ok_beside_the_list() {
        let catalog = ModelCatalog::with_stamp(stamped(1));
        let stamp = catalog.stamp_of("/usr/bin/claude");
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            stamp,
            vec![model("opus")],
        );
        let harvest = catalog.harvest_of(Vendor::Claude).expect("an outcome");
        assert_eq!(harvest.outcome, ModelHarvestOutcome::Ok);
        assert_eq!(harvest.detail, None);
        assert_eq!(harvest.vendor, Vendor::Claude);
    }

    #[test]
    fn an_empty_harvest_is_reported_as_empty_rather_than_as_silence() {
        // This is the first of the three swallowed failures: `record` returns early on an empty
        // list, so a vendor that answered with no models was indistinguishable from one that had
        // never been asked. The list is still not replaced -- only the outcome is filed.
        let catalog = ModelCatalog::with_stamp(stamped(1));
        let stamp = catalog.stamp_of("/usr/bin/claude");
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            stamp,
            vec![model("opus")],
        );
        catalog.record(Vendor::Claude, "/usr/bin/claude", stamp, Vec::new());
        assert_eq!(
            catalog.get(Vendor::Claude, "/usr/bin/claude").len(),
            1,
            "the good list stands"
        );
        assert_eq!(
            catalog
                .harvest_of(Vendor::Claude)
                .expect("an outcome")
                .outcome,
            ModelHarvestOutcome::Empty
        );
    }

    #[test]
    fn a_failure_is_recorded_without_touching_the_list_it_could_not_replace() {
        // A timeout must not empty a menu that a previous session filled -- the failure is a
        // statement about the *attempt*, not about the machine's capability.
        let catalog = ModelCatalog::with_stamp(stamped(1));
        let stamp = catalog.stamp_of("/usr/bin/claude");
        catalog.record(
            Vendor::Claude,
            "/usr/bin/claude",
            stamp,
            vec![model("opus")],
        );
        catalog.record_outcome(
            Vendor::Claude,
            ModelHarvestOutcome::TimedOut,
            Some("no initialize inside 30s".to_string()),
        );
        assert_eq!(catalog.get(Vendor::Claude, "/usr/bin/claude").len(), 1);
        let harvest = catalog.harvest_of(Vendor::Claude).expect("an outcome");
        assert_eq!(harvest.outcome, ModelHarvestOutcome::TimedOut);
        assert_eq!(harvest.detail.as_deref(), Some("no initialize inside 30s"));
    }

    #[test]
    fn the_latest_attempt_wins_in_both_directions() {
        // A recovery has to be visible, or a machine that failed once reads as broken forever; and
        // a fresh failure has to overwrite an older success, or the field would lie the other way.
        let catalog = ModelCatalog::with_stamp(stamped(1));
        catalog.record_outcome(
            Vendor::Codex,
            ModelHarvestOutcome::VendorError,
            Some("no".into()),
        );
        catalog.record(
            Vendor::Codex,
            "codex",
            catalog.stamp_of("codex"),
            vec![model("gpt")],
        );
        assert_eq!(
            catalog
                .harvest_of(Vendor::Codex)
                .expect("an outcome")
                .outcome,
            ModelHarvestOutcome::Ok
        );
        catalog.record_outcome(Vendor::Codex, ModelHarvestOutcome::TimedOut, None);
        assert_eq!(
            catalog
                .harvest_of(Vendor::Codex)
                .expect("an outcome")
                .outcome,
            ModelHarvestOutcome::TimedOut
        );
    }

    #[test]
    fn harvests_are_ordered_so_a_client_diffing_records_sees_no_phantom_change() {
        let catalog = ModelCatalog::with_stamp(stamped(1));
        catalog.record_outcome(Vendor::Gemini, ModelHarvestOutcome::Unsupported, None);
        catalog.record_outcome(Vendor::Claude, ModelHarvestOutcome::Ok, None);
        catalog.record_outcome(Vendor::Codex, ModelHarvestOutcome::TimedOut, None);
        let vendors: Vec<Vendor> = catalog.harvests().into_iter().map(|h| h.vendor).collect();
        assert_eq!(vendors, vec![Vendor::Claude, Vendor::Codex, Vendor::Gemini]);
    }

    #[test]
    fn an_unreadable_detail_is_dropped_rather_than_copied_onto_the_wire() {
        // Same rule the ids and labels get, and for the same reason: this string is copied onto
        // every `machine.models.result`, and a vendor message with a megabyte in it is a reply this
        // code has misread. The *outcome* survives -- it is the part a client branches on.
        let catalog = ModelCatalog::with_stamp(stamped(1));
        catalog.record_outcome(
            Vendor::Codex,
            ModelHarvestOutcome::VendorError,
            Some("x".repeat(MAX_MODEL_STRING_BYTES + 1)),
        );
        let harvest = catalog.harvest_of(Vendor::Codex).expect("an outcome");
        assert_eq!(harvest.outcome, ModelHarvestOutcome::VendorError);
        assert_eq!(
            harvest.detail, None,
            "an unusable detail must not reach the wire"
        );
    }

    /// **Which duplicate wins is stable**, not whichever the `HashMap` iterated first.
    ///
    /// Two executables reporting one id with different labels is the case that makes the difference
    /// visible; a client diffing machine records must not see a change nothing caused. (Raised by an
    /// independent review.)
    ///
    /// # Why this shape, and not a loop over one catalog
    ///
    /// The first version of this test read one catalog twenty times and **survived deleting the
    /// sort** — `std::collections::HashMap` seeds its `RandomState` once per instance, so twenty
    /// reads of one map see one order and a loop proves only that the map is not reshuffling itself.
    /// A fresh catalog per attempt is what varies the order, and eight paths per attempt is what
    /// makes an unsorted answer overwhelmingly unlikely to be the alphabetically first one: an
    /// unsorted implementation passes an attempt with probability about 1/8, so it passes twelve
    /// attempts with probability about 1e-11. Recorded because the flaw was found by mutation and
    /// not by reading.
    #[test]
    fn the_winning_duplicate_does_not_depend_on_map_order() {
        const ATTEMPTS: usize = 12;
        // `/a` sorts first; the rest exist only to give an unsorted implementation somewhere else to
        // land. Registered in an order that is not the sorted one, so the input does not do the
        // sorting for us.
        let paths = [
            "/h/claude",
            "/c/claude",
            "/a/claude",
            "/g/claude",
            "/b/claude",
            "/e/claude",
            "/f/claude",
            "/d/claude",
        ];
        for attempt in 0..ATTEMPTS {
            let catalog = ModelCatalog::with_stamp(stamped(1));
            for path in paths {
                let mut entry = model("opus");
                entry.label = format!("from {path}");
                catalog.record(Vendor::Claude, path, catalog.stamp_of(path), vec![entry]);
            }
            let winner = catalog
                .for_vendor(Vendor::Claude)
                .into_iter()
                .find(|m| m.id == "opus")
                .expect("opus");
            assert_eq!(
                winner.label, "from /a/claude",
                "attempt {attempt} resolved the duplicate from map order rather than a stable rule"
            );
        }
    }

    /// A refresh files the CLI's list and the endpoint's under separate keys; an id both listed is
    /// one entry, and it is the command line's — its label, and `origin: cli` — **whichever key
    /// sorts first**. Checked with an executable on each side of `endpoint:` in key order.
    #[test]
    fn an_id_both_sides_listed_keeps_the_command_lines_entry() {
        for executable in [
            "/usr/local/bin/claude",
            "~/bin/claude",
            r"f:\tools\claude.exe",
        ] {
            an_id_both_sides_listed_keeps_the_command_lines_entry_at(executable);
        }
    }

    fn an_id_both_sides_listed_keeps_the_command_lines_entry_at(executable: &str) {
        let catalog = ModelCatalog::with_stamp(|_| None);
        let mut cli = model("claude-opus-5-5");
        cli.label = "Opus 5.5".to_string();
        let mut endpoint = model("claude-opus-5-5");
        endpoint.origin = Some(ModelOrigin::Endpoint);
        let mut only_endpoint = model("claude-fable-5-1");
        only_endpoint.origin = Some(ModelOrigin::Endpoint);
        // Filed first, as `harvest_with_endpoint` does: the endpoint is asked before the CLI.
        catalog.record_list(
            Vendor::Claude,
            "endpoint:https://gw.example",
            None,
            vec![endpoint, only_endpoint],
        );
        catalog.record_list(Vendor::Claude, executable, None, vec![cli]);
        let listed = catalog.for_vendor(Vendor::Claude);
        assert_eq!(listed.len(), 2);
        let both = listed
            .iter()
            .find(|m| m.id == "claude-opus-5-5")
            .expect("listed");
        assert_eq!(both.origin, Some(ModelOrigin::Cli));
        assert_eq!(both.label, "Opus 5.5");
        let probed = listed
            .iter()
            .find(|m| m.id == "claude-fable-5-1")
            .expect("listed");
        assert_eq!(probed.origin, Some(ModelOrigin::Endpoint));
    }
}
