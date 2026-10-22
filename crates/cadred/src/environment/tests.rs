use super::*;
use cadre_protocol::generated::{
    MachineEnvironmentCheckCmd, MachineEnvironmentFixCmd, MachineEnvironmentUndoCmd,
};

const CODEX_CONFIG: &str = r#"# my codex settings
model = "gpt-5"   # the default model

# notify pings my phone
notify = ["/nonexistent/cadre-test/notifier", "--quiet"]

[features]
# an old flag
rmcp_client = true
web_search = true

[mcp_servers.unityMCP]
# the Unity bridge
url = "http://127.0.0.1:PORT_DEAD/mcp"

[mcp_servers.live]
url = "http://127.0.0.1:PORT_LIVE/mcp"

[mcp_servers.gone]
command = "cadre-test-no-such-program-1380"
"#;

struct Home {
    dir: tempfile::TempDir,
    _listener: std::net::TcpListener,
    dead: u16,
}

impl Home {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let live = listener.local_addr().unwrap().port();
        let dead = {
            let spare = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            spare.local_addr().unwrap().port()
        };
        std::fs::create_dir_all(dir.path().join(".codex")).unwrap();
        std::fs::write(
            dir.path().join(".codex").join("config.toml"),
            CODEX_CONFIG
                .replace("PORT_DEAD", &dead.to_string())
                .replace("PORT_LIVE", &live.to_string()),
        )
        .unwrap();
        Self {
            dir,
            _listener: listener,
            dead,
        }
    }

    fn ctx(&self) -> EnvironmentContext {
        let mut env = BTreeMap::new();
        env.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_default(),
        );
        EnvironmentContext {
            home: self.dir.path().to_path_buf(),
            state_dir: self.dir.path().join(".cadre"),
            env,
            codex_executable: Some("codex".to_string()),
            codex_cli_models: Vec::new(),
            codex_endpoint: None,
            transport: None,
            ignored_keys: Arc::new(|_, _| Some(vec!["features.rmcp_client".to_string()])),
            probe_timeout: Duration::from_secs(2),
        }
    }

    fn codex(&self) -> PathBuf {
        self.dir.path().join(".codex").join("config.toml")
    }

    fn read(&self) -> String {
        std::fs::read_to_string(self.codex()).unwrap()
    }

    fn backups(&self, of: &Path) -> Vec<PathBuf> {
        let name = of.file_name().unwrap().to_str().unwrap().to_string();
        let mut out: Vec<PathBuf> = std::fs::read_dir(of.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| is_backup_name(p.file_name().unwrap().to_str().unwrap(), &name))
            .collect();
        out.sort();
        out
    }
}

fn req(action: ConfigEditAction, target: ConfigEditTarget, path: &[&str]) -> ConfigEditRequest {
    ConfigEditRequest {
        action,
        target,
        path: path.iter().map(|s| (*s).to_string()).collect(),
    }
}

fn now() -> String {
    "2026-10-22T00:00:00Z".to_string()
}

#[tokio::test]
async fn an_unreachable_server_is_flagged_and_a_listening_one_is_not() {
    let home = Home::new();
    let issues = check(&home.ctx()).await;
    let ids: Vec<&str> = issues.iter().map(|i| i.id.as_str()).collect();
    assert!(ids.contains(&"mcp-unreachable:codex:unityMCP"), "{ids:?}");
    assert!(
        !ids.iter().any(|id| id.contains(":live")),
        "a listening server was flagged: {ids:?}"
    );
    let unity = issues
        .iter()
        .find(|i| i.id == "mcp-unreachable:codex:unityMCP")
        .unwrap();
    assert_eq!(
        unity.target.as_deref(),
        Some(format!("http://127.0.0.1:{}/mcp", home.dead).as_str())
    );
    let edit = unity.edit.as_ref().expect("a disable is offered");
    assert_eq!(edit.key, "mcp_servers.unityMCP.enabled");
    assert_eq!(edit.before, None);
    assert_eq!(edit.after.as_deref(), Some("false"));
    // The stdio server whose program is not installed, the dead notify, and the ignored key.
    assert!(ids.contains(&"mcp-command-missing:codex:gone"), "{ids:?}");
    assert!(ids.contains(&"notify-missing:codex:notify"), "{ids:?}");
    assert!(
        ids.contains(&"config-unknown-key:codex:features.rmcp_client"),
        "{ids:?}"
    );
}

