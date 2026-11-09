//! What this router decides before any relay is involved: who may ask, and what it forwards.
//!
//! The transport is a fake here on purpose. `crate::peer` is what talks to the relay, and its own
//! live test is where a frame is really sealed and routed; repeating that through the router would
//! test the same machinery twice and make every case below need a relay binary. What is only this
//! router's to get right is the authorization gate and the address it hands the bridge.

use super::*;
use crate::asset_studio::SessionWorkspaces;
use crate::plugins::ServicePlugin;
use cadre_fs::{FsAuthorizer, FsRequester, FsRootGrant, FsRootKind};
use cadre_protocol::generated::{DaemonEvent, PluginContextRef};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;
use tempfile::TempDir;

const OWNER: &str = "test-owner";
const COLLABORATOR: &str = "collaborator";
const NATIVE: &str = "test-machine";
const PROJECT: &str = "test-project";

struct Sessions(String);
impl SessionWorkspaces for Sessions {
    fn cwd_of(&self, session: &str) -> Option<String> {
        (session == "test-session").then(|| self.0.clone())
    }
}

struct Caller<'a>(&'a str);
impl ReplyContext for Caller<'_> {
    fn connection_id(&self) -> &str {
        self.0
    }
    fn reply(&self, _: DaemonEvent) {
        panic!("answer returns the outcome directly");
    }
}

/// Records what was forwarded, and answers whatever the test told it to.
#[derive(Default)]
struct FakePeer {
    calls: Mutex<Vec<PeerRequest>>,
    answer: Mutex<Option<Result<Value, PeerError>>>,
    roster: Mutex<Vec<cadre_protocol::generated::MachineInfo>>,
}

impl PeerCalls for FakePeer {
    fn call<'a>(
        &'a self,
        request: PeerRequest,
    ) -> super::super::peer::BoxFuture<'a, Result<Value, PeerError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(request);
            self.answer
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_else(|| Ok(json!({"run": {"runId": "run-1"}})))
        })
    }

    fn machines<'a>(
        &'a self,
    ) -> super::super::peer::BoxFuture<
        'a,
        Result<Vec<cadre_protocol::generated::MachineInfo>, PeerError>,
    > {
        Box::pin(async move { Ok(self.roster.lock().unwrap().clone()) })
    }
}

struct Harness {
    #[allow(dead_code)]
    directory: TempDir,
    project: std::path::PathBuf,
    peer: Arc<FakePeer>,
    router: Router,
}

impl Harness {
    fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let project = directory.path().join("project");
        std::fs::create_dir(&project).unwrap();
        let roles: Arc<Mutex<HashMap<String, Option<Role>>>> = Arc::new(Mutex::new(
            [
                (OWNER.into(), Some(Role::Owner)),
                (COLLABORATOR.into(), Some(Role::Collaborator)),
                ("relay:m-1:u-1".into(), Some(Role::Owner)),
            ]
            .into(),
        ));
        let roots = Arc::new(Mutex::new(vec![FsRootGrant::new(
            PROJECT,
            FsRootKind::Project,
            project.to_string_lossy(),
        )]));
        let fs = FsAuthorizer::new(
            {
                let roots = Arc::clone(&roots);
                Arc::new(move || roots.lock().unwrap().clone())
            },
            {
                let roles = Arc::clone(&roles);
                Arc::new(move |requester: &FsRequester| {
                    roles
                        .lock()
                        .unwrap()
                        .get(&requester.connection_id)
                        .copied()
                        .flatten()
                })
            },
        );
        let peer = Arc::new(FakePeer::default());
        let router = Router::new(
            StudioAuthorizer::new(
                Arc::new(Sessions(project.to_string_lossy().into_owned())),
                Arc::new(fs),
            ),
            Arc::clone(&peer) as Arc<dyn PeerCalls>,
            NATIVE,
        );
        router.set_enabled(true);
        Self {
            directory,
            project,
            peer,
            router,
        }
    }

    fn context(&self) -> PluginContextRef {
        PluginContextRef {
            machine_id: NATIVE.into(),
            session_id: None,
            workspace_path: Some(self.project.to_string_lossy().into_owned()),
        }
    }

    async fn call(&self, caller: &str, method: &str, params: Value) -> StudioResult<Value> {
        self.call_in(&self.context(), caller, method, params).await
    }

    async fn call_in(
        &self,
        context: &PluginContextRef,
        caller: &str,
        method: &str,
        params: Value,
    ) -> StudioResult<Value> {
        let call = PluginCall {
            r#type: PluginCall::TYPE.into(),
            context: context.clone(),
            plugin_id: PLUGIN_ID.into(),
            contribution_id: format!("{PLUGIN_ID}.service"),
            instance_id: None,
            method: method.into(),
            params: Some(params),
            request_id: Some(uuid::Uuid::new_v4().to_string()),
        };
        self.router
            .answer(&call, &Caller(caller), self.router.generation())
            .await
    }

    fn forwarded(&self) -> Vec<PeerRequest> {
        self.peer.calls.lock().unwrap().clone()
    }
}

