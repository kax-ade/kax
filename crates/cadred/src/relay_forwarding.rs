//! Every relay event reaches the layer that acts on it, through the host chain this daemon builds.
//!
//! `ForwarderHost` gives nearly every method a **no-op default body**, so a host with no manager
//! behind it is not forced to answer events it has no use for. The cost is that a *wrapper* which
//! leaves a method out compiles, warns about nothing, and drops that relay event in silence. That
//! has happened three times in this crate: the broadcast subscription (#177), the machine owner,
//! and issue #1530 — `session.rotate-key` and `session.fork` stopped at `SharedMachineHost` and
//! `ManagerHost`, so the archiver never heard of either. The same audit found `seed_mentions`
//! dropped by six of the seven wrappers.
//!
//! So two kinds of test live here:
//!
//! - [`every_wrapper_forwards_every_host_method`] drives **every** trait method, read from the
//!   trait's own source, through **every** `ForwarderHost` wrapper this crate defines, over a host
//!   that records what reached it. A method added to the trait, or a wrapper added to the crate,
//!   fails it until the forwarding is written.
//! - The chain tests drive a relay `session.rotate-key` and `session.fork` through
//!   [`crate::daemon::binding_host`] — the chain `BindingUplinks::start_one` really builds — down to
//!   the archive boundary.
//!
//! # Mutation log
//!
//! Each mutation was applied alone and the five tests re-run; only the named tests went red.
//!
//! | mutation | tests that went red |
//! |---|---|
//! | `ManagerHost::handle_session_rotate_key` removed | `a_relay_rotate_key_reaches_the_archiver_through_the_chain` |
//! | `SharedMachineHost::handle_session_rotate_key` removed | `a_relay_rotate_key_reaches_the_archiver_through_the_chain`, `every_wrapper_forwards_every_host_method` |
//! | `ManagerHost::handle_session_fork` removed | `a_relay_fork_reaches_the_restorer_through_the_chain` |
//! | `SharedMachineHost::handle_session_fork` removed | `a_relay_fork_reaches_the_restorer_through_the_chain`, `every_wrapper_forwards_every_host_method` |
//! | `.with_machine_identity(..)` dropped from `binding_host` | `a_relay_fork_reaches_the_restorer_through_the_chain` |
//! | the binding check in `handle_session_rotate_key_for` removed | `a_rotate_key_for_another_bindings_session_is_ignored` |
//! | `RelayModelsHost::seed_mentions` removed | `every_wrapper_forwards_every_host_method` |
//! | `SharedMachineHost::default_machine_name` asks the inner host but answers `None` | `every_wrapper_forwards_every_host_method` |
//! | `binding_host` gives every binding the same machine identity | `a_relay_fork_reaches_the_restorer_through_the_chain` |
//! | `drive` stops calling `handle_signal` (a trait method `drive` was not taught) | `the_probe_drives_every_trait_method` |

#[path = "../../cadre-daemon/tests/common/archive.rs"]
mod archive_doubles;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cadre_daemon::testing::{seq_ids, FakeAdapter, FakeAdapterOptions};
use cadre_daemon::ReplyContext;
use cadre_daemon::{AdapterRegistry, Deps, SessionKeyStore, SessionManager};
use cadre_forwarder::host::BoxFuture;
use cadre_forwarder::{Caller, ForwarderHost};
use cadre_protocol::generated::{
    ArchiveVendorSchema, BinaryFrameHeader, ClientCommand, Presence, SessionForkEvent,
    SessionRotateKeyEvent, SessionSpawn, ShareRole, SignalMessage, Vendor,
};
use cadre_shell::ShellManager;
use cadre_transport::host::{EventHandler, Subscription};
use cadre_transport::BinaryFrameMessage;

use archive_doubles::{
    FixedLocate, RecordingArchiveClient, RecordingForkRestorer, TempDir, TestArchiveEnv,
};

// ───────────────────────────────────────────────────── every method, every wrapper

/// The trait's source, read so the list of methods below cannot fall behind the trait.
const HOST_SOURCE: &str = include_str!("../../cadre-forwarder/src/host.rs");

