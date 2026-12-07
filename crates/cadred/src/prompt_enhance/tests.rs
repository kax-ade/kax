use super::*;

use futures::channel::mpsc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// What the fake vendor does with the turn it is sent.
#[derive(Clone)]
enum Script {
    /// Answer with this assistant text, then end the turn the way Claude does.
    Reply(String),
    /// Answer the way Codex does: the text, then `turn/completed`.
    CodexReply(String),
    /// Ask for a tool first, then answer.
    AskThenReply(String),
    /// Report this error.
    Fail(String),
    /// Report a transient, retried error, then answer.
    RetryThenReply(String),
    /// Never answer.
    Hang,
}

struct FakeSession {
    script: Script,
    stop_delay: Duration,
    tx: Mutex<Option<mpsc::UnboundedSender<Result<dm::NormalizedEvent, dm::AgentError>>>>,
    sent: Arc<Mutex<Vec<String>>>,
    stopped: Arc<AtomicBool>,
    denied: Arc<AtomicUsize>,
}

#[async_trait::async_trait]
impl dm::AgentSession for FakeSession {
    async fn send(&self, text: &str) -> Result<(), dm::AgentError> {
        self.sent.lock().unwrap().push(text.to_string());
        let guard = self.tx.lock().unwrap();
        let tx = guard.as_ref().expect("send after stop");
        let emit = |kind: EventKind, data: serde_json::Value| {
            let _ = tx.unbounded_send(Ok(dm::NormalizedEvent::new(kind, data)));
        };
        match &self.script {
            Script::Reply(text) => {
                emit(
                    EventKind::AssistantText,
                    serde_json::json!({ "text": text }),
                );
                emit(
                    EventKind::Status,
                    serde_json::json!({ "phase": "result", "detail": text }),
                );
            }
            Script::CodexReply(text) => {
                emit(
                    EventKind::Status,
                    serde_json::json!({ "phase": "turn/started" }),
                );
                emit(
                    EventKind::AssistantText,
                    serde_json::json!({ "text": text }),
                );
                emit(
                    EventKind::Status,
                    serde_json::json!({ "phase": "turn/completed" }),
                );
            }
            Script::AskThenReply(text) => {
                emit(
                    EventKind::PermissionRequest,
                    serde_json::json!({ "requestId": "perm-1", "tool": "Bash" }),
                );
                emit(
                    EventKind::AssistantText,
                    serde_json::json!({ "text": text }),
                );
                emit(EventKind::Status, serde_json::json!({ "phase": "result" }));
            }
            Script::Fail(message) => {
                emit(EventKind::Error, serde_json::json!({ "message": message }));
            }
            Script::RetryThenReply(text) => {
                emit(
                    EventKind::Error,
                    serde_json::json!({ "message": "Reconnecting... 1/5: stream disconnected (retrying)" }),
                );
                emit(
                    EventKind::AssistantText,
                    serde_json::json!({ "text": text }),
                );
                emit(
                    EventKind::Status,
                    serde_json::json!({ "phase": "turn/completed" }),
                );
            }
            Script::Hang => {}
        }
        Ok(())
    }

    async fn respond_permission(
        &self,
        _request_id: &str,
        decision: dm::Decision,
        _scope: dm::ApprovalScope,
        _by: Option<dm::adapter::ApprovalDecider>,
    ) -> Result<(), dm::AgentError> {
        assert_eq!(
            decision,
            dm::Decision::Deny,
            "an enhancement never grants a tool"
        );
        self.denied.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn stop(&self) -> Result<(), dm::AgentError> {
        tokio::time::sleep(self.stop_delay).await;
        self.stopped.store(true, Ordering::SeqCst);
        self.tx.lock().unwrap().take();
        Ok(())
    }
}

struct FakeAdapter {
    vendor: Vendor,
    script: Script,
    start_delay: Duration,
    stop_delay: Duration,
    starts: AtomicUsize,
    opts: Mutex<Option<dm::SpawnOptions>>,
    sent: Arc<Mutex<Vec<String>>>,
    stopped: Arc<AtomicBool>,
    denied: Arc<AtomicUsize>,
}

impl FakeAdapter {
    fn new(vendor: Vendor, script: Script) -> Arc<Self> {
        Self::slow(vendor, script, Duration::ZERO, Duration::ZERO)
    }
    /// A vendor that takes `start_delay` to start and `stop_delay` to stop.
    fn slow(
        vendor: Vendor,
        script: Script,
        start_delay: Duration,
        stop_delay: Duration,
    ) -> Arc<Self> {
        Arc::new(Self {
            vendor,
            script,
            start_delay,
            stop_delay,
            starts: AtomicUsize::new(0),
            opts: Mutex::new(None),
            sent: Arc::default(),
            stopped: Arc::default(),
            denied: Arc::default(),
        })
    }
    fn sent_request(&self) -> String {
        self.sent
            .lock()
            .unwrap()
            .first()
            .cloned()
            .expect("a turn was sent")
    }
}

#[async_trait::async_trait]
impl dm::AgentAdapter for FakeAdapter {
    // The ids `AdapterRegistry::resolve(vendor, None)` looks up: the default spawn route.
    fn id(&self) -> &str {
        match self.vendor {
            Vendor::Claude => "claude",
            Vendor::Codex => "codex-app-server",
            Vendor::Gemini => "gemini-acp",
        }
    }
    fn vendor(&self) -> Vendor {
        self.vendor
    }
    fn capabilities(&self) -> dm::AdapterCapabilities {
        dm::AdapterCapabilities {
            interactive_approvals: true,
            mode: None,
        }
    }
    async fn start(&self, opts: dm::SpawnOptions) -> Result<dm::StartedAgent, dm::AgentError> {
        self.starts.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(self.start_delay).await;
        assert!(
            Path::new(&opts.cwd).is_dir(),
            "the scratch cwd exists while the vendor runs"
        );
        *self.opts.lock().unwrap() = Some(opts);
        let (tx, rx) = mpsc::unbounded();
        let session = FakeSession {
            script: self.script.clone(),
            stop_delay: self.stop_delay,
            tx: Mutex::new(Some(tx)),
            sent: Arc::clone(&self.sent),
            stopped: Arc::clone(&self.stopped),
            denied: Arc::clone(&self.denied),
        };
        Ok(dm::StartedAgent {
            session: Arc::new(session),
            events: Box::pin(rx),
        })
    }
}

fn bare_enhancer(dir: &Path, adapter: &Arc<FakeAdapter>, capable: &[Vendor]) -> PromptEnhancer {
    let mut registry = dm::AdapterRegistry::new();
    registry.register(adapter.clone());
    let capable = capable.to_vec();
    PromptEnhancer::new(
        Arc::new(registry),
        Arc::new(move || dm::registry::AdapterAdvertisement {
            capabilities: capable.clone(),
            ..Default::default()
        }),
        dir.to_path_buf(),
    )
}

fn enhancer(dir: &Path, adapter: &Arc<FakeAdapter>, capable: &[Vendor]) -> Arc<PromptEnhancer> {
    Arc::new(bare_enhancer(dir, adapter, capable))
}

fn settings(vendor: Vendor, model: &str) -> PromptEnhancementSettings {
    PromptEnhancementSettings {
        enabled: true,
        vendor: Some(vendor),
        model: Some(model.to_string()),
        instruction: None,
    }
}

fn enhance_cmd(draft: &str) -> PromptEnhanceCmd {
    PromptEnhanceCmd {
        r#type: PromptEnhanceCmd::TYPE.to_string(),
        machine_id: "m1".into(),
        request_id: "r1".into(),
        draft: draft.to_string(),
        context: None,
        purpose: None,
        expected_settings_version: None,
    }
}

fn result_of(event: DaemonEvent) -> PromptEnhanceResult {
    match event {
        DaemonEvent::PromptEnhanceResult(result) => result,
        other => panic!("expected prompt.enhance.result, got {other:?}"),
    }
}

/// Wait for every worker to release its slot, i.e. to have stopped its vendor. The reply can
/// precede that by design: a cancel or a timeout is answered at once.
async fn settled(enhancer: &PromptEnhancer) {
    for _ in 0..400 {
        if enhancer.in_flight() == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("a worker never released its slot");
}

fn now() -> String {
    "2026-09-27T00:00:00.000Z".to_string()
}

// ── Settings ─────────────────────────────────────────────────────────────────────────────────────

#[test]
fn settings_round_trip_through_the_machine_config_and_normalize_blanks() {
    let dir = tempfile::tempdir().unwrap();
    assert!(
        !read_settings(dir.path()).enabled,
        "a fresh machine has it off"
    );
    let written = write_settings(
        dir.path(),
        PromptEnhancementSettings {
            enabled: true,
            vendor: Some(Vendor::Codex),
            model: Some("  gpt-5.6-luna ".into()),
            instruction: Some("   ".into()),
        },
        None,
    )
    .unwrap();
    assert_eq!(written.model.as_deref(), Some("gpt-5.6-luna"));
    assert_eq!(
        written.instruction, None,
        "a blank instruction is no instruction"
    );
    assert_eq!(read_settings(dir.path()), written);
    // It lives beside the other per-machine settings, in the daemon's own config file.
    let config: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(crate::paths::config_path(dir.path())).unwrap(),
    )
    .unwrap();
    assert_eq!(config[SECTION]["model"], "gpt-5.6-luna");
}

#[test]
fn a_stale_settings_version_is_refused_and_a_retried_write_is_not() {
    let dir = tempfile::tempdir().unwrap();
    let first = write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let token = settings_version(&first);
    write_settings(
        dir.path(),
        settings(Vendor::Codex, "gpt-5.6-luna"),
        Some(&token),
    )
    .unwrap();
    let err = write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-opus-4-8"),
        Some(&token),
    )
    .unwrap_err();
    assert!(crate::paths::is_stale_model_list(&err), "{err}");
    // Retrying the write that already landed is a success.
    write_settings(
        dir.path(),
        settings(Vendor::Codex, "gpt-5.6-luna"),
        Some(&token),
    )
    .unwrap();
}