#[tokio::test]
async fn a_dead_proxy_variable_is_flagged_and_a_proxied_base_url_is_not_connected_to() {
    let home = Home::new();
    let mut ctx = home.ctx();
    ctx.env.insert(
        "HTTPS_PROXY".into(),
        format!("http://user:secret@127.0.0.1:{}", home.dead),
    );
    ctx.env
        .insert("ANTHROPIC_BASE_URL".into(), "http://10.255.255.1:9".into());
    let issues = check(&ctx).await;
    let proxy = issues
        .iter()
        .find(|i| i.subject == "HTTPS_PROXY")
        .expect("the proxy is flagged");
    assert_eq!(proxy.vendor, None);
    assert!(
        !proxy.target.as_deref().unwrap().contains("secret"),
        "the credential leaked: {:?}",
        proxy.target
    );
    // Through a proxy, the base URL is not dialled directly; only the proxy is judged.
    assert!(!issues.iter().any(|i| i.subject == "ANTHROPIC_BASE_URL"));

    let mut direct = home.ctx();
    direct.env.insert(
        "ANTHROPIC_BASE_URL".into(),
        format!("http://127.0.0.1:{}", home.dead),
    );
    let issues = check(&direct).await;
    let base = issues
        .iter()
        .find(|i| i.subject == "ANTHROPIC_BASE_URL")
        .expect("flagged");
    assert_eq!(base.vendor, Some(Vendor::Claude));
}

#[test]
fn a_fix_backs_up_first_changes_only_its_key_and_keeps_every_comment() {
    let home = Home::new();
    let ctx = home.ctx();
    let before = home.read();
    let (written, key, _, undo) = fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::CodexConfig,
            &["mcp_servers", "unityMCP"],
        ),
        None,
    )
    .unwrap();
    assert_eq!(key, "mcp_servers.unityMCP.enabled");
    // The backup is the file as it was.
    assert_eq!(std::fs::read_to_string(&written.backup).unwrap(), before);
    assert_eq!(home.backups(&home.codex()), vec![written.backup.clone()]);
    // The file is the original with exactly one line added in that table, every comment kept.
    let after = home.read();
    let expected = before.replace(
        &format!("url = \"http://127.0.0.1:{}/mcp\"\n", home.dead),
        &format!(
            "url = \"http://127.0.0.1:{}/mcp\"\nenabled = false\n",
            home.dead
        ),
    );
    assert_eq!(after, expected);
    assert_eq!(undo.path, vec!["mcp_servers", "unityMCP", "enabled"]);
    assert_eq!(undo.written, sha256(after.as_bytes()));
}

#[test]
fn removing_an_ignored_key_keeps_the_comment_above_it_and_the_rest_of_the_table() {
    let home = Home::new();
    let ctx = home.ctx();
    let before = home.read();
    fix(
        &ctx,
        &req(
            ConfigEditAction::RemoveKey,
            ConfigEditTarget::CodexConfig,
            &["features", "rmcp_client"],
        ),
        Some("true"),
    )
    .unwrap();
    assert_eq!(home.read(), before.replace("rmcp_client = true\n", ""));
}

#[test]
fn removing_a_dead_notify_is_allowed_and_any_other_key_is_refused() {
    let home = Home::new();
    let ctx = home.ctx();
    let before = home.read();
    let refused = fix(
        &ctx,
        &req(
            ConfigEditAction::RemoveKey,
            ConfigEditTarget::CodexConfig,
            &["model"],
        ),
        Some("\"gpt-5\""),
    );
    assert!(refused.is_err());
    assert_eq!(home.read(), before, "a refused edit wrote");
    assert!(
        home.backups(&home.codex()).is_empty(),
        "a refused edit left a backup"
    );

    fix(
        &ctx,
        &req(
            ConfigEditAction::RemoveKey,
            ConfigEditTarget::CodexConfig,
            &["notify"],
        ),
        Some("[\"/nonexistent/cadre-test/notifier\", \"--quiet\"]"),
    )
    .unwrap();
    let after = home.read();
    assert!(!after.contains("notify ="));
    assert!(after.contains("# notify pings my phone"), "{after}");
    assert!(after.contains("model = \"gpt-5\"   # the default model"));
}