/// Every method `ForwarderHost` declares, by name, parsed from its source.
fn trait_methods() -> BTreeSet<String> {
    let start = HOST_SOURCE
        .find("pub trait ForwarderHost")
        .expect("the trait is declared in host.rs");
    // Line by line, never by matching `"\n}\n"`: a Windows checkout with `core.autocrlf` hands
    // `include_str!` CRLF endings, and `lines()` strips the `\r` that such a match would trip on.
    let lines: Vec<&str> = HOST_SOURCE[start..].lines().collect();
    let end = lines
        .iter()
        .position(|line| *line == "}")
        .expect("the trait's closing brace");
    lines[..end]
        .iter()
        .filter_map(|line| line.strip_prefix("    fn "))
        .map(|rest| {
            rest.split(['(', '<'])
                .next()
                .expect("a method name")
                .to_owned()
        })
        .collect()
}

/// A host that records the name of every method that reached it, and answers each with something
/// a wrapper can tell from a default (so `handles_binary` is `true`, a name is `Some`).
///
/// **Every method is written out**, none inherited: a method this double left to the default would
/// record nothing, and every wrapper would then look like it dropped it.
#[derive(Default)]
struct Recorder {
    reached: Mutex<Vec<&'static str>>,
}

impl Recorder {
    fn hit(&self, method: &'static str) {
        self.reached.lock().expect("recorder").push(method);
    }

    fn reached(&self) -> BTreeSet<String> {
        self.reached
            .lock()
            .expect("recorder")
            .iter()
            .map(|m| (*m).to_owned())
            .collect()
    }
}

impl ForwarderHost for Recorder {
    fn list_sessions(&self) -> Vec<cadre_protocol::generated::SessionSummary> {
        self.hit("list_sessions");
        Vec::new()
    }

    fn owns_session(&self, _session_id: &str) -> bool {
        self.hit("owns_session");
        false
    }

    fn handle<'a>(&'a self, _command: ClientCommand, _caller: &'a Caller) -> BoxFuture<'a, ()> {
        self.hit("handle");
        Box::pin(async {})
    }

    fn subscribe_events(&self, _handler: EventHandler) -> Subscription {
        self.hit("subscribe_events");
        Subscription::noop()
    }

    fn handles_binary(&self) -> bool {
        self.hit("handles_binary");
        true
    }

    fn handle_binary<'a>(
        &'a self,
        _frame: BinaryFrameMessage,
        _caller: &'a Caller,
    ) -> BoxFuture<'a, ()> {
        self.hit("handle_binary");
        Box::pin(async {})
    }

    fn list_local_presence(&self) -> Vec<Presence> {
        self.hit("list_local_presence");
        Vec::new()
    }

    fn advertisement(&self) -> cadre_daemon::registry::AdapterAdvertisement {
        self.hit("advertisement");
        cadre_daemon::registry::AdapterAdvertisement {
            capabilities: Vec::new(),
            adapters: Vec::new(),
            unavailable: Vec::new(),
            models: Vec::new(),
            harvest: Vec::new(),
        }
    }

    fn default_machine_name(&self) -> Option<String> {
        self.hit("default_machine_name");
        Some("recorded".to_owned())
    }

    fn emit_external_presence(&self, _presence: Presence) {
        self.hit("emit_external_presence");
    }

    fn seed_mentions(&self, _session_id: &str, _pending: BTreeMap<String, i64>) {
        self.hit("seed_mentions");
    }

    fn set_default_role(&self, _user_id: &str, _role: ShareRole) {
        self.hit("set_default_role");
    }

    fn set_machine_owner(&self, _user_id: &str) {
        self.hit("set_machine_owner");
    }

    fn revoke_default_role(&self, _user_id: &str) {
        self.hit("revoke_default_role");
    }

    fn release_relay_viewer(&self, _connection_id: &str, _session_id: &str) {
        self.hit("release_relay_viewer");
    }

    fn handle_session_fork(&self, _event: SessionForkEvent) {
        self.hit("handle_session_fork");
    }

    fn handle_session_rotate_key(&self, _event: SessionRotateKeyEvent) {
        self.hit("handle_session_rotate_key");
    }

    fn refresh_archive_relay_wraps(&self, _rotate: bool) {
        self.hit("refresh_archive_relay_wraps");
    }

    fn rotate_archive_session_key(&self, _session_id: &str) {
        self.hit("rotate_archive_session_key");
    }

    fn handle_signal(&self, _signal: SignalMessage) {
        self.hit("handle_signal");
    }
}

