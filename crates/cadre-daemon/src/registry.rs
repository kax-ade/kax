//! `packages/daemon/src/registry.ts` — which vendors this build supports, and which of them this
//! *machine* can actually run.
//!
//! The pair `supported_vendors` / `available_vendors` is the whole point of the file: the first is
//! the product fact ("CADRE knows how to drive codex") and is useless as an advertisement, which is
//! the mistake the split exists to stop repeating.
//!
//! # One divergence, and what it costs
//!
//! The TypeScript memoizes probes **by function identity**, because two adapters for one vendor
//! usually share one probe closure and a *miss* is deliberately never cached inside the probe
//! itself. Rust has no analogue: `probe()` is a trait method, and two adapters sharing an
//! implementation do not share a callable value that can be used as a map key. The memo is
//! therefore absent. It was a `PATH`-walk count optimisation and nothing else — the answers are
//! identical, because reason de-duplication (a vendor's adapters usually fail for the *same*
//! reason) is done separately, on the strings, exactly as in the TypeScript.

use std::collections::BTreeMap;
use std::sync::Arc;

use cadre_protocol::generated::{MachineCapability, SessionMode, Vendor, VendorUnavailable};

use crate::adapter::{AdapterAvailability, AgentAdapter};

/// An adapter with no declared mode is an `sdk` one — every adapter shipped before the split.
fn mode_of(adapter: &dyn AgentAdapter) -> SessionMode {
    adapter.capabilities().mode.unwrap_or(SessionMode::Sdk)
}

/// The adapter id a `session.spawn` naming none resolves to.
///
/// `pub(crate)` because `ops.rs` builds a *hint* out of the same fact when nothing resolves, and
/// two tables answering "what would you have picked?" is how a refusal comes to name an adapter
/// the registry would never have chosen.
///
/// **`gemini` is the first vendor whose default is not an `sdk` driver** — it has only the ACP
/// one — so a reader must not infer a mode from this.
///
/// **Read off the provider descriptor** (`cadre_protocol::providers`): the first *enabled* session
/// driver of the vendor's provider. This is the seam a dynamic provider registry (Stage 6 of the
/// plugin-composition design) extends — a worker-backed provider contributes a descriptor whose
/// default driver id names its supervised worker, and this lookup stays the one answer to "what
/// would a spawn naming no adapter have picked".
pub(crate) fn default_adapter_id(vendor: Vendor) -> &'static str {
    cadre_protocol::providers::descriptor(vendor).default_driver()
}

fn vendor_str(vendor: Vendor) -> &'static str {
    cadre_protocol::binding::vendor_wire_name(vendor)
}

fn mode_str(mode: SessionMode) -> &'static str {
    match mode {
        SessionMode::Sdk => "sdk",
        SessionMode::Pty => "pty",
        SessionMode::Acp => "acp",
    }
}

/// Stable order for an advertisement: a client diffing machine records must see registration order,
/// and map iteration order, make no difference.
fn sort_capabilities(mut entries: Vec<MachineCapability>) -> Vec<MachineCapability> {
    entries.sort_by(|a, b| {
        vendor_str(a.vendor)
            .cmp(vendor_str(b.vendor))
            .then_with(|| mode_str(a.mode).cmp(mode_str(b.mode)))
    });
    entries
}

