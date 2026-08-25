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
        Self { state_dir: state_dir.into() }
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
    /// `label` is the id, because there is no vendor label to use and a blank row in a picker is
    /// worse than a technical one.
    #[must_use]
    pub fn custom(&self) -> Vec<MachineModel> {
        let config = crate::paths::read_models_config(&self.state_dir);
        let mut out = Vec::new();
        for (vendor_name, ids) in &config.custom {
            let Some(vendor) = vendor_from_wire(vendor_name) else { continue };
            for id in ids.iter().take(MAX_CUSTOM_PER_VENDOR) {
                let id = id.trim();
                // Bounded and control-character-free, by the same rule and for the same reason the
                // vendor harvest applies: this file is hand-edited, so an id somebody pasted a
                // whole document into would otherwise be copied onto every `daemon.info` answer and
                // every `uplink.hello`. Dropped rather than truncated -- a truncated id is a
                // different model. (Raised by an independent review.)
                if id.is_empty() || !cadre_adapter::models::is_wire_safe(id) {
                    continue;
                }
                out.push(MachineModel {
                    vendor,
                    id: id.to_string(),
                    label: id.to_string(),
                    description: None,
                    source: ModelSource::Custom,
                });
            }
        }
        out
    }

    /// Replace one vendor's custom ids on disk, optionally only if the stored list has not moved.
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
        ids: &[String],
        expected: Option<&str>,
    ) -> std::io::Result<PathBuf> {
        crate::paths::set_custom_models(&self.state_dir, vendor_wire_name(vendor), ids, expected)
    }

    /// The token that describes this vendor's stored list right now.
    #[must_use]
    pub fn version(&self, vendor: Vendor) -> String {
        crate::paths::custom_models_version(&crate::paths::read_custom_models(
            &self.state_dir,
            vendor_wire_name(vendor),
        ))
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

/// Add the built-in floor to an advertisement, filling only what nothing else has claimed.
///
/// **Called last, after the vendor harvests and after [`ModelsStore::merge_into`]**, and the
/// ordering is the whole design rather than an implementation detail. It gives the floor the
/// *lowest* precedence of the three sources, which is what makes it safe:
///
/// - a **harvested** entry wins, because it carries the vendor's own label and describes the binary
///   actually installed — replacing a measurement with a shipped guess is the one thing a floor must
///   never do;
/// - a **custom** entry wins too, because a user who wrote an id into `config.json` asked for it by
///   name, and silently substituting our row for theirs would take a decision away from them.
///
/// So the floor is only ever the answer to "nobody else has anything to say about this id".
///
/// **Only launchable vendors contribute**, by the same rule `merge_into` applies and for the same
/// reason: a picker row for a vendor with no executable produces exactly the spawn failure
/// `unavailable` exists to pre-empt. A machine with an empty `capabilities` therefore still
/// advertises no models, which stays consistent — it can launch nothing.
pub fn merge_builtin_floor(advertisement: &mut AdapterAdvertisement) {
    for vendor in advertisement.capabilities.clone() {
        // **A vendor that has answered gets no floor at all**, not merely no duplicate rows.
        //
        // Skipping only exact-id collisions was the first version of this and it was wrong, which an
        // independent review caught: it leaves every builtin id the vendor *omitted* standing, so an
        // id the vendor retired keeps its row for as long as CADRE ships the table. Claude's own
        // list is short aliases (`default`, `sonnet`), so the union was five hardcoded rows glued
        // permanently beside whatever the vendor really said — a floor that never lifts is not a
        // floor, it is a second, unaccountable catalogue.
        //
        // `Ok` is the only outcome that means "the vendor has spoken and what it said is the list".
        // A timeout, an error, an empty answer, a vendor this build cannot read, or an outcome
        // invented by a newer peer all leave the machine with nothing better than the table — which
        // is the situation the table exists for — so every one of them keeps the floor.
        if advertisement.harvest.iter().any(|entry| {
            entry.vendor == vendor
                && entry.outcome == cadre_protocol::generated::ModelHarvestOutcome::Ok
        }) {
            continue;
        }
        for model in cadre_protocol::builtin_models::builtin_models(vendor) {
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
            Some(result(store, advertised(), cmd.request_id.clone()))
        }
        ClientCommand::MachineModelsWriteCmd(cmd) => {
            if !may_write {
                return Some(error(
                    "only the machine's owner can change which models it offers",
                    cmd.request_id.clone(),
                    now,
                ));
            }
            match store.set(cmd.vendor, &cmd.ids, cmd.expected_version.as_deref()) {
                // The state *after* the write, so a client never has to re-read to learn what it
                // now has, and two clients editing one machine converge on the daemon's answer
                // rather than on what each of them sent.
                Ok(_) => Some(result(store, advertised(), cmd.request_id.clone())),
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
/// **`modelVersions` is read after the write, from the same store the write went through.** A token
/// taken before it would describe a state this frame does not carry, and the client would send it
/// back on its next edit and be refused for a race that never happened.
fn result(
    store: &ModelsStore,
    advertised: AdapterAdvertisement,
    request_id: Option<String>,
) -> DaemonEvent {
    DaemonEvent::MachineModelsResult(MachineModelsResult {
        r#type: MachineModelsResult::TYPE.to_string(),
        models: advertised.models,
        harvest: Some(advertised.harvest),
        model_versions: Some(store.versions()),
        request_id,
    })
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
fn error(message: &str, request_id: Option<String>, now: &dyn Fn() -> String) -> DaemonEvent {
    DaemonEvent::SessionEvent(SessionEvent {
        r#type: SessionEvent::TYPE.to_string(),
        session_id: VCS_SESSION_ID.to_string(),
        // Out of band: this belongs to no session's numbered stream, so it must not consume a seq
        // any client is using to detect gaps.
        seq: cadre_daemon::manager::OUT_OF_BAND_SEQ,
        ts: now(),
        request_id,
        event: SessionEventEvent { kind: EventKind::Error, data: Some(serde_json::json!({ "message": message })) },
    })
}

/// What a `machine.models.read` should report — **the whole advertisement**, not just its models.
///
/// It used to be `Fn() -> Vec<MachineModel>`, and widening it is what lets `models` and `harvest`
/// come from one reading. Two closures would be two readings, and a reply that paired last minute's
/// list with this minute's outcome is exactly the kind of quiet disagreement this module's header
/// argues against elsewhere.
pub type AdvertisedModels = Arc<dyn Fn() -> AdapterAdvertisement + Send + Sync>;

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
        Self { inner, store, advertised, role_for, now }
    }
}

impl cadre_forwarder::ForwarderHost for RelayModelsHost {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.inner.list_sessions()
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
                // The Providers page's pair, answered by the same decorator under the same role
                // rule. A host of its own would be a second copy of this whole delegation and a
                // second answer to "who may change this machine's configuration".
                let advertised = Arc::clone(&self.advertised);
                let providers = crate::providers::ProvidersStore::new(self.store.state_dir());
                if let Some(event) = crate::providers::answer(
                    &providers,
                    &move || advertised(),
                    may_write,
                    &*self.now,
                    &command,
                ) {
                    caller.reply(event);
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

    fn handle_signal(&self, signal: cadre_protocol::generated::SignalMessage) {
        self.inner.handle_signal(signal);
    }
}

#[cfg(test)]
mod tests {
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
        }
    }

    #[test]
    fn a_write_round_trips_through_the_file() {
        let dir = temp_dir("round-trip");
        let store = ModelsStore::new(&dir);
        assert!(store.custom().is_empty(), "nothing configured yet");
        store.set(Vendor::Claude, &["claude-opus-5[1m]".to_string()], None).expect("write");
        let custom = store.custom();
        assert_eq!(custom.len(), 1);
        assert_eq!(custom[0].id, "claude-opus-5[1m]");
        assert_eq!(custom[0].label, "claude-opus-5[1m]", "a custom id is its own label");
        assert_eq!(custom[0].source, ModelSource::Custom);
        assert_eq!(custom[0].vendor, Vendor::Claude);
    }

    #[test]
    fn a_write_replaces_rather_than_appends_and_an_empty_list_clears() {
        // A whole-list replace is what makes a retried command over a relay safe: an add/remove pair
        // would append a second copy of the same id.
        let dir = temp_dir("replace");
        let store = ModelsStore::new(&dir);
        store.set(Vendor::Claude, &["a".to_string(), "b".to_string()], None).expect("write");
        store.set(Vendor::Claude, &["b".to_string()], None).expect("replace");
        let ids: Vec<String> = store.custom().into_iter().map(|m| m.id).collect();
        assert_eq!(ids, vec!["b".to_string()]);
        store.set(Vendor::Claude, &[], None).expect("clear");
        assert!(store.custom().is_empty());
        // Absence, not a written empty: `{"claude": []}` says nothing a reader could act on.
        let raw = std::fs::read_to_string(crate::paths::config_path(&dir)).expect("read");
        assert!(!raw.contains("claude"), "the key survived as a literal: {raw}");
    }

    #[test]
    fn one_vendors_write_leaves_the_others_alone() {
        let dir = temp_dir("per-vendor");
        let store = ModelsStore::new(&dir);
        store.set(Vendor::Claude, &["opus".to_string()], None).expect("write claude");
        store.set(Vendor::Codex, &["sol".to_string()], None).expect("write codex");
        store.set(Vendor::Claude, &["sonnet".to_string()], None).expect("replace claude");
        let mut pairs: Vec<(Vendor, String)> =
            store.custom().into_iter().map(|m| (m.vendor, m.id)).collect();
        pairs.sort_by(|a, b| a.1.cmp(&b.1));
        assert_eq!(pairs, vec![(Vendor::Codex, "sol".into()), (Vendor::Claude, "sonnet".into())]);
    }

    #[test]
    fn a_write_refuses_an_unparseable_file_rather_than_overwriting_it() {
        // The reader ignores a broken file because a daemon must still boot. A write has the
        // opposite duty: overwriting would silently destroy whatever the user was trying to express.
        let dir = temp_dir("invalid");
        std::fs::write(crate::paths::config_path(&dir), "{ not json").expect("write");
        let store = ModelsStore::new(&dir);
        let err = store.set(Vendor::Claude, &["opus".to_string()], None).expect_err("must refuse");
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
        ModelsStore::new(&dir).set(Vendor::Codex, &["sol".to_string()], None).expect("patch");
        assert_eq!(crate::paths::read_mirror_config(&dir).enabled, Some(false));
        let raw = std::fs::read_to_string(crate::paths::config_path(&dir)).expect("read");
        let value: serde_json::Value = serde_json::from_str(&raw).expect("valid json");
        assert_eq!(value["somethingElse"]["keep"], serde_json::Value::Bool(true));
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
        let ids: Vec<String> = ModelsStore::new(&dir).custom().into_iter().map(|m| m.id).collect();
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
        let ids: Vec<String> = ModelsStore::new(&dir).custom().into_iter().map(|m| m.id).collect();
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
        store.set(Vendor::Gemini, &["gemini-3-pro".to_string()], None).expect("write");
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
        store.set(Vendor::Claude, &["opus".to_string()], None).expect("write");
        let mut ad =
            advertisement(vec![Vendor::Claude], vec![vendor_model(Vendor::Claude, "opus")]);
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
        store.set(Vendor::Codex, &["shared".to_string()], None).expect("write");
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
        let advertised = || advertisement(vec![Vendor::Claude], vec![vendor_model(Vendor::Claude, "opus")]);
        let command = ClientCommand::MachineModelsReadCmd(
            cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                // Addressing, not a check: a daemon can only answer for itself, so it does not
                // compare this against its own id. See the schema.
                machine_id: "m-1".to_string(),
                request_id: Some("r-1".to_string()),
            },
        );
        let answer = answer(&store, &advertised, true, &now, &command).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answer else { panic!("{answer:?}") };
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
            expected_version: expected.map(str::to_string),
            request_id: Some("w-1".to_string()),
        })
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
        let DaemonEvent::MachineModelsResult(result) = answer else { panic!("{answer:?}") };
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
        let answer = answer(&store, &advertised, false, &now, &write_command(&["opus"]))
            .expect("a refusal");
        let DaemonEvent::SessionEvent(event) = answer else { panic!("{answer:?}") };
        assert_eq!(event.session_id, VCS_SESSION_ID);
        assert_eq!(event.request_id.as_deref(), Some("w-1"));
        assert_eq!(event.event.kind, EventKind::Error);
        assert!(store.custom().is_empty(), "a refused write must not reach the disk");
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
        let message = event.event.data.expect("data")["message"].as_str().expect("a message").to_string();
        assert!(message.contains("could not be saved"), "{message}");
    }

    #[test]
    fn the_builtin_floor_fills_a_vendor_nothing_has_harvested() {
        // The user-visible defect: a freshly installed CADRE with no relay and no session yet had
        // an empty picker. The floor is what a machine can always offer.
        let mut ad = advertisement(vec![Vendor::Claude, Vendor::Codex], Vec::new());
        merge_builtin_floor(&mut ad);
        assert!(ad.models.iter().any(|m| m.vendor == Vendor::Claude && m.id == "default"));
        assert!(ad.models.iter().any(|m| m.vendor == Vendor::Codex));
        assert_eq!(ad.models.iter().filter(|m| m.vendor == Vendor::Gemini).count(), 0);
    }

    #[test]
    fn a_harvested_model_is_never_shadowed_by_the_floor() {
        // The property the whole ordering exists to protect. The vendor's own entry carries its
        // real label and describes the binary actually installed; a builtin row of the same id
        // winning would replace a measurement with a guess.
        let mut ad = advertisement(
            vec![Vendor::Claude],
            vec![vendor_model(Vendor::Claude, "claude-opus-4-8")],
        );
        merge_builtin_floor(&mut ad);
        let rows: Vec<&MachineModel> =
            ad.models.iter().filter(|m| m.id == "claude-opus-4-8").collect();
        assert_eq!(rows.len(), 1, "the floor duplicated a harvested id");
        assert_eq!(rows[0].label, "claude-opus-4-8 (vendor)", "the floor shadowed the harvest");
    }

    #[test]
    fn a_custom_id_is_never_shadowed_by_the_floor_either() {
        // The floor is applied *after* the custom merge, so a user who wrote an id the table also
        // names keeps their own row rather than silently losing it to a shipped default.
        let dir = temp_dir("floor-vs-custom");
        let store = ModelsStore::new(&dir);
        store.set(Vendor::Claude, &["claude-haiku-4-5".to_string()], None).expect("write");
        let mut ad = advertisement(vec![Vendor::Claude], Vec::new());
        store.merge_into(&mut ad);
        merge_builtin_floor(&mut ad);
        let rows: Vec<&MachineModel> =
            ad.models.iter().filter(|m| m.id == "claude-haiku-4-5").collect();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].source, ModelSource::Custom, "the floor shadowed a user's own id");
    }

    /// **A successful harvest retires the whole floor for that vendor, not just the ids it repeats.**
    ///
    /// Raised by an independent review, and it is the difference between a floor and a permanent
    /// union. Skipping only exact-id collisions leaves every builtin id the vendor *omitted*
    /// standing -- so a model the vendor retired keeps its row for as long as CADRE ships the table,
    /// and the claim that one session replaces the guess with the truth is only true of the ids both
    /// happen to name. Claude's own list is short aliases (`default`, `sonnet`), so in practice the
    /// union was five hardcoded rows glued permanently to whatever the vendor really said.
    #[test]
    fn a_successful_harvest_retires_the_floor_for_that_vendor() {
        let mut ad = advertisement(
            vec![Vendor::Claude, Vendor::Codex],
            vec![vendor_model(Vendor::Claude, "sonnet")],
        );
        ad.harvest.push(MachineModelHarvest {
            vendor: Vendor::Claude,
            outcome: ModelHarvestOutcome::Ok,
            detail: None,
        });
        merge_builtin_floor(&mut ad);

        let claude: Vec<&str> =
            ad.models.iter().filter(|m| m.vendor == Vendor::Claude).map(|m| m.id.as_str()).collect();
        assert_eq!(claude, vec!["sonnet"], "the floor outlived the harvest that superseded it");
        // Codex has attempted nothing, so its floor still stands -- the suppression is per vendor.
        assert!(ad.models.iter().any(|m| m.vendor == Vendor::Codex && m.id == "gpt-5.6-sol"));
    }

    /// A harvest that **failed** leaves the floor in place, and that asymmetry is the point.
    ///
    /// `Ok` is the only outcome that means "the vendor has spoken, and what it said is the list".
    /// A timeout, an error, an empty answer or a vendor CADRE cannot read at all leave the machine
    /// with nothing better than the table -- which is exactly the situation the table is for.
    #[test]
    fn a_failed_harvest_leaves_the_floor_standing() {
        for outcome in [
            ModelHarvestOutcome::TimedOut,
            ModelHarvestOutcome::VendorError,
            ModelHarvestOutcome::Empty,
            ModelHarvestOutcome::Unsupported,
            // An outcome from a build newer than this one: unknown is not `Ok`, so the floor stays.
            // Erring the other way would empty a picker on a word this build cannot read.
            ModelHarvestOutcome::from("invented-later".to_string()),
        ] {
            let mut ad = advertisement(vec![Vendor::Claude], Vec::new());
            ad.harvest.push(MachineModelHarvest {
                vendor: Vendor::Claude,
                outcome: outcome.clone(),
                detail: None,
            });
            merge_builtin_floor(&mut ad);
            assert!(
                ad.models.iter().any(|m| m.id == "default"),
                "{outcome:?} removed the floor"
            );
        }
    }

    #[test]
    fn the_floor_offers_nothing_for_a_vendor_this_machine_cannot_launch() {
        // Same rule the custom ids get, and for the same reason: a picker row whose every use ends
        // in the spawn failure `unavailable` exists to pre-empt is worse than no row.
        let mut ad = advertisement(Vec::new(), Vec::new());
        merge_builtin_floor(&mut ad);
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
        let command = ClientCommand::MachineModelsReadCmd(
            cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                request_id: Some("r-1".to_string()),
            },
        );
        let answer = answer(&store, &advertised, true, &now, &command).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answer else { panic!("{answer:?}") };
        let harvest = result.harvest.expect("the harvest must reach the client");
        assert_eq!(harvest.len(), 1);
        assert_eq!(harvest[0].outcome, ModelHarvestOutcome::TimedOut);
        assert_eq!(harvest[0].detail.as_deref(), Some("no initialize inside 30s"));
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
        let command = ClientCommand::MachineModelsReadCmd(
            cadre_protocol::generated::MachineModelsReadCmd {
                r#type: cadre_protocol::generated::MachineModelsReadCmd::TYPE.to_string(),
                machine_id: "m-1".to_string(),
                request_id: None,
            },
        );
        let answer = answer(&store, &advertised, true, &now, &command).expect("an answer");
        let DaemonEvent::MachineModelsResult(result) = answer else { panic!("{answer:?}") };
        assert_eq!(result.harvest, Some(Vec::new()));
    }

    #[test]
    fn any_other_command_is_not_this_modules_business() {
        let dir = temp_dir("passthrough");
        let store = ModelsStore::new(&dir);
        let advertised = AdapterAdvertisement::default;
        let command =
            ClientCommand::DaemonInfoCmd(cadre_protocol::generated::DaemonInfoCmd {
                r#type: cadre_protocol::generated::DaemonInfoCmd::TYPE.to_string(),
            });
        assert!(answer(&store, &advertised, true, &now, &command).is_none());
    }
}