fn caller() -> Caller {
    Caller::new(
        ReplyContext {
            connection_id: "relay-1".to_owned(),
            identity: None,
            binding_id: Some("b1".to_owned()),
            local: false,
            reply: Arc::new(|_| {}),
        },
        Arc::new(|_: &BinaryFrameHeader, _: &[u8]| {}),
    )
}

fn rotate_event(session_id: &str, new_key_id: f64) -> SessionRotateKeyEvent {
    SessionRotateKeyEvent {
        r#type: SessionRotateKeyEvent::TYPE.to_owned(),
        session_id: session_id.to_owned(),
        archive_id: "A1".to_owned(),
        new_key_id,
    }
}

fn fork_event(new_session_id: &str, cwd: &str, requested_by: &str) -> SessionForkEvent {
    SessionForkEvent {
        r#type: SessionForkEvent::TYPE.to_owned(),
        archive_session_id: "s-old".to_owned(),
        new_session_id: new_session_id.to_owned(),
        parent_session_id: "s-old".to_owned(),
        vendor: ArchiveVendorSchema::Claude,
        cwd: Some(cwd.to_owned()),
        workspace_id: "w-1".to_owned(),
        requested_by: Some(requested_by.to_owned()),
    }
}

/// Call every `ForwarderHost` method once, with arguments no wrapper claims for itself (a
/// `session.list`, a bulk frame that is not `fs.writeFile.chunk`), and return the names called.
async fn drive(host: &dyn ForwarderHost) -> BTreeSet<String> {
    let caller = caller();
    let mut driven = BTreeSet::new();
    let mut did = |name: &str| {
        driven.insert(name.to_owned());
    };

    host.list_sessions();
    did("list_sessions");
    host.owns_session("s-1");
    did("owns_session");
    host.handle(
        ClientCommand::SessionList(cadre_protocol::generated::SessionList {
            r#type: cadre_protocol::generated::SessionList::TYPE.to_owned(),
        }),
        &caller,
    )
    .await;
    did("handle");
    drop(host.subscribe_events(Arc::new(|_| {})));
    did("subscribe_events");
    host.handles_binary();
    did("handles_binary");
    host.handle_binary(
        BinaryFrameMessage {
            header: BinaryFrameHeader {
                r#type: "not.a.filesystem.frame".to_owned(),
                request_id: "r-1".to_owned(),
                machine_id: Some("m1".to_owned()),
                seq: Some(0),
                r#final: Some(true),
                content_type: None,
                cols: None,
                error: None,
                rows: None,
                session_id: None,
                truncated: None,
            },
            payload: bytes::Bytes::from_static(b"x"),
        },
        &caller,
    )
    .await;
    did("handle_binary");
    host.list_local_presence();
    did("list_local_presence");
    host.advertisement();
    did("advertisement");
    host.default_machine_name();
    did("default_machine_name");
    host.emit_external_presence(Presence {
        session_id: "s-1".to_owned(),
        r#type: Presence::TYPE.to_owned(),
        viewers: Vec::new(),
    });
    did("emit_external_presence");
    host.seed_mentions("s-1", BTreeMap::from([("u-1".to_owned(), 2)]));
    did("seed_mentions");
    host.set_default_role("u-1", ShareRole::Observer);
    did("set_default_role");
    host.set_machine_owner("u-owner");
    did("set_machine_owner");
    host.revoke_default_role("u-1");
    did("revoke_default_role");
    host.release_relay_viewer("relay-1", "s-1");
    did("release_relay_viewer");
    host.handle_session_fork(fork_event("s-new", "/x", "u-owner"));
    did("handle_session_fork");
    host.handle_session_rotate_key(rotate_event("s-1", 1.0));
    did("handle_session_rotate_key");
    host.refresh_archive_relay_wraps(true);
    did("refresh_archive_relay_wraps");
    host.rotate_archive_session_key("s-1");
    did("rotate_archive_session_key");
    host.handle_signal(
        serde_json::from_value(serde_json::json!({
            "type": SignalMessage::TYPE,
            "machineId": "m1",
            "peerId": "p-1",
            "senderUserId": "u-1",
            "body": { "kind": "answer", "sdp": "v=0" },
        }))
        .expect("a signal"),
    );
    did("handle_signal");
    driven
}