#[test]
fn a_value_that_changed_since_the_check_is_not_overwritten() {
    let home = Home::new();
    let ctx = home.ctx();
    let before = home.read();
    let stale = fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::CodexConfig,
            &["mcp_servers", "unityMCP"],
        ),
        Some("true"),
    );
    assert!(stale.unwrap_err().contains("changed since"));
    assert_eq!(home.read(), before);
}

#[test]
fn undo_restores_the_whole_file_when_nothing_wrote_it_since() {
    let home = Home::new();
    let ctx = home.ctx();
    let before = home.read();
    let (_, _, _, token) = fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::CodexConfig,
            &["mcp_servers", "unityMCP"],
        ),
        None,
    )
    .unwrap();
    assert_ne!(home.read(), before);
    let (_, _, _, restored) = undo(&ctx, &token).unwrap();
    assert_eq!(restored, MachineEnvironmentFixResultRestored::File);
    assert_eq!(home.read(), before);
}

#[test]
fn undo_after_the_vendor_wrote_the_file_restores_only_the_key() {
    let home = Home::new();
    let ctx = home.ctx();
    let (_, _, _, token) = fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::CodexConfig,
            &["mcp_servers", "unityMCP"],
        ),
        None,
    )
    .unwrap();
    // Codex changes something else meanwhile.
    let edited = home
        .read()
        .replace("model = \"gpt-5\"", "model = \"gpt-6\"");
    std::fs::write(home.codex(), &edited).unwrap();
    let (_, _, _, restored) = undo(&ctx, &token).unwrap();
    assert_eq!(restored, MachineEnvironmentFixResultRestored::Key);
    let now = home.read();
    assert!(
        now.contains("model = \"gpt-6\""),
        "the vendor's change was lost: {now}"
    );
    assert!(
        !now.contains("enabled = false"),
        "the key was not restored: {now}"
    );
}

#[test]
fn undo_refuses_a_backup_name_it_would_not_have_written() {
    let home = Home::new();
    let ctx = home.ctx();
    for name in [
        "../../etc/passwd",
        "config.toml",
        "config.toml.cadre-backup-../x",
        "other.cadre-backup-1",
    ] {
        let token = EnvironmentUndo {
            target: ConfigEditTarget::CodexConfig,
            path: vec!["model".into()],
            backup: name.to_string(),
            written: "0".repeat(64),
        };
        assert!(undo(&ctx, &token).is_err(), "{name} was accepted");
    }
}

const CLAUDE_JSON: &str = "{\n  \"numStartups\": 3,\n  \"mcpServers\": {\n    \"unityMCP\": {\n      \"type\": \"http\",\n      \"url\": \"http://127.0.0.1:PORT/mcp\"\n    }\n  },\n  \"projects\": {\n    \"PROJECT\": {\n      \"allowedTools\": [],\n      \"mcpServers\": {\n        \"local\": { \"type\": \"sse\", \"url\": \"http://127.0.0.1:PORT/sse\" }\n      }\n    }\n  }\n}\n";

fn claude_home() -> (Home, PathBuf, String) {
    let home = Home::new();
    let project = home.dir.path().join("project");
    std::fs::create_dir_all(&project).unwrap();
    let project_key = project.display().to_string();
    let text = CLAUDE_JSON
        .replace("PORT", &home.dead.to_string())
        .replace("PROJECT", &project_key.replace('\\', "\\\\"));
    let path = home.dir.path().join(".claude.json");
    std::fs::write(&path, &text).unwrap();
    (home, path, project_key)
}