/// What one daemon says it can run, answered in a single pass over the adapter probes.
///
/// The three fields are one statement, not three: `capabilities` and `unavailable` partition the
/// supported vendors, and `adapters` refines `capabilities` by mode.
/// `Default` is "this machine advertises nothing", which is a **statement a caller may need to
/// make**: a host built with no registry attached has genuinely learned nothing, and the honest
/// answer is an empty advertisement rather than a panic. Derived rather than hand-written so a sixth
/// field cannot be forgotten here while every other construction site is updated.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AdapterAdvertisement {
    /// Vendors with a registered adapter *and* a program this machine can launch.
    pub capabilities: Vec<Vendor>,
    /// The `(vendor, mode)` refinement of [`AdapterAdvertisement::capabilities`].
    pub adapters: Vec<MachineCapability>,
    /// Supported vendors this machine cannot launch, with the reason — `daemon.info` only.
    pub unavailable: Vec<VendorUnavailable>,
    /// What each launchable vendor can be started with, as far as a past session of it has learned.
    ///
    /// **A fourth field rather than a widening of `adapters`**, because the two answer different
    /// questions and one of them is knowable at boot while the other is not: `adapters` comes from a
    /// probe and is complete the moment the daemon starts, while this is *harvested from sessions*
    /// and is empty until the machine has run one. Folding a lazily-filled list into an
    /// eagerly-known one would make `adapters` mean "as much as we have found out so far", which is
    /// exactly the ambiguity the `supported`/`available` split in this file's header exists to stop.
    ///
    /// **Only launchable vendors contribute.** Offering a model for a vendor that is in
    /// `unavailable` would put a choice in a picker whose every use ends in the spawn failure the
    /// `unavailable` list is there to pre-empt.
    ///
    /// Empty is meaningful and must reach the wire as *absent*: see the two send sites, which omit
    /// the field rather than send `[]`.
    pub models: Vec<cadre_protocol::generated::MachineModel>,
    /// What became of each launchable vendor's **last** harvest attempt — the field that makes
    /// `models` readable.
    ///
    /// **A fifth field rather than a shape on `models`**, because it answers a question about the
    /// *attempt* and `models` answers one about the machine. An empty `models` used to be two
    /// statements wearing one shape ("nothing has been asked" and "something was asked and it
    /// failed"), and a client with no way to tell them apart could only ever offer the first, which
    /// is a lie half the time.
    ///
    /// **A vendor absent from this list has had no harvest attempted.** That is the "not yet" case,
    /// and keeping it as *absence* rather than as an explicit outcome is what stops a reader
    /// treating a fresh daemon as a broken one. Only launchable vendors contribute, for the same
    /// reason `models` restricts itself to them.
    pub harvest: Vec<cadre_protocol::generated::MachineModelHarvest>,
}

/// Registration order is preserved, and it is not cosmetic: [`AdapterRegistry::resolve_for_mode`]
/// documents that with several candidates, registration order decides. A `HashMap` would make that
/// arbitrary and a `BTreeMap` would make it alphabetical — both are a different rule wearing the
/// same code.
#[derive(Default)]
pub struct AdapterRegistry {
    by_id: Vec<(String, Arc<dyn AgentAdapter>)>,
}

impl AdapterRegistry {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// `Map.set` semantics: re-registering an id replaces in place rather than appending, so a
    /// replacement does not quietly move to the back of the resolution order.
    pub fn register(&mut self, adapter: Arc<dyn AgentAdapter>) {
        let id = adapter.id().to_string();
        match self.by_id.iter_mut().find(|(existing, _)| *existing == id) {
            Some(slot) => slot.1 = adapter,
            None => self.by_id.push((id, adapter)),
        }
    }

    /// The adapters a model harvest should ask, for one vendor or for all of them.
    ///
    /// **One per vendor, not one per adapter**, and that is the whole reason this is a method rather
    /// than a filter at the call site. A vendor has several adapters — claude has `sdk` and `pty` —
    /// and they share one process-wide [`cadre_adapter::models::ModelCatalog`], keyed on the
    /// executable rather than on the adapter. So asking both would start two `claude` processes to
    /// fill one memo, and the second would find the first's answer already there. Registration order
    /// decides which one is asked, exactly as [`Self::resolve`] lets it decide.
    ///
    /// `None` asks every vendor this build supports, which is what a settings page recovering from
    /// an upgrade wants: it cannot know which vendor went stale until it has asked.
    #[must_use]
    pub fn harvesters(&self, vendor: Option<Vendor>) -> Vec<Arc<dyn AgentAdapter>> {
        let mut out: Vec<Arc<dyn AgentAdapter>> = Vec::new();
        for (_, adapter) in &self.by_id {
            if vendor.is_some_and(|wanted| adapter.vendor() != wanted) {
                continue;
            }
            if out.iter().any(|seen| seen.vendor() == adapter.vendor()) {
                continue;
            }
            out.push(Arc::clone(adapter));
        }
        out
    }

    /// Every vendor this build has an adapter for, whether or not the machine can run it.
    #[must_use]
    pub fn supported_vendors(&self) -> Vec<Vendor> {
        let mut seen: Vec<Vendor> = Vec::new();
        for (_, adapter) in &self.by_id {
            if !seen.contains(&adapter.vendor()) {
                seen.push(adapter.vendor());
            }
        }
        seen.sort_by_key(|v| vendor_str(*v));
        seen
    }