/// `drive` calls exactly the methods the trait declares. A method added to the trait goes red here
/// first, which is the prompt to add it to `drive`, to `Recorder`, and to every wrapper.
#[tokio::test]
async fn the_probe_drives_every_trait_method() {
    let methods = trait_methods();
    assert!(
        methods.len() >= 18,
        "the trait parse found too few methods to be believed: {methods:?}"
    );
    let recorder = Recorder::default();
    let driven = drive(&recorder).await;
    assert_eq!(
        driven, methods,
        "`drive` must call every ForwarderHost method, and nothing else"
    );
    assert_eq!(
        recorder.reached(),
        methods,
        "`Recorder` must answer every ForwarderHost method itself"
    );
}

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "cadred-relay-forwarding-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

fn shells() -> Arc<ShellManager> {
    Arc::new(
        ShellManager::builder(
            Arc::new(|_| None),
            Arc::new(|_| unreachable!("no terminal is opened in this test")),
        )
        .build(),
    )
}

fn projects() -> Arc<cadre_daemon_support::projects::ProjectManager> {
    let dir = temp_dir("projects");
    let mut vcs = cadre_vcs::VcsRegistry::new();
    vcs.register(Arc::new(cadre_vcs::NoneProvider));
    Arc::new(cadre_daemon_support::projects::ProjectManager::new(
        cadre_daemon_support::projects::ProjectManagerDeps {
            vcs: Arc::new(vcs),
            store: Arc::new(cadre_daemon_support::projects::JsonProjectStore::new(
                dir.join("state.json"),
            )),
            worktree_root: Some(dir.join("worktrees")),
            new_id: cadre_daemon_support::projects::uuid_ids(),
            create_watcher: cadre_daemon_support::projects::default_create_watcher(),
            shell_cwds: Arc::new(Vec::new),
        },
    ))
}

fn search(manager: &SessionManager) -> Arc<crate::search::SearchService> {
    crate::search::SearchService::new(
        manager.clone(),
        Arc::new(crate::transcripts::VendorTranscripts::default()),
        crate::search::MirrorIndex::new(),
    )
}

fn history(manager: &SessionManager) -> Arc<crate::history::HistoryService> {
    crate::history::HistoryService::new(
        manager.clone(),
        Arc::new(crate::transcripts::VendorTranscripts::default()),
        crate::search::MirrorIndex::new(),
    )
}

/// Each wrapper in this crate, built over `inner`, under the name its `impl` line uses.
fn wrappers(
    inner: &Arc<dyn ForwarderHost>,
    manager: &SessionManager,
) -> Vec<(&'static str, Arc<dyn ForwarderHost>)> {
    let models = Arc::new(crate::models::ModelsStore::new(temp_dir("models")));
    let advertised: crate::models::AdvertisedModels =
        Arc::new(|| cadre_daemon::registry::AdapterAdvertisement {
            capabilities: Vec::new(),
            adapters: Vec::new(),
            unavailable: Vec::new(),
            models: Vec::new(),
            harvest: Vec::new(),
        });
    vec![
        (
            "SharedMachineHost",
            Arc::new(crate::daemon::SharedMachineHost::new(
                Arc::clone(inner),
                shells(),
            )),
        ),
        (
            "RelayProjectHost",
            Arc::new(crate::projects::RelayProjectHost::new(
                Arc::clone(inner),
                projects(),
                cadre_daemon_support::projects::iso_clock(),
            )),
        ),
        (
            "RelayFsHost",
            Arc::new(crate::fs::RelayFsHost::new(
                Arc::clone(inner),
                cadre_fs::FsManager::builder().build(),
            )),
        ),
        (
            "RelaySearchHost",
            Arc::new(crate::search::RelaySearchHost::new(
                Arc::clone(inner),
                search(manager),
                manager,
                "m1".to_owned(),
            )),
        ),
        (
            "RelayHistoryHost",
            Arc::new(crate::history::RelayHistoryHost::new(
                Arc::clone(inner),
                history(manager),
                manager,
            )),
        ),
        (
            "RelayPluginsHost",
            Arc::new(crate::plugins::RelayPluginsHost::new(
                Arc::clone(inner),
                Arc::new(crate::plugins::PluginsShared::new(
                    temp_dir("plugins"),
                    manager.clone(),
                )),
                "m1",
                crate::projects::machine_role_resolver(manager),
                cadre_daemon_support::projects::iso_clock(),
            )),
        ),
        (
            // Built without a machine-name store, so `default_machine_name` is the inner host's to
            // answer, as it is for every other wrapper.
            "RelayModelsHost",
            Arc::new(crate::models::RelayModelsHost::new(
                Arc::clone(inner),
                models,
                advertised,
                crate::projects::machine_role_resolver(manager),
                cadre_daemon_support::projects::iso_clock(),
            )),
        ),
    ]
}