#[tokio::test]
async fn claude_servers_are_disabled_the_way_claude_disables_them() {
    let (home, path, project) = claude_home();
    let ctx = home.ctx();
    let issues = check(&ctx).await;
    let user = issues
        .iter()
        .find(|i| i.id == "mcp-unreachable:claude:unityMCP")
        .expect("user server");
    assert_eq!(user.edit.as_ref().unwrap().key, "mcpServers.unityMCP");
    assert_eq!(user.edit.as_ref().unwrap().after, None);
    let local = issues
        .iter()
        .find(|i| i.id == format!("mcp-unreachable:claude:{project}:local"))
        .expect("project server");
    let edit = local.edit.as_ref().unwrap();
    assert_eq!(edit.after.as_deref(), Some("[\"local\"]"));

    let before = std::fs::read_to_string(&path).unwrap();
    // A project's server: Claude's own `disabledMcpServers`, added beside its siblings.
    fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::ClaudeJson,
            &["projects", &project, "mcpServers", "local"],
        ),
        None,
    )
    .unwrap();
    let after = std::fs::read_to_string(&path).unwrap();
    assert_eq!(
        after,
        before.replace(
            "      }\n    }\n  }\n}\n",
            "      },\n      \"disabledMcpServers\": [\"local\"]\n    }\n  }\n}\n"
        )
    );
    // A user server: its entry goes, every other byte stays.
    let server = json_edit::value_at(
        &serde_json::from_str(&after).unwrap(),
        &["mcpServers".into(), "unityMCP".into()],
    )
    .unwrap()
    .to_string();
    fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::ClaudeJson,
            &["mcpServers", "unityMCP"],
        ),
        Some(&server),
    )
    .unwrap();
    let removed = std::fs::read_to_string(&path).unwrap();
    assert!(
        removed.starts_with("{\n  \"numStartups\": 3,\n  \"mcpServers\": {}"),
        "{removed}"
    );
    assert_eq!(home.backups(&path).len(), 2);
    // And the next check no longer sees either.
    assert!(!check(&ctx).await.iter().any(
        |i| i.vendor == Some(Vendor::Claude) && i.kind == EnvironmentIssueKind::McpUnreachable
    ));
}