#[test]
fn settings_refuse_an_oversized_instruction_and_an_unsupported_vendor() {
    let dir = tempfile::tempdir().unwrap();
    let mut long = settings(Vendor::Claude, "claude-sonnet-5");
    long.instruction = Some("x".repeat(INSTRUCTION_MAX_CHARS + 1));
    assert!(write_settings(dir.path(), long, None).is_err());
    assert!(write_settings(dir.path(), settings(Vendor::Gemini, "gemini-2.5-pro"), None).is_err());
    assert!(!read_settings(dir.path()).enabled, "nothing was stored");
}

#[test]
fn only_the_owner_may_write_the_settings_and_any_caller_may_read_them() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    let write = ClientCommand::MachinePromptEnhancementWriteCmd(
        cadre_protocol::generated::MachinePromptEnhancementWriteCmd {
            r#type: cadre_protocol::generated::MachinePromptEnhancementWriteCmd::TYPE.into(),
            machine_id: "m1".into(),
            settings: settings(Vendor::Claude, "claude-sonnet-5"),
            expected_version: None,
            request_id: Some("w1".into()),
        },
    );
    let refused = enhancer.answer_settings(false, &now, &write).unwrap();
    assert!(
        matches!(refused, DaemonEvent::SessionEvent(ref e) if e.request_id.as_deref() == Some("w1")),
        "{refused:?}"
    );
    assert!(
        !read_settings(dir.path()).enabled,
        "a refused write stored nothing"
    );

    let answered = enhancer.answer_settings(true, &now, &write).unwrap();
    let DaemonEvent::MachinePromptEnhancementResult(result) = answered else {
        panic!("expected the settings result, got {answered:?}")
    };
    assert!(result.ready);
    assert_eq!(result.blocked, None);
    assert_eq!(result.settings.model.as_deref(), Some("claude-sonnet-5"));

    let read = ClientCommand::MachinePromptEnhancementReadCmd(
        cadre_protocol::generated::MachinePromptEnhancementReadCmd {
            r#type: cadre_protocol::generated::MachinePromptEnhancementReadCmd::TYPE.into(),
            machine_id: "m1".into(),
            request_id: Some("r1".into()),
        },
    );
    let DaemonEvent::MachinePromptEnhancementResult(read) =
        enhancer.answer_settings(false, &now, &read).unwrap()
    else {
        panic!("a read is answered with the result")
    };
    assert_eq!(read.settings, result.settings);
    assert_eq!(read.version, result.version);
}

#[test]
fn readiness_names_why_the_composer_must_not_offer_the_action() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    // Codex is chosen but only Claude can be launched here.
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    let blocked = |enhancer: &PromptEnhancer| match enhancer.result("m1".into(), None) {
        DaemonEvent::MachinePromptEnhancementResult(r) => (r.ready, r.blocked),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        blocked(&enhancer),
        (false, Some(PromptEnhanceErrorCode::Disabled))
    );
    let mut no_model = settings(Vendor::Claude, "x");
    no_model.vendor = None;
    write_settings(dir.path(), no_model, None).unwrap();
    assert_eq!(
        blocked(&enhancer),
        (false, Some(PromptEnhanceErrorCode::NoModel))
    );
    write_settings(dir.path(), settings(Vendor::Codex, "gpt-5.6-luna"), None).unwrap();
    assert_eq!(
        blocked(&enhancer),
        (false, Some(PromptEnhanceErrorCode::ProviderMissing))
    );
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    assert_eq!(blocked(&enhancer), (true, None));
}

// ── Enhancing ────────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn an_enhancement_returns_the_rewritten_prompt_and_leaves_nothing_behind() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(
        Vendor::Claude,
        Script::Reply("<enhanced_prompt>\nRefactor the TODO list.\n</enhanced_prompt>".into()),
    );
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    let mut chosen = settings(Vendor::Claude, "claude-sonnet-5");
    chosen.instruction = Some("Prefer numbered steps.".into());
    write_settings(dir.path(), chosen, None).unwrap();

    let result = result_of(
        enhancer
            .enhance("local-1", &enhance_cmd("给出todo list @src/main.rs"), true)
            .await,
    );
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Ok, "{result:?}");
    assert_eq!(result.text.as_deref(), Some("Refactor the TODO list."));
    assert_eq!(result.truncated, None);
    assert_eq!(result.vendor, Some(Vendor::Claude));
    assert_eq!(result.model.as_deref(), Some("claude-sonnet-5"));
    assert_eq!(result.request_id, "r1");

    let opts = adapter
        .opts
        .lock()
        .unwrap()
        .clone()
        .expect("the vendor was started");
    assert_eq!(opts.model.as_deref(), Some("claude-sonnet-5"));
    // No chat history: vendor persistence off, in a scratch directory the mirror filters out, which
    // is gone afterwards.
    assert_eq!(
        opts.args.get("persistSession"),
        Some(&serde_json::json!(false))
    );
    assert_eq!(
        opts.args.get("reasoningEffort"),
        None,
        "Claude takes no effort arg"
    );
    let cwd = Path::new(&opts.cwd);
    let name = cwd.file_name().unwrap().to_str().unwrap();
    assert!(name.starts_with(SCRATCH_PREFIX), "{name}");
    settled(&enhancer).await;
    assert!(!cwd.exists(), "the scratch directory was removed");
    assert!(
        adapter.stopped.load(Ordering::SeqCst),
        "the vendor process was stopped"
    );

    let request = adapter.sent_request();
    assert!(request.starts_with(ENHANCE_INSTRUCTIONS));
    assert!(
        request.contains("给出todo list @src/main.rs"),
        "the draft is sent verbatim"
    );
    assert!(
        request.contains("Prefer numbered steps."),
        "the owner's instruction is appended"
    );
    assert_eq!(enhancer.in_flight(), 0, "the slot was released");
}