/// What a wrapper answers itself rather than forwarding, with the reason it may.
fn answered_by(wrapper: &str) -> &'static [&'static str] {
    match wrapper {
        // It owns a bulk path (`fs.writeFile.chunk`), so the composition has one whatever the
        // inner host says; it still forwards every frame that is not its own.
        "RelayFsHost" => &["handles_binary"],
        _ => &[],
    }
}

/// Every type in this crate's sources that implements `ForwarderHost`, minus the test doubles.
fn wrapper_impls_in_crate() -> BTreeSet<String> {
    /// Doubles defined inside `#[cfg(test)]` modules, which are not part of any chain.
    const DOUBLES: &[&str] = &["InnerHost", "Passthrough", "Recorder", "EmptyHost"];
    fn walk(dir: &std::path::Path, found: &mut BTreeSet<String>) {
        for entry in std::fs::read_dir(dir).expect("read src") {
            let path = entry.expect("dir entry").path();
            if path.is_dir() {
                walk(&path, found);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                // Whitespace collapsed first, so an `impl` that rustfmt splits across lines
                // (`impl<T> ForwarderHost\n    for Foo<T>`) is found like a one-line one.
                let text = std::fs::read_to_string(&path).expect("read source");
                let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
                for (at, _) in flat.match_indices("ForwarderHost for ") {
                    // The item this sits in starts after the previous `;`, `{` or `}`; it is an
                    // impl only if that item begins with `impl`.
                    let item_start = flat[..at].rfind([';', '{', '}']).map_or(0, |i| i + 1);
                    if !flat[item_start..at].trim_start().starts_with("impl") {
                        continue;
                    }
                    let name: String = flat[at + "ForwarderHost for ".len()..]
                        .chars()
                        .take_while(|c| c.is_alphanumeric() || *c == '_')
                        .collect();
                    if !DOUBLES.contains(&name.as_str()) {
                        found.insert(name);
                    }
                }
            }
        }
    }
    let mut found = BTreeSet::new();
    walk(
        &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
        &mut found,
    );
    found
}