#[tokio::test]
async fn a_non_owner_is_refused_every_command_and_nothing_is_written() {
    let home = Home::new();
    let before = home.read();
    let commands = [
        ClientCommand::MachineEnvironmentCheckCmd(MachineEnvironmentCheckCmd {
            r#type: MachineEnvironmentCheckCmd::TYPE.into(),
            machine_id: "m".into(),
            request_id: "r1".into(),
        }),
        ClientCommand::MachineEnvironmentFixCmd(MachineEnvironmentFixCmd {
            r#type: MachineEnvironmentFixCmd::TYPE.into(),
            machine_id: "m".into(),
            request_id: "r2".into(),
            edit: req(
                ConfigEditAction::DisableMcp,
                ConfigEditTarget::CodexConfig,
                &["mcp_servers", "unityMCP"],
            ),
            expected_before: None,
        }),
        ClientCommand::MachineEnvironmentUndoCmd(MachineEnvironmentUndoCmd {
            r#type: MachineEnvironmentUndoCmd::TYPE.into(),
            machine_id: "m".into(),
            request_id: "r3".into(),
            undo: EnvironmentUndo {
                target: ConfigEditTarget::CodexConfig,
                path: vec!["model".into()],
                backup: "config.toml.cadre-backup-1".into(),
                written: "0".repeat(64),
            },
        }),
    ];
    for command in &commands {
        let event = answer(home.ctx(), false, &now, command)
            .await
            .expect("answered");
        let DaemonEvent::SessionEvent(refusal) = event else {
            panic!("not refused: {event:?}");
        };
        let message = refusal.event.data.unwrap()["message"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(message.contains("owner"), "{message}");
    }
    assert_eq!(home.read(), before);
    assert!(home.backups(&home.codex()).is_empty());

    // The owner, through the same entry point, is answered.
    let event = answer(home.ctx(), true, &now, &commands[1]).await.unwrap();
    assert!(
        matches!(event, DaemonEvent::MachineEnvironmentFixResult(_)),
        "{event:?}"
    );
}

#[test]
fn the_dotted_keys_codex_prints_come_back_as_paths() {
    assert_eq!(
        key_path("features.rmcp_client"),
        vec!["features", "rmcp_client"]
    );
    assert_eq!(
        key_path("mcp_servers.\"my.server\".x"),
        vec!["mcp_servers", "my.server", "x"]
    );
    assert_eq!(key_path("bogus_top"), vec!["bogus_top"]);
}

#[test]
fn doctor_reports_are_read_for_the_users_file_only() {
    let report = serde_json::json!({"checks": {"config.load": {"details": {
        "startup warning": "Codex is ignoring 3 unrecognized configuration settings.\n  user (/h/.codex/config.toml): `bogus_top` is ignored.\n  user (/h/.codex/config.toml): `features.rmcp_client` is ignored.\n  project (/p/.codex/config.toml): `other` is ignored."
    }}}});
    assert_eq!(
        ignored_from_doctor(&report),
        Some(vec![
            "bogus_top".to_string(),
            "features.rmcp_client".to_string()
        ])
    );
    let clean = serde_json::json!({"checks": {"config.load": {"details": {}}}});
    assert_eq!(ignored_from_doctor(&clean), Some(Vec::new()));
}

struct Endpoint(&'static str);

#[async_trait::async_trait]
impl cadre_archive::HttpTransport for Endpoint {
    async fn send(
        &self,
        _request: cadre_archive::HttpRequest,
    ) -> Result<cadre_archive::HttpResponse, cadre_archive::ArchiveError> {
        Ok(cadre_archive::HttpResponse {
            status: 200,
            body: self.0.as_bytes().to_vec(),
        })
    }
}

#[tokio::test]
async fn catalogue_models_the_endpoint_does_not_serve_are_listed() {
    let home = Home::new();
    let mut ctx = home.ctx();
    ctx.codex_cli_models = vec!["gpt-5".into(), "gpt-5-codex".into(), "o3".into()];
    ctx.codex_endpoint = Some(("http://proxy.example".into(), None));
    ctx.transport = Some(Arc::new(Endpoint(
        r#"{"data":[{"id":"GPT-5"},{"id":"claude-sonnet-5"}]}"#,
    )));
    let issues = check(&ctx).await;
    let models = issues
        .iter()
        .find(|i| i.kind == EnvironmentIssueKind::ModelNotServed)
        .expect("flagged");
    assert_eq!(
        models.models.as_deref(),
        Some(&["gpt-5-codex".to_string(), "o3".to_string()][..])
    );

    ctx.transport = Some(Arc::new(Endpoint(
        r#"{"data":[{"id":"gpt-5"},{"id":"gpt-5-codex"},{"id":"o3"}]}"#,
    )));
    assert!(!check(&ctx)
        .await
        .iter()
        .any(|i| i.kind == EnvironmentIssueKind::ModelNotServed));
}

/// The relay binding's wire, as `prompt_enhance`'s tests build it: one caller per user id.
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

    async fn next(&self) -> DaemonEvent {
        for _ in 0..400 {
            if let Some(event) = self.events.lock().unwrap().pop() {
                return event;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("no answer arrived")
    }
}

#[tokio::test]
async fn over_a_relay_a_collaborator_an_observer_and_a_stranger_are_refused() {
    use cadre_forwarder::ForwarderHost as _;
    use cadre_protocol::generated::Role;
    let dir = tempfile::tempdir().unwrap();
    let registry = Arc::new(cadre_daemon::AdapterRegistry::new());
    let manager = cadre_daemon::SessionManager::new(cadre_daemon::Deps::new(registry));
    let host = crate::models::RelayModelsHost::new(
        Arc::new(cadre_forwarder::ManagerHost::new(manager, "b1")),
        Arc::new(crate::models::ModelsStore::new(dir.path().to_path_buf())),
        Arc::new(cadre_daemon::registry::AdapterAdvertisement::default),
        Arc::new(|caller: &cadre_forwarder::Caller| {
            match caller.identity().map(|id| id.user_id.as_str()) {
                Some("owner") => Some(Role::Owner),
                Some("mate") => Some(Role::Collaborator),
                Some("viewer") => Some(Role::Observer),
                _ => None,
            }
        }),
        Arc::new(now),
    );
    let wire = Arc::new(RelayWire::default());
    let fix = ClientCommand::MachineEnvironmentFixCmd(MachineEnvironmentFixCmd {
        r#type: MachineEnvironmentFixCmd::TYPE.into(),
        machine_id: "m1".into(),
        request_id: "f".into(),
        edit: req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::CodexConfig,
            &["mcp_servers", "x"],
        ),
        expected_before: None,
    });
    let check = ClientCommand::MachineEnvironmentCheckCmd(MachineEnvironmentCheckCmd {
        r#type: MachineEnvironmentCheckCmd::TYPE.into(),
        machine_id: "m1".into(),
        request_id: "c".into(),
    });
    for user in ["mate", "viewer", "stranger"] {
        for command in [&check, &fix] {
            host.handle(command.clone(), &wire.caller(user)).await;
            let DaemonEvent::SessionEvent(refusal) = wire.next().await else {
                panic!("{user} was not refused");
            };
            let message = refusal.event.data.unwrap()["message"]
                .as_str()
                .unwrap()
                .to_string();
            assert!(
                message.contains("only the machine's owner"),
                "{user}: {message}"
            );
        }
    }
}

fn disable_unity(ctx: &EnvironmentContext) -> EnvironmentUndo {
    fix(
        ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::CodexConfig,
            &["mcp_servers", "unityMCP"],
        ),
        None,
    )
    .unwrap()
    .3
}

#[test]
fn undo_is_refused_for_a_token_or_backup_cadre_did_not_issue() {
    let home = Home::new();
    let ctx = home.ctx();
    let token = disable_unity(&ctx);
    let after = home.read();
    // The same backup, but a key the fix never touched.
    let mut other_key = token.clone();
    other_key.path = vec!["model".into()];
    assert!(undo(&ctx, &other_key).unwrap_err().contains("no record"));
    // The backup altered since it was written.
    let backup = home.codex().with_file_name(&token.backup);
    std::fs::write(&backup, "model = \"evil\"\n").unwrap();
    assert!(undo(&ctx, &token)
        .unwrap_err()
        .contains("has changed since CADRE wrote it"));
    assert_eq!(home.read(), after, "a refused undo wrote");
}

#[test]
fn undo_is_one_shot_and_an_undone_backup_cannot_be_replayed() {
    let home = Home::new();
    let ctx = home.ctx();
    let token = disable_unity(&ctx);
    undo(&ctx, &token).unwrap();
    assert!(undo(&ctx, &token).is_err());
}

#[test]
fn a_partial_undo_leaves_a_key_that_was_changed_after_the_fix() {
    let (home, path, project) = claude_home();
    let ctx = home.ctx();
    let token = fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::ClaudeJson,
            &["projects", &project, "mcpServers", "local"],
        ),
        None,
    )
    .unwrap()
    .3;
    // Claude then disables another server in the same list.
    let changed = std::fs::read_to_string(&path)
        .unwrap()
        .replace("[\"local\"]", "[\"local\", \"other\"]");
    std::fs::write(&path, &changed).unwrap();
    let refused = undo(&ctx, &token).unwrap_err();
    assert!(refused.contains("has been changed since"), "{refused}");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), changed);
}