    /// What this daemon can run **on this machine**, in one pass over the probes.
    ///
    /// One method rather than three, because the three answers have to agree and because a probe is
    /// not free (a `PATH` walk per vendor executable). Asking separately could, in principle, return
    /// a vendor as both runnable and not.
    ///
    /// A vendor is available when **any** of its adapters can run.
    #[must_use]
    pub fn advertisement(&self) -> AdapterAdvertisement {
        // `None` in the value position means "known good" — the TypeScript's `null`. A vendor that
        // has ever probed available can never fall back to unavailable within one pass.
        let mut reasons_by_vendor: Vec<(Vendor, Option<Vec<String>>)> = Vec::new();
        let mut modes: BTreeMap<String, MachineCapability> = BTreeMap::new();
        // Keyed by `(vendor, id)` so two adapters for one vendor contribute one entry per model
        // rather than two, and so the order is the map's rather than registration's — a client
        // diffing machine records must not see a change because an adapter was registered earlier.
        let mut models: BTreeMap<(String, String), cadre_protocol::generated::MachineModel> =
            BTreeMap::new();
        // Keyed by vendor and ordered by it, like `models`: two adapters for one vendor describe
        // one machine's one harvest, and a client diffing records must not see a change because a
        // map iterated differently. Last registration wins where both answer, which is the same
        // arbitrary-but-stable rule `ModelCatalog` applies — and in practice they read the same
        // process-wide catalog, so there is nothing to disagree about.
        let mut harvest: BTreeMap<String, cadre_protocol::generated::MachineModelHarvest> =
            BTreeMap::new();
        for (_, adapter) in &self.by_id {
            let availability = adapter.probe().unwrap_or(AdapterAvailability::Available);
            let vendor = adapter.vendor();
            let slot = match reasons_by_vendor.iter().position(|(v, _)| *v == vendor) {
                Some(index) => index,
                None => {
                    reasons_by_vendor.push((vendor, Some(Vec::new())));
                    reasons_by_vendor.len() - 1
                }
            };
            match availability {
                AdapterAvailability::Available => {
                    reasons_by_vendor[slot].1 = None;
                    let entry = MachineCapability {
                        vendor,
                        mode: mode_of(adapter.as_ref()),
                    };
                    modes.insert(
                        format!("{}:{}", vendor_str(entry.vendor), mode_str(entry.mode)),
                        entry,
                    );
                    // Collected in the `Available` arm alone, so an uninstalled vendor's leftover
                    // harvest — a `claude` that was uninstalled after a session ran — cannot go on
                    // being offered in a picker.
                    for model in adapter.models() {
                        models.insert(
                            (vendor_str(model.vendor).to_string(), model.id.clone()),
                            model,
                        );
                    }
                    // In the `Available` arm for the same reason the models are: an uninstalled
                    // vendor's leftover harvest state describes a machine that can no longer run it,
                    // and reporting a stale failure for a vendor nothing can spawn is noise a reader
                    // cannot act on.
                    if let Some(entry) = adapter.harvest() {
                        harvest.insert(vendor_str(entry.vendor).to_string(), entry);
                    }
                }
                AdapterAvailability::Unavailable(reason) => {
                    // De-duplicated: a vendor's adapters usually fail for the *same* reason (both
                    // Claude adapters resolve the same `claude`), and printing it twice reads as two
                    // problems.
                    if let Some(reasons) = reasons_by_vendor[slot].1.as_mut() {
                        if !reasons.contains(&reason) {
                            reasons.push(reason);
                        }
                    }
                }
            }
        }
        // Sorted, like `adapters`, and for the same reason: a client diffing machine records must
        // not see a change because a map iterated differently.
        reasons_by_vendor.sort_by_key(|(vendor, _)| vendor_str(*vendor));
        let mut capabilities = Vec::new();
        let mut unavailable = Vec::new();
        for (vendor, reasons) in reasons_by_vendor {
            match reasons {
                None => capabilities.push(vendor),
                Some(reasons) => {
                    unavailable.push(VendorUnavailable {
                        vendor,
                        reason: reasons.join(" "),
                    });
                }
            }
        }
        AdapterAdvertisement {
            capabilities,
            adapters: sort_capabilities(modes.into_values().collect()),
            unavailable,
            models: models.into_values().collect(),
            harvest: harvest.into_values().collect(),
        }
    }