/// **Issue #1530's class of defect, closed for the whole trait.** Every wrapper passes every
/// `ForwarderHost` method down to the host it wraps, except where [`answered_by`] says why not.
#[tokio::test]
async fn every_wrapper_forwards_every_host_method() {
    let manager = SessionManager::new(Deps::new(Arc::new(AdapterRegistry::new())));
    let probe: Arc<dyn ForwarderHost> = Arc::new(Recorder::default());
    let built = wrappers(&probe, &manager);

    let tested: BTreeSet<String> = built.iter().map(|(name, _)| (*name).to_owned()).collect();
    assert_eq!(
        tested,
        wrapper_impls_in_crate(),
        "a ForwarderHost wrapper in this crate is missing from `wrappers` (or a test double from \
         `DOUBLES`): add it, so its forwarding is checked"
    );

    let methods = trait_methods();
    let mut dropped = Vec::new();
    for (name, _) in &built {
        // A fresh recorder per wrapper, so one wrapper's calls cannot stand in for another's.
        let recorder = Arc::new(Recorder::default());
        let inner: Arc<dyn ForwarderHost> = Arc::clone(&recorder) as Arc<dyn ForwarderHost>;
        let host = wrappers(&inner, &manager)
            .into_iter()
            .find(|(candidate, _)| candidate == name)
            .expect("the same wrapper")
            .1;
        drive(host.as_ref()).await;
        // Reaching the inner host is half of forwarding; handing back its answer is the other.
        if !answered_by(name).contains(&"handles_binary") && !host.handles_binary() {
            dropped.push(format!("{name}::handles_binary (answer replaced)"));
        }
        if host.default_machine_name().as_deref() != Some("recorded") {
            dropped.push(format!("{name}::default_machine_name (answer replaced)"));
        }
        let reached = recorder.reached();
        for method in &methods {
            if !reached.contains(method) && !answered_by(name).contains(&method.as_str()) {
                dropped.push(format!("{name}::{method}"));
            }
        }
    }
    assert!(
        dropped.is_empty(),
        "these wrappers inherit the trait's no-op instead of forwarding: {dropped:?}"
    );
}

// ─────────────────────────────────────────────── relay events through the real chain

/// A manager wired for archiving, as `cadre-daemon`'s own archive tests wire one.
struct Archiving {
    manager: SessionManager,
    client: Arc<RecordingArchiveClient>,
    keys: Arc<SessionKeyStore>,
    restorer: Arc<RecordingForkRestorer>,
    _dir: TempDir,
}

fn archiving() -> Archiving {
    let dir = TempDir::new("cadred-relay-forwarding");
    let transcript = dir.write("session.jsonl", b"");
    let mut registry = AdapterRegistry::new();
    registry.register(FakeAdapter::new(FakeAdapterOptions {
        id: "claude".to_owned(),
        keep_open: true,
        ..FakeAdapterOptions::default()
    }));
    let client = RecordingArchiveClient::shared();
    let keys = Arc::new(SessionKeyStore::new());
    let restorer = RecordingForkRestorer::writing(dir.join("restored.jsonl"));
    let mut deps = Deps::new(Arc::new(registry));
    deps.new_id = seq_ids(&["s-1", "s-2", "s-3"]);
    deps.session_key_store = Arc::clone(&keys);
    deps.locate_transcript = Some(FixedLocate::at(transcript) as Arc<_>);
    deps.archive_locate_attempts = 1;
    deps.archive = Some(TestArchiveEnv::new(Arc::clone(&client) as Arc<_>) as Arc<_>);
    deps.restore_fork_transcript = Some(Arc::clone(&restorer) as Arc<_>);
    Archiving {
        manager: SessionManager::new(deps),
        client,
        keys,
        restorer,
        _dir: dir,
    }
}

/// [`crate::daemon::binding_host`] for binding `binding_id`, over `manager`.
fn chain(binding_id: &str, manager: &SessionManager) -> Arc<dyn ForwarderHost> {
    chain_as(binding_id, "m1", "machine-secret", manager)
}