#[test]
fn only_an_empty_vendor_project_dir_for_this_scratch_is_removed() {
    let root = tempfile::tempdir().unwrap();
    let name = "cadre-enhance-AbC123";
    let empty = root.path().join(format!("-private-var-T-{name}"));
    std::fs::create_dir_all(empty.join("memory")).unwrap();
    let with_file = root.path().join(format!("-other-{name}"));
    std::fs::create_dir_all(&with_file).unwrap();
    std::fs::write(with_file.join("session.jsonl"), "{}").unwrap();
    let unrelated = root.path().join("-Users-me-project");
    std::fs::create_dir_all(unrelated.join("memory")).unwrap();

    crate::mirror::remove_empty_project_dirs(root.path(), name);
    assert!(
        !empty.exists(),
        "the empty directory Claude made for the scratch cwd is removed"
    );
    assert!(
        with_file.exists(),
        "a directory holding a file is never ours to delete"
    );
    assert!(
        unrelated.exists(),
        "another project's directory is untouched"
    );
}

#[tokio::test]
async fn managed_claude_cleanup_uses_the_pinned_home_even_when_startup_fails() {
    struct ManagedAdapter {
        inner: Arc<FakeAdapter>,
        state: PathBuf,
        project: Arc<Mutex<Option<PathBuf>>>,
        fail_start: bool,
    }
    #[async_trait::async_trait]
    impl dm::AgentAdapter for ManagedAdapter {
        fn id(&self) -> &str {
            "claude"
        }
        fn vendor(&self) -> Vendor {
            Vendor::Claude
        }
        fn capabilities(&self) -> dm::AdapterCapabilities {
            dm::AgentAdapter::capabilities(self.inner.as_ref())
        }
        async fn start(&self, opts: dm::SpawnOptions) -> Result<dm::StartedAgent, dm::AgentError> {
            let store = crate::provider_accounts::ProviderAccounts::new(&self.state);
            let launch = store
                .prepare(
                    Vendor::Claude,
                    opts.session_id.as_deref().unwrap(),
                    None,
                    self.state.parent().unwrap(),
                    true,
                    opts.native_account_authorized,
                )
                .unwrap();
            assert!(launch.managed);
            let name = Path::new(&opts.cwd).file_name().unwrap().to_str().unwrap();
            let project = launch
                .home
                .join("projects")
                .join(format!("-scratch-{name}"));
            std::fs::create_dir_all(project.join("memory")).unwrap();
            *self.project.lock().unwrap() = Some(project);
            if self.fail_start {
                return Err(dm::AgentError::new("synthetic startup failure"));
            }
            dm::AgentAdapter::start(self.inner.as_ref(), opts).await
        }
    }
    for fail_start in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let state = dir.path().join("state");
        let store = crate::provider_accounts::ProviderAccounts::new(&state);
        let account = store.create(Vendor::Claude, "Synthetic account").unwrap();
        store.select(Vendor::Claude, Some(&account.id)).unwrap();
        let inner = FakeAdapter::new(
            Vendor::Claude,
            Script::Reply("<enhanced_prompt>Done.</enhanced_prompt>".into()),
        );
        let project = Arc::new(Mutex::new(None));
        let mut registry = dm::AdapterRegistry::new();
        registry.register(Arc::new(ManagedAdapter {
            inner,
            state: state.clone(),
            project: Arc::clone(&project),
            fail_start,
        }));
        let enhancer = Arc::new(PromptEnhancer::new(
            Arc::new(registry),
            Arc::new(|| dm::registry::AdapterAdvertisement {
                capabilities: vec![Vendor::Claude],
                ..Default::default()
            }),
            state.clone(),
        ));
        write_settings(&state, settings(Vendor::Claude, "synthetic-model"), None).unwrap();
        let result = result_of(
            enhancer
                .begin_with_native_account("local", &enhance_cmd("do it"), true, true)
                .await,
        );
        assert_eq!(
            result.outcome == PromptEnhanceResultOutcome::Ok,
            !fail_start
        );
        settled(&enhancer).await;
        let project = project
            .lock()
            .unwrap()
            .clone()
            .expect("managed project was created");
        assert!(
            !project.exists(),
            "cleanup must find the managed account's project on both paths"
        );
    }
}

#[test]
fn the_enhancement_scratch_prefix_is_one_the_mirror_refuses() {
    assert!(
        cadre_daemon_support::mirror::INTERNAL_SCRATCH_PREFIXES.contains(&SCRATCH_PREFIX),
        "a transcript left in an enhancement's cwd must never be discovered as a chat"
    );
}

#[tokio::test]
async fn codex_gets_an_explicit_low_effort_and_its_turn_end_is_read() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Codex, Script::CodexReply("Plain rewrite.".into()));
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Codex]);
    write_settings(dir.path(), settings(Vendor::Codex, "gpt-5.6-luna"), None).unwrap();
    let result = result_of(
        enhancer
            .enhance("local-1", &enhance_cmd("fix it"), true)
            .await,
    );
    assert_eq!(result.text.as_deref(), Some("Plain rewrite."), "{result:?}");
    let opts = adapter.opts.lock().unwrap().clone().unwrap();
    assert_eq!(
        opts.args.get("reasoningEffort"),
        Some(&serde_json::json!("low"))
    );
    assert_eq!(
        opts.args.get("persistSession"),
        Some(&serde_json::json!(false))
    );
}

#[tokio::test]
async fn a_tool_request_is_denied_and_the_turn_reads_on() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::AskThenReply("Rewritten.".into()));
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let result = result_of(enhancer.enhance("local-1", &enhance_cmd("x"), true).await);
    assert_eq!(result.text.as_deref(), Some("Rewritten."));
    assert_eq!(adapter.denied.load(Ordering::SeqCst), 1);
}

/// **An observer, or a relay caller with no role, cannot spend the owner's credits** — refused
/// before the settings are read and before any vendor starts.
#[tokio::test]
async fn a_caller_without_the_spawn_permit_is_refused_before_anything_starts() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Reply("never".into()));
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let result = result_of(
        enhancer
            .enhance("relay:m1:viewer", &enhance_cmd("x"), false)
            .await,
    );
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Error);
    assert_eq!(result.error.unwrap().code, PromptEnhanceErrorCode::Refused);
    assert_eq!(
        result.vendor, None,
        "a refused caller learns nothing about the settings"
    );
    assert_eq!(
        adapter.starts.load(Ordering::SeqCst),
        0,
        "no vendor turn was spent"
    );
}

#[tokio::test]
async fn a_blank_draft_is_refused_without_starting_a_vendor() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Reply("never".into()));
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let result = result_of(
        enhancer
            .enhance("local-1", &enhance_cmd(" \n\t "), true)
            .await,
    );
    assert_eq!(result.error.unwrap().code, PromptEnhanceErrorCode::Empty);
    assert_eq!(adapter.starts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_disabled_machine_refuses_without_starting_a_vendor() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Reply("never".into()));
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    let result = result_of(enhancer.enhance("local-1", &enhance_cmd("x"), true).await);
    assert_eq!(result.error.unwrap().code, PromptEnhanceErrorCode::Disabled);
    assert_eq!(adapter.starts.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_very_long_draft_is_cut_and_the_result_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Reply("Short.".into()));
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let draft = format!("{}TAIL-MARKER", "字".repeat(DRAFT_MAX_CHARS));
    let result = result_of(
        enhancer
            .enhance("local-1", &enhance_cmd(&draft), true)
            .await,
    );
    assert_eq!(result.truncated, Some(true));
    assert!(
        !adapter.sent_request().contains("TAIL-MARKER"),
        "only the beginning was sent"
    );
}

#[tokio::test]
async fn cancel_stops_the_vendor_and_answers_cancelled() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let running = {
        let enhancer = Arc::clone(&enhancer);
        tokio::spawn(async move { enhancer.enhance("local-1", &enhance_cmd("x"), true).await })
    };
    // Wait for the turn to be sent, so the cancel lands mid-turn rather than before it.
    for _ in 0..200 {
        if !adapter.sent.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let cancel = |scope: &str| {
        enhancer.cancel(
            scope,
            &PromptEnhanceCancelCmd {
                r#type: PromptEnhanceCancelCmd::TYPE.into(),
                machine_id: "m1".into(),
                request_id: "r1".into(),
            },
        )
    };
    assert!(
        !cancel("relay:m1:someone-else"),
        "another caller cannot cancel it"
    );
    assert!(cancel("local-1"));
    let result = result_of(
        tokio::time::timeout(Duration::from_secs(5), running)
            .await
            .unwrap()
            .unwrap(),
    );
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Cancelled);
    assert_eq!(result.text, None);
    settled(&enhancer).await;
    assert!(
        adapter.stopped.load(Ordering::SeqCst),
        "cancel stopped the vendor process"
    );
}