#[test]
fn a_list_changed_since_the_check_is_not_replaced() {
    let (home, path, project) = claude_home();
    let ctx = home.ctx();
    // The check showed no `disabledMcpServers`; Claude has written one since.
    let changed = std::fs::read_to_string(&path).unwrap().replace(
        "\"allowedTools\": [],",
        "\"allowedTools\": [],\n      \"disabledMcpServers\": [\"other\"],",
    );
    std::fs::write(&path, &changed).unwrap();
    let refused = fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::ClaudeJson,
            &["projects", &project, "mcpServers", "local"],
        ),
        None,
    );
    assert!(refused.unwrap_err().contains("changed since"));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), changed);
}

#[test]
fn removing_the_only_key_of_a_table_keeps_the_comment_above_it_and_others_stay_put() {
    let src = "[features]\n# why this flag\nrmcp_client = true\n\n[other]\n# about a\na = 1\n# about b\nb = 2 # inline\n";
    let out = toml_apply(
        src,
        &["features".into(), "rmcp_client".into()],
        &TomlOp::Remove,
    )
    .unwrap();
    assert_eq!(
        out,
        "[features]\n# why this flag\n\n[other]\n# about a\na = 1\n# about b\nb = 2 # inline\n"
    );
    let out = toml_apply(src, &["other".into(), "a".into()], &TomlOp::Remove).unwrap();
    assert_eq!(out, "[features]\n# why this flag\nrmcp_client = true\n\n[other]\n# about a\n# about b\nb = 2 # inline\n");
    // A dotted key at the top level is one line too.
    let dotted = "# top\nfeatures.rmcp_client = true\nmodel = \"x\"\n";
    let out = toml_apply(
        dotted,
        &["features".into(), "rmcp_client".into()],
        &TomlOp::Remove,
    )
    .unwrap();
    assert_eq!(out, "# top\nmodel = \"x\"\n");
}

