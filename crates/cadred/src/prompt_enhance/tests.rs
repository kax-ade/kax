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

    remove_empty_project_dirs(root.path(), name);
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