#[tokio::test]
async fn round_history_uses_the_owner_and_shares_of_the_receiving_binding() {
    let b = archiving();
    let index = crate::search::MirrorIndex::new();
    let path = b._dir.write(
        "round-history.jsonl",
        b"{\"type\":\"user\",\"uuid\":\"prompt\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"message\":{\"role\":\"user\",\"content\":\"test prompt\"}}\n",
    );
    index.set(Arc::new(move || {
        vec![cadre_daemon_support::mirror::TrackedTranscript {
            listed: true,
            modified_ms: 1_755_000_000_000,
            path: path.clone(),
            session_id: "s-1".into(),
            vendor: Vendor::Claude,
        }]
    }));
    let service = crate::history::HistoryService::new(
        b.manager.clone(),
        Arc::new(crate::transcripts::VendorTranscripts::default()),
        index,
    );
    let first = chain_with_history(
        "b1",
        "m1",
        "machine-secret",
        &b.manager,
        Arc::clone(&service),
    );
    let second = chain_with_history("b2", "m1", "machine-secret", &b.manager, service);
    first.set_machine_owner("u-owner");
    spawn_archived(&b.manager, "b1").await;
    second.set_machine_owner("u-other");
    second.set_default_role("guest", ShareRole::Observer);
    first.set_default_role("reader", ShareRole::Observer);

    for (host, binding, user, admitted) in [
        (&first, "b1", "u-owner", true),
        (&first, "b1", "reader", true),
        (&first, "b1", "guest", false),
        (&first, "b1", "u-other", false),
        (&second, "b2", "u-other", false),
    ] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let caller = Caller::new(
            ReplyContext {
                connection_id: format!("relay:m1:{user}"),
                identity: Some(cadre_protocol::generated::Viewer {
                    user_id: user.into(),
                    name: user.into(),
                    avatar: None,
                }),
                binding_id: Some(binding.into()),
                local: false,
                reply: Arc::new(move |event| {
                    let _ = tx.send(event);
                }),
            },
            Arc::new(|_, _| {}),
        );
        host.handle(
            ClientCommand::SessionRoundsCmd(cadre_protocol::generated::SessionRoundsCmd {
                r#type: "session.rounds".into(),
                request_id: "rounds".into(),
                machine_id: "m1".into(),
                session_id: "s-1".into(),
                cursor: Some("recent:".into()),
                round_id: None,
            }),
            &caller,
        )
        .await;
        let Some(cadre_protocol::generated::DaemonEvent::SessionRoundsResult(reply)) =
            tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
                .await
                .ok()
                .flatten()
        else {
            panic!("expected a targeted round reply for {user} on {binding}");
        };
        if admitted {
            assert!(reply.error.is_none(), "{user} on {binding}: {reply:?}");
            assert_eq!(reply.rounds.len(), 1);
        } else {
            assert_eq!(
                reply.error.as_deref(),
                Some("this machine is not shared with you")
            );
            assert!(reply.rounds.is_empty() && reply.events.is_empty());
        }
    }
    b.manager.stop_all().await;
}

/// [`chain`] for a binding that authenticates as `machine_id` with `secret_key`.
fn chain_as(
    binding_id: &str,
    machine_id: &str,
    secret_key: &str,
    manager: &SessionManager,
) -> Arc<dyn ForwarderHost> {
    chain_with_history(
        binding_id,
        machine_id,
        secret_key,
        manager,
        history(manager),
    )
}

fn chain_with_history(
    binding_id: &str,
    machine_id: &str,
    secret_key: &str,
    manager: &SessionManager,
    history: Arc<crate::history::HistoryService>,
) -> Arc<dyn ForwarderHost> {
    crate::daemon::binding_host(
        binding_id,
        machine_id,
        secret_key,
        manager,
        Arc::new(AdapterRegistry::new()),
        shells(),
        projects(),
        cadre_fs::FsManager::builder().build(),
        Arc::new(crate::models::ModelsStore::new(temp_dir("chain-models"))),
        Arc::new(crate::machine_name::MachineNameStore::new(
            &temp_dir("chain-name"),
            Arc::new(|_| {}),
        )),
        search(manager),
        history,
        Arc::new(crate::plugins::PluginsShared::new(
            temp_dir("chain-plugins"),
            manager.clone(),
        )),
        None,
        None,
    )
}

/// Spawn `s-1` on relay binding `binding_id` and wait for its archiver to establish epoch 0.
async fn spawn_archived(manager: &SessionManager, binding_id: &str) {
    let args = cadre_protocol::generated::SpawnArgs {
        adapter_id: None,
        cols: None,
        endpoint: None,
        env: None,
        mcp_servers: None,
        mode: None,
        model: None,
        profile_id: None,
        permission_mode: None,
        rows: None,
        extra: BTreeMap::new(),
    };
    manager
        .handle(
            ClientCommand::SessionSpawn(SessionSpawn {
                r#type: SessionSpawn::TYPE.to_owned(),
                machine_id: "m1".to_owned(),
                vendor: Vendor::Claude,
                cwd: Some("/x".to_owned()),
                args,
                conversation_id: None,
                request_id: None,
                target: None,
            }),
            &ReplyContext {
                connection_id: "relay-1".to_owned(),
                identity: Some(cadre_protocol::generated::Viewer {
                    user_id: "u-owner".to_owned(),
                    name: "Owner".to_owned(),
                    avatar: None,
                }),
                binding_id: Some(binding_id.to_owned()),
                local: false,
                reply: Arc::new(|_| {}),
            },
        )
        .await;
    manager.await_archiver_start("s-1").await;
}