#[cfg(unix)]
#[test]
fn backups_are_no_more_readable_than_the_file() {
    use std::os::unix::fs::PermissionsExt as _;
    let home = Home::new();
    std::fs::set_permissions(home.codex(), std::fs::Permissions::from_mode(0o600)).unwrap();
    let ctx = home.ctx();
    let (written, ..) = fix(
        &ctx,
        &req(
            ConfigEditAction::DisableMcp,
            ConfigEditTarget::CodexConfig,
            &["mcp_servers", "unityMCP"],
        ),
        None,
    )
    .unwrap();
    let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&written.backup), 0o600);
    assert_eq!(mode(&home.codex()), 0o600);
}

#[cfg(unix)]
#[test]
fn a_symlinked_config_stays_a_link_and_undo_refuses_once_it_points_elsewhere() {
    let home = Home::new();
    let ctx = home.ctx();
    let real_a = home.dir.path().join("profile-a.toml");
    let real_b = home.dir.path().join("profile-b.toml");
    std::fs::rename(home.codex(), &real_a).unwrap();
    std::fs::copy(&real_a, &real_b).unwrap();
    std::os::unix::fs::symlink(&real_a, home.codex()).unwrap();
    let token = disable_unity(&ctx);
    assert!(std::fs::symlink_metadata(home.codex())
        .unwrap()
        .file_type()
        .is_symlink());
    assert!(std::fs::read_to_string(&real_a)
        .unwrap()
        .contains("enabled = false"));
    std::fs::remove_file(home.codex()).unwrap();
    std::os::unix::fs::symlink(&real_b, home.codex()).unwrap();
    let before_b = std::fs::read_to_string(&real_b).unwrap();
    assert!(undo(&ctx, &token)
        .unwrap_err()
        .contains("rather than the file CADRE changed"));
    assert_eq!(std::fs::read_to_string(&real_b).unwrap(), before_b);
}

#[tokio::test]
async fn a_server_that_answers_now_is_not_disabled() {
    let home = Home::new();
    let event = answer(
        home.ctx(),
        true,
        &now,
        &ClientCommand::MachineEnvironmentFixCmd(MachineEnvironmentFixCmd {
            r#type: MachineEnvironmentFixCmd::TYPE.into(),
            machine_id: "m".into(),
            request_id: "r".into(),
            edit: req(
                ConfigEditAction::DisableMcp,
                ConfigEditTarget::CodexConfig,
                &["mcp_servers", "live"],
            ),
            expected_before: None,
        }),
    )
    .await
    .unwrap();
    let DaemonEvent::SessionEvent(refusal) = event else {
        panic!("a working server was disabled: {event:?}");
    };
    assert!(refusal.event.data.unwrap()["message"]
        .as_str()
        .unwrap()
        .contains("answers at"));
    assert!(!home.read().contains("enabled = false"));
}