#[tokio::test]
async fn a_cook_is_forwarded_to_the_named_machine_with_the_caller_s_workspace_by_default() {
    let harness = Harness::new();
    let value = harness
        .call(
            OWNER,
            "cook.start",
            json!({"machineId": "m-2", "projectId": "Game", "platform": "Linux"}),
        )
        .await
        .expect("owner may forward");
    assert_eq!(value["machineId"], json!("m-2"));
    assert_eq!(value["wrote"], json!(true));
    // The result is the peer's own payload (only its `next` hint is retargeted, below).
    assert_eq!(value["result"]["run"]["runId"], json!("run-1"));

    let forwarded = harness.forwarded();
    assert_eq!(forwarded.len(), 1);
    let request = &forwarded[0];
    assert_eq!(request.machine_id, "m-2");
    assert_eq!(request.plugin_id, "cadre.unreal-build");
    assert_eq!(request.contribution_id, "cadre.unreal-build.service");
    assert_eq!(request.method, "cook.start");
    // The default workspace is the caller's own directory: the ordinary case is both machines
    // holding the same checkout at the same path.
    assert_eq!(
        request.workspace_path.as_deref(),
        Some(harness.project.to_string_lossy().as_ref())
    );
    // The two fields this router owns are not forwarded: the peer's own schemas reject unknown
    // keys, and `machineId` is not one of them.
    assert_eq!(
        request.params,
        json!({"projectId": "Game", "platform": "Linux"})
    );
}

/// The peer's start methods answer with a `next` naming **its own** tools ("poll
/// unreal_build__build_status"). Followed from here, that polls this machine's Unreal Build, which has
/// never heard of the run. The hint has to point back at the farm, with the machine it is on.
#[tokio::test]
async fn the_peer_s_next_hint_points_at_the_farm_tools_and_the_machine() {
    let harness = Harness::new();
    *harness.peer.answer.lock().unwrap() = Some(Ok(json!({
        "run": {"runId": "run-1"},
        "next": "Poll unreal_build__build_status with runId run-1 every 20-60 seconds; read \
                 unreal_build__build_errors when it finishes. Do not start it again while it runs.",
    })));
    let value = harness
        .call(
            OWNER,
            "cook.start",
            json!({"machineId": "m-2", "projectId": "Game"}),
        )
        .await
        .expect("owner may forward");
    let next = value["result"]["next"].as_str().expect("a next hint");
    assert!(!next.contains("unreal_build__"), "{next}");
    assert!(next.contains("unreal_farm__build_status"), "{next}");
    assert!(next.contains("unreal_farm__build_errors"), "{next}");
    assert!(next.contains("m-2"), "{next}");
    assert_eq!(value["result"]["run"]["runId"], json!("run-1"));
}