/// Poll `done` until it holds, for at most two seconds. The host spawns its archive work so the
/// uplink loop is not held up, so there is nothing to await directly.
async fn eventually(mut done: impl FnMut() -> bool) -> bool {
    for _ in 0..200 {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    done()
}

/// **Issue #1530.** The relay's `session.rotate-key` moves the session's archive to the new epoch,
/// entering at the outermost layer of the chain `BindingUplinks::start_one` builds.
#[tokio::test]
async fn a_relay_rotate_key_reaches_the_archiver_through_the_chain() {
    let b = archiving();
    let host = chain("b1", &b.manager);
    spawn_archived(&b.manager, "b1").await;
    let old_key = b.keys.get("s-1").expect("a started archiver minted a key");
    assert_eq!(b.keys.key_id_of("s-1"), 0);

    host.handle_session_rotate_key(rotate_event("s-1", 1.0));

    assert!(
        eventually(|| b.keys.key_id_of("s-1") == 1).await,
        "the rotate-key never reached the archiver: some layer of the host chain dropped it"
    );
    assert_ne!(b.keys.get("s-1").expect("still keyed"), old_key);
    assert!(
        b.client
            .key_wraps()
            .iter()
            .any(|(session, wrap)| session == "s-1" && wrap.key_id == 1),
        "the new epoch's key was wrapped before it was adopted"
    );
    b.manager.stop_all().await;
}

/// A rotate-key arriving on one relay binding does not move a session filed under another. Each
/// relay numbers its own archives' epochs.
#[tokio::test]
async fn a_rotate_key_for_another_bindings_session_is_ignored() {
    let b = archiving();
    let other = chain("b2", &b.manager);
    spawn_archived(&b.manager, "b1").await;

    other.handle_session_rotate_key(rotate_event("s-1", 1.0));

    assert!(
        !eventually(|| b.keys.key_id_of("s-1") != 0).await,
        "binding b2's relay rotated a session filed under b1"
    );
    b.manager.stop_all().await;
}

/// **Issue #1530.** The relay's `session.fork` reaches the fork restorer with **this binding's**
/// machine identity, and the resumed session is filed under this binding.
#[tokio::test]
async fn a_relay_fork_reaches_the_restorer_through_the_chain() {
    let b = archiving();
    // Two bindings with different identities, as a daemon enrolled on two relays has. The fork
    // arrives on the second, and must be restored with the second's key and filed under it.
    let _first = chain_as("b1", "m1", "secret-b1", &b.manager);
    let host = chain_as("b2", "m2", "secret-b2", &b.manager);
    // A fork needs the requester to hold `owner` or `collaborator` here; the relay says who owns
    // the machine through the same chain.
    host.set_machine_owner("u-owner");
    let cwd = temp_dir("fork-cwd");
    let fork = fork_event("s-forked", &cwd.display().to_string(), "u-owner");

    host.handle_session_fork(fork.clone());

    assert!(
        eventually(|| !b.restorer.seen().is_empty()).await,
        "the fork never reached the restorer: some layer of the host chain dropped it"
    );
    let seen = b.restorer.seen();
    assert_eq!(seen[0].0, fork, "the event verbatim");
    assert_eq!(
        (seen[0].1.as_str(), seen[0].2.as_str()),
        ("m2", "secret-b2"),
        "restored with the identity of the binding the fork arrived on"
    );
    assert!(
        eventually(|| b
            .manager
            .list_session_summaries_for("b2")
            .iter()
            .any(|s| s.session_id == "s-forked"))
        .await,
        "the resumed session is filed under the binding the fork arrived on"
    );
    b.manager.stop_all().await;
}