#[tokio::test]
async fn a_vendor_that_never_answers_times_out_and_is_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    let enhancer = Arc::new(
        bare_enhancer(dir.path(), &adapter, &[Vendor::Claude])
            .with_timeout(Duration::from_millis(50)),
    );
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let result = result_of(enhancer.enhance("local-1", &enhance_cmd("x"), true).await);
    assert_eq!(result.error.unwrap().code, PromptEnhanceErrorCode::Timeout);
    settled(&enhancer).await;
    assert!(adapter.stopped.load(Ordering::SeqCst));
}

#[tokio::test]
async fn provider_errors_surface_with_a_code_and_the_vendors_words() {
    for (message, code) in [
        ("Not logged in · Please run /login", PromptEnhanceErrorCode::NotSignedIn),
        (
            "unexpected status 404 Not Found: Model \"gpt-luna\" is not supported by any configured account",
            PromptEnhanceErrorCode::ModelUnavailable,
        ),
        ("connection reset by peer", PromptEnhanceErrorCode::Failed),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let adapter = FakeAdapter::new(Vendor::Codex, Script::Fail(message.into()));
        let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Codex]);
        write_settings(dir.path(), settings(Vendor::Codex, "gpt-luna"), None).unwrap();
        let result = result_of(enhancer.enhance("local-1", &enhance_cmd("x"), true).await);
        let error = result.error.expect("an error result");
        assert_eq!(error.code, code, "{message}");
        assert_eq!(error.message, message);
        settled(&enhancer).await;
        assert!(adapter.stopped.load(Ordering::SeqCst));
    }
}

#[tokio::test]
async fn a_transient_retried_error_is_read_past_but_a_retried_model_error_is_not() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Codex, Script::RetryThenReply("Recovered.".into()));
    let transient = enhancer(dir.path(), &adapter, &[Vendor::Codex]);
    write_settings(dir.path(), settings(Vendor::Codex, "gpt-5.6-luna"), None).unwrap();
    let result = result_of(transient.enhance("local-1", &enhance_cmd("x"), true).await);
    assert_eq!(result.text.as_deref(), Some("Recovered."), "{result:?}");

    // The measured Codex 404 also ends in "(retrying)", and must still fail at once.
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(
        Vendor::Codex,
        Script::Fail(
            "Reconnecting... 1/5: unexpected status 404 Not Found: Model \"gpt-luna\" is not supported (retrying)"
                .into(),
        ),
    );
    let model_error = enhancer(dir.path(), &adapter, &[Vendor::Codex]);
    write_settings(dir.path(), settings(Vendor::Codex, "gpt-luna"), None).unwrap();
    let result = result_of(
        model_error
            .enhance("local-1", &enhance_cmd("x"), true)
            .await,
    );
    assert_eq!(
        result.error.unwrap().code,
        PromptEnhanceErrorCode::ModelUnavailable
    );
}

#[tokio::test]
async fn an_answer_with_no_text_is_an_empty_error_not_a_blank_draft() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(
        Vendor::Claude,
        Script::Reply("<enhanced_prompt> </enhanced_prompt>".into()),
    );
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let result = result_of(enhancer.enhance("local-1", &enhance_cmd("x"), true).await);
    assert_eq!(result.error.unwrap().code, PromptEnhanceErrorCode::Empty);
}

// ── The prompt and its parsing ───────────────────────────────────────────────────────────────────

#[test]
fn the_instructions_promise_what_the_ui_promises() {
    for rule in [
        "Keep the author's intent",
        "Do not add requirements",
        "same language as the draft",
        "@-mentions exactly as written",
        "do not use any tools",
        "<enhanced_prompt>",
    ] {
        assert!(ENHANCE_INSTRUCTIONS.contains(rule), "missing: {rule}");
    }
    let request = build_request("the draft", Some("Codex session in ~/app"), None);
    assert!(request.ends_with("<draft>\nthe draft\n</draft>"));
    assert!(request.contains("Codex session in ~/app"));
    assert!(
        !request.contains("Additional instructions"),
        "no instruction, no heading"
    );
}

#[test]
fn the_rewritten_prompt_is_extracted_from_tags_fences_or_plain_text() {
    assert_eq!(
        extract_enhanced("Sure!\n<enhanced_prompt>\nA\nB\n</enhanced_prompt>\nDone").as_deref(),
        Some("A\nB")
    );
    assert_eq!(
        extract_enhanced("<enhanced_prompt>unclosed").as_deref(),
        Some("unclosed")
    );
    assert_eq!(
        extract_enhanced("```markdown\nFenced\n```").as_deref(),
        Some("Fenced")
    );
    assert_eq!(extract_enhanced("  plain  ").as_deref(), Some("plain"));
    assert_eq!(extract_enhanced("   "), None);
}

#[test]
fn truncation_counts_characters_not_bytes() {
    let (cut, truncated) = truncate_draft(&"é".repeat(DRAFT_MAX_CHARS + 5));
    assert!(truncated);
    assert_eq!(cut.chars().count(), DRAFT_MAX_CHARS);
    assert_eq!(truncate_draft("short"), ("short".to_string(), false));
}

// ── Over a relay: the role gate, enforced in the daemon ──────────────────────────────────────────

#[derive(Default)]
struct RelayWire {
    events: Mutex<Vec<DaemonEvent>>,
}

impl RelayWire {
    fn caller(self: &Arc<Self>, user_id: &str) -> cadre_forwarder::Caller {
        let events = Arc::clone(self);
        cadre_forwarder::Caller::new(
            cadre_daemon::ReplyContext {
                connection_id: format!("relay:m1:{user_id}"),
                identity: Some(cadre_protocol::generated::Viewer {
                    user_id: user_id.to_string(),
                    name: user_id.to_string(),
                    avatar: None,
                }),
                binding_id: Some("b1".to_string()),
                local: false,
                reply: Arc::new(move |event| events.events.lock().unwrap().push(event)),
            },
            Arc::new(|_: &cadre_protocol::generated::BinaryFrameHeader, _: &[u8]| {}),
        )
    }

    /// Wait for the next answer (enhancements reply from a spawned task) and take it.
    async fn next(&self) -> DaemonEvent {
        for _ in 0..200 {
            if let Some(event) = self.events.lock().unwrap().pop() {
                return event;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no answer arrived")
    }
}

/// `owner` owns the machine, `mate` collaborates, `viewer` observes, anyone else has no role.
fn roles() -> crate::projects::ProjectRoleResolver {
    use cadre_protocol::generated::Role;
    Arc::new(|caller: &cadre_forwarder::Caller| {
        match caller.identity().map(|id| id.user_id.as_str()) {
            Some("owner") => Some(Role::Owner),
            Some("mate") => Some(Role::Collaborator),
            Some("viewer") => Some(Role::Observer),
            _ => None,
        }
    })
}

/// The relay decorator that answers these commands, over a **real** session manager that shares
/// the fake adapter's registry — so "no session appeared" is asked of the manager a spawn would
/// have landed in.
fn relay_host(
    dir: &Path,
    adapter: &Arc<FakeAdapter>,
) -> (crate::models::RelayModelsHost, cadre_daemon::SessionManager) {
    use cadre_forwarder::ForwarderHost as _;
    let mut registry = dm::AdapterRegistry::new();
    registry.register(adapter.clone());
    let registry = Arc::new(registry);
    let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(Arc::clone(&registry)));
    let advertised: crate::models::AdvertisedModels =
        Arc::new(|| dm::registry::AdapterAdvertisement {
            capabilities: vec![Vendor::Claude],
            ..Default::default()
        });
    let enhancer = Arc::new(PromptEnhancer::new(
        Arc::clone(&registry),
        Arc::clone(&advertised),
        dir.to_path_buf(),
    ));
    let inner = cadre_forwarder::ManagerHost::new(manager.clone(), "b1");
    assert!(inner.list_sessions().is_empty());
    let host = crate::models::RelayModelsHost::new(
        Arc::new(inner),
        Arc::new(crate::models::ModelsStore::new(dir.to_path_buf())),
        advertised,
        roles(),
        Arc::new(now),
    )
    .with_prompt_enhancer(enhancer);
    (host, manager)
}

fn enhance_command(request_id: &str) -> ClientCommand {
    let mut cmd = enhance_cmd("add a retry to the upload");
    cmd.request_id = request_id.to_string();
    ClientCommand::PromptEnhanceCmd(cmd)
}

#[tokio::test]
async fn over_a_relay_an_observer_or_a_stranger_is_refused_and_a_collaborator_is_not() {
    use cadre_forwarder::ForwarderHost as _;
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Reply("Add a retry.".into()));
    let (host, manager) = relay_host(dir.path(), &adapter);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let wire = Arc::new(RelayWire::default());