/// Every peer tool with a farm twin is renamed by its **whole** name: `build` is a prefix of
/// `build_status`, `build_errors` and `build_log`, and none of them may come out as a mangled
/// `unreal_farm__build_status`-and-a-tail. A tool with no twin keeps the peer's name.
#[test]
fn every_peer_tool_name_is_renamed_whole_and_one_without_a_twin_is_kept() {
    let renamed = super::retarget_tool_names(
        "unreal_build__build, unreal_build__cook, unreal_build__package; poll \
         unreal_build__build_status, read unreal_build__build_errors and unreal_build__build_log. \
         unreal_build__list_builds lists them, unreal_build__cancel_build stops one, and \
         unreal_build__build_info is that machine's own.",
    );
    assert_eq!(
        renamed,
        "unreal_farm__build, unreal_farm__cook, unreal_farm__package; poll \
         unreal_farm__build_status, read unreal_farm__build_errors and unreal_farm__build_log. \
         unreal_farm__list_runs lists them, unreal_farm__cancel_build stops one, and \
         unreal_build__build_info is that machine's own."
    );
}

/// Whole on both sides: a name glued to something on its left, or continued by a non-ASCII letter on
/// its right, is somebody else's identifier and is left alone.
#[test]
fn a_peer_tool_name_inside_a_longer_identifier_is_not_renamed() {
    assert_eq!(
        super::retarget_tool_names("x_unreal_build__build and unreal_build__buildé"),
        "x_unreal_build__build and unreal_build__buildé"
    );
}

/// Through the router, not the helper: a hint naming `cook` comes back naming the farm's.
#[tokio::test]
async fn a_hint_naming_the_peer_s_cook_is_retargeted_through_the_router() {
    let harness = Harness::new();
    *harness.peer.answer.lock().unwrap() = Some(Ok(json!({
        "run": {"runId": "run-1"},
        "next": "Run unreal_build__cook again once unreal_build__build_status says it finished.",
    })));
    let value = harness
        .call(OWNER, "cook.start", json!({"machineId": "m-2"}))
        .await
        .expect("owner may forward");
    let next = value["result"]["next"].as_str().expect("a next hint");
    assert!(
        next.starts_with(
            "Run unreal_farm__cook again once unreal_farm__build_status says it finished."
        ),
        "{next}"
    );
}

#[tokio::test]
async fn remote_workspace_overrides_the_default_and_is_still_not_forwarded() {
    let harness = Harness::new();
    harness
        .call(
            OWNER,
            "cook.start",
            json!({"machineId": "m-2", "projectId": "Game", "remoteWorkspace": "D:/build/Game"}),
        )
        .await
        .expect("owner may forward");
    let forwarded = harness.forwarded();
    assert_eq!(
        forwarded[0].workspace_path.as_deref(),
        Some("D:/build/Game")
    );
    assert_eq!(forwarded[0].params, json!({"projectId": "Game"}));
}

#[tokio::test]
async fn a_collaborator_cannot_cook_on_another_machine_as_this_account() {
    let harness = Harness::new();
    let error = harness
        .call(
            COLLABORATOR,
            "cook.start",
            json!({"machineId": "m-2", "projectId": "Game"}),
        )
        .await
        .expect_err("the peer would act as the account, which is the owner");
    assert_eq!(error.denial.as_deref(), Some("owner-required"));
    assert!(harness.forwarded().is_empty(), "nothing may reach the peer");
}

#[tokio::test]
async fn a_reader_is_owner_gated_too_because_the_run_ledger_is_the_owner_s() {
    let harness = Harness::new();
    // `run.status` writes nothing and is still owner-only: the ledger it reads lives on a machine
    // this collaborator was never granted.
    assert!(harness
        .call(COLLABORATOR, "run.status", json!({"machineId": "m-2"}))
        .await
        .is_err());
    assert!(harness.forwarded().is_empty());
}

#[tokio::test]
async fn a_caller_with_no_role_is_refused_with_the_authorizer_s_own_sentence() {
    let harness = Harness::new();
    let error = harness
        .call("no-role", "machines", json!({}))
        .await
        .expect_err("no role");
    assert_eq!(error.denial.as_deref(), Some("no-role"));
}

#[tokio::test]
async fn naming_this_machine_points_at_the_local_tools_instead_of_the_relay() {
    let harness = Harness::new();
    let error = harness
        .call(OWNER, "cook.start", json!({"machineId": NATIVE}))
        .await
        .expect_err("same machine");
    assert_eq!(error.code, "SAME_MACHINE");
    assert!(error.recoverable);
    assert!(harness.forwarded().is_empty());
}

