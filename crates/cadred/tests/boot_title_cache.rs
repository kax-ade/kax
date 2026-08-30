//! **Does a boot keep the titles it already derived?**
//!
//! `mirror_title` exists so the *first* `session.list` after a restart carries real names instead
//! of the folder every conversation happens to sit in. That only holds if the row survives the
//! boot, and on a daemon carrying a relay binding it did not.
//!
//! `purge_unpublishable_mirror_titles` (issue #485) asks `crate::mirror::publish_scope` whether a
//! stored `cwd` is inside a registered folder. That predicate reads
//! `ProjectManager::list_projects()`, which is synchronous and — as its own doc says — "empty until
//! the registry has hydrated". Hydration happens in `ensure_hydrated`, and the only callers of that
//! are async *command* handlers. Nothing at boot sends a command, so the purge ran against an empty
//! registry, concluded every stored title belonged to an unregistered folder, and deleted the whole
//! table. Measured on a real state directory: 294 rows in, **0 rows out**, followed by several
//! minutes of re-derivation, on every single start.
//!
//! # Why this needs its own test binary
//!
//! `start_daemon` reads bindings from `CADRE_CONFIG_DIR ?? ~/.cadre` — the *config* dir, which has
//! no per-daemon override — so the test has to set a process-global environment variable, and cargo
//! gives each `tests/*.rs` its own process. `live_bindings.rs` is here for the same reason.
//!
//! # Why a binding is part of the fixture rather than noise
//!
//! The purge is skipped outright when `bindings.is_empty()` (the "no binding means no purge" rule
//! in `daemon.rs`). So a fixture without one exercises nothing. That is precisely why
//! `packages/client/src/store/wire-arrival.e2e.test.ts` — which counts derivations across two cold
//! boots and *did* catch the previous regression in this area — was blind to this one: it never
//! registers a project and never enrols a machine, so it takes the early return every time.
//!
//! No relay answers `relay.invalid`; the uplink fails and says so on stderr. That is not what is
//! under test.

use std::time::Duration;

use cadre_daemon_support::conversation::SqliteConversationStore;
use cadre_daemon_support::mirror_title::{
    MirrorTitleRecord, MirrorTitleStore, DEFAULT_MIRROR_TITLE_CAP,
};

/// The folder the fixture registers, and the one the remembered title records.
///
/// A literal rather than the temp dir: `within()` compares normalised path *strings* and touches no
/// filesystem, and the project registry's hydrate is a `serde_json` load with no validation. So this
/// reads identically on a Linux runner and on the Windows machine the defect was reported from.
const PROJECT: &str = "C:/work/cadre";

fn state_file(machine_id: &str) -> String {
    format!(
        r#"{{
  "projects": [
    {{
      "defaultRef": "main",
      "health": "ok",
      "machineId": "{machine_id}",
      "name": "cadre",
      "path": "{PROJECT}",
      "projectId": "p-boot-title",
      "vcs": {{
        "kind": "git",
        "refKind": "branch",
        "capabilities": {{
          "aheadBehind": true,
          "branches": true,
          "fileStatus": true,
          "isolation": "worktree",
          "merge": true,
          "needsConnection": false,
          "stage": true
        }}
      }}
    }}
  ]
}}
"#
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn a_boot_keeps_the_title_of_a_conversation_in_a_registered_folder() {
    let config_dir = std::env::temp_dir().join(format!(
        "cadred-boot-title-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    ));
    std::fs::create_dir_all(&config_dir).expect("config dir");
    // Safe here in a way it would not be in `compose.rs`: one test, one process. See the module docs.
    std::env::set_var("CADRE_CONFIG_DIR", &config_dir);

    // (1) A binding, so the purge is armed rather than skipped.
    cadred::paths::append_binding(
        &config_dir,
        &cadred::paths::Binding {
            binding_id: "b-boot-title".to_string(),
            relay_url: "http://relay.invalid".to_string(),
            machine_id: "m-boot-title".to_string(),
            public_key: "pk".to_string(),
            secret_key: "sk".to_string(),
            workspace_id: "w-boot-title".to_string(),
            account_id: "acct-boot-title".to_string(),
        },
    )
    .expect("binding");

    // (2) A registered folder — written as the file, because the point of the test is what the
    //     daemon reads off disk at boot rather than what a command later puts in memory.
    std::fs::write(config_dir.join("state.json"), state_file("m-boot-title")).expect("state.json");

    // (3) A title this daemon derived on some earlier run, for a conversation inside that folder.
    {
        let store = SqliteConversationStore::new(config_dir.join("cadre.db"));
        MirrorTitleStore::put(
            &store,
            &MirrorTitleRecord {
                session_id: "s-remembered".to_string(),
                title: "Reverse proxy local relay via frp and Caddy".to_string(),
                size: 4096,
                updated_at: "2026-08-30T00:00:00.000Z".to_string(),
                cwd: Some(PROJECT.to_string()),
            },
            DEFAULT_MIRROR_TITLE_CAP,
        )
        .await
        .expect("seed the remembered title");
    }

    let daemon = cadred::start_daemon(cadred::DaemonOptions {
        // The OS picks, so this cannot collide with the developer's own daemon on 7878.
        port: 0,
        // Off: on, discovery walks `~/.claude/projects` and the result depends on whose machine
        // this is. The purge under test runs before discovery either way.
        mirror: false,
        // Reads `bindings/`, which is what arms the purge.
        relay: true,
        state_dir: Some(config_dir.clone()),
        lock: true,
        require_token: false,
        started_by: cadre_protocol::generated::DaemonInfoResultStartedBy::Foreground,
    })
    .await
    .expect("start");

    // The purge is awaited inside `start_daemon`, so by here it has either kept the row or dropped
    // it. The sleep is not a synchronisation device — it is slack for the store's own write queue.
    tokio::time::sleep(Duration::from_millis(200)).await;

    let store = SqliteConversationStore::new(config_dir.join("cadre.db"));
    let rows = MirrorTitleStore::load(&store).await.expect("load");

    assert_eq!(
        rows.len(),
        1,
        "the boot purge deleted a title whose folder IS registered in state.json — the project \
         registry had not hydrated when publish_scope was asked, so every stored cwd looked \
         unregistered"
    );
    assert_eq!(rows[0].session_id, "s-remembered");
    assert_eq!(rows[0].title, "Reverse proxy local relay via frp and Caddy");
    assert_eq!(
        rows[0].updated_at, "2026-08-30T00:00:00.000Z",
        "the row survived as it was written, rather than being deleted and re-derived"
    );

    daemon.stop().await;
    let _ = std::fs::remove_dir_all(&config_dir);
}