    for user in ["viewer", "stranger"] {
        host.handle(enhance_command(user), &wire.caller(user)).await;
        let result = result_of(wire.next().await);
        assert_eq!(result.outcome, PromptEnhanceResultOutcome::Error, "{user}");
        assert_eq!(
            result.error.unwrap().code,
            PromptEnhanceErrorCode::Refused,
            "{user}"
        );
    }
    assert_eq!(
        adapter.starts.load(Ordering::SeqCst),
        0,
        "no refused caller spent a turn"
    );

    host.handle(enhance_command("mate"), &wire.caller("mate"))
        .await;
    let result = result_of(wire.next().await);
    assert_eq!(result.text.as_deref(), Some("Add a retry."), "{result:?}");
    assert_eq!(adapter.starts.load(Ordering::SeqCst), 1);

    // **No chat history**: the enhancement never entered the session manager, so neither the list
    // this binding serves nor the manager behind it knows about it.
    assert!(
        host.list_sessions().is_empty(),
        "an enhancement is not a session"
    );
    assert!(manager.list_sessions().is_empty());
}

#[tokio::test]
async fn over_a_relay_only_the_owner_changes_the_settings() {
    use cadre_forwarder::ForwarderHost as _;
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    let (host, _manager) = relay_host(dir.path(), &adapter);
    let wire = Arc::new(RelayWire::default());
    let write = || {
        ClientCommand::MachinePromptEnhancementWriteCmd(
            cadre_protocol::generated::MachinePromptEnhancementWriteCmd {
                r#type: cadre_protocol::generated::MachinePromptEnhancementWriteCmd::TYPE.into(),
                machine_id: "m1".into(),
                settings: settings(Vendor::Claude, "claude-sonnet-5"),
                expected_version: None,
                request_id: Some("w".into()),
            },
        )
    };
    host.handle(write(), &wire.caller("mate")).await;
    assert!(
        matches!(wire.next().await, DaemonEvent::SessionEvent(_)),
        "a collaborator is refused"
    );
    assert!(!read_settings(dir.path()).enabled);

    host.handle(write(), &wire.caller("owner")).await;
    assert!(matches!(
        wire.next().await,
        DaemonEvent::MachinePromptEnhancementResult(_)
    ));
    assert!(read_settings(dir.path()).enabled);
}

// ── Review findings (#1001): admission, slot lifetime, start-up deadline, broadcast ──────────────

/// A cancel that arrives before the answer future is even polled -- the host admits, then the next
/// queued command is the cancel -- must be honoured, and nothing must start.
#[tokio::test]
async fn a_cancel_right_behind_the_request_is_not_lost() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Reply("never".into()));
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let answer = enhancer.begin("local-1", &enhance_cmd("x"), true);
    assert!(enhancer.cancel(
        "local-1",
        &PromptEnhanceCancelCmd {
            r#type: PromptEnhanceCancelCmd::TYPE.into(),
            machine_id: "m1".into(),
            request_id: "r1".into(),
        },
    ));
    let result = result_of(answer.await);
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Cancelled);
    settled(&enhancer).await;
    assert_eq!(
        adapter.starts.load(Ordering::SeqCst),
        0,
        "no turn was spent"
    );
}

/// **A cancelled enhancement keeps its slot until its vendor has stopped**, so start/cancel loops
/// cannot exceed the cap, and a same-id request cannot slip in and then be erased.
#[tokio::test]
async fn a_cancelled_enhancement_holds_its_slot_until_the_vendor_is_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::slow(
        Vendor::Claude,
        Script::Hang,
        Duration::ZERO,
        Duration::from_millis(300),
    );
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let answer = enhancer.begin("local-1", &enhance_cmd("x"), true);
    let running = tokio::spawn(answer);
    for _ in 0..200 {
        if !adapter.sent.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let cancel = PromptEnhanceCancelCmd {
        r#type: PromptEnhanceCancelCmd::TYPE.into(),
        machine_id: "m1".into(),
        request_id: "r1".into(),
    };
    assert!(enhancer.cancel("local-1", &cancel));
    let result = result_of(running.await.unwrap());
    assert_eq!(
        result.outcome,
        PromptEnhanceResultOutcome::Cancelled,
        "answered at once"
    );
    assert_eq!(
        enhancer.in_flight(),
        1,
        "still counted while the vendor stops"
    );
    let again = result_of(enhancer.enhance("local-1", &enhance_cmd("x"), true).await);
    assert_eq!(
        again.error.unwrap().code,
        PromptEnhanceErrorCode::Busy,
        "the same request id cannot start a second vendor while the first is stopping"
    );
    settled(&enhancer).await;
    assert!(adapter.stopped.load(Ordering::SeqCst));
}

/// The deadline covers start-up: a vendor that never finishes starting is answered as a timeout,
/// and the worker still stops it once it does start.
#[tokio::test]
async fn a_vendor_that_never_finishes_starting_is_a_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::slow(
        Vendor::Claude,
        Script::Reply("late".into()),
        Duration::from_millis(400),
        Duration::ZERO,
    );
    let enhancer = Arc::new(
        bare_enhancer(dir.path(), &adapter, &[Vendor::Claude])
            .with_timeout(Duration::from_millis(50)),
    );
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let started = std::time::Instant::now();
    let result = result_of(enhancer.enhance("local-1", &enhance_cmd("x"), true).await);
    assert_eq!(result.error.unwrap().code, PromptEnhanceErrorCode::Timeout);
    assert!(
        started.elapsed() < Duration::from_millis(350),
        "answered at the deadline"
    );
    settled(&enhancer).await;
    assert!(
        adapter.stopped.load(Ordering::SeqCst),
        "the late vendor was stopped"
    );
    assert!(
        adapter.sent.lock().unwrap().is_empty(),
        "and no turn was sent to it"
    );
}

#[test]
fn a_settings_write_is_broadcast_uncorrelated() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    let heard: Arc<Mutex<Vec<DaemonEvent>>> = Arc::default();
    let enhancer = {
        let heard = Arc::clone(&heard);
        bare_enhancer(dir.path(), &adapter, &[Vendor::Claude])
            .with_broadcast(Arc::new(move |event| heard.lock().unwrap().push(event)))
    };
    let write = ClientCommand::MachinePromptEnhancementWriteCmd(
        cadre_protocol::generated::MachinePromptEnhancementWriteCmd {
            r#type: cadre_protocol::generated::MachinePromptEnhancementWriteCmd::TYPE.into(),
            machine_id: "m1".into(),
            settings: settings(Vendor::Claude, "claude-sonnet-5"),
            expected_version: None,
            request_id: Some("w1".into()),
        },
    );
    enhancer.answer_settings(false, &now, &write);
    assert!(
        heard.lock().unwrap().is_empty(),
        "a refused write announces nothing"
    );
    enhancer.answer_settings(true, &now, &write);
    let heard = heard.lock().unwrap();
    let [DaemonEvent::MachinePromptEnhancementResult(result)] = heard.as_slice() else {
        panic!("one uncorrelated result, got {heard:?}")
    };
    assert_eq!(result.request_id, None);
    assert!(result.ready);
}

#[test]
fn a_rewrite_that_quotes_the_tags_is_kept_whole() {
    let reply =
        "<enhanced_prompt>Keep `<enhanced_prompt>x</enhanced_prompt>` verbatim.</enhanced_prompt>";
    assert_eq!(
        extract_enhanced(reply).as_deref(),
        Some("Keep `<enhanced_prompt>x</enhanced_prompt>` verbatim.")
    );
}

