//! Durability layer 1 warning (`cleanupThreat`) and `session.keepCopy` (#998 §3 / #373), plus
//! `userNamed` for bulk done (#372).

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use cadre_daemon::archive::LocateTranscript;
use cadre_daemon::liveness::{LivenessProbe, StopRefusal};
use cadre_daemon::testing::{FakeAdapter, FakeAdapterOptions};
use cadre_daemon::{AdapterRegistry, AgentError, Deps, SessionManager};
use cadre_daemon_support::conversation::TranscriptVault;
use cadre_protocol::generated::{
    ClientCommand, DaemonEvent, EventKind, Role, SessionKeepCopy, SessionOccupant,
    SessionOccupantKind, SessionRename, SessionState, SessionStatus, Vendor,
};
use common::{ctx, Sink};

struct FixedLocator(PathBuf);

#[async_trait::async_trait]
impl LocateTranscript for FixedLocator {
    async fn locate(
        &self,
        _vendor: Vendor,
        _session_id: &str,
        _vendor_session_id: Option<&str>,
    ) -> Option<PathBuf> {
        Some(self.0.clone())
    }
}

struct MapProbe(HashMap<(Vendor, String), SessionOccupant>);

#[async_trait::async_trait]
impl LivenessProbe for MapProbe {
    fn occupant_of(&self, vendor: Vendor, native_id: &str) -> Option<SessionOccupant> {
        self.0.get(&(vendor, native_id.to_string())).cloned()
    }
    async fn refresh(&self) -> bool {
        false
    }
    async fn stop(
        &self,
        _vendor: Vendor,
        _native_id: &str,
        _occupant: SessionOccupant,
        _kill: bool,
    ) -> Option<StopRefusal> {
        None
    }
}

fn register_mirror(manager: &SessionManager, id: &str, vendor: Vendor, modified_at: &str) {
    manager.register_deferred_mirror(
        id,
        "m-1",
        vendor,
        "/work/proj",
        Arc::new(|_| Box::pin(async { Err(AgentError::new("not tailed")) })),
        None,
        None,
        Some(modified_at.to_string()),
        Some(modified_at.to_string()),
        None,
        SessionStatus::Ended,
    );
}