    /// The vendors this daemon can **actually spawn**. What `daemon.info.result.capabilities` and
    /// `uplink.hello.capabilities` carry, and therefore the input to a capability-filtered spawn
    /// picker whose whole job is to stop someone choosing a machine+vendor that cannot work.
    #[must_use]
    pub fn available_vendors(&self) -> Vec<Vendor> {
        self.advertisement().capabilities
    }

    /// The supported-but-unrunnable remainder, with the reason each vendor cannot run.
    #[must_use]
    pub fn unavailable_vendors(&self) -> Vec<VendorUnavailable> {
        self.advertisement().unavailable
    }

    #[must_use]
    pub fn resolve(
        &self,
        vendor: Vendor,
        adapter_id: Option<&str>,
    ) -> Option<Arc<dyn AgentAdapter>> {
        let id = adapter_id.unwrap_or_else(|| default_adapter_id(vendor));
        self.by_id
            .iter()
            .find(|(existing, _)| existing == id)
            .map(|(_, adapter)| Arc::clone(adapter))
    }

    /// Every `(vendor, mode)` this daemon can actually execute, deduplicated and sorted.
    ///
    /// Derived from the registered adapters rather than from a table, which is the point: a daemon
    /// whose `node-pty` failed to load registers no PTY adapter, and this is the only signal that
    /// says so *before* the user picks a mode.
    #[must_use]
    pub fn available_adapters(&self) -> Vec<MachineCapability> {
        self.advertisement().adapters
    }

    /// Every `(vendor, mode)` this **build** has an adapter for, runnable here or not — what an
    /// install check asks, separately from "is there a `claude` for it to run".
    #[must_use]
    pub fn supported_adapters(&self) -> Vec<MachineCapability> {
        let mut modes: BTreeMap<String, MachineCapability> = BTreeMap::new();
        for (_, adapter) in &self.by_id {
            let entry = MachineCapability {
                vendor: adapter.vendor(),
                mode: mode_of(adapter.as_ref()),
            };
            modes.insert(
                format!("{}:{}", vendor_str(entry.vendor), mode_str(entry.mode)),
                entry,
            );
        }
        sort_capabilities(modes.into_values().collect())
    }

    /// The modes this registry can execute for a vendor, sorted. Used to explain a refusal.
    #[must_use]
    pub fn modes_for(&self, vendor: Vendor) -> Vec<SessionMode> {
        let mut seen: Vec<SessionMode> = Vec::new();
        for (_, adapter) in &self.by_id {
            if adapter.vendor() != vendor {
                continue;
            }
            let mode = mode_of(adapter.as_ref());
            if !seen.contains(&mode) {
                seen.push(mode);
            }
        }
        seen.sort_by_key(|m| mode_str(*m));
        seen
    }

    /// The adapter that can execute `mode` for `vendor` — the resolution a rebind needs.
    ///
    /// **Mode has to be part of resolution, not a label checked afterwards.** [`Self::resolve`] keys
    /// on `(vendor, adapter_id)`, and a session bound in `sdk` mode carries no `adapter_id` at all,
    /// so a `mode: pty` rebind resolved that way returns the *sdk* adapter and then either refuses a
    /// mode the daemon can in fact execute, or — worse — restarts the sdk adapter while recording
    /// `pty`, making the summary and the durable binding row disagree with the running process.
    ///
    /// A pinned `adapter_id` still wins when it can do the job. When it cannot it is *ignored*
    /// rather than fatal, because the pin names a default adapter for the conversation and not the
    /// mode this particular rebind is asking for. With several candidates, registration order
    /// decides.
    #[must_use]
    pub fn resolve_for_mode(
        &self,
        vendor: Vendor,
        mode: SessionMode,
        adapter_id: Option<&str>,
    ) -> Option<Arc<dyn AgentAdapter>> {
        if let Some(id) = adapter_id {
            if let Some((_, pinned)) = self.by_id.iter().find(|(existing, _)| existing == id) {
                if pinned.vendor() == vendor && mode_of(pinned.as_ref()) == mode {
                    return Some(Arc::clone(pinned));
                }
            }
        }
        self.by_id
            .iter()
            .find(|(_, adapter)| adapter.vendor() == vendor && mode_of(adapter.as_ref()) == mode)
            .map(|(_, adapter)| Arc::clone(adapter))
    }
}