#[tokio::test]
async fn over_a_relay_a_caller_with_no_role_is_answered_with_a_refusal_for_settings() {
    use cadre_forwarder::ForwarderHost as _;
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    let (host, _manager) = relay_host(dir.path(), &adapter);
    let wire = Arc::new(RelayWire::default());
    let read = ClientCommand::MachinePromptEnhancementReadCmd(
        cadre_protocol::generated::MachinePromptEnhancementReadCmd {
            r#type: cadre_protocol::generated::MachinePromptEnhancementReadCmd::TYPE.into(),
            machine_id: "m1".into(),
            request_id: Some("r-stranger".into()),
        },
    );
    host.handle(read, &wire.caller("stranger")).await;
    let DaemonEvent::SessionEvent(refusal) = wire.next().await else {
        panic!("a refusal, not silence")
    };
    assert_eq!(refusal.request_id.as_deref(), Some("r-stranger"));
}

// ── #1005: an unstamped relay caller holds no role, whatever it claims ─────────────────────────

/// A relay uplink that is never started: only its caller resolution is exercised, which is what
/// every inbound frame passes through before any gate sees it.
fn unstarted_forwarder(
    host: Arc<dyn cadre_forwarder::ForwarderHost>,
) -> cadre_forwarder::RelayForwarder {
    struct NoHttp;
    #[async_trait::async_trait]
    impl cadre_archive::HttpTransport for NoHttp {
        async fn send(
            &self,
            _: cadre_archive::HttpRequest,
        ) -> Result<cadre_archive::HttpResponse, cadre_archive::ArchiveError> {
            Err(cadre_archive::ArchiveError::Transport(
                "no relay in this test".into(),
            ))
        }
    }
    // Never started, so the keypair is never used to sign or open anything.
    cadre_forwarder::RelayForwarder::new(cadre_forwarder::RelayForwarderOptions::new(
        "ws://relay.invalid",
        "b1",
        cadre_forwarder::MachineIdentity {
            machine_id: "m1".into(),
            public_key: "unused".into(),
            secret_key: "unused".into(),
        },
        host,
        Arc::new(NoHttp),
        Arc::new(cadre_archive::SessionKeyStore::new()),
    ))
}

/// **#1005.** A relay frame the relay did not stamp, whose `client.hello` names the machine's
/// owner, is refused by every owner- or spawn-level gate on the relay path: the provider settings
/// write, the provider probe, a prompt enhancement and the enhancement settings write. The same
/// commands from the **stamped** owner still work.
///
/// Unlike the role tests above, nothing here is a stand-in for the production identity path: the
/// caller is resolved by `cadre_forwarder::RelayForwarder` exactly as an inbound frame's is, and the
/// role comes from the real `crate::projects::machine_role_resolver` over a manager that knows who
/// owns the machine. Before the fix the unstamped hello's `userId` became the caller's identity, the
/// resolver answered `owner`, and every one of these was admitted.
#[tokio::test]
async fn an_unstamped_relay_caller_claiming_the_owner_is_refused_and_the_stamped_owner_is_not() {
    use cadre_forwarder::ForwarderHost as _;
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Reply("Add a retry.".into()));
    let mut registry = dm::AdapterRegistry::new();
    registry.register(adapter.clone());
    let registry = Arc::new(registry);
    let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(Arc::clone(&registry)));
    manager.set_machine_owner("u-owner");
    let advertised: crate::models::AdvertisedModels =
        Arc::new(|| dm::registry::AdapterAdvertisement {
            capabilities: vec![Vendor::Claude],
            ..Default::default()
        });
    let enhancer = Arc::new(PromptEnhancer::new(
        Arc::clone(&registry),
        Arc::clone(&advertised),
        dir.path().to_path_buf(),
    ));
    // The probe is the one hook here, and it records rather than spending a turn: whether the host
    // reached it, and with which permit — the permit `answer_probe` refuses on.
    let probed: Arc<Mutex<Vec<bool>>> = Arc::default();
    let probe: crate::provider_probe::ProbeProviders = {
        let probed = Arc::clone(&probed);
        Arc::new(move |_command, may_write| {
            probed.lock().unwrap().push(may_write);
            Box::pin(async { None })
        })
    };
    let host = Arc::new(
        crate::models::RelayModelsHost::new(
            Arc::new(cadre_forwarder::ManagerHost::new(manager.clone(), "b1")),
            Arc::new(crate::models::ModelsStore::new(dir.path().to_path_buf())),
            advertised,
            crate::projects::machine_role_resolver(&manager),
            Arc::new(now),
        )
        .with_provider_probe(probe)
        .with_prompt_enhancer(enhancer),
    );
    write_settings(
        dir.path(),
        settings(Vendor::Claude, "claude-sonnet-5"),
        None,
    )
    .unwrap();
    let forwarder =
        unstarted_forwarder(Arc::clone(&host) as Arc<dyn cadre_forwarder::ForwarderHost>);

    // The impostor's claim, made the only way an unstamped client can make one.
    let claim = cadre_protocol::generated::ClientHello {
        r#type: cadre_protocol::generated::ClientHello::TYPE.into(),
        user_id: "u-owner".into(),
        name: "Owner".into(),
        protocol_version: None,
        supported_contribution_kinds: None,
        token: None,
    };
    forwarder.observe_client_hello(&claim, None);
    let impostor = forwarder.caller_for_relay_sender(None);
    assert!(
        impostor.identity().is_none(),
        "an unstamped caller has no identity"
    );
    assert_eq!(
        forwarder.unstamped_sender_warning().as_deref(),
        Some(cadre_forwarder::UNSTAMPED_SENDER_WARNING)
    );

    // Each caller's answers are read from its own wire.
    let answers = |caller: &cadre_forwarder::Caller| caller.connection_id().to_owned();
    let events: Arc<Mutex<Vec<(String, DaemonEvent)>>> = Arc::default();
    let wire = |caller: cadre_forwarder::Caller| {
        let events = Arc::clone(&events);
        let id = answers(&caller);
        let ctx = caller.ctx().clone();
        cadre_forwarder::Caller::new(
            cadre_daemon::ReplyContext {
                reply: Arc::new(move |event| events.lock().unwrap().push((id.clone(), event))),
                ..ctx
            },
            Arc::new(|_: &cadre_protocol::generated::BinaryFrameHeader, _: &[u8]| {}),
        )
    };
    let impostor = wire(impostor);
    let provider_write = ClientCommand::MachineProvidersWriteCmd(
        cadre_protocol::generated::MachineProvidersWriteCmd {
            r#type: cadre_protocol::generated::MachineProvidersWriteCmd::TYPE.into(),
            machine_id: "m1".into(),
            vendor: Vendor::Claude,
            mode: cadre_protocol::generated::ProviderAuthMode::Profile,
            active_profile_id: Some("p1".into()),
            profiles: Vec::new(),
            expected_version: None,
            request_id: Some("pw".into()),
        },
    );
    let probe_cmd = ClientCommand::MachineProvidersProbeCmd(
        cadre_protocol::generated::MachineProvidersProbeCmd {
            r#type: cadre_protocol::generated::MachineProvidersProbeCmd::TYPE.into(),
            machine_id: "m1".into(),
            vendors: None,
            force: None,
            request_id: Some("pp".into()),
        },
    );
    let settings_write = ClientCommand::MachinePromptEnhancementWriteCmd(
        cadre_protocol::generated::MachinePromptEnhancementWriteCmd {
            r#type: cadre_protocol::generated::MachinePromptEnhancementWriteCmd::TYPE.into(),
            machine_id: "m1".into(),
            settings: PromptEnhancementSettings {
                instruction: Some("from the impostor".into()),
                ..settings(Vendor::Claude, "claude-sonnet-5")
            },
            expected_version: None,
            request_id: Some("sw".into()),
        },
    );
    let providers = crate::providers::ProvidersStore::new(dir.path());
    let providers_before = providers.version(Vendor::Claude);

    host.handle(provider_write.clone(), &impostor).await;
    host.handle(probe_cmd.clone(), &impostor).await;
    host.handle(settings_write.clone(), &impostor).await;
    host.handle(enhance_command("impostor"), &impostor).await;
    let enhanced = wire_next(&events, "relay:m1", is_enhance_result).await;
    let result = result_of(enhanced);
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Error);
    assert_eq!(result.error.unwrap().code, PromptEnhanceErrorCode::Refused);
    assert_eq!(
        adapter.starts.load(Ordering::SeqCst),
        0,
        "the impostor spent no turn"
    );
    assert!(
        probed.lock().unwrap().is_empty(),
        "the impostor never reached the probe"
    );
    assert_eq!(
        providers.version(Vendor::Claude),
        providers_before,
        "the impostor changed no provider setting"
    );
    assert_eq!(
        read_settings(dir.path()).instruction,
        None,
        "the impostor changed no enhancement setting"
    );
    let impostor_answers: Vec<DaemonEvent> = events
        .lock()
        .unwrap()
        .drain(..)
        .filter(|(id, _)| id == "relay:m1")
        .map(|(_, event)| event)
        .collect();
    assert!(
        !impostor_answers
            .iter()
            .any(|event| matches!(event, DaemonEvent::MachinePromptEnhancementResult(_))),
        "the settings write was refused, not applied: {impostor_answers:?}"
    );

    // The stamped owner, through the same resolution and the same gates.
    forwarder.observe_client_hello(&claim, Some("u-owner"));
    let owner = forwarder.caller_for_relay_sender(Some("u-owner"));
    assert_eq!(
        owner.identity().map(|id| id.user_id.as_str()),
        Some("u-owner")
    );
    let owner = wire(owner);
    host.handle(provider_write, &owner).await;
    assert_ne!(
        providers.version(Vendor::Claude),
        providers_before,
        "the owner's provider write is applied"
    );
    host.handle(probe_cmd, &owner).await;
    host.handle(settings_write, &owner).await;
    wire_next(&events, "relay:m1:u-owner", |event| {
        matches!(event, DaemonEvent::MachinePromptEnhancementResult(_))
    })
    .await;
    assert_eq!(
        read_settings(dir.path()).instruction.as_deref(),
        Some("from the impostor"),
        "the owner's own write is applied"
    );
    host.handle(enhance_command("owner"), &owner).await;
    let result = result_of(wire_next(&events, "relay:m1:u-owner", is_enhance_result).await);
    assert_eq!(result.text.as_deref(), Some("Add a retry."), "{result:?}");
    for _ in 0..200 {
        if !probed.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(
        *probed.lock().unwrap(),
        vec![true],
        "the owner reaches the probe, permitted"
    );
}