#[tokio::test]
async fn cleanup_threat_gates_on_dead_vault_and_fresh_settings_and_keep_copy_clears_it() {
    let tmp = tempfile::tempdir().unwrap();
    let vendor_home = tmp.path().join("home");
    let claude_dir = vendor_home.join(".claude");
    std::fs::create_dir_all(&claude_dir).unwrap();
    let transcript = tmp.path().join("s-old.jsonl");
    std::fs::write(
        &transcript,
        "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
    )
    .unwrap();
    let vault = Arc::new(TranscriptVault::new(tmp.path().join("vault")));

    let mut registry = AdapterRegistry::new();
    registry.register(FakeAdapter::new(FakeAdapterOptions {
        vendor: Some(Vendor::Claude),
        ..FakeAdapterOptions::default()
    }));
    registry.register(FakeAdapter::new(FakeAdapterOptions {
        vendor: Some(Vendor::Codex),
        ..FakeAdapterOptions::default()
    }));
    let mut deps = Deps::new(Arc::new(registry));
    // Now = 2026-11-01T00:00:00.000Z; transcript modified 26 days earlier -> 4 days left under default 30d.
    deps.now = Arc::new(|| "2026-11-01T00:00:00.000Z".to_string());
    deps.vendor_home = vendor_home.clone();
    deps.vault = Some(Arc::clone(&vault));
    deps.locate_transcript = Some(Arc::new(FixedLocator(transcript.clone())));
    let mut occupied = HashMap::new();
    occupied.insert(
        (Vendor::Claude, "s-occ".to_string()),
        SessionOccupant {
            kind: SessionOccupantKind::Process,
            pid: Some(999),
            cwd: Some("/work/proj".to_string()),
            detail: None,
            proc_start: None,
            process_name: Some("claude".to_string()),
        },
    );
    deps.liveness = Some(Arc::new(MapProbe(occupied)));

    let manager = SessionManager::new(deps);
    manager.set_machine_owner("u-owner");
    let broadcasts = Sink::new();
    let b_clone = broadcasts.clone();
    let _unsub = manager.on_event(move |ev| b_clone.push(ev));

    register_mirror(
        &manager,
        "s-old",
        Vendor::Claude,
        "2026-10-06T00:00:00.000Z",
    );
    register_mirror(
        &manager,
        "s-fresh",
        Vendor::Claude,
        "2026-10-30T00:00:00.000Z",
    );
    register_mirror(
        &manager,
        "s-occ",
        Vendor::Claude,
        "2026-10-06T00:00:00.000Z",
    );
    register_mirror(
        &manager,
        "s-codex",
        Vendor::Codex,
        "2026-10-06T00:00:00.000Z",
    );

    let list = manager.list_session_summaries();
    let old = list.iter().find(|s| s.session_id == "s-old").unwrap();
    assert_eq!(old.state, SessionState::Dead);
    let threat = old
        .cleanup_threat
        .as_ref()
        .expect("old dead claude session must be threatened");
    assert!(
        (threat.days_left - 4.0).abs() < 0.01,
        "days_left={}",
        threat.days_left
    );

    assert!(
        list.iter()
            .find(|s| s.session_id == "s-fresh")
            .unwrap()
            .cleanup_threat
            .is_none(),
        "recent session must not be threatened"
    );
    assert!(
        list.iter()
            .find(|s| s.session_id == "s-occ")
            .unwrap()
            .cleanup_threat
            .is_none(),
        "occupied session must not be threatened"
    );
    assert!(
        list.iter()
            .find(|s| s.session_id == "s-codex")
            .unwrap()
            .cleanup_threat
            .is_none(),
        "non-claude session must not be threatened"
    );

    // Updating Claude's settings.json to 90 days must immediately take effect (no stale read).
    std::fs::write(
        claude_dir.join("settings.json"),
        r#"{"cleanupPeriodDays": 90}"#,
    )
    .unwrap();
    let list_after_90 = manager.list_session_summaries();
    assert!(
        list_after_90
            .iter()
            .find(|s| s.session_id == "s-old")
            .unwrap()
            .cleanup_threat
            .is_none(),
        "raising cleanupPeriodDays to 90 must clear the threat immediately"
    );

    // Lowering cleanupPeriodDays to 28 days puts s-old back at 2 days left.
    std::fs::write(
        claude_dir.join("settings.json"),
        r#"{"cleanupPeriodDays": 28.0}"#,
    )
    .unwrap();
    let list_after_28 = manager.list_session_summaries();
    let threat2 = list_after_28
        .iter()
        .find(|s| s.session_id == "s-old")
        .unwrap()
        .cleanup_threat
        .as_ref()
        .expect("lowering cleanupPeriodDays to 28 must threaten s-old");
    assert!((threat2.days_left - 2.0).abs() < 0.01);

    // Observer is refused from session.keepCopy.
    manager.set_default_role("u-obs", Role::Observer);
    let owner_replies = Sink::new();
    let obs_replies = Sink::new();
    let owner_ctx = ctx("c-owner", Some(("u-owner", "Owner")), &owner_replies);
    let obs_ctx = ctx("c-obs", Some(("u-obs", "Obs")), &obs_replies);
    manager
        .handle(
            ClientCommand::SessionKeepCopy(SessionKeepCopy {
                r#type: SessionKeepCopy::TYPE.to_string(),
                session_id: "s-old".to_string(),
                request_id: Some("req-obs".to_string()),
            }),
            &obs_ctx,
        )
        .await;
    assert!(!vault.has_copy(Vendor::Claude, "s-old"));
    assert!(
        obs_replies.events().iter().any(|e| matches!(
            e,
            DaemonEvent::SessionEvent(ev) if ev.event.kind == EventKind::Error
        )),
        "observer keepCopy must be refused"
    );

    // Owner runs session.keepCopy -> vault gets a copy and cleanupThreat clears.
    broadcasts.clear();
    manager
        .handle(
            ClientCommand::SessionKeepCopy(SessionKeepCopy {
                r#type: SessionKeepCopy::TYPE.to_string(),
                session_id: "s-old".to_string(),
                request_id: Some("req-keep".to_string()),
            }),
            &owner_ctx,
        )
        .await;
    assert!(vault.has_copy(Vendor::Claude, "s-old"));
    let updated = manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-old")
        .unwrap();
    assert!(
        updated.cleanup_threat.is_none(),
        "cleanupThreat must clear once the vault holds a copy"
    );
    assert!(
        broadcasts.events().iter().any(|ev| matches!(
            ev,
            DaemonEvent::SessionLifecycle(l)
                if l.session_id == "s-old" && l.summary.cleanup_threat.is_none()
        )),
        "session.keepCopy must broadcast updated lifecycle"
    );

    // session.rename sets userNamed=true, clearing it removes userNamed.
    manager
        .handle(
            ClientCommand::SessionRename(SessionRename {
                r#type: SessionRename::TYPE.to_string(),
                session_id: "s-old".to_string(),
                name: "Important investigation".to_string(),
                request_id: None,
            }),
            &owner_ctx,
        )
        .await;
    let renamed = manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-old")
        .unwrap();
    assert_eq!(renamed.user_named, Some(true));

    manager
        .handle(
            ClientCommand::SessionRename(SessionRename {
                r#type: SessionRename::TYPE.to_string(),
                session_id: "s-old".to_string(),
                name: String::new(),
                request_id: None,
            }),
            &owner_ctx,
        )
        .await;
    let unnamed = manager
        .list_session_summaries()
        .into_iter()
        .find(|s| s.session_id == "s-old")
        .unwrap();
    assert_eq!(unnamed.user_named, Some(false));
}