#[tokio::test]
async fn a_relay_connection_cannot_drive_the_farm() {
    let harness = Harness::new();
    // `is_relay_connection` reads the id's prefix, which is what a relay-stamped caller carries.
    let error = harness
        .call("relay:m-1:u-1", "cook.start", json!({"machineId": "m-2"}))
        .await
        .expect_err("relayed");
    assert_eq!(error.denial.as_deref(), Some("local-only"));
    assert!(harness.forwarded().is_empty());
}

#[tokio::test]
async fn a_disabled_plugin_refuses_before_it_reaches_the_peer() {
    let harness = Harness::new();
    harness.router.set_enabled(false);
    let error = harness
        .call(OWNER, "cook.start", json!({"machineId": "m-2"}))
        .await
        .expect_err("disabled");
    assert_eq!(error.code, "PLUGIN_DISABLED");
    assert!(harness.forwarded().is_empty());
}

#[tokio::test]
async fn the_roster_is_answered_without_a_machine_id() {
    let harness = Harness::new();
    *harness.peer.roster.lock().unwrap() = vec![serde_json::from_value(json!({
        "machineId": "m-2",
        "name": "build-box",
        "online": true,
        "lastSeenAt": "2026-10-20T00:00:00Z",
    }))
    .expect("a machine row")];
    let value = harness
        .call(OWNER, "machines", json!({}))
        .await
        .expect("owner may list");
    assert_eq!(value["machineId"], json!(NATIVE));
    assert_eq!(value["machines"][0]["name"], json!("build-box"));
    assert!(
        harness.forwarded().is_empty(),
        "a roster is not a peer call"
    );
}

#[tokio::test]
async fn a_missing_machine_id_is_a_parameter_error_not_a_dial() {
    let harness = Harness::new();
    let error = harness
        .call(OWNER, "cook.start", json!({"projectId": "Game"}))
        .await
        .expect_err("no machineId");
    assert_eq!(error.code, "INVALID_PARAMS");
    assert!(harness.forwarded().is_empty());
}

#[tokio::test]
async fn a_peer_refusal_keeps_its_code_and_reads_as_recoverable() {
    let harness = Harness::new();
    *harness.peer.answer.lock().unwrap() = Some(Err(PeerError::Failed {
        code: "NO_PROJECT".into(),
        message: "No project by that id on the build box.".into(),
    }));
    let error = harness
        .call(
            OWNER,
            "cook.start",
            json!({"machineId": "m-2", "projectId": "Game"}),
        )
        .await
        .expect_err("peer refused");
    assert_eq!(error.code, "NO_PROJECT");
    assert!(error.recoverable);
    assert_eq!(error.message, "No project by that id on the build box.");
}

#[tokio::test]
async fn an_unreachable_peer_is_reported_with_the_bridge_s_own_code() {
    let harness = Harness::new();
    *harness.peer.answer.lock().unwrap() =
        Some(Err(PeerError::Unanswered(Duration::from_secs(60))));
    let error = harness
        .call(
            OWNER,
            "run.status",
            json!({"machineId": "m-2", "runId": "r"}),
        )
        .await
        .expect_err("unanswered");
    assert_eq!(error.code, "PEER_UNANSWERED");
    assert!(error.recoverable);
}

#[tokio::test]
async fn an_unknown_method_is_refused_by_name() {
    let harness = Harness::new();
    let error = harness
        .call(OWNER, "farm.teleport", json!({"machineId": "m-2"}))
        .await
        .expect_err("unknown");
    assert_eq!(error.code, "UNKNOWN_METHOD");
}

#[test]
fn the_write_classification_matches_what_each_method_does_on_the_peer() {
    let harness = Harness::new();
    assert_eq!(harness.router.writes("cook.start"), Some(true));
    assert_eq!(harness.router.writes("package.start"), Some(true));
    assert_eq!(harness.router.writes("run.cancel"), Some(true));
    assert_eq!(harness.router.writes("run.status"), Some(false));
    assert_eq!(harness.router.writes("run.log"), Some(false));
    assert_eq!(harness.router.writes("machines"), Some(false));
    assert_eq!(harness.router.writes("nonsense"), None);
}