/// Wait for the next answer addressed to `connection_id` that `pick` accepts, and take it.
async fn wire_next(
    events: &Arc<Mutex<Vec<(String, DaemonEvent)>>>,
    connection_id: &str,
    pick: fn(&DaemonEvent) -> bool,
) -> DaemonEvent {
    for _ in 0..200 {
        {
            let mut events = events.lock().unwrap();
            if let Some(at) = events
                .iter()
                .position(|(id, event)| id == connection_id && pick(event))
            {
                return events.remove(at).1;
            }
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("no answer arrived for {connection_id}")
}

fn is_enhance_result(event: &DaemonEvent) -> bool {
    matches!(event, DaemonEvent::PromptEnhanceResult(_))
}

fn plan_cmd(draft: &str) -> PromptEnhanceCmd {
    PromptEnhanceCmd {
        purpose: Some(PromptEnhanceCmdPurpose::Plan),
        expected_settings_version: Some(settings_version(&settings(Vendor::Claude, "model"))),
        ..enhance_cmd(draft)
    }
}

#[tokio::test]
async fn plan_review_is_an_isolated_tool_free_claude_turn_with_an_explicit_result() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(
        Vendor::Claude,
        Script::AskThenReply("<review_plan>## Steps\n1. Test first.</review_plan>".into()),
    );
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    let mut chosen = settings(Vendor::Claude, "sonnet");
    chosen.instruction = Some("REWRITE-ONLY-OWNER-INSTRUCTION".into());
    let version = settings_version(&chosen);
    write_settings(dir.path(), chosen, None).unwrap();
    let result = result_of(
        enhancer
            .enhance(
                "local",
                &PromptEnhanceCmd {
                    expected_settings_version: Some(version),
                    ..plan_cmd("fix parser")
                },
                true,
            )
            .await,
    );
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Ok, "{result:?}");
    assert_eq!(result.purpose, Some(PromptEnhanceResultPurpose::Plan));
    assert_eq!(result.text.as_deref(), Some("## Steps\n1. Test first."));
    let opts = adapter.opts.lock().unwrap().clone().unwrap();
    assert_eq!(opts.permission_mode.as_deref(), Some("plan"));
    assert_eq!(opts.args["noTools"], serde_json::json!(true));
    assert_eq!(
        opts.args["cliArgs"],
        serde_json::json!(["--tools", "", "--strict-mcp-config", "--safe-mode"])
    );
    assert_eq!(opts.args["persistSession"], serde_json::json!(false));
    assert!(uuid::Uuid::parse_str(opts.session_id.as_deref().unwrap()).is_ok());
    assert!(!opts.owner_local);
    assert!(opts.tool_free_planning);
    assert!(opts.mcp_servers.is_empty());
    assert!(adapter.denied.load(Ordering::SeqCst) > 0);
    let request = adapter.sent_request();
    assert!(request.contains("fix parser"));
    assert!(request.contains("not repository or attachment contents"));
    assert!(!request.contains("REWRITE-ONLY-OWNER-INSTRUCTION"));
    settled(&enhancer).await;
    assert!(adapter.stopped.load(Ordering::SeqCst));
    assert!(!Path::new(&opts.cwd).exists());
}

#[tokio::test]
async fn plan_review_refuses_other_providers_and_oversized_requests_before_starting() {
    for (vendor, input) in [
        (Vendor::Codex, "task".to_owned()),
        (Vendor::Claude, "x".repeat(DRAFT_MAX_CHARS + 1)),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let adapter = FakeAdapter::new(vendor, Script::Hang);
        let enhancer = enhancer(dir.path(), &adapter, &[vendor]);
        write_settings(dir.path(), settings(vendor, "model"), None).unwrap();
        let result = result_of(enhancer.enhance("local", &plan_cmd(&input), true).await);
        assert_eq!(result.outcome, PromptEnhanceResultOutcome::Error);
        assert_eq!(result.purpose, Some(PromptEnhanceResultPurpose::Plan));
        assert_eq!(adapter.starts.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn plan_extraction_requires_complete_bounded_nonempty_plan_tags() {
    assert_eq!(
        extract_plan("<review_plan>  steps  </review_plan>"),
        Some("steps".into())
    );
    for invalid in [
        "a rewrite",
        "<enhanced_prompt>rewrite</enhanced_prompt>",
        "<review_plan>unfinished",
        "<review_plan> </review_plan>",
    ] {
        assert_eq!(extract_plan(invalid), None);
    }
    assert_eq!(
        extract_plan(&format!(
            "<review_plan>{}</review_plan>",
            "x".repeat(DRAFT_MAX_CHARS + 1)
        )),
        None
    );
}

#[tokio::test]
async fn incomplete_plan_and_provider_errors_never_return_a_successful_plan() {
    for script in [
        Script::Reply("just a rewritten prompt".into()),
        Script::Fail("planning provider unavailable".into()),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let adapter = FakeAdapter::new(Vendor::Claude, script);
        let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
        write_settings(dir.path(), settings(Vendor::Claude, "model"), None).unwrap();
        let result = result_of(enhancer.enhance("local", &plan_cmd("task"), true).await);
        assert_eq!(result.outcome, PromptEnhanceResultOutcome::Error);
        assert!(result.text.is_none());
        settled(&enhancer).await;
        assert!(adapter.stopped.load(Ordering::SeqCst));
    }
}

#[tokio::test]
async fn cancelling_a_plan_stops_the_isolated_worker_and_echoes_its_purpose() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(Vendor::Claude, Script::Hang);
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(dir.path(), settings(Vendor::Claude, "model"), None).unwrap();
    let running = {
        let enhancer = Arc::clone(&enhancer);
        tokio::spawn(async move { enhancer.enhance("local", &plan_cmd("task"), true).await })
    };
    for _ in 0..200 {
        if !adapter.sent.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(enhancer.cancel(
        "local",
        &PromptEnhanceCancelCmd {
            r#type: PromptEnhanceCancelCmd::TYPE.into(),
            machine_id: "m1".into(),
            request_id: "r1".into()
        }
    ));
    let result = result_of(running.await.unwrap());
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Cancelled);
    assert_eq!(result.purpose, Some(PromptEnhanceResultPurpose::Plan));
    settled(&enhancer).await;
    assert!(adapter.stopped.load(Ordering::SeqCst));
}

#[test]
fn plan_review_capability_is_explicit_and_only_advertised_for_ready_claude() {
    for (vendor, enabled, expected) in [
        (Vendor::Claude, true, true),
        (Vendor::Claude, false, false),
        (Vendor::Codex, true, false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let adapter = FakeAdapter::new(vendor, Script::Hang);
        let enhancer = enhancer(dir.path(), &adapter, &[vendor]);
        let mut chosen = settings(vendor, "model");
        chosen.enabled = enabled;
        write_settings(dir.path(), chosen, None).unwrap();
        let DaemonEvent::MachinePromptEnhancementResult(result) =
            enhancer.result("m1".into(), None)
        else {
            panic!("settings result");
        };
        assert_eq!(result.plan_review, Some(expected));
        assert_eq!(result.idea_chat, Some(expected));
    }
}

#[tokio::test]
async fn a_plan_requires_the_exact_settings_version_before_any_vendor_starts() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(
        Vendor::Claude,
        Script::Reply("<review_plan>Review me.</review_plan>".into()),
    );
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(dir.path(), settings(Vendor::Claude, "new-model"), None).unwrap();
    for expected in [None, Some("stale-version".to_owned())] {
        let cmd = PromptEnhanceCmd {
            expected_settings_version: expected,
            ..plan_cmd("task")
        };
        let result = result_of(enhancer.enhance("local", &cmd, true).await);
        assert_eq!(result.outcome, PromptEnhanceResultOutcome::Error);
        assert!(result.error.unwrap().message.contains("settings changed"));
        assert_eq!(adapter.starts.load(Ordering::SeqCst), 0);
    }
    let cmd = PromptEnhanceCmd {
        expected_settings_version: Some(settings_version(&read_settings(dir.path()))),
        ..plan_cmd("task")
    };
    let result = result_of(enhancer.enhance("local", &cmd, true).await);
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Ok, "{result:?}");
    assert_eq!(result.vendor, Some(Vendor::Claude));
    assert_eq!(result.model.as_deref(), Some("new-model"));
    settled(&enhancer).await;
}

fn idea_cmd(draft: &str) -> PromptEnhanceCmd {
    PromptEnhanceCmd {
        purpose: Some(PromptEnhanceCmdPurpose::Idea),
        ..plan_cmd(draft)
    }
}

#[tokio::test]
async fn idea_assistance_is_separately_tagged_tool_free_and_never_a_plan_or_rewrite() {
    let dir = tempfile::tempdir().unwrap();
    let adapter = FakeAdapter::new(
        Vendor::Claude,
        Script::AskThenReply(
            "<idea_reply>{\"reply\":\"What should the player discover?\"}</idea_reply>".into(),
        ),
    );
    let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Claude]);
    write_settings(dir.path(), settings(Vendor::Claude, "model"), None).unwrap();
    let result = result_of(
        enhancer
            .enhance("local", &idea_cmd("a rainy garden"), true)
            .await,
    );
    assert_eq!(result.outcome, PromptEnhanceResultOutcome::Ok, "{result:?}");
    assert_eq!(result.purpose, Some(PromptEnhanceResultPurpose::Idea));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(result.text.as_deref().unwrap()).unwrap()
            ["reply"],
        "What should the player discover?"
    );
    let opts = adapter.opts.lock().unwrap().clone().unwrap();
    assert_eq!(opts.args["noTools"], serde_json::json!(true));
    assert_eq!(
        opts.args["cliArgs"],
        serde_json::json!(["--tools", "", "--strict-mcp-config", "--safe-mode"])
    );
    assert_eq!(opts.args["persistSession"], serde_json::json!(false));
    assert_eq!(opts.permission_mode.as_deref(), Some("plan"));
    assert!(uuid::Uuid::parse_str(opts.session_id.as_deref().unwrap()).is_ok());
    assert!(!opts.owner_local);
    assert!(opts.tool_free_planning);
    assert!(opts.mcp_servers.is_empty());
    assert!(adapter.denied.load(Ordering::SeqCst) > 0);
    assert!(adapter.sent_request().contains("captions only"));
    assert!(adapter.sent_request().contains("a rainy garden"));
    settled(&enhancer).await;
    assert!(adapter.stopped.load(Ordering::SeqCst));
    assert!(!Path::new(&opts.cwd).exists());
}

#[tokio::test]
async fn idea_assistance_admits_only_current_ready_claude_settings_and_bounded_authorized_input() {
    for (vendor, allowed, expected, draft) in [
        (Vendor::Codex, true, Some("ignored"), "idea".to_owned()),
        (Vendor::Claude, false, None, "idea".to_owned()),
        (Vendor::Claude, true, None, "idea".to_owned()),
        (Vendor::Claude, true, Some("stale"), "idea".to_owned()),
        (
            Vendor::Claude,
            true,
            Some("current"),
            "x".repeat(DRAFT_MAX_CHARS + 1),
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let adapter = FakeAdapter::new(vendor, Script::Hang);
        let enhancer = enhancer(dir.path(), &adapter, &[vendor]);
        let chosen = settings(vendor, "model");
        let version = settings_version(&chosen);
        write_settings(dir.path(), chosen, None).unwrap();
        let cmd = PromptEnhanceCmd {
            expected_settings_version: expected.map(|value| {
                if value == "current" {
                    version.clone()
                } else {
                    value.to_owned()
                }
            }),
            ..idea_cmd(&draft)
        };
        let result = result_of(enhancer.enhance("local", &cmd, allowed).await);
        assert_eq!(result.outcome, PromptEnhanceResultOutcome::Error);
        assert_eq!(result.purpose, Some(PromptEnhanceResultPurpose::Idea));
        assert_eq!(adapter.starts.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn idea_reply_extraction_refuses_other_purposes_incomplete_tags_and_nonobject_json() {
    for invalid in [
        "<review_plan>steps</review_plan>",
        "<enhanced_prompt>text</enhanced_prompt>",
        "<idea_reply>{\"reply\":\"ok\"}",
        "<idea_reply>[]</idea_reply>",
        "<idea_reply>not JSON</idea_reply>",
        "<idea_reply>{}</idea_reply>",
        "<idea_reply>{\"reply\":42}</idea_reply>",
        "<idea_reply>{\"reply\":\" \"}</idea_reply>",
    ] {
        assert_eq!(extract_idea(invalid), None);
    }
    assert_eq!(
        extract_idea("<idea_reply>{\"reply\":\"ok\"}</idea_reply>"),
        Some("{\"reply\":\"ok\"}".into())
    );
}
#[tokio::test]
async fn native_owner_permission_never_enables_local_tools_and_mints_a_custody_id() {
    for native_owner in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let adapter = FakeAdapter::new(
            Vendor::Codex,
            Script::CodexReply("<enhanced_prompt>Do the task.</enhanced_prompt>".into()),
        );
        let enhancer = enhancer(dir.path(), &adapter, &[Vendor::Codex]);
        write_settings(dir.path(), settings(Vendor::Codex, "gpt-test"), None).unwrap();
        let event = enhancer
            .begin_with_native_account("relay:m1:owner", &enhance_cmd("do it"), true, native_owner)
            .await;
        assert_eq!(result_of(event).outcome, PromptEnhanceResultOutcome::Ok);
        let opts = adapter.opts.lock().unwrap().clone().unwrap();
        assert_eq!(opts.native_account_authorized, native_owner);
        assert!(!opts.owner_local);
        assert!(uuid::Uuid::parse_str(opts.session_id.as_deref().unwrap()).is_ok());
        settled(&enhancer).await;
    }
}
